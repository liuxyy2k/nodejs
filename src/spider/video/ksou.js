import crypto from 'crypto';
import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://ksou-2026121.ms9889.xyz';

const BASE_HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: `${site}/`,
};

const HLS_PATH = '/ksou/hls.m3u8';
const KEY_PATH = '/ksou/key';

const nativeFetch = typeof fetch === 'function' ? fetch : null;

/* ---------- 取页 ---------- */
async function httpGet(url, timeoutMs = 20000) {
    if (nativeFetch) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        try {
            const res = await nativeFetch(url, { headers: BASE_HEADERS, redirect: 'follow', signal: ac.signal });
            return await res.text();
        } finally {
            clearTimeout(timer);
        }
    }
    const { data } = await axios.get(url, { headers: BASE_HEADERS, timeout: timeoutMs, transformResponse: [(d) => d] });
    return String(data || '');
}

/** 站点把整页 HTML 塞进 document.write + base64（响应头 x-xsg-obfuscation: xsg-base64-v2） */
function decodePage(raw) {
    if (!raw || !raw.includes('xsg-base64-v2')) return raw;
    const m = raw.match(/"([A-Za-z0-9+/=]{200,})"/);
    if (!m) return raw;
    try {
        return Buffer.from(m[1], 'base64').toString('utf8');
    } catch {
        return raw;
    }
}

function buildUrl(path, params) {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
        if (v === undefined || v === null || v === '') continue;
        usp.set(k, String(v));
    }
    const qs = usp.toString();
    return `${site}${path}${qs ? `?${qs}` : ''}`;
}

async function getHtml(path, params) {
    return decodePage(await httpGet(buildUrl(path, params)));
}

/* ---------- 列表解析 ---------- */
const CARD_SELECTOR = 'article a[href^="/library/"], article a[href^="/short-videos/"]';

function parseCards(html) {
    const $ = load(html);
    const list = [];
    const seen = new Set();
    $(CARD_SELECTOR).each((_, el) => {
        const href = $(el).attr('href') || '';
        const lib = href.match(/^\/library\/([a-f0-9]+)/);
        const short = href.match(/^\/short-videos\/(\d+)/);
        if (!lib && !short) return;
        const id = lib ? `lib_${lib[1]}` : `short_${short[1]}`;
        if (seen.has(id)) return;
        const name = ($(el).attr('aria-label') || $(el).find('img').attr('alt') || '').trim();
        if (!name) return;
        seen.add(id);
        list.push({
            vod_id: id,
            vod_name: name,
            vod_pic: $(el).find('img').attr('src') || '',
            vod_remarks: lib ? '' : '短视频',
        });
    });
    return list;
}

function maxPage(html) {
    // 优先读分页文案「共 N 页」，其次退回 page= 链接（&amp; 先还原成 &）
    const hit = html.match(/共\s*([\d,]+)\s*页/);
    if (hit) {
        const n = parseInt(hit[1].replace(/,/g, ''), 10);
        if (Number.isFinite(n) && n > 0) return n;
    }
    let max = 0;
    for (const m of html.replace(/&amp;/g, '&').matchAll(/[?&]page=(\d+)/g)) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
    }
    return max;
}

/* ---------- 播放 ---------- */
async function playback(kind, key) {
    const seg = kind === 'short' ? 'media' : 'video';
    const raw = await httpGet(`${site}/__ksou/playback/${seg}/${encodeURIComponent(key)}`);
    try {
        const j = JSON.parse(raw);
        return j?.data?.url || '';
    } catch {
        return '';
    }
}

function splitId(id) {
    const s = String(id || '').trim();
    const m = s.match(/^(lib|short)_(.+)$/);
    if (m) return { kind: m[1], key: m[2] };
    if (/^\d+$/.test(s)) return { kind: 'short', key: s };
    return { kind: 'lib', key: s };
}

/* ---------- HLS 改写：把内嵌 data: 密钥搬成本地地址 ---------- */
const b64e = (s) => Buffer.from(String(s), 'utf8').toString('base64url');
const b64d = (s) => Buffer.from(String(s), 'base64url').toString('utf8');

