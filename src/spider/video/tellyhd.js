import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://tellyhd.ch';
const perPage = 30;

// 站点导航里的主分类（侧栏还有大量细分分类，这里挑常用的）
const classes = [
    { type_id: 'jav', type_name: 'JAV' },
    { type_id: 'uncensored', type_name: '无码流出' },
    { type_id: 'japan', type_name: '日本' },
    { type_id: 'eng-subtitle', type_name: '英文字幕' },
    { type_id: 'indian', type_name: '印度' },
    { type_id: 'usa', type_name: '欧美' },
    { type_id: 'ullu', type_name: 'Ullu' },
    { type_id: 'movies', type_name: '电影' },
    { type_id: '18', type_name: '18+' },
];

const HTML_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};

const AJAX_HEADERS = {
    ...HTML_HEADERS,
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'X-Requested-With': 'XMLHttpRequest',
};

function absUrl(u, base = site) {
    if (!u) return '';
    let s = String(u).trim().replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    try {
        return new URL(s, base).href;
    } catch (e) {
        return s;
    }
}

function originOf(u) {
    try {
        return new URL(u).origin;
    } catch (e) {
        return site;
    }
}

function cleanText(s) {
    return String(s || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&#0?39;/g, "'")
        .replace(/&#8217;|&rsquo;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

async function requestText(reqUrl, headers = {}, opt = {}) {
    try {
        const resp = await axios.get(reqUrl, {
            timeout: opt.timeout || 20000,
            maxRedirects: 5,
            responseType: 'text',
            transformResponse: [(d) => d],
            validateStatus: (s) => s >= 200 && s < 400,
            headers: { ...HTML_HEADERS, ...headers },
        });
        return typeof resp.data === 'string' ? resp.data : String(resp.data || '');
    } catch (e) {
        return '';
    }
}

async function postForm(reqUrl, data, headers = {}) {
    try {
        const body = new URLSearchParams(data).toString();
        const resp = await axios.post(reqUrl, body, {
            timeout: 20000,
            responseType: 'text',
            transformResponse: [(d) => d],
            validateStatus: (s) => s >= 200 && s < 400,
            headers: {
                ...HTML_HEADERS,
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                ...headers,
            },
        });
        return typeof resp.data === 'string' ? resp.data : String(resp.data || '');
    } catch (e) {
        return '';
    }
}

// ───────────────────────── 列表解析 ─────────────────────────

// 主列表卡片：<article id="post-62736" class="item movies"> + <div class="poster">/<div class="data">
// 搜索卡片：<div class="result-item"><article><div class="image">/<div class="details">
function parseCards(html) {
    if (!html) return [];
    const $ = load(html);
    const out = [];
    const seen = new Set();

    $('article.item, .result-item article').each((_, el) => {
        const $el = $(el);
        const linkEl = $el.find('.data h3 a').first().length
            ? $el.find('.data h3 a').first()
            : ($el.find('.poster a').first().length ? $el.find('.poster a').first() : $el.find('.details .title a').first());

        const href = linkEl.attr('href') || $el.find('a[href*="/movies/"]').first().attr('href') || '';
        const url = absUrl(href);
        if (!url || seen.has(url)) return;
        seen.add(url);

        const img = $el.find('.poster img').first().length
            ? $el.find('.poster img').first()
            : $el.find('.image img').first();

        const pic = absUrl(img.attr('src') || img.attr('data-src') || '');
        const title = cleanText(
            linkEl.text() ||
            img.attr('alt') ||
            $el.find('.details .title').text() ||
            url.split('/').filter(Boolean).pop()
        );

        const date = cleanText($el.find('.data > span').first().text()) || cleanText($el.find('.meta .year').text());
        const quality = cleanText($el.find('.mepo .quality').first().text());
        const yearMatch = (title.match(/\((\d{4})\)/) || url.match(/-(\d{4})-/)) || [];
        const idMatch = ($el.attr('id') || '').match(/post-(\d+)/);

        out.push({
            url,
            title,
            pic,
            date,
            quality,
            year: yearMatch[1] || '',
            postId: idMatch ? idMatch[1] : '',
        });
    });

    return out;
}

function pageCountOf(html, page, listLength) {
    // 越界页（站点对超出范围的页码也会回 200）直接退回到上一页
    if (!listLength && page > 1) return page - 1;
    const m = String(html || '').match(/Page\s+\d+\s+of\s+(\d+)/i);
    if (m) {
        const n = parseInt(m[1], 10);
        if (n > 0) return n;
    }
    return listLength >= perPage ? page + 1 : page;
}

function toVodList(list) {
    return list.map((v) => {
        const pieces = [];
        if (v.date) pieces.push(`日期：${v.date}`);
        if (v.quality) pieces.push(`片源：${v.quality}`);
        return {
            vod_id: v.url,
            vod_name: v.title,
            vod_pic: v.pic,
            vod_year: v.year,
            vod_remarks: v.date || v.quality || '',
            vod_content: pieces.join('\n'),
            vod_play_from: 'TellyHD',
            vod_play_url: `正片$${v.url}`,
        };
    });
}

async function loadList(url) {
    const html = await requestText(url, { Referer: site + '/' });
    return { html, list: parseCards(html) };
}

// ───────────────────────── 详情 ─────────────────────────

function parseDetail(html, pageUrl) {
    if (!html) return null;
    const $ = load(html);

    const idText = $('meta#dooplay-ajax-counter').attr('data-postid')
        || ($('li.dooplay_player_option').first().attr('data-post'))
        || (($('meta[itemprop="name"]').first().attr('content')) || '');
    const postId = String(idText || '').replace(/\D/g, '');

    const title = cleanText($('h1').first().text()) || cleanText($('meta[property="og:title"]').attr('content') || '');
    const poster = $('.poster img[itemprop="image"]').first();
    const pic = absUrl(
        (poster.attr('src') || '') ||
        ($('.poster img').first().attr('src') || '') ||
        ($('meta[property="og:image"]').attr('content') || '')
    );

    const date = cleanText($('.extra span.date').first().text()) || cleanText($('.extra').first().text());
    const genres = [];
    $('.sgeneros a').each((_, el) => {
        const t = cleanText($(el).text());
        if (t) genres.push(t);
    });

    const synopsis = cleanText($('#info .wp-content').first().text());
    const year = (title.match(/\((\d{4})\)/) || pageUrl.match(/-(\d{4})-/) || [])[1] || (date.match(/(\d{4})/) || [])[1] || '';

    // 播放线路数量：每个 li 一条
    const numes = [];
    $('li.dooplay_player_option').each((_, el) => {
        const n = parseInt($(el).attr('data-nume'), 10);
        if (n && !numes.includes(n)) numes.push(n);
    });

    return {
        postId,
        title: title || cleanText(pageUrl.split('/').filter(Boolean).pop()),
        pic,
        date,
        year,
        genres,
        synopsis,
        numes,
    };
}

function normalizeDetailUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return site + s;
    if (/^movies\//i.test(s)) return `${site}/${s}`;
    return `${site}/movies/${s.replace(/^\/+|\/+$/g, '')}/`;
}

async function fetchDetail(raw) {
    const url = normalizeDetailUrl(raw);
    if (!url) return null;
    const html = await requestText(url, { Referer: site + '/' });
    const info = parseDetail(html, url);
    if (!info) return null;
    info.url = url;
    return info;
}

// ───────────────────────── 播放解析 ─────────────────────────

// p.a.c.k.e.r 解包：只做标识符替换，不执行页面脚本
function splitTopLevel(s) {
    const out = [];
    let cur = '';
    let inStr = false;
    let quote = '';
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inStr) {
            cur += c;
            if (c === '\\') { cur += s[++i]; continue; }
            if (c === quote) inStr = false;
            continue;
        }
        if (c === '"' || c === "'") { inStr = true; quote = c; cur += c; continue; }
        if (c === '(' || c === '[' || c === '{') { depth++; cur += c; continue; }
        if (c === ')' || c === ']' || c === '}') { depth--; cur += c; continue; }
        if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
        cur += c;
    }
    if (cur.trim()) out.push(cur);
    return out;
}

function unquote(tok) {
    const t = String(tok || '').trim();
    if (!/^['"]/.test(t)) return t;
    const q = t[0];
    let r = '';
    for (let i = 1; i < t.length; i++) {
        const c = t[i];
        if (c === '\\') {
            const n = t[++i];
            r += n === 'n' ? '\n' : n === 't' ? '\t' : n;
        } else if (c === q) break;
        else r += c;
    }
    return r;
}

function findCloseParen(s, from) {
    let depth = 0;
    let inStr = false;
    let quote = '';
    for (let i = from; i < s.length; i++) {
        const c = s[i];
        if (inStr) {
            if (c === '\\') { i++; continue; }
            if (c === quote) inStr = false;
            continue;
        }
        if (c === '"' || c === "'") { inStr = true; quote = c; continue; }
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0) return i; }
    }
    return -1;
}

function unpackPackerAt(html, start) {
    const open = html.indexOf('(', start);
    if (open < 0) return '';
    const close = findCloseParen(html, open);
    if (close < 0) return '';
    const body = html.slice(open + 1, close);
    const ci = body.lastIndexOf('}(');
    if (ci < 0) return '';
    const args = splitTopLevel(body.slice(ci + 2));
    if (args.length < 4) return '';
    const p = unquote(args[0]);
    const a = parseInt(args[1], 10) || 36;
    const c = parseInt(args[2], 10) || 0;
    const km = String(args[3]).match(/^['"]([\s\S]*?)['"]\s*\.split/);
    const words = (km ? km[1] : unquote(args[3])).split('|');
    let out = p;
    let cc = c;
    while (cc--) {
        if (words[cc]) out = out.replace(new RegExp('\\b' + cc.toString(a) + '\\b', 'g'), words[cc]);
    }
    return out;
}

function unpackAll(html) {
    const chunks = [];
    const key = 'eval(function(p,a,c,k,e,d)';
    let idx = 0;
    while (idx >= 0 && chunks.length < 4) {
        const start = html.indexOf(key, idx);
        if (start < 0) break;
        const plain = unpackPackerAt(html, start);
        if (plain && plain.length > 40) chunks.push(plain);
        idx = start + key.length;
    }
    return chunks;
}

function findM3u8(text, base) {
    if (!text) return '';
    const patterns = [
        /sources\s*:\s*\[\s*\{\s*file\s*:\s*["']([^"']+)["']/i,
        /file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
        /["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i,
        /["'](\/[^"']+\.m3u8[^"']*)["']/i,
    ];
    for (const re of patterns) {
        const m = text.match(re);
        if (m && m[1]) return absUrl(m[1].replace(/\\\//g, '/'), base);
    }
    return '';
}

async function playlistOk(url, header) {
    try {
        const resp = await axios.get(url, {
            timeout: 12000,
            responseType: 'text',
            transformResponse: [(d) => d],
            headers: { ...header, 'Range': 'bytes=0-2048' },
            validateStatus: (s) => s >= 200 && s < 400,
        });
        return /#EXTM3U|#EXTINF/.test(String(resp.data || '').slice(0, 4096));
    } catch (e) {
        return false;
    }
}

async function resolveEmbed(embedUrl) {
    const text = await requestText(embedUrl, { Referer: site + '/', 'Accept': '*/*' }, { timeout: 15000 });
    if (!text) return null;
    const origin = originOf(embedUrl);
    const header = {
        'User-Agent': UA,
        'Referer': embedUrl,
        'Origin': origin,
        'Accept': '*/*',
    };

    // 形态一：telly.xin / 同族播放页，真地址在 data-stream-url
    const ds = text.match(/data-stream-url=["']([^"']+)["']/);
    if (ds) {
        const full = absUrl(ds[1].replace(/&amp;/g, '&'), embedUrl);
        if (full && await playlistOk(full, header)) {
            return { url: full, header, type: 0 };
        }
    }

    // 形态二：lulustream 系播放页，地址在 packer 加密的 jwplayer 配置里
    for (const plain of unpackAll(text)) {
        const m3u8 = findM3u8(plain, embedUrl);
        if (m3u8 && await playlistOk(m3u8, header)) {
            return { url: m3u8, header, type: 0 };
        }
    }

    // 形态三：vidara，POST /api/stream 换 streaming_url
    if (/\/api\/stream/.test(text)) {
        const filecode = embedUrl.split('/').filter(Boolean).pop().split('?')[0];
        try {
            const resp = await axios.post(
                origin + '/api/stream',
                JSON.stringify({ filecode, device: 'desktop', codecs: ['h264', 'aac'] }),
                {
                    timeout: 15000,
                    headers: {
                        'User-Agent': UA,
                        'Content-Type': 'application/json',
                        'Referer': embedUrl,
                        'Origin': origin,
                    },
                }
            );
            const data = resp.data || {};
            if (data.streaming_url) {
                const head = {
                    'User-Agent': UA,
                    'Referer': origin + '/',
                    'Origin': origin,
                    'Accept': '*/*',
                };
                const ok = await playlistOk(data.streaming_url, head);
                return { url: data.streaming_url, header: head, type: ok ? 0 : 0, soft: !ok };
            }
        } catch (e) {
            // 换源失败就交给下一条线路
        }
    }

    return null;
}

async function getEmbedUrl(postId, nume, referer) {
    const text = await postForm(
        `${site}/wp-admin/admin-ajax.php`,
        { action: 'doo_player_ajax', post: postId, nume: nume, type: 'movie' },
        { ...AJAX_HEADERS, 'Referer': referer }
    );
    if (!text) return '';
    let data = null;
    try {
        data = JSON.parse(text);
    } catch (e) {
        const m = text.match(/src=["']([^"']+)["']/i);
        return m ? absUrl(m[1].replace(/\\\//g, '/')) : '';
    }
    const m = String(data.embed_url || '').match(/src=["']([^"']+)["']/i);
    return m ? absUrl(m[1].replace(/\\\//g, '/')) : '';
}

// ───────────────────────── 接口 ─────────────────────────

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const html = await requestText(site + '/', { Referer: site + '/' });
    let list = parseCards(html);

    if (!list.length) {
        const fallback = await loadList(`${site}/genre/jav/`);
        list = fallback.list;
    }

    return { class: classes, filters: {}, list: toVodList(list.slice(0, perPage)) };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    let tid = String(body.id || body.tid || body.type_id || 'jav').trim().replace(/^\/+|\/+$/g, '');
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!tid || tid === 'all' || tid === '0') tid = 'jav';
    if (/^https?:\/\//i.test(tid)) {
        const m = tid.match(/\/genre\/([^/]+)\//);
        tid = m ? m[1] : tid.replace(site, '').replace(/^\/+|\/+$/g, '');
    }

    const url = page > 1 ? `${site}/genre/${tid}/page/${page}/` : `${site}/genre/${tid}/`;
    const { html, list } = await loadList(url);
    const pagecount = pageCountOf(html, page, list.length);

    return { page, pagecount, limit: perPage, total: pagecount, list: toVodList(list) };
}

async function detail(inReq, _outResp) {
    const body = inReq.body || {};
    let raw = body.id ?? body.url ?? body.vod_id ?? '';
    if (Array.isArray(raw)) raw = raw[0];
    raw = String(raw ?? '').trim();
    if (raw.includes('$')) raw = raw.slice(raw.lastIndexOf('$') + 1);
    if (!raw) return { list: [] };

    const info = await fetchDetail(raw);
    if (!info) return { list: [] };

    const pieces = [];
    if (info.date) pieces.push(`日期：${info.date}`);
    if (info.genres.length) pieces.push(`分类：${info.genres.join('、')}`);
    if (info.synopsis) pieces.push(info.synopsis);

    return {
        list: [{
            vod_id: info.url,
            vod_name: info.title,
            vod_pic: info.pic,
            vod_year: info.year,
            vod_remarks: info.date,
            vod_content: pieces.join('\n'),
            vod_play_from: 'TellyHD',
            vod_play_url: `正片$${info.url}`,
        }],
    };
}

async function play(inReq, _outResp) {
    const body = inReq.body || {};
    let raw = body.id ?? body.url ?? body.play ?? body.vod_id ?? '';
    if (Array.isArray(raw)) raw = raw[0];
    raw = String(raw ?? '').trim();
    if (!raw) throw new Error('缺少视频 id（请检查 vod_play_url 是否为 正片$地址）');

    if (raw.includes('$$$')) raw = raw.split('$$$').pop() || '';
    if (raw.includes('$$')) raw = raw.split('$$').pop() || '';
    if (raw.includes('$') && !/^https?:\/\//i.test(raw)) raw = raw.slice(raw.lastIndexOf('$') + 1);
    raw = raw.trim();

    let postId = '';
    let pageUrl = '';

    if (/^\d+$/.test(raw)) {
        postId = raw;
        pageUrl = `${site}/?p=${raw}`;
    } else {
        const info = await fetchDetail(raw);
        if (info) {
            postId = info.postId;
            pageUrl = info.url;
        } else {
            pageUrl = normalizeDetailUrl(raw);
        }
    }

    if (!postId) {
        const idMatch = pageUrl.match(/\/movies\/([^/]+)/);
        if (idMatch) {
            const info = await fetchDetail(pageUrl);
            postId = info ? info.postId : '';
        }
    }

    const referer = /^https?:\/\//i.test(pageUrl) ? pageUrl : site + '/';
    const embeds = [];
    let softResult = null;

    if (postId) {
        for (let n = 1; n <= 4; n++) {
            const embed = await getEmbedUrl(postId, n, referer);
            if (!embed) break;
            if (!embeds.includes(embed)) embeds.push(embed);

            const resolved = await resolveEmbed(embed);
            if (resolved && !resolved.soft) {
                return { parse: resolved.type, url: resolved.url, header: resolved.header };
            }
            if (resolved && resolved.soft && !softResult) {
                softResult = { parse: 0, url: resolved.url, header: resolved.header };
            }
        }
    }

    if (softResult) {
        return { parse: softResult.parse, url: softResult.url, header: softResult.header };
    }

    // 兜底：把播放页直接交给播放器（部分线路是 Cloudflare 挑战，只有浏览器环境能过）
    if (embeds.length) {
        return {
            parse: 1,
            url: embeds[0],
            header: { 'User-Agent': UA, 'Referer': referer },
        };
    }

    return {
        parse: 1,
        url: referer,
        header: { 'User-Agent': UA, 'Referer': site + '/' },
    };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd ?? body.keyword ?? body.w ?? body.search ?? '').trim();
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!wd) return { page, pagecount: 1, list: [] };

    const url = page > 1
        ? `${site}/page/${page}/?s=${encodeURIComponent(wd)}`
        : `${site}/?s=${encodeURIComponent(wd)}`;

    const { html, list } = await loadList(url);
    const pagecount = pageCountOf(html, page, list.length);

    return { page, pagecount, limit: perPage, list: toVodList(list) };
}

export default {
    meta: {
        key: 'tellyhd',
        name: '🌸TellyHD',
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
