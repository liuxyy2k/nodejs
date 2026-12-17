import axios from 'axios';
import { load } from 'cheerio';
import { config } from './config.js';

const site = 'https://bad.news';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SERVER_API = (config && config.SERVER_API) || '';
const PROXY_KEY = (config && config.PROXY_KEY) || 'mira123';

const COMMON_HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    Referer: site + '/',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面是不是被 Cloudflare 拦了（403 挑战页 / 空页） */
function looksBlocked(html) {
    const s = String(html || '');
    if (s.length < 300) return true;
    if (/Attention Required!|cf-error-details|Just a moment\.\.\.|cf-browser-verification|cf_chl_opt|Enable JavaScript and cookies to continue/i.test(s)) return true;
    return !/<\/html>/i.test(s);
}

/** 走 SERVER_API 中转兜底（直连被拦时用） */
async function requestViaProxy(targetUrl) {
    if (!SERVER_API) return '';
    try {
        const resp = await axios.post(
            SERVER_API,
            { url: targetUrl, referer: site + '/', key: PROXY_KEY },
            {
                timeout: 60000,
                headers: { 'Content-Type': 'application/json' },
                validateStatus: () => true,
            },
        );
        let data = resp.data;
        if (Buffer.isBuffer(data)) data = data.toString('utf8');
        if (typeof data === 'string') {
            const t = data.trim();
            if (t.startsWith('{') || t.startsWith('[')) {
                try {
                    const j = JSON.parse(t);
                    if (typeof j === 'string') return j;
                    if (j && typeof j.html === 'string') return j.html;
                    if (j && typeof j.content === 'string') return j.content;
                    if (j && typeof j.body === 'string') return j.body;
                    if (j && typeof j.data === 'string') return j.data;
                } catch {
                    /* 不是 JSON，就当 HTML 用 */
                }
            }
            return data;
        }
        if (data && typeof data === 'object') {
            return data.html || data.content || data.body || data.data || '';
        }
    } catch {
        /* ignore */
    }
    return '';
}

async function request(reqUrl) {
    let lastErr = null;
    for (let i = 0; i < 2; i++) {
        try {
            const resp = await axios.get(reqUrl, {
                headers: { ...COMMON_HEADERS, Cookie: 'agree=true' },
                timeout: 25000,
                responseType: 'text',
                transformResponse: [(d) => d],
                maxRedirects: 5,
                validateStatus: () => true,
            });
            const body = typeof resp.data === 'string' ? resp.data : String(resp.data || '');
            if (resp.status === 200 && !looksBlocked(body)) return body;
            lastErr = new Error('blocked ' + resp.status);
        } catch (e) {
            lastErr = e;
        }
        await sleep(300 * (i + 1));
    }
    const viaProxy = await requestViaProxy(reqUrl);
    if (viaProxy && !looksBlocked(viaProxy)) return viaProxy;
    if (viaProxy) return viaProxy;
    throw lastErr || new Error('request failed: ' + reqUrl);
}

function absUrl(u) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    if (s.startsWith('http')) return s;
    if (s.startsWith('/')) return site + s;
    return site + '/' + s;
}

function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
}

function pickImg($el) {
    // 卡片封面：视频 poster 最准，其次 img[data-echo]（懒加载），最后 img[src]
    const video = $el.find('video.my-videos, video').first();
    let pic = video.attr('poster') || '';
    if (!pic) {
        const img = $el.find('img[data-echo]').first();
        pic = img.attr('data-echo') || '';
    }
    if (!pic) {
        const img = $el.find('img').first();
        pic = img.attr('data-original') || img.attr('src') || '';
    }
    pic = String(pic || '').trim();
    if (/lightbox-blank|default_avatar|\/images\/no/i.test(pic)) pic = '';
    return absUrl(pic);
}