function proxyBase(req) {
    const prefix = String(req?.server?.prefix || '/spider/ksou28g/3').replace(/\/+$/, '');
    let host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
    const addr = (() => {
        try {
            const inst = req?.server?.server || req?.server;
            const a = inst?.address?.();
            return a && typeof a === 'object' ? a : null;
        } catch {
            return null;
        }
    })();
    const port = req?.socket?.localPort || addr?.port || 0;
    if (!host) host = port ? `127.0.0.1:${port}` : '127.0.0.1:9978';
    if (port && port !== 80 && port !== 443 && !host.includes(':')) host = `${host}:${port}`;
    const proto = String(req?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
    return `${proto}://${host}${prefix}`;
}

const keyStore = new Map();

function storeKey(buf) {
    const token = crypto.createHash('sha1').update(buf).digest('hex');
    if (keyStore.size > 500) keyStore.clear();
    keyStore.set(token, buf);
    return token;
}

/** 子播放列表也走本地，保证里面的 data: 密钥同样能被换掉 */
function shouldProxy(u) {
    if (u.includes(HLS_PATH) || u.includes(`${KEY_PATH}/`)) return false;
    if (/\.m3u8(\?|$)/i.test(u)) return true;
    if (/\/m3u8\//i.test(u) && !/\.ts(\?|$)/i.test(u)) return true;
    return false;
}

function absOf(raw, playlistUrl) {
    try {
        return new URL(String(raw || '').trim(), playlistUrl).href;
    } catch {
        return String(raw || '').trim();
    }
}

function playlistProxy(abs, base) {
    return `${base}${HLS_PATH}?u=${b64e(abs)}`;
}

/**
 * data: 密钥换成 /ksou/key；子列表（含相对路径）继续走 /ksou/hls.m3u8。
 * 分片保持 CDN 绝对地址，播放器直接拉。
 */
function rewriteHls(text, playlistUrl, base) {
    return String(text || '').split('\n').map((line) => {
        let out = line.replace(
            /URI="data:([^";]*);base64,([A-Za-z0-9+/=]+)"/g,
            (_m, _mime, b64) => `URI="${base}${KEY_PATH}/${storeKey(Buffer.from(b64, 'base64'))}"`,
        );
        out = out.replace(/URI="([^"]+)"/g, (whole, uri) => {
            if (!uri || uri.startsWith('data:') || uri.startsWith(base)) return whole;
            const abs = absOf(uri, playlistUrl);
            if (!/^https?:\/\//i.test(abs)) return whole;
            return `URI="${shouldProxy(abs) ? playlistProxy(abs, base) : abs}"`;
        });
        if (out.includes('http')) {
            out = out.replace(/https?:\/\/[^\s"',]+/g, (u) => (shouldProxy(u) ? playlistProxy(u, base) : u));
        }
        const trimmed = out.trim();
        if (!trimmed || trimmed.startsWith('#')) return out;
        const abs = absOf(trimmed, playlistUrl);
        if (!/^https?:\/\//i.test(abs)) return out;
        return shouldProxy(abs) ? playlistProxy(abs, base) : abs;
    }).join('\n');
}

async function hlsProxy(req, reply) {
    const raw = req.query?.u;
    if (!raw) return reply.code(400).send('missing u');

    let target;
    try {
        target = b64d(raw);
    } catch {
        return reply.code(400).send('bad u');
    }
    if (!/^https?:\/\//i.test(target)) return reply.code(400).send('bad target');

    let text;
    try {
        text = await httpGet(target, 20000);
    } catch (e) {
        return reply.code(502).send(`upstream error: ${e.message}`);
    }

    const body = rewriteHls(text, target, proxyBase(req));
    return reply
        .code(200)
        .header('Content-Type', 'application/vnd.apple.mpegurl')
        .header('Content-Length', Buffer.byteLength(body))
        .send(body);
}

async function keyProxy(req, reply) {
    const buf = keyStore.get(String(req.params?.t || ''));
    if (!buf) return reply.code(404).send('no key');
    return reply
        .code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', buf.length)
        .send(buf);
}

function wrapHls(base, m3u8) {
    return `${base}${HLS_PATH}?u=${b64e(m3u8)}`;
}

/* ---------- 接口 ---------- */
async function init(_inReq, _outResp) {
    return {};
}

const CLASSES = [
    { type_id: 'vids', type_name: '最新' },
    { type_id: 'short', type_name: '短视频' },
    { type_id: 'c:中文字幕', type_name: '中文字幕' },
    { type_id: 'c:无码', type_name: '无码' },
    { type_id: 'c:人妻', type_name: '人妻' },
    { type_id: 'c:巨乳', type_name: '巨乳' },
    { type_id: 'c:制服', type_name: '制服' },
    { type_id: 'c:素人', type_name: '素人' },
];

async function home(_inReq, _outResp) {
    let list = [];
    try {
        list = parseCards(await getHtml('/videos', { scope: 'all' }));
    } catch {
        list = [];
    }
    return { class: CLASSES, list, filters: {} };
}

const pageCountCache = new Map(); // tid -> 总页数

async function category(inReq, _outResp) {
    const tid = String(inReq?.body?.id || 'vids').trim() || 'vids';
    const page = parseInt(inReq?.body?.page, 10) || 1;

    let path = '/videos';
    const params = { page };
    if (tid === 'short') {
        path = '/short-videos';
    } else if (tid.startsWith('c:')) {
        params.scope = 'all';
        params.category = tid.slice(2);
    } else {
        params.scope = 'all';
    }

    let html = '';
    try {
        html = await getHtml(path, params);
    } catch {
        return { page, pagecount: page + 1, limit: 30, list: [] };
    }

    const list = parseCards(html);
    const seen = maxPage(html);

    if (page === 1) pageCountCache.set(tid, seen || page + (list.length ? 1 : 0));
    const known = Math.max(seen, pageCountCache.get(tid) || 0);
    let pagecount = known > page ? known : page;
    if (pagecount <= page && list.length >= 15) pagecount = page + 1;
    pageCountCache.set(tid, Math.max(known, pagecount));

    return { page, pagecount: Math.max(1, pagecount), limit: 30, list };
}

async function detail(inReq, _outResp) {
    const rawId = String(inReq?.body?.id || '').trim();
    if (!rawId) return { list: [] };

    const { kind, key } = splitId(rawId);
    const path = kind === 'short' ? `/short-videos/${encodeURIComponent(key)}` : `/library/${encodeURIComponent(key)}`;

    let html = '';
    try {
        html = await getHtml(path);
    } catch {
        return { list: [] };
    }

    const $ = load(html);
    if (!$('video[data-ksou-player]').length) return { list: [] };

    const name = ($('h1').first().attr('title') || $('h1').first().text() || '').trim() || rawId;
    const pic = $('video[data-ksou-player]').attr('poster')
        || $('meta[property="og:image"]').attr('content')
        || '';
    const duration = (html.match(/\b\d{2}:\d{2}:\d{2}\b/) || [''])[0];
    const date = (html.match(/\b(20\d{2}-\d{2}-\d{2})\b/) || [])[1] || '';
    const code = (name.match(/\b([A-Z]{2,6}-\d{2,5})\b/) || [])[1] || '';
    const content = $('meta[name="description"]').attr('content') || '';
    const actors = $('a[href^="/creators/"]')
        .map((_, el) => $(el).text().trim())
        .get()
        .filter(Boolean)
        .slice(0, 8)
        .join(',');

    let playUrl = '';
    try {
        const m3u8 = await playback(kind, key);
        if (m3u8) playUrl = wrapHls(proxyBase(inReq), m3u8);
    } catch {
        playUrl = '';
    }
    if (!playUrl) playUrl = `${site}/__ksou/playback/${kind === 'short' ? 'media' : 'video'}/${encodeURIComponent(key)}`;

    return {
        list: [{
            vod_id: rawId,
            vod_name: name,
            vod_pic: pic,
            vod_year: date.slice(0, 4),
            vod_area: '日本',
            vod_lang: '日语',
            vod_remarks: [duration, code].filter(Boolean).join(' '),
            vod_actor: actors,
            vod_content: [content, code && `番号: ${code}`, duration && `时长: ${duration}`].filter(Boolean).join('\n'),
            vod_play_from: '28G',
            vod_play_url: `正片$${playUrl}`,
        }],
    };
}

async function play(inReq, _outResp) {
    const header = { 'User-Agent': UA, Referer: `${site}/` };
    const base = proxyBase(inReq);
    const id = String(inReq?.body?.id || '').trim();

    if (id.includes(HLS_PATH)) return { parse: 0, url: id, header };
    if (/\.m3u8(\?|$)/i.test(id)) return { parse: 0, url: wrapHls(base, id), header };

    if (id.includes('/__ksou/playback/')) {
        try {
            const raw = await httpGet(id.startsWith('http') ? id : `${site}${id}`);
            const j = JSON.parse(raw);
            if (j?.data?.url) return { parse: 0, url: wrapHls(base, j.data.url), header };
        } catch {
            /* 落到 id 解析 */
        }
    }

    const { kind, key } = splitId(id);
    try {
        const m3u8 = await playback(kind, key);
        if (m3u8) return { parse: 0, url: wrapHls(base, m3u8), header };
    } catch {
        /* 回退 */
    }
    return { parse: 1, url: `${site}/library/${encodeURIComponent(key)}`, header };
}

async function search(inReq, _outResp) {
    const wd = String(inReq?.body?.wd || '').trim();
    const page = parseInt(inReq?.body?.page, 10) || 1;
    if (!wd) return { page: 1, pagecount: 1, list: [] };

    let html = '';
    try {
        html = await getHtml('/search', { q: wd, page });
    } catch {
        return { page, pagecount: 1, list: [] };
    }

    const list = parseCards(html);
    const seen = maxPage(html);
    let pagecount = seen > page ? seen : page;
    if (pagecount <= page && list.length >= 15) pagecount = page + 1;

    return { page, pagecount: Math.max(1, pagecount), list };
}

export default {
    meta: {
        key: 'ksou28g',
        name: '🔞快搜',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);

        fastify.get(HLS_PATH, hlsProxy);
        fastify.get(`${KEY_PATH}/:t`, keyProxy);
    },
};