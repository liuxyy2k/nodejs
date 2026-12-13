import axios from 'axios';
import { load } from 'cheerio';

/* =========================================================
 *  missav123.com  ——  MissAV 采集插件（fastify 版）
 *
 *  列表:  /en            /en/genres/{Genre}?page=N
 *         /en/actresses/{name}   /en/makers/{maker}
 *  详情:  /en/{dvd_id}
 *  搜索:  /en/search/{keyword}?page=N
 *
 *  播放源由 Dean Edwards packer 混淆生成，解出后形如
 *    https://c.surrit.com/{uuid}/playlist.m3u8   （多码率）
 *    https://c.surrit.com/{uuid}/{level}p/video.m3u8
 *  分片是 video<n>.jpeg（TS 伪装），m3u8 内含 EXT-X-TOKEN。
 *
 *  站点与 CDN 均启用 Cloudflare，需注入 cf_clearance：
 *    MISS_COOKIE        missav123.com 的 cookie
 *    MISS_CDN_COOKIE    c.surrit.com 的 cookie
 * ========================================================= */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const site = String(process.env.MISS_SITE || 'https://missav123.com').replace(/\/+$/, '');
const PROXY_PREFIX = '/mv';
const COOKIE_SITE = String(process.env.MISS_COOKIE || '');
const COOKIE_CDN = String(process.env.MISS_CDN_COOKIE || '');
const DEBUG = String(process.env.MISS_DEBUG || '') === '1';

const log = (...a) => { if (DEBUG) console.log('[missav]', ...a); };

/* ========================= HTTP ========================= */
function baseHeaders(extra = {}) {
    return {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'none',
        'upgrade-insecure-requests': '1',
        ...extra,
    };
}

async function request(url, opt = {}) {
    const headers = baseHeaders(opt.headers || {});
    const cookie = opt.cdn ? COOKIE_CDN : COOKIE_SITE;
    if (cookie) headers.Cookie = cookie;

    const resp = await axios.get(url, {
        headers,
        timeout: opt.timeout || 25000,
        maxRedirects: 5,
        responseType: 'text',
        validateStatus: () => true,
    });

    log(resp.status, url, String(resp.data || '').length + 'B');

    if (resp.status === 403) {
        const body = String(resp.data || '');
        if (/Just a moment|Attention Required|cf-challenge/i.test(body)) {
            throw new Error('cloudflare-challenge: 请在 MISS_COOKIE 中提供 cf_clearance');
        }
    }
    return resp.data || '';
}