/** 列表卡片：div.link[data-tid]（/t/{id}） */
function parseVods($) {
    const list = [];
    const seen = {};
    $('.link').each((_, element) => {
        const $el = $(element);

        // 作品链接：a.thumbnail / a.dateline 指向 /t/{id}；a.title 现在指向作者搜索页，不能当 id 用
        let href = $el.find('a.thumbnail').attr('href')
            || $el.find('a.dateline[href*="/t/"]').attr('href')
            || $el.find('a[href*="/t/"]').attr('href')
            || '';
        let m = String(href).match(/\/t\/(\d+)/);
        const tid = String($el.attr('data-tid') || '').replace(/\D/g, '');
        const id = m ? m[1] : tid;
        if (!id) return;
        const vodId = '/t/' + id;
        if (seen[vodId]) return;
        seen[vodId] = 1;

        const titleEl = $el.find('h3.title a.title').first();
        let name = cleanText(titleEl.text() || titleEl.attr('title') || '');
        if (!name) name = cleanText($el.find('h3.title').text());
        if (!name) return;

        const pic = pickImg($el);
        const dur = cleanText($el.find('.ct-time').text());
        const timeEl = $el.find('a.dateline time').first();
        const timeText = cleanText(timeEl.text() || timeEl.attr('title') || '');

        list.push({
            vod_id: vodId,
            vod_name: name,
            vod_pic: pic,
            vod_remarks: dur || timeText,
        });
    });
    return list;
}

/** H 动漫列表卡片：div.post-medium */
function parseVodsDm($) {
    const list = [];
    const seen = {};
    $('.post-medium').each((_, element) => {
        const $el = $(element);
        const a = $el.find('a.afterglow').first();
        let href = a.attr('href') || $el.find('a.title').attr('href') || '';
        let m = String(href).match(/\/dm\/play\/id-(\d+)/);
        if (!m) m = String(href).match(/\/dm\/(\d+)/);
        if (!m) return;
        const vodId = m[0].startsWith('/dm/') ? m[0] : '/dm/play/id-' + m[1];
        if (seen[vodId]) return;
        seen[vodId] = 1;

        const titleEl = $el.find('a.title').first();
        let name = cleanText(titleEl.attr('title') || titleEl.text() || '');
        if (!name) name = cleanText($el.find('.infor').text());
        if (!name) return;

        let pic = $el.find('img[data-echo]').attr('data-echo') || '';
        if (!pic) {
            const img = $el.find('img').first();
            pic = img.attr('data-original') || img.attr('src') || '';
        }
        if (/lightbox-blank|no\.jpg/i.test(String(pic))) pic = '';
        const dur = cleanText($el.find('.ct-time').text());

        list.push({
            vod_id: vodId,
            vod_name: name,
            vod_pic: absUrl(pic),
            vod_remarks: dur,
        });
    });
    return list;
}

