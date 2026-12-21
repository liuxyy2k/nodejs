import axios from 'axios';
import { load } from 'cheerio';

const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const site = 'https://javcl.com';

const PAGE_SIZE = 24;

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/*                                                                     */
/* 站点挂在 Cloudflare 后面，默认机房出口会被直接 403（Ray 拦截页）。   */
/* 这里做了三件事：                                                   */
/*   1. 完整浏览器请求头（UA / Accept / Accept-Language / Referer）；   */
/*   2. 自动收 Cookie，后续请求带着走；                                */
/*   3. 403 时退避重试，并把 CF 拦截页识别成明确错误，不返回假数据。    */
/* ------------------------------------------------------------------ */

const jar = new Map();
let lastAt = 0;

function cookieString() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function absorb(resp) {
    const raw = resp && resp.headers ? resp.headers['set-cookie'] : null;
    if (!raw) return;
    for (const line of [].concat(raw)) {
        const pair = String(line).split(';')[0];
        const idx = pair.indexOf('=');
        if (idx > 0) {
            jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
        }
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isChallenge(html) {
    if (!html) return false;
    const s = String(html);
    return (
        s.includes('cf-error-details') ||
        s.includes('Attention Required! | Cloudflare') ||
        s.includes('Sorry, you have been blocked')
    );
}

function baseHeaders(extra = {}) {
    return {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
        Referer: `${site}/`,
        ...(jar.size ? { Cookie: cookieString() } : {}),
        ...extra,
    };
}

async function request(reqUrl, headers = {}) {
    let lastErr = null;

    for (let attempt = 0; attempt < 3; attempt++) {
        // 相邻请求留一点间隔，避免触发速率限制
        const wait = Math.max(0, lastAt + 400 - Date.now());
        if (wait > 0) await sleep(wait);
        lastAt = Date.now();

        try {
            const resp = await axios.get(reqUrl, {
                headers: baseHeaders(headers),
                timeout: 30000,
                validateStatus: () => true,
                maxRedirects: 5,
                decompress: true,
            });
            absorb(resp);

            const body = resp.data;

            if (resp.status === 200 && !isChallenge(body)) return body;

            if (resp.status === 403) {
                lastErr = new Error('HTTP 403');
                await sleep(1200 * (attempt + 1));
                continue;
            }

            if (resp.status >= 500) {
                lastErr = new Error(`HTTP ${resp.status}`);
                await sleep(900 * (attempt + 1));
                continue;
            }

            lastErr = new Error(`HTTP ${resp.status}`);
        } catch (e) {
            lastErr = e;
            await sleep(900 * (attempt + 1));
        }
    }

    throw lastErr || new Error('request failed');
}

function absUrl(u) {
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return u;
    return site + (u.startsWith('/') ? u : `/${u}`);
}

function cleanPic(u) {
    return absUrl(u).replace(/\?.*$/, '');
}

function pickCode(text) {
    const m = String(text || '').match(/([A-Za-z]{2,10}-\d{2,6})/);
    return m ? m[1].toUpperCase() : '';
}

/**
 * 把外部传进来的 id 归一成站点作品数字 id。
 * 支持：纯数字 / "正片$650798" / "HUNTC-710"（番号走搜索反查）/ 详情页链接
 */
async function normalizeWorkId(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';

    // 详情页链接 / 已经是 slug
    const byUrl = text.match(/javcl\.com\/([a-z0-9-]+)\/?$/i);
    if (byUrl) return byUrl[1];
    if (/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/i.test(text)) return text;

    const tail = text.split('$').pop().trim();
    if (/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/i.test(tail)) return tail;

    const direct = tail.match(/\d{3,}/);
    if (/^\d+$/.test(tail) && direct) return direct[0];

    const code = pickCode(tail);
    if (code) {
        try {
            const html = await request(`${site}/search/${encodeURIComponent(code)}/`);
            const $ = load(html);
            const list = parseVods($);
            const hit = list.find((v) => String(v.vod_name || '').toUpperCase().includes(code));
            if (hit) return String(hit.vod_id);
            if (list[0]) return String(list[0].vod_id);
        } catch (e) {
            /* 反查失败返回空，避免拿错 id */
        }
        return '';
    }

    return direct ? direct[0] : '';
}

/* ------------------------------------------------------------------ */
/* 列表解析                                                            */
/* ------------------------------------------------------------------ */

function parseVods($) {
    const videos = [];
    const seen = new Set();

    $('div.video-item, .video-item').each((_, el) => {
        const item = $(el);
        const a = item.find('a.video-link').first();
        const href = a.attr('href') || item.find('a[href]').first().attr('href') || '';

        // 详情页 slug，例如 /huntc-710-joint-responsibility-.../
        const m = href.match(/javcl\.com\/([a-z0-9-]+)\/?$/i) || href.match(/^\/([a-z0-9-]+)\/?$/i);
        const slug = m ? m[1] : '';

        // WP 文章 id：父级容器 id="post-650798"
        const holder = item.closest('[id^="post-"]');
        const postId = (holder.attr('id') || '').replace('post-', '');

        if (!slug || seen.has(slug)) return;

        const img = item.find('img.video-thumb, img').first();
        const pic = cleanPic(img.attr('data-src') || img.attr('src') || '');
        const alt = (img.attr('alt') || '').trim();

        const title = item.find('.video-title').first().text().replace(/\s+/g, ' ').trim() || alt;
        const code = pickCode(title) || (item.find('.label-status').first().text().trim() || '');

        const meta = item.find('.video-meta').first().text().replace(/\s+/g, ' ').trim();
        const dateHit = meta.match(/(\d+)\s*(day|hour|minute|week|month|year)s?\s*ago/i);
        const views = meta.match(/([\d,]+)\s*view/i);

        seen.add(slug);
        videos.push({
            vod_id: slug,
            vod_name: title || `作品 ${slug}`,
            vod_pic: pic,
            vod_remarks: [code, views ? `${views[1]} 次观看` : ''].filter(Boolean).join(' · '),
            vod_year: '',
            vod_pubdate: dateHit ? '' : '',
            vod_serial: code || postId,
            vod_play_from: 'javcl',
        });
    });

    return videos;
}

function hasNextPage($, page) {
    const wanted = String(page + 1);
    return (
        $('nav .pagination a.page-link, .pagination a.page-link').filter((_, el) => {
            return $(el).text().trim() === wanted;
        }).length > 0
    );
}

function totalPages($) {
    let max = 1;
    $('nav .pagination a.page-link, .pagination a.page-link').each((_, el) => {
        const n = parseInt($(el).text().trim(), 10);
        if (Number.isFinite(n) && n > max) max = n;
    });
    return max;
}

/* ------------------------------------------------------------------ */
/* 播放地址                                                            */
/*                                                                     */
/* 播放按钮上挂的是一段 XOR 票据（base64），解出来就是 iframe 播放器   */
/* 的地址。算法在主题 load.js 里，这里按同样语义实现：                 */
/*   key = base64(videoId + base64(caesar(S, 10) ^ K)).reverse()       */
/*   url = base64(atob(ticket) ^ key)                                  */
/* 解不出来时退回详情页地址（客户端用内置浏览器打开即可播放）。        */
/* ------------------------------------------------------------------ */

const S_CONST = 'ffSSCesd564d3254D5eeDreM0NTZnZ2Q';
const K_CONST = '544dfs6353f66456f';

function caesarShift(str, shift) {
    let out = '';
    for (const ch of String(str)) {
        if (/[a-z]/i.test(ch)) {
            let code = ch.charCodeAt(0) + shift;
            if (code > 90 && code < 97) code -= 26;
            else if (code > 122) code -= 26;
            out += String.fromCharCode(code);
        } else {
            out += ch;
        }
    }
    return out;
}

function xorToB64(str, key) {
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
        bytes.push(str.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return Buffer.from(bytes).toString('base64');
}

function buildKey(videoId) {
    const inner = xorToB64(caesarShift(S_CONST, 10), K_CONST);
    return Buffer.from(String(videoId) + inner).toString('base64').split('').reverse().join('');
}

function decodeTicket(enc, videoId) {
    const raw = String(enc || '').trim();
    if (!raw) return '';

    const key = buildKey(videoId);
    if (!key) return '';

    const data = Buffer.from(raw, 'base64').toString('binary');
    let code = '';
    for (let i = 0; i < data.length; i++) {
        code += String.fromCharCode(data.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }

    try {
        const url = Buffer.from(code, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(url)) return url;
    } catch (e) {
        /* 票据格式变了，走兜底 */
    }

    return '';
}

const playCache = new Map();

/**
 * 取某部作品的播放地址
 * @returns {Promise<{url:string, kind:string, header:object}|null>}
 */
async function resolvePlay(workId, html) {
    const id = String(workId);
    const hit = playCache.get(id);
    if (hit && hit.expireAt > Date.now()) return hit;

    if (!html) {
        html = await request(/^\d+$/.test(id) ? `${site}/?p=${id}` : `${site}/${id}/`);
    }
    const $ = load(html);

    const dataId = $('#videoPlayer').attr('data-id') || '';

    // 依次尝试页面上每个 EP 的票据，取第一个解得开的
    const buttons = $('button.player-ep').toArray();
    for (const btn of buttons) {
        const ticket = $(btn).attr('value') || '';
        for (const vid of [dataId, id, id.replace(/\D/g, '')]) {
            if (!vid) continue;
            const url = decodeTicket(ticket, vid);
            if (url) {
                const out = {
                    url,
                    kind: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'iframe',
                    header: {
                        'User-Agent': UA,
                        Referer: `${site}/`,
                    },
                    expireAt: Date.now() + 30 * 60 * 1000,
                };
                playCache.set(id, out);
                return out;
            }
        }
    }

    return null;
}

/* ------------------------------------------------------------------ */
/* 分类表                                                              */
/* ------------------------------------------------------------------ */

const CLASSES = [
    { type_id: 'new', type_name: '最新上架' },
    { type_id: 'top-100-jav-movies-this-week', type_name: '本周 TOP100' },
    { type_id: 'top-jav-movies-this-month', type_name: '本月 TOP100' },
    { type_id: 'most-views', type_name: '最多观看' },
    { type_id: 'uncensored', type_name: '无码' },
    { type_id: 'censored', type_name: '有码' },
    { type_id: 'amateur', type_name: '素人' },
    { type_id: 'married-woman', type_name: '人妻' },
    { type_id: 'school-girl', type_name: '学生' },
    { type_id: 'lesbians', type_name: '女同' },
];

/* ------------------------------------------------------------------ */
/* Spider API                                                          */
/* ------------------------------------------------------------------ */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = CLASSES.slice();
    let list = [];

    try {
        const html = await request(`${site}/`);
        const $ = load(html);
        list = parseVods($);
    } catch (e) {
        list = [];
    }

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const tid = String(inReq.body.id || 'new');
    const page = parseInt(inReq.body.page, 10) || 1;

    // 首页 / 任意 slug 分类（genre / 榜单 / 无码有码素人）
    let url;
    if (!tid || tid === 'new' || tid === 'index') {
        url = page > 1 ? `${site}/page/${page}/` : `${site}/`;
    } else {
        const slug = String(tid).replace(/^\/+|\/+$/g, '');
        url = page > 1 ? `${site}/${slug}/page/${page}/` : `${site}/${slug}/`;
    }

    const html = await request(url);
    const $ = load(html);
    const list = parseVods($);
    const pages = totalPages($);

    return {
        page,
        pagecount: hasNextPage($, page) ? page + 1 : page,
        limit: list.length,
        total: pages,
        list,
    };
}

async function detail(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    const id = await normalizeWorkId(raw);
    if (!id) return { list: [] };

    // 数字 id 走 WP 的 ?p= 重定向到真实 slug
    const url = /^\d+$/.test(id) ? `${site}/?p=${id}` : `${site}/${id}/`;
    const html = await request(url);
    const $ = load(html);

    const dataId = ($('#videoPlayer').attr('data-id') || '').trim();

    // 真实 slug（数字 id 会 301 到 slug 页）
    const canonical = $('link[rel="canonical"]').attr('href') || '';
    const realSlug = (canonical.match(/javcl\.com\/([a-z0-9-]+)\/?$/i) || [])[1] || id;
    const title = $('h1').first().text().replace(/\s+/g, ' ').trim();
    const code = ($('.movie-code').first().text() || '').replace(/\s+/g, ' ').trim() || pickCode(title);

    const pic = cleanPic(
        $('meta[property="og:image"]').attr('content') ||
            $('img.movie-poster').attr('data-src') ||
            $('img.movie-poster').attr('src') ||
            ''
    );

    const summary = ($('meta[name="description"]').attr('content') || '').trim();

    // 演员 / 类别
    const actresses = [];
    const skipWords = /^(av actress|actress|av actress list|all|view all|more|home|jav|best|top|new)$/i;
    $('a[href*="/av-actress/"], a[href*="/actress/"]').each((_, el) => {
        const t = $(el).text().replace(/\s+/g, ' ').trim();
        if (!t || t.length >= 40 || skipWords.test(t)) return;
        if (!actresses.includes(t)) actresses.push(t);
    });

    const genres = [];
    $('a[href*="/genre/"]').each((_, el) => {
        const t = $(el).text().replace(/\s+/g, ' ').trim();
        if (t && t.length < 30 && !genres.includes(t)) genres.push(t);
    });

    // 播放地址：先试票据解密，解不开就用详情页兜底（客户端打开即可播）
    let playUrl = '';
    let remarks = '点击解析播放';

    try {
        const play = await resolvePlay(realSlug, html);
        if (play) {
            playUrl = play.url;
            remarks = play.kind === 'hls' ? '可播放 · HLS' : '可播放';
        }
    } catch (e) {
        /* 忽略，走兜底 */
    }

    if (!playUrl) {
        playUrl = `${site}/${realSlug}/`;
        remarks = '点击解析播放';
    }

    const contentParts = [];
    if (summary) contentParts.push(summary);
    if (genres.length) contentParts.push(`类别：${genres.join(' / ')}`);

    return {
        list: [
            {
                vod_id: id,
                vod_name: code && !title.toUpperCase().startsWith(code.toUpperCase()) ? `${code} ${title}` : title,
                vod_pic: pic,
                vod_year: '',
                vod_area: '日本',
                vod_lang: '日语',
                vod_remarks: remarks,
                vod_actor: actresses.join(','),
                vod_director: '',
                vod_serial: code,
                vod_pubdate: '',
                vod_duration: '',
                vod_content: contentParts.join('\n'),
                vod_play_from: 'javcl',
                vod_play_url: `正片$${playUrl}`,
            },
        ],
    };
}

async function play(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    if (!raw) return { parse: 0, url: '' };

    // 已经是完整地址：站内详情页直接用浏览器打开，外链直传
    if (/^https?:\/\//i.test(raw)) {
        return {
            parse: /javcl\.com/i.test(raw) ? 1 : 0,
            url: raw,
            header: /javcl\.com/i.test(raw)
                ? { 'User-Agent': UA, Referer: `${site}/` }
                : { 'User-Agent': UA },
        };
    }

    const id = await normalizeWorkId(raw);
    if (!id) return { parse: 0, url: '' };

    try {
        const play = await resolvePlay(id);
        if (play) return { parse: 0, url: play.url, header: play.header };
    } catch (e) {
        /* 落到兜底 */
    }

    // 兜底：详情页交给客户端内置浏览器
    return {
        parse: 1,
        url: `${site}/${id}/`,
        header: { 'User-Agent': UA, Referer: `${site}/` },
    };
}

async function search(inReq, _outResp) {
    const wd = String(inReq.body.wd || '').trim();
    const page = parseInt(inReq.body.page, 10) || 1;
    if (!wd) return { list: [] };

    const kw = encodeURIComponent(wd.replace(/\//g, ' '));
    const url = page > 1 ? `${site}/search/${kw}/page/${page}/` : `${site}/search/${kw}/`;
    const html = await request(url);
    const $ = load(html);
    const list = parseVods($);

    return {
        page,
        pagecount: hasNextPage($, page) ? page + 1 : page,
        limit: list.length,
        total: totalPages($),
        list,
    };
}

export default {
    meta: {
        key: 'javcl',
        name: '🌸JavCl',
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
