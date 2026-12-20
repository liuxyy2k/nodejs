import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://xeden.net';

const PAGE_SIZE = 24;

/**
 * 插件挂在 /spider/xeden/3 下，路由是 /xeden/s.<ext>。
 * 播放地址必须带上这个前缀，形如 http://<host>/spider/xeden/3/xeden/s.m3u8?u=...&p=...
 */
const PROXY_PREFIX = '/xeden/s';
const PLAYER_HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: `${site}/`,
    'Sec-Fetch-Dest': 'iframe',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'cross-site',
};

/* ---------- 工具 ---------- */
function b64e(str) {
    return Buffer.from(String(str || ''), 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function b64d(str) {
    let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    try { return Buffer.from(s, 'base64').toString('utf8'); } catch { return ''; }
}

/* 兼容已经生成过的旧链接 */
function decodeAny(str) {
    const raw = String(str || '');
    if (!raw) return '';
    if (/[-_]/.test(raw)) return b64d(raw);
    return b64d(raw.replace(/\+/g, '-').replace(/\//g, '_'));
}

function proxyBase(req) {
    const prefix = String(req?.server?.prefix || '/spider/xeden/3').replace(/\/+$/, '');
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
    const port = req?.socket?.localPort ?? addr?.port ?? 0;
    if (!host) host = port ? `127.0.0.1:${port}` : '127.0.0.1:9978';
    // 反向代理可能不带端口，补上真正监听的端口（80/443 保持原样）
    if (port && port !== 80 && port !== 443 && !host.includes(':')) host = `${host}:${port}`;
    const proto = String(req?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
    return `${proto}://${host}${prefix}`;
}

function absUrl(p) {
    if (!p || typeof p !== 'string') return '';
    if (/^https?:\/\//i.test(p)) return p;
    return `${site}${p.startsWith('/') ? '' : '/'}${p}`;
}

/** 站点把播放地址混淆成 x1: base64，逐字节 XOR 0x5A */
function deobfuscate(val) {
    if (!val || typeof val !== 'string') return '';
    if (!val.startsWith('x1:')) return val;
    let raw;
    try {
        raw = Buffer.from(val.slice(3), 'base64').toString('latin1');
    } catch {
        return '';
    }
    let out = '';
    for (let i = 0; i < raw.length; i += 1) out += String.fromCharCode(raw.charCodeAt(i) ^ 0x5a);
    return out;
}

/* ---------- xeden 接口 ---------- */
const tokenState = { value: '', expire: 0, pending: null };

const BASE_HEADERS = {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: `${site}/`,
    Origin: site,
};

async function getToken(force = false) {
    if (!force && tokenState.value && Date.now() < tokenState.expire) return tokenState.value;
    if (!tokenState.pending) {
        tokenState.pending = axios
            .get(`${site}/api/_token`, { timeout: 15000, headers: BASE_HEADERS })
            .then(({ data }) => {
                const ttl = Number(data?.ttl) || 1800000;
                tokenState.value = data?.token || '';
                tokenState.expire = Date.now() + Math.max(ttl - 120000, 60000);
                return tokenState.value;
            })
            .catch(() => '')
            .finally(() => { tokenState.pending = null; });
    }
    return tokenState.pending;
}

function buildQuery(params) {
    if (!params) return '';
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '') continue;
        usp.set(k, String(v));
    }
    const qs = usp.toString();
    return qs ? `?${qs}` : '';
}

async function apiGet(path, params) {
    const url = `${site}${path}${buildQuery(params)}`;
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const tk = await getToken(attempt > 0);
        try {
            const { data } = await axios.get(url, {
                timeout: 20000,
                headers: { ...BASE_HEADERS, ...(tk ? { 'X-Eden-Token': tk } : {}) },
            });
            return data;
        } catch (err) {
            lastError = err;
            if (err?.response?.status === 401 && attempt === 0) {
                tokenState.expire = 0;
                continue;
            }
            throw err;
        }
    }
    throw lastError;
}

/* ---------- 播放页解析（站点自己的页面 / 托管方播放器） ---------- */

/** 从播放页 HTML 里取出 window.PLAYER_CONFIG（json） */
function extractPlayerConfig(html) {
    const at = html.indexOf('window.PLAYER_CONFIG');
    if (at < 0) return null;
    const start = html.indexOf('{', at);
    if (start < 0) return null;
    let depth = 0;
    for (let i = start; i < html.length; i += 1) {
        const c = html[i];
        if (c === '{') depth += 1;
        else if (c === '}') {
            depth -= 1;
            if (depth === 0) {
                try {
                    return JSON.parse(html.slice(start, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

async function readPlayerConfig(pageUrl) {
    const { buf } = await upstreamGet(pageUrl, PLAYER_HEADERS, 20000);
    return extractPlayerConfig(buf.toString('utf8'));
}

/** 站点自己的播放页：播放器只在这个页面语境里才会出流 */
function watchUrl(slug) {
    return `${site}/video/${encodeURIComponent(slug)}`;
}

/** 从各种入参里抠出 slug（详情页 / 嵌入页 / play/index/xxx / 纯 slug） */
function slugFromAny(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    let pathname = '';
    let querySlug = '';
    try {
        const u = new URL(raw, site);
        pathname = u.pathname || '';
        querySlug = u.searchParams.get('slug') || u.searchParams.get('id') || '';
    } catch {
        pathname = raw;
    }
    const m = pathname.match(/\/(?:video|embed)\/([^/?#]+)/i)
        || pathname.match(/\/play\/(?:index\/)?([^/?#]+)/i);
    if (m && m[1]) {
        try { return decodeURIComponent(m[1]); } catch { return m[1]; }
    }
    if (querySlug) return querySlug;
    if (/^[A-Za-z0-9._-]+$/.test(raw)) return raw;
    return '';
}

/** slug -> 站点给的嵌入地址（混淆串解开） */
async function embedUrlOf(slug) {
    try {
        const st = await apiGet(`/api/videos/${encodeURIComponent(slug)}/stream`);
        const url = deobfuscate(st?.embedUrl) || deobfuscate(st?.streamUrl)
            || deobfuscate(st?.video?.embedUrl) || deobfuscate(st?.data?.embedUrl);
        if (url) return url;
    } catch {
        /* 走默认嵌入页 */
    }
    return `${site}/embed/${encodeURIComponent(slug)}`;
}

/**
 * 播放页 -> 真正的 m3u8。
 * 现在站点把播放器托管出去了：页面里只挂了一层带签名的 iframe（id="u18f"），
 * 配置（window.PLAYER_CONFIG）搬到那层里面，所以这里要顺着 iframe 再读一次。
 */
async function resolveHls(embedUrl, slug) {
    const pageUrl = /^https?:\/\//i.test(embedUrl || '')
        ? embedUrl
        : `${site}/embed/${encodeURIComponent(slug || '')}`;
    try {
        const { buf } = await upstreamGet(pageUrl, PLAYER_HEADERS, 20000);
        const html = buf.toString('utf8');

        const direct = extractPlayerConfig(html);
        if (direct && direct.m3u8) return { pageUrl, m3u8: direct.m3u8 };

        const m = html.match(/<iframe[^>]*id=["']u18f["'][^>]*src=["']([^"']+)["']/i)
            || html.match(/<iframe[^>]*src=["']([^"']+)["'][^>]*id=["']u18f["']/i);
        if (m && m[1]) {
            const innerUrl = new URL(m[1].replace(/&amp;/g, '&').trim(), pageUrl).href;
            const cfg = await readPlayerConfig(innerUrl);
            if (cfg && cfg.m3u8) return { pageUrl: innerUrl, m3u8: cfg.m3u8 };
        }
    } catch {
        /* 交给上层回退到站点播放页 */
    }
    return { pageUrl, m3u8: '' };
}

const hlsCache = new Map(); // pageUrl -> { m3u8, at }

const HLS_TTL_MS = 10 * 60 * 1000;

async function hlsAlive(url, referer) {
    if (!url) return false;
    try {
        const r = await fetch(url, {
            headers: {
                'User-Agent': UA,
                Referer: referer || `${site}/`,
                Accept: '*/*',
                Range: 'bytes=0-2048',
            },
            signal: AbortSignal.timeout(8000),
        });
        const head = (await r.text()).slice(0, 2048);
        return r.ok && /#EXTM3U/i.test(head);
    } catch { return false; }
}

async function resolveHlsCached(pageUrl, slug, force = false) {
    const key = `${slug || ''}|${pageUrl || ''}`;

    if (!force) {
        const hit = hlsCache.get(key);
        if (hit && Date.now() - hit.at < HLS_TTL_MS) {
            if (!hit.m3u8 || (await hlsAlive(hit.m3u8, hit.pageUrl))) return hit;
        }
    }

    hlsCache.delete(key);
    let fresh = { m3u8: '', pageUrl: pageUrl || '' };
    try {
        const embed = pageUrl || (await embedUrlOf(slug));
        fresh = await resolveHls(embed, slug);
    } catch { /* ignore */ }

    if (fresh && fresh.m3u8) {
        const item = { m3u8: fresh.m3u8, pageUrl: fresh.pageUrl || pageUrl || '', at: Date.now() };
        hlsCache.set(key, item);
        return item;
    }
    return { m3u8: '', pageUrl: pageUrl || '' };
}

/* 代理地址统一生成 */
function proxyUrlFor(inReq, ext, upUrl, pageUrl) {
    const base = (typeof proxyBase === 'function' ? proxyBase(inReq) : '') || '';
    const qs = new URLSearchParams({ u: b64e(upUrl), p: b64e(pageUrl || '') }).toString();
    return `${base}${PROXY_PREFIX}.${ext}?${qs}`;
}

/* ---------- 代理：上游流请求 ---------- */
function upstreamHeaders(target, pageUrl) {
    const isHelvid = /helvid\.com/i.test(target);
    const page = /^https?:\/\//i.test(pageUrl || '') ? pageUrl : '';
    let referer = `${site}/`;
    if (isHelvid) referer = 'https://upload18.to/';
    else if (page) referer = page;
    return {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: referer,
        ...(isHelvid
            ? {
                Origin: 'https://helvid.com',
                'Sec-Fetch-Dest': 'video',
                'Sec-Fetch-Mode': 'cors',
                'Sec-Fetch-Site': 'cross-site',
            }
            : {}),
    };
}

/** undici 的 TLS 指纹能过 upload18 的 Cloudflare，axios(node:https) 会被挑战页拦下 */
const nativeFetch = typeof fetch === 'function' ? fetch : null;

async function upstreamGet(url, headers, timeoutMs = 25000) {
    if (nativeFetch) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        try {
            const res = await nativeFetch(url, { headers, redirect: 'follow', signal: ac.signal });
            const buf = Buffer.from(await res.arrayBuffer());
            return { status: res.status, type: String(res.headers.get('content-type') || ''), buf };
        } finally {
            clearTimeout(timer);
        }
    }
    const r = await axios.get(url, {
        headers,
        responseType: 'arraybuffer',
        timeout: timeoutMs,
        maxRedirects: 5,
        validateStatus: () => true,
    });
    return { status: r.status, type: String(r.headers['content-type'] || ''), buf: Buffer.from(r.data) };
}

async function fetchUpstream(target, pageUrl) {
    return upstreamGet(target, upstreamHeaders(target, pageUrl), 25000);
}

/** ffmpeg 按 URL 后缀挑 demuxer，代理链接要带扩展名 */
function suffixOf(u) {
    try {
        const url = new URL(u);
        const last = url.pathname.split('/').filter(Boolean).pop() || '';
        const direct = (last.match(/\.(m3u8|ts|m4s|mp4|key|aac)$/i) || [])[1];
        if (direct) return direct.toLowerCase();
        const decoded = Buffer.from(last, 'base64url').toString('utf8');
        const inner = (decoded.match(/\.(m3u8|ts|m4s|mp4|key|aac)$/i) || [])[1];
        if (inner) return inner.toLowerCase();
    } catch {
        /* 用默认后缀 */
    }
    return 'ts';
}

function proxyOf(raw, playlistUrl, base, pageUrl) {
    let abs;
    try {
        abs = new URL(String(raw || '').trim(), playlistUrl).href;
    } catch {
        return raw;
    }
    if (!/^https?:\/\//i.test(abs)) return raw;
    return `${base}${PROXY_PREFIX}.${suffixOf(abs)}?u=${b64e(abs)}&p=${b64e(pageUrl || '')}`;
}

/** 绝对地址和相对分片都改回本插件代理；密钥 / MAP 的 URI 一并改写 */
function rewritePlaylist(text, playlistUrl, base, pageUrl) {
    return String(text || '')
        .split('\n')
        .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;
            if (trimmed.startsWith('#')) {
                if (!trimmed.includes('URI="')) return line;
                return line.replace(/URI="([^"]*)"/g, (whole, uri) => {
                    if (!uri || uri.startsWith('data:')) return whole;
                    return `URI="${proxyOf(uri, playlistUrl, base, pageUrl)}"`;
                });
            }
            return proxyOf(trimmed, playlistUrl, base, pageUrl);
        })
        .join('\n');
}

/** 签名过期时，重新抓播放页并重建 path -> 新签名 URL 的映射 */
async function refreshUpstream(target, pageUrl) {
    if (!pageUrl) return '';
    let cfg;
    try {
        cfg = await readPlayerConfig(pageUrl);
    } catch {
        return '';
    }
    if (!cfg || !cfg.m3u8) return '';
    let want = '';
    try {
        want = new URL(target).pathname;
    } catch {
        return '';
    }
    if (new URL(cfg.m3u8).pathname === want) return cfg.m3u8;
    let master;
    try {
        master = (await fetchUpstream(cfg.m3u8, pageUrl)).buf.toString('utf8');
    } catch {
        return '';
    }
    const subs = master.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'))
        .map((l) => {
            const raw = (l.match(/https?:\/\/[^\s"',]+/) || [])[0] || l.trim();
            try { return new URL(raw, cfg.m3u8).href; } catch { return ''; }
        })
        .filter((u) => /^https?:\/\//i.test(u))
        .slice(0, 8);

    for (const sub of subs) {
        let text;
        try {
            text = (await fetchUpstream(sub, pageUrl)).buf.toString('utf8');
        } catch {
            continue;
        }
        for (const line of text.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const raw = (trimmed.match(/https?:\/\/[^\s"',]+/) || [])[0] || trimmed;
            try {
                const abs = new URL(raw, sub).href;
                if (new URL(abs).pathname === want) return abs;
            } catch {
                /* 跳过坏行 */
            }
        }
    }
    return '';
}

const ALLOW_EXT = ['m3u8', 'txt', 'ts', 'm4s', 'mp4', 'key', 'aac', 'vtt', 'jpg', 'png'];

function extOf(u) {
    const m = String(u).split('?')[0].match(/\.([a-z0-9]{2,5})$/i);
    const e = m ? m[1].toLowerCase() : 'txt';
    return ALLOW_EXT.includes(e) ? e : 'txt';
}

function rewriteM3u8(text, m3u8Url, pageUrl, prefix, host) {
    const wrap = (u) => {
        let abs = '';
        try { abs = new URL(u, m3u8Url).toString(); } catch { return u; }
        return `${host}${prefix}.${extOf(abs)}?u=${b64e(abs)}&p=${b64e(pageUrl || m3u8Url)}`;
    };

    return String(text).split('\n').map((line) => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
        return wrap(t);
    }).join('\n');
}

async function proxyStream(req, reply) {
    const upUrl = decodeAny(req.query?.u);
    const pageUrl = decodeAny(req.query?.p) || `${site}/`;
    if (!upUrl) return reply.code(400).send('');

    let origin = site;
    try { origin = new URL(pageUrl).origin; } catch { /* ignore */ }

    let r;
    try {
        r = await fetch(upUrl, {
            headers: {
                'User-Agent': UA,
                'Referer': pageUrl,
                'Origin': origin,
                'Accept': '*/*',
                ...(req.headers?.range ? { Range: req.headers.range } : {}),
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(25000),
        });
    } catch {
        return reply.code(502).send('');
    }

    const ct = String(r.headers.get('content-type') || '');
    const isM3u8 = /mpegurl/i.test(ct) || /\.(m3u8|txt)(\?|$)/i.test(upUrl);

    reply.code(r.status);
    reply.header('access-control-allow-origin', '*');
    reply.header('cache-control', 'no-store');

    if (isM3u8) {
        const text = await r.text();
        const prefix = String(req.url || '').split('?')[0].replace(/\.[a-z0-9]+$/i, '');
        const host = `${req.headers?.['x-forwarded-proto'] || 'http'}://${req.headers?.['x-forwarded-host'] || req.headers?.host || ''}`;
        reply.header('content-type', 'application/vnd.apple.mpegurl');
        return reply.send(rewriteM3u8(text, upUrl, pageUrl, prefix, host));
    }

    if (ct) reply.header('content-type', ct);
    const cr = r.headers.get('content-range');
    if (cr) reply.header('content-range', cr);
    const ar = r.headers.get('accept-ranges');
    if (ar) reply.header('accept-ranges', ar);

    return reply.send(Buffer.from(await r.arrayBuffer()));
}

/* ---------- vods 映射 ---------- */
function mapVod(v) {
    if (!v) return null;
    const slug = v.slug || String(v.id || '');
    if (!slug) return null;
    const remark = [v.duration || '', v.is4K ? '4K' : v.isHD ? 'HD' : ''].filter(Boolean).join(' ');
    return {
        vod_id: slug,
        vod_name: v.title || v.seoH1 || slug,
        vod_pic: absUrl(v.thumbnail),
        vod_remarks: remark,
        vod_year: String(v.uploadedAt || '').slice(0, 4),
    };
}

function mapList(videos) {
    return (Array.isArray(videos) ? videos : []).map(mapVod).filter(Boolean);
}

/* ---------- HTML 兜底 ---------- */
async function fetchHtml(path) {
    const { data } = await axios.get(`${site}${path}`, { timeout: 20000, headers: BASE_HEADERS, transformResponse: [(d) => d] });
    return typeof data === 'string' ? data : String(data);
}

function parseHtmlVods(html) {
    const $ = load(html);
    const videos = [];
    $('#seo-prerender ul.seo-videos li a').each((_, el) => {
        const href = $(el).attr('href') || '';
        const m = href.match(/\/video\/([^/?#]+)/);
        const name = $(el).text().trim();
        if (!m || !name) return;
        videos.push({ vod_id: m[1], vod_name: name, vod_pic: absUrl(`/th/${m[1]}`) });
    });
    return videos;
}

/* ---------- 接口 ---------- */
async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = [
        { type_id: 'latest', type_name: '最新' },
        { type_id: 'most_viewed', type_name: '热门' },
        { type_id: 'hd', type_name: '高清' },
        { type_id: 'censored', type_name: '有码' },
        { type_id: 'uncensored', type_name: '无码' },
        { type_id: 'amateur', type_name: '素人' },
        { type_id: 'anime', type_name: '动画' },
    ];

    let list = [];
    try {
        const [cats, latest] = await Promise.all([
            apiGet('/api/categories').catch(() => null),
            apiGet('/api/videos', { page: 1, limit: PAGE_SIZE, sort: 'latest' }),
        ]);
        if (Array.isArray(cats?.categories)) {
            const seen = new Set(classes.map((c) => c.type_id));
            for (const c of cats.categories) {
                if (!c?.slug || seen.has(c.slug)) continue;
                seen.add(c.slug);
                classes.push({ type_id: c.slug, type_name: c.name || c.slug });
            }
        }
        list = mapList(latest?.videos);
    } catch {
        list = [];
    }

    if (!list.length) {
        try {
            list = parseHtmlVods(await fetchHtml('/'));
        } catch {
            list = [];
        }
    }

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const tid = String(inReq?.body?.id || 'latest').trim() || 'latest';
    const page = parseInt(inReq?.body?.page, 10) || 1;

    const sortable = ['latest', 'newest', 'trending', 'most_viewed'];
    const params = { page, limit: PAGE_SIZE };
    if (sortable.includes(tid)) params.sort = tid === 'trending' ? 'most_viewed' : tid;
    else params.category = tid;

    let data = null;
    try {
        data = await apiGet('/api/videos', params);
    } catch {
        data = null;
    }

    const videos = mapList(data?.videos);
    const pagecount = Math.max(1, parseInt(data?.pages, 10) || page);

    if (!videos.length && page === 1) {
        const htmlPath = sortable.includes(tid) ? '/' : `/category/${encodeURIComponent(tid)}`;
        try {
            const htmlVods = parseHtmlVods(await fetchHtml(htmlPath));
            if (htmlVods.length) return { page, pagecount: page + 1, limit: PAGE_SIZE, list: htmlVods };
        } catch {
            /* 保留空列表 */
        }
    }

    return { page, pagecount, limit: PAGE_SIZE, total: data?.total || 0, list: videos };
}

async function detail(inReq, _outResp) {
    const id = String(inReq?.body?.id || '').trim();
    if (!id) return { list: [] };
    let video = null;
    let stream = null;
    try {
        const [det, st] = await Promise.all([
            apiGet(`/api/videos/${encodeURIComponent(id)}`),
            apiGet(`/api/videos/${encodeURIComponent(id)}/stream`).catch(() => null),
        ]);
        video = det?.video || null;
        stream = st || null;
    } catch {
        video = null;
    }

    let name = video?.title || '';
    let pic = absUrl(video?.thumbnail);
    let content = video?.seoIntro || video?.seoDescription || '';

    if (!video) {
        try {
            const $ = load(await fetchHtml(`/video/${encodeURIComponent(id)}`));
            name = $('meta[property="og:title"]').attr('content') || $('h1').first().text().trim() || id;
            pic = $('meta[property="og:image"]').attr('content') || pic;
            content = $('meta[name="description"]').attr('content') || content;
        } catch {
            name = name || id;
        }
    }

    const embed = deobfuscate(stream?.embedUrl) || deobfuscate(stream?.streamUrl) || `${site}/embed/${encodeURIComponent(id)}`;
    // 默认交给站点自己的播放页：播放器只有在那个页面的语境里才会出流
    let playUrl = watchUrl(id);
    try {
        const hls = await resolveHlsCached(embed, id);
        if (hls && hls.m3u8) {
            playUrl = `${proxyBase(inReq)}${PROXY_PREFIX}.m3u8?u=${b64e(hls.m3u8)}&p=${b64e(hls.pageUrl)}`;
        }
    } catch {
        /* 回退站点播放页 */
    }

    const actors = Array.isArray(video?.performerDetails) ? video.performerDetails.map((p) => p?.name).filter(Boolean).join(',') : '';
    const cats = Array.isArray(video?.categories) ? video.categories.map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean).join(',') : '';
    const tags = Array.isArray(video?.tags) ? video.tags.join(',') : '';

    return {
        list: [{
            vod_id: id,
            vod_name: name || id,
            vod_pic: pic,
            vod_year: String(video?.uploadedAt || '').slice(0, 4),
            vod_area: '日本',
            vod_lang: '日语',
            vod_remarks: [video?.duration, video?.is4K ? '4K' : video?.isHD ? 'HD' : ''].filter(Boolean).join(' '),
            vod_actor: actors,
            vod_director: '',
            vod_content: [content, cats && `分类: ${cats}`, tags && `标签: ${tags}`].filter(Boolean).join('\n'),
            vod_play_from: 'XEDEN',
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

    /* 已是本插件代理地址，透传 */
    if (target.includes(`${PROXY_PREFIX}.`) || target.includes(`${PROXY_PREFIX}/`)) {
        return { parse: 0, url: target, header };
    }

    /* 直链 m3u8 先验活 */
    if (/\.m3u8(\?|$)/i.test(target) && (await hlsAlive(target))) {
        return { parse: 0, url: target, header };
    }

    const slug = slugFromAny(target);

    if (slug) {
        /* 先在服务端试一次能不能直接拿到 m3u8（站点改回直链时自动生效） */
        try {
            const hls = await resolveHlsCached('', slug);
            if (hls && hls.m3u8) {
                return {
                    parse: 0,
                    url: proxyUrlFor(inReq, 'm3u8', hls.m3u8, hls.pageUrl),
                    header: { 'User-Agent': UA, Referer: hls.pageUrl || `${site}/` },
                };
            }
        } catch {
            /* 走播放页 */
        }
        /* 拿不到直链：把站点自己的播放页交给客户端打开（播放器只认 xeden 页面的 referer） */
        return { parse: 1, url: watchUrl(slug), header };
    }

    return { parse: 1, url: target, header };
}

async function search(inReq, _outResp) {
    const wd = String(inReq?.body?.wd || '').trim();
    const page = parseInt(inReq?.body?.page, 10) || 1;
    if (!wd) return { page: 1, pagecount: 1, list: [] };

    let data = null;
    try {
        data = await apiGet('/api/search', { q: wd, page });
    } catch {
        data = null;
    }

    const list = mapList(data?.videos);
    if (!list.length && page === 1) {
        try {
            const fallback = mapList(
                (await apiGet('/api/videos', { q: wd, page: 1, limit: PAGE_SIZE }).catch(() => null))?.videos,
            );
            if (fallback.length) return { page, pagecount: 1, list: fallback };
        } catch {
            /* 保留空列表 */
        }
    }

    return { page, pagecount: Math.max(1, parseInt(data?.pages, 10) || 1), list };
}

export default {
    meta: {
        key: 'xeden',
        name: '🌸XEDEN',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);

        // 播放代理
        for (const ext of ALLOW_EXT) {
            fastify.get(`${PROXY_PREFIX}.${ext}`, proxyStream);
            fastify.get(`${PROXY_PREFIX}/${ext}`, proxyStream);
        }
    },
};