/** 取真实末页，避免无限翻页 */
function maxPage($) {
    let max = 0;
    $('.pagination a, .pager a, a[href*="/page-"]').each((_, el) => {
        const href = $(el).attr('href') || '';
        let m = href.match(/\/page-(\d+)/) || href.match(/[?&]page=(\d+)/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
        const t = cleanText($(el).text());
        if (/^\d+$/.test(t)) {
            const n = parseInt(t, 10);
            if (n > max) max = n;
        }
    });
    return max;
}

function normalizeId(raw) {
    let s = String(raw || '').trim();
    if (Array.isArray(s)) s = String(s[0] || '');
    if (s.includes('$')) s = s.split('$').pop().trim();
    if (s.includes('|')) s = s.split('|')[0].trim();

    const urlM = s.match(/bad\.news(\/[^\s?#]*)/i);
    if (urlM) s = urlM[1];

    let m = s.match(/\/t\/(\d+)/);
    if (m) return { id: '/t/' + m[1], kind: 'post', num: m[1] };
    m = s.match(/\/dm\/play\/id-(\d+)/);
    if (m) return { id: '/dm/play/id-' + m[1], kind: 'dm', num: m[1] };
    m = s.match(/^\/dm\/.*id-(\d+)/);
    if (m) return { id: '/dm/play/id-' + m[1], kind: 'dm', num: m[1] };
    if (/^\d+$/.test(s)) return { id: '/t/' + s, kind: 'post', num: s };
    if (s.startsWith('/')) return { id: s, kind: s.startsWith('/dm') ? 'dm' : 'post', num: '' };
    return { id: s, kind: 'post', num: '' };
}

/** 详情页里真正能播的地址（推荐卡片里的视频、图片都不算） */
function extractSources($, num, kind) {
    const sources = [];
    const pushSrc = (u) => {
        const s = String(u || '').trim();
        if (!s || !/^https?:\/\//i.test(s)) return;
        if (sources.indexOf(s) < 0) sources.push(s);
    };
    const readNode = ($node) => {
        pushSrc($node.attr('data-source'));
        pushSrc($node.attr('src'));
        $node.find('source').each((_, el) => pushSrc($(el).attr('src')));
    };

    if (kind === 'dm') {
        const scopes = [
            num ? $(`video.my-videos[data-id="${num}"]`) : null,
            $('video.my-videos').first(),
            $('video').first(),
        ];
        for (const node of scopes) {
            if (!node || !node.length) continue;
            node.each((_, el) => readNode($(el)));
            if (sources.length) break;
        }
        return sources;
    }

    // 正文主视频：先按 data-id 精确命中，别把「您可能感兴趣的」推荐卡片算进来
    const scopes = [
        num ? $(`video.my-videos[data-id="${num}"]`) : null,
        $('.expando.usertext video.my-videos').first(),
        $('.usertext-body video.my-videos').first(),
        $('.custom-video-player video').first(),
        $('.custom-video-player source').first(),
        $('.usertext-body video').first(),
        $('.expando video').first(),
    ];
    for (const node of scopes) {
        if (!node || !node.length) continue;
        node.each((_, el) => readNode($(el)));
        if (sources.length) break;
    }
    if (!sources.length && num) {
        $(`video.my-videos[data-id="${num}"]`).each((_, el) => pushSrc($(el).attr('data-source')));
    }
    return sources;
}

/** 详情页解析结果短缓存：连着点播同一部不重复抓页面 */
const SOURCE_TTL = 5 * 60 * 1000;
const sourceCache = new Map();

async function getSourcesByPage(id, kind, num) {
    const hit = sourceCache.get(id);
    if (hit && Date.now() - hit.at < SOURCE_TTL && hit.sources.length) return hit.sources;

    let html = '';
    try {
        html = await request(site + id);
    } catch {
        return hit ? hit.sources : [];
    }
    const sources = extractSources(load(html), num, kind);
    if (sources.length) sourceCache.set(id, { at: Date.now(), sources });
    return sources.length ? sources : (hit ? hit.sources : []);
}

/** 播放入参归一：第1集$直链 / 直链|xx / 数字id / /t/123 / 完整链接 */
function splitPlayId(raw) {
    let s = Array.isArray(raw) ? String(raw[0] || '') : String(raw == null ? '' : raw);
    s = s.trim();
    if (s.includes('$')) s = s.split('$').pop().trim();
    if (s.includes('|')) s = s.split('|')[0].trim();
    return s;
}

/**
 * 播放请求头：Referer 只能用媒体自己域名的。
 * 带上本站（bad.news）的 Referer 会被视频 CDN 直接 403，片子就播不了。
 */
function mediaHeaders(target) {
    const headers = {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    try {
        const u = new URL(String(target || ''));
        if (u.protocol === 'http:' || u.protocol === 'https:') headers.Referer = u.origin + '/';
    } catch {
        /* 不是完整地址就别带 Referer */
    }
    return headers;
}

function guessFormat(url) {
    const s = String(url || '');
    if (/\.m3u8(\?|$)/i.test(s)) return 'application/x-mpegURL';
    if (/\.mp4(\?|$)/i.test(s)) return 'video/mp4';
    return '';
}

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = [
        { type_id: '/tag/porn',      type_name: '短视频' },
        { type_id: '/tag/long-porn', type_name: '长视频' },
        { type_id: '/av/tag/中文字幕',  type_name: '中文字幕' },
        { type_id: '/av/uncensored/type-uncensored-leak',  type_name: '无码' },
        { type_id: '/av/uncensored/type-heyzo',  type_name: 'HEYZO' },
        { type_id: '/av/uncensored/type-tokyohot',  type_name: '东京热' },
        { type_id: '/av/uncensored/type-1pondo',  type_name: '一本道' },
        { type_id: '/av/uncensored/type-caribbeancom',  type_name: 'CARIBBEANCOM' },
        { type_id: '/av/uncensored/type-10musume',  type_name: '10musume' },
        { type_id: '/av/uncensored/type-gachinco',  type_name: 'gachinco' },
        { type_id: '/av/uncensored/type-marriedslash',  type_name: '人妻斩' },
        { type_id: '/av/type-luxu',  type_name: 'LULU ' },
        { type_id: '/av/type-gana',  type_name: 'GNNA' },
        { type_id: '/av/type-maan',  type_name: 'maan' },
        { type_id: '/av/type-scute',  type_name: 'scute' },
        { type_id: '/av/type-ara',  type_name: 'ara' },
        { type_id: '/av/type-siro',  type_name: 'SIRO' },
        { type_id: '/dm',            type_name: 'H动漫' },
        { type_id: '/dm/type/q-3D',  type_name: '3D动画' },
        { type_id: '/dm/type/q-同人', type_name: '同人' },
    ];

    let list = [];
    try {
        const html = await request(site + '/tag/porn');
        list = parseVods(load(html));
    } catch {
        list = [];
    }
    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const tid = String(inReq.body.id || '/tag/porn');
    const pg = parseInt(inReq.body.page || inReq.body.pg || 1, 10) || 1;
    const base = tid.startsWith('/') ? tid : '/' + tid;
    const url = pg > 1 ? `${site}${base}/page-${pg}` : `${site}${base}`;

    let list = [];
    let pagecount = pg;
    try {
        const html = await request(url);
        const $ = load(html);
        list = tid.startsWith('/dm') ? parseVodsDm($) : parseVods($);
        if (!list.length && tid.startsWith('/dm')) list = parseVods($);
        const last = maxPage($);
        if (last && last >= pg) pagecount = last;
        else pagecount = list.length > 0 ? pg + 1 : pg;
    } catch {
        return { page: pg, pagecount: pg, limit: 20, total: 0, list: [] };
    }

    return {
        page: pg,
        pagecount,
        limit: 20,
        total: pagecount * 20,
        list,
    };
}

async function detail(inReq, _outResp) {
    const rawId = inReq.body.id;
    const { id, kind, num } = normalizeId(rawId);
    const url = `${site}${id}`;

    let html = '';
    try {
        html = await request(url);
    } catch {
        return { list: [] };
    }
    const $ = load(html);

    const name = cleanText($('meta[property="og:title"]').attr('content') || $('h1').first().text() || $('title').text());
    const description = String($('meta[property="og:description"]').attr('content') || $('.usertext-body .md').first().text() || '').trim();
    let pic = $('meta[property="og:image"]').attr('content') || '';

    const sources = extractSources($, num, kind);
    if (sources.length) sourceCache.set(id, { at: Date.now(), sources });

    if (!name && !sources.length) return { list: [] };

    return {
        list: [{
            vod_id: id,
            vod_name: name,
            vod_pic: absUrl(pic),
            vod_play_from: 'badMews',
            vod_play_url: sources.map((u, i) => `第${i + 1}集$${u}`).join('#'),
            vod_content: description,
        }],
    };
}

async function play(inReq, _outResp) {
    const body = inReq.body || {};
    const raw = splitPlayId(body.id != null ? body.id : body.url);
    if (!raw) return { parse: 0, url: '', header: mediaHeaders(''), format: '' };

    const isHttp = /^https?:\/\//i.test(raw);
    const isSitePage = isHttp
        ? /^https?:\/\/([a-z0-9-]+\.)*bad\.news(\/|$)/i.test(raw)
        : /^\//.test(raw) || /^\d+$/.test(raw);

    // 已经是媒体直链（twitter CDN、hersav 等）：直接交给播放器，请求头按媒体域名给
    if (isHttp && !isSitePage) {
        return { parse: 0, url: raw, header: mediaHeaders(raw), format: guessFormat(raw) };
    }

    // 传的是作品 id / 页面地址：现场抓详情页，取出主视频直链
    const { id, kind, num } = normalizeId(raw);
    const sources = await getSourcesByPage(id, kind, num);
    const first = sources[0] || '';
    if (first) {
        return { parse: 0, url: first, header: mediaHeaders(first), format: guessFormat(first) };
    }

    // 这一帖没有内嵌视频（外链帖），把页面交给客户端
    const pageUrl = isHttp ? raw : site + id;
    return { parse: 1, url: pageUrl, header: mediaHeaders(pageUrl), format: '' };
}

async function search(inReq, _outResp) {
    const wd = String(inReq.body.wd || inReq.body.key || '').trim();
    const pg = parseInt(inReq.body.page || inReq.body.pg || 1, 10) || 1;
    if (!wd) return { list: [] };
    const text = encodeURIComponent(wd);
    const url = pg > 1 ? `${site}/search/q-${text}/type-porn/page-${pg}` : `${site}/search/q-${text}/type-porn`;

    let list = [];
    try {
        const html = await request(url);
        const $ = load(html);
        list = parseVods($);
        if (!list.length) list = parseVodsDm($);
    } catch {
        list = [];
    }
    return { list };
}

export default {
    meta: {
        key: 'badNew',
        name: '💋BadNews',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