/* ========================= packer 解码 ========================= */
/* Dean Edwards packer：仅做字符串替换，不执行任何 eval */
function unpack(src) {
    const m = /eval\(function\(p,a,c,k,e,d\)[\s\S]*?\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/.exec(String(src || ''));
    if (!m) return '';

    const unesc = (s) => s.replace(/\\(['"\\])/g, '$1');
    let p = unesc(m[1]);
    const a = parseInt(m[2], 10);
    const c = parseInt(m[3], 10);
    const k = unesc(m[4]).split('|');
    if (!a || !c) return '';

    const enc = (n) => (n < a ? '' : enc(Math.floor(n / a))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
    for (let i = c - 1; i >= 0; i--) {
        if (k[i]) p = p.replace(new RegExp('\\b' + enc(i) + '\\b', 'g'), k[i]);
    }
    return p;
}

function extractStreams(html) {
    const out = new Set();
    const plain = unpack(html);

    for (const m of plain.match(/['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/g) || []) {
        out.add(m.slice(1, -1).replace(/\\\//g, '/'));
    }
    /* 兜底：页面里已明文出现的 m3u8（真实站一般走 packer，这里以防模板变更） */
    const flat = String(html || '').replace(/\\\//g, '/').replace(/\\"/g, '"');
    for (const m of flat.match(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi) || []) {
        out.add(m);
    }
    return [...out];
}

/* 多码率列表优先，其次按清晰度 */
function pickBest(streams) {
    if (!streams || !streams.length) return '';
    const clean = streams.filter((s) => typeof s === 'string' && s);
    if (!clean.length) return '';

    /* CDN 域优先，避免广告 m3u8 抢先 */
    const cdn = clean.filter((s) => /surrit\.com/i.test(s));
    const pool = cdn.length ? cdn : clean;

    const playlist = pool.find((s) => /\/playlist\.m3u8$/i.test(s));
    if (playlist) return playlist;

    for (const q of ['2160p', '1080p', '720p', '480p', '360p']) {
        const hit = pool.find((s) => new RegExp('/' + q + '/').test(s));
        if (hit) return hit;
    }
    return pool[0];
}

/* ========================= 工具 ========================= */
function absUrl(u, base) {
    if (!u) return '';
    u = String(u).trim().replace(/^["']|["']$/g, '');
    if (!u || u === '#' || /^(javascript|data|about):/i.test(u)) return '';
    try {
        if (u.startsWith('//')) return new URL('https:' + u).toString();
        return new URL(u, base || site + '/').toString();
    } catch { return ''; }
}

function b64e(str) {
    return Buffer.from(String(str || ''), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64d(str) {
    let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; }
}

function proxyBase(inReq) {
    const forced = String(process.env.MISS_PUBLIC_BASE || '').replace(/\/+$/, '');
    if (forced) return forced;
    const h = (inReq && inReq.headers) || {};
    const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
    if (!host) return '';
    const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    return `${proto}://${host}`;
}

function proxyUrl(inReq, ext, upUrl, pageUrl) {
    const base = proxyBase(inReq) || '';
    const qs = new URLSearchParams({ u: b64e(upUrl), p: b64e(pageUrl || '') }).toString();
    return `${base}${PROXY_PREFIX}/${ext}?${qs}`;
}

/* ========================= 列表解析 ========================= */
function parseInt0(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 0;
}

function parseCards($, base) {
    const out = [];
    const seen = new Set();

    $('div.thumbnail.group').each((_, el) => {
        const $el = $(el);

        const $link = $el.find('a[href*="/en/"]').first();
        const href = $link.attr('href') || $el.find('a[href]').first().attr('href') || '';
        const m = href.match(/\/en\/([A-Za-z0-9_-]+)/);
        if (!m) return;
        const id = m[1];
        if (seen.has(id)) return;

        const img = $el.find('img').first();
        const title = (
            $el.find('a.text-secondary').first().text() ||
            $link.attr('title') ||
            $link.attr('alt') ||
            img.attr('alt') ||
            ''
        ).trim().replace(/\s+/g, ' ');

        const dur = ($el.find('span.absolute').first().text() || '').trim();
        const pic = img.attr('data-src') || img.attr('src') || '';

        seen.add(id);
        out.push({
            vod_id: id,
            vod_name: title || id,
            vod_pic: absUrl(pic, base),
            vod_remarks: dur,
            vod_play_from: '',
            vod_play_url: '',
        });
    });

    return out;
}

/* ========================= 接口 ========================= */
async function init(_inReq, _outResp) {
    return {};
}

async function home(inReq, _outResp) {
    const html = await request(`${site}/en`);
    const $ = load(html);
    const list = parseCards($, `${site}/en`);

    const classes = [
        { type_id: 'new', type_name: '最新' },
        { type_id: 'genres/Lesbian', type_name: 'Lesbian' },
        { type_id: 'genres/Creampie', type_name: '中出' },
        { type_id: 'genres/Big Tits', type_name: '大胸' },
        { type_id: 'genres/Beautiful Girl', type_name: '美少女' },
        { type_id: 'actresses', type_name: '女优' },
        { type_id: 'makers', type_name: '片商' },
    ];

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    const tid = String(body.id || body.tid || body.type_id || 'new').replace(/^\/+/, '');
    const page = parseInt0(body.page) || 1;

    let path;
    if (tid === 'new' || tid === 'latest') path = '/en';
    else if (/^(genres|actresses|makers|series|tags)\//.test(tid)) path = '/en/' + tid;
    else path = '/en/genres/' + tid;

    const url = `${site}${path}${path.includes('?') ? '&' : '?'}page=${page}`;
    const html = await request(url);
    const $ = load(html);
    const list = parseCards($, url);

    return { page, pagecount: page + (list.length ? 1 : 0), list };
}

async function detail(inReq, _outResp) {
    const raw = String(inReq?.body?.id || '').trim();
    if (!raw) return { list: [] };

    let id = raw;
    if (/^https?:\/\//i.test(raw)) {
        const m = raw.match(/\/en\/([A-Za-z0-9_-]+)/);
        id = m ? m[1] : raw;
    }
    id = id.replace(/^\/+|\/+$/g, '').replace(/^en\//, '').split('/').pop();
    if (!id) return { list: [] };

    const url = `${site}/en/${encodeURIComponent(id)}`;
    const html = await request(url, { headers: { 'Referer': `${site}/en` } });
    const $ = load(html);

    const name = (
        $('h1').first().text() ||
        $('meta[property="og:title"]').attr('content') ||
        $('title').text() ||
        id
    ).trim().replace(/\s*-\s*MissAV.*$/i, '');

    const pic = absUrl(
        $('meta[property="og:image"]').attr('content') ||
        $('meta[name="twitter:image"]').attr('content') ||
        ''
    );

    const date = $('meta[property="og:video:release_date"]').attr('content') || '';
    const durationSec = parseInt0($('meta[property="og:video:duration"]').attr('content'));
    const actor = $('meta[property="og:video:actor"]').attr('content') || '';

    const genres = [];
    $('a[href*="/en/genres/"]').each((_, el) => {
        const t = $(el).text().trim();
        if (t && !genres.includes(t)) genres.push(t);
    });

    const streams = extractStreams(html);
    const best = pickBest(streams);

    let playUrl = '';
    if (best) {
        const base = proxyBase(inReq);
        playUrl = base ? proxyUrl(inReq, 'm3u8', best, url) : best;
    }

    log('detail', id, 'streams=' + streams.length, 'best=' + (best || 'none'));

    return {
        list: [{
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: date.slice(0, 4),
            vod_area: '日本',
            vod_lang: '日语',
            vod_remarks: durationSec ? `${Math.round(durationSec / 60)}min` : '',
            vod_actor: actor,
            vod_director: '',
            vod_content: genres.length ? `标签: ${genres.slice(0, 20).join(', ')}` : '',
            vod_play_from: best ? 'MissAV' : '',
            vod_play_url: playUrl ? `正片$${playUrl}` : '',
        }],
    };
}

async function play(inReq, _outResp) {
    const header = { 'User-Agent': UA, 'Referer': `${site}/` };
    let target = String(inReq?.body?.id || '').trim();
    if (!target) return { parse: 0, url: '', header };

    if (target.includes('$')) target = target.split('$').pop().trim();
    if (target.includes('#')) target = target.split('#').pop().trim();
    if (!target) return { parse: 0, url: '', header };

    /* 已经是本插件代理地址 */
    if (target.includes(`${PROXY_PREFIX}/`)) return { parse: 0, url: target, header };

    /* 直接是 m3u8：包一层代理（CDN 有 Cloudflare，必须带 cookie 走代理） */
    if (/\.m3u8(\?|$)/i.test(target)) {
        return { parse: 0, url: proxyUrl(inReq, 'm3u8', target, `${site}/en`), header };
    }

    /* 传 dvd_id 或详情页 URL：现场解析 */
    let id = target;
    if (/^https?:\/\//i.test(target) || target.startsWith('/')) {
        const m = target.match(/\/en\/([A-Za-z0-9_-]+)/);
        id = m ? m[1] : '';
    }
    if (id) {
        try {
            const html = await request(`${site}/en/${encodeURIComponent(id)}`, { headers: { 'Referer': `${site}/en` } });
            const best = pickBest(extractStreams(html));
            if (best) {
                return { parse: 0, url: proxyUrl(inReq, 'm3u8', best, `${site}/en/${id}`), header };
            }
        } catch (e) {
            log('play resolve fail', e.message);
        }
    }

    return { parse: 1, url: /^https?:\/\//i.test(target) ? target : `${site}/en/${encodeURIComponent(id || '')}`, header };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.key || body.keyword || '').trim();
    const page = parseInt0(body.page) || 1;
    if (!wd) return { page: 1, pagecount: 1, list: [] };

    const url = `${site}/en/search/${encodeURIComponent(wd)}?page=${page}`;
    const html = await request(url, { headers: { 'Referer': `${site}/en` } });
    const $ = load(html);
    const list = parseCards($, url);

    return { page, pagecount: page + (list.length ? 1 : 0), list };
}

/* ========================= 代理实现 ========================= */
function rewriteM3u8(text, m3u8Url, pageUrl, host) {
    const wrap = (u) => {
        let abs;
        try { abs = new URL(u, m3u8Url).toString(); } catch { return u; }
        const ext = (/\.([a-z0-9]{2,5})$/.exec(abs.split('?')[0]) || [])[1] || 'bin';
        return `${host}${PROXY_PREFIX}/${ext.toLowerCase()}?u=${b64e(abs)}&p=${b64e(pageUrl || m3u8Url)}`;
    };

    return String(text).split('\n').map((line) => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
        return wrap(t);
    }).join('\n');
}

async function proxyStream(req, reply) {
    const upUrl = b64d(req.query?.u);
    const pageUrl = b64d(req.query?.p) || `${site}/en`;
    if (!upUrl) return reply.code(400).send('');

    const headers = {
        'User-Agent': UA,
        'Accept': '*/*',
        'Referer': pageUrl,
        ...(req.headers?.range ? { Range: req.headers.range } : {}),
    };
    if (COOKIE_CDN) headers.Cookie = COOKIE_CDN;

    let r;
    try {
        r = await axios.get(upUrl, {
            headers,
            timeout: 30000,
            responseType: 'arraybuffer',
            maxRedirects: 5,
            validateStatus: () => true,
        });
    } catch {
        return reply.code(502).send('');
    }

    const ct = String(r.headers['content-type'] || '');
    const isM3u8 = /mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(upUrl);

    reply.code(r.status || 502);
    reply.header('access-control-allow-origin', '*');
    reply.header('cache-control', 'no-store');

    if (isM3u8) {
        const text = Buffer.from(r.data || []).toString('utf8');
        const host = `${req.headers?.['x-forwarded-proto'] || 'http'}://${req.headers?.['x-forwarded-host'] || req.headers?.host || ''}`;
        reply.header('content-type', 'application/vnd.apple.mpegurl');
        return reply.send(rewriteM3u8(text, upUrl, pageUrl, host));
    }

    if (ct) reply.header('content-type', ct);
    if (r.headers['content-range']) reply.header('content-range', r.headers['content-range']);
    if (r.headers['accept-ranges']) reply.header('accept-ranges', r.headers['accept-ranges']);

    return reply.send(Buffer.from(r.data || []));
}

/* ========================= 导出 ========================= */
export default {
    meta: {
        key: 'missav123',
        name: '🔞MissAV123',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);

        /* 通配扩展名：m3u8 / jpeg / ts / key 等 */
        fastify.get(`${PROXY_PREFIX}/:ext`, proxyStream);
    },
};