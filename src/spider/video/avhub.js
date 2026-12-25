import axios from 'axios';
import { load } from 'cheerio';
import crypto from 'crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/* 主站 + 备用域名（abroad.qulmora.cc 已 301 到 norzavi.cc，放最后兜底） */
const SITE_HOSTS = ['https://avhub360.com', 'https://norzavi.cc', 'https://abroad.qulmora.cc'];
const site = SITE_HOSTS[0];

/* 本插件代理前缀（挂在框架的 /spider/avhub/3 下面） */
const PROXY_PREFIX = '/avhub/s';
const ALLOW_EXT = ['m3u8', 'txt', 'ts', 'm4s', 'mp4', 'key', 'aac', 'vtt', 'jpg', 'png'];
const BINARY_EXT = ['ts', 'm4s', 'mp4', 'key', 'aac', 'vtt'];

const BASE_HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

/* 站点图床（image.fxrkv.com）的封面是 AES-128-CBC 加密的，算法同站点前端 image.js */
const IMG_KEY = Buffer.from('f5d965df75336270', 'utf8');
const IMG_IV = Buffer.from('97b60394abc2fbe1', 'utf8');

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function absUrl(p) {
    if (!p || typeof p !== 'string') return '';
    const s = p.trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('//')) return `https:${s}`;
    return `${site}${s.startsWith('/') ? '' : '/'}${s}`;
}

function validPicUrl(v) {
    const t = String(v || '').split('#')[0].trim();
    if (!t) return '';
    /* 站点没图时会塞 https://image.fxrkv.com/无 这种占位 */
    if (t.endsWith('无') || t.endsWith('/')) return '';
    return t;
}

function b64e(s) {
    return Buffer.from(String(s || ''), 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function b64d(s) {
    if (!s) return '';
    try {
        let t = String(s).replace(/-/g, '+').replace(/_/g, '/');
        while (t.length % 4) t += '=';
        return Buffer.from(t, 'base64').toString('utf8');
    } catch {
        return '';
    }
}

function decodeAny(v) {
    const s = String(v || '');
    if (!s) return '';
    const d = b64d(s);
    return d || s;
}

/* 取当前请求的实际挂载前缀（从 req.url 反推，不依赖框架内部属性） */
function prefixFromReq(req) {
    const sp = String(req?.server?.prefix || '').replace(/\/+$/, '');
    if (sp) return sp;
    const raw = String(req?.url || '').split('?')[0];
    let i = raw.indexOf(`${PROXY_PREFIX}.`);
    if (i < 0) i = raw.indexOf(`${PROXY_PREFIX}/`);
    if (i > 0) return raw.slice(0, i);
    const parts = raw.replace(/\/+$/, '').split('/');
    if (parts.length > 1) {
        parts.pop();
        const p = parts.join('/');
        if (p) return p;
    }
    return String(req?.server?.prefix || '/spider/avhub/3').replace(/\/+$/, '');
}

function proxyBase(req) {
    const prefix = prefixFromReq(req);
    let host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '')
        .split(',')[0]
        .trim();
    if (!host) {
        const port = req?.socket?.localPort || 0;
        host = port ? `127.0.0.1:${port}` : '127.0.0.1:9978';
    }
    const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    return `${proto}://${host}${prefix}`;
}

function proxyUrlFor(inReq, ext, upUrl, slug) {
    const base = proxyBase(inReq);
    return `${base}${PROXY_PREFIX}.${ext}?u=${b64e(upUrl)}&s=${b64e(slug)}`;
}

/* ------------------------------------------------------------------ */
/* 页面抓取                                                            */
/* ------------------------------------------------------------------ */

async function fetchHtml(path) {
    let lastErr = null;
    for (const host of SITE_HOSTS) {
        const url = /^https?:\/\//i.test(path) ? path : `${host}${path.startsWith('/') ? '' : '/'}${path}`;
        try {
            const res = await axios.get(url, {
                timeout: 20000,
                headers: { ...BASE_HEADERS, Referer: `${host}/` },
                responseType: 'text',
                transformResponse: [(d) => d],
                validateStatus: (s) => s >= 200 && s < 400,
                maxRedirects: 5,
            });
            if (typeof res.data === 'string' && res.data.length > 200) return res.data;
        } catch (e) {
            lastErr = e;
        }
    }
    throw lastErr || new Error('fetch html failed');
}

/* ------------------------------------------------------------------ */
/* 列表 / 详情 解析                                                    */
/* ------------------------------------------------------------------ */

function parseCards(html, inReq) {
    const $ = load(html);
    const out = [];
    const seen = new Set();

    $('.video-img-box').each((_, el) => {
        const $el = $(el);
        const link = $el.find('a[href*="/videos/"]').first();
        const href = link.attr('href') || '';
        const m = href.match(/\/videos\/([^/?#]+)/);
        if (!m) return;
        const slug = decodeURIComponent(m[1]).toLowerCase();
        if (!slug || seen.has(slug)) return;
        seen.add(slug);

        const img = $el.find('img').first();
        let pic = '';
        const candidates = [
            img.attr('z-image-loader-url'),
            img.attr('data-src'),
            img.attr('data-seo-src'),
            img.attr('x-image-loader-url'),
            img.attr('src'),
        ];
        for (const c of candidates) {
            const s = validPicUrl(c);
            if (!s) continue;
            pic = s;
            break;
        }

        let name = $el.find('h3.title a').first().text().replace(/\s+/g, ' ').trim();
        if (!name) name = String(img.attr('alt') || '').replace(/\s+/g, ' ').trim();
        if (!name) name = slug;
        /* 卡片 alt 里常带 slug 前缀，去掉 */
        name = name.replace(new RegExp(`^${slug}\\s*`, 'i'), '').trim() || slug;

        const remark = ($el.find('.absolute-bottom-right .label').first().text() || '').trim();

        /* 封面走本机代理：图床可能加密、也可能对客户端不可达 */
        const picAbs = absUrl(pic);

        out.push({
            vod_id: slug,
            vod_name: name,
            vod_pic: picAbs ? proxyUrlFor(inReq, 'jpg', picAbs, slug) : '',
            vod_remarks: remark,
        });
    });

    return out;
}

function pageCountFrom($, current) {
    let max = current;
    $('.pagination a').each((_, el) => {
        const href = $(el).attr('href') || '';
        const m = href.match(/\/(\d+)\/?$/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
    });
    if (max <= current) {
        const hasNext = $('.pagination a').toArray().some((el) => {
            const href = $(el).attr('href') || '';
            return new RegExp(`(?:${current + 1})\\/?$`).test(href);
        });
        if (hasNext) max = current + 1;
    }
    return Math.max(1, max);
}

function normalizeId(raw) {
    let id = String(raw || '').trim();
    if (!id) return '';
    if (id.includes('$')) id = id.split('$').pop().trim();
    if (id.includes('#')) id = id.split('#').pop().trim();
    if (/^https?:\/\//i.test(id)) {
        const clean = id.split('?')[0].replace(/\/+$/, '');
        const seg = clean.split('/').pop() || '';
        id = seg;
    }
    id = decodeURIComponent(id).toLowerCase();
    return id;
}

function parseJsonLd($, type) {
    let found = null;
    $('script[type="application/ld+json"]').each((_, el) => {
        if (found) return;
        try {
            const data = JSON.parse($(el).contents().text());
            const list = Array.isArray(data) ? data : [data];
            for (const item of list) {
                if (item && item['@type'] === type) {
                    found = item;
                    break;
                }
            }
        } catch {
            /* 跳过坏 JSON */
        }
    });
    return found;
}

function isoDurationToClock(iso) {
    const m = String(iso || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!m) return '';
    const h = parseInt(m[1] || '0', 10);
    const mi = parseInt(m[2] || '0', 10);
    const s = parseInt(m[3] || '0', 10);
    if (!h && !mi && !s) return '';
    return `${h ? `${String(h).padStart(2, '0')}:` : ''}${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ */
/* 播放：/media/<slug> -> m3u8                                          */
/* ------------------------------------------------------------------ */

const playCache = new Map(); // slug -> { m3u8, at }

async function resolveMediaUrl(slug, force = false) {
    const key = String(slug || '').toLowerCase();
    if (!key) return '';
    const hit = playCache.get(key);
    if (!force && hit && Date.now() - hit.at < 8 * 60 * 1000) return hit.m3u8;

    for (const host of SITE_HOSTS) {
        let url = `${host}/media/${encodeURIComponent(key)}`;
        for (let hop = 0; hop < 5; hop++) {
            let res;
            try {
                res = await axios.get(url, {
                    timeout: 20000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                    responseType: 'text',
                    transformResponse: [(d) => d],
                    headers: { ...BASE_HEADERS, Referer: `${host}/videos/${key}` },
                });
            } catch {
                break;
            }

            const loc = res.headers?.location || res.headers?.Location || '';
            if (res.status >= 300 && res.status < 400 && loc) {
                let next = '';
                try {
                    next = new URL(String(loc), url).href;
                } catch {
                    break;
                }
                url = next;
                if (/\.m3u8(\?|$)/i.test(url)) {
                    playCache.set(key, { m3u8: url, at: Date.now() });
                    return url;
                }
                continue;
            }

            if (res.status === 200) {
                const ct = String(res.headers?.['content-type'] || '');
                const body = typeof res.data === 'string' ? res.data : '';
                if (/mpegurl/i.test(ct) || body.includes('#EXTM3U')) {
                    playCache.set(key, { m3u8: url, at: Date.now() });
                    return url;
                }
            }
            break;
        }
    }
    return '';
}

function extOf(u) {
    const m = String(u || '').split('?')[0].match(/\.([a-z0-9]{2,5})$/i);
    const e = m ? m[1].toLowerCase() : 'txt';
    return ALLOW_EXT.includes(e) ? e : 'txt';
}

function upstreamHeaders(referer, range) {
    const h = {
        'User-Agent': UA,
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: referer || `${site}/`,
    };
    if (range) h.Range = range;
    return h;
}

async function upstreamRequest(url, opts = {}) {
    const res = await axios.get(url, {
        timeout: 30000,
        maxRedirects: 5,
        validateStatus: () => true,
        responseType: 'stream',
        headers: upstreamHeaders(opts.referer, opts.range),
    });
    return res;
}

async function upstreamText(url, referer) {
    const res = await axios.get(url, {
        timeout: 30000,
        maxRedirects: 5,
        validateStatus: () => true,
        responseType: 'arraybuffer',
        headers: upstreamHeaders(referer, ''),
    });
    if (res.status >= 400) return '';
    return Buffer.from(res.data || '').toString('utf8');
}

function streamToBuffer(stream) {
    if (Buffer.isBuffer(stream)) return Promise.resolve(stream);
    if (typeof stream === 'string') return Promise.resolve(Buffer.from(stream));
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
    });
}

function finalUrlOf(res, fallback) {
    try {
        const r = res?.request;
        const u = r?.res?.responseUrl || r?.responseURL || '';
        if (u) return u;
    } catch {
        /* 忽略 */
    }
    return fallback;
}

/** 签名过期：重新走 /media/<slug> 拿新签名，按 pathname 找回同一个资源 */
async function refreshUrl(oldUrl, slug) {
    if (!slug) return '';
    const fresh = await resolveMediaUrl(slug, true);
    if (!fresh) return '';
    let want = '';
    try {
        want = new URL(oldUrl).pathname;
    } catch {
        return '';
    }
    try {
        if (new URL(fresh).pathname === want) return fresh;
    } catch {
        /* 继续按清单找 */
    }
    try {
        const text = await upstreamText(fresh, `${site}/`);
        for (const line of text.split(/\r?\n/)) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            try {
                const abs = new URL(t, fresh).href;
                if (new URL(abs).pathname === want) return abs;
            } catch {
                /* 跳过坏行 */
            }
        }
    } catch {
        /* 放弃 */
    }
    return '';
}

function rewriteM3u8(text, m3u8Url, slug, base) {
    const wrap = (u) => {
        let abs;
        try {
            abs = new URL(u, m3u8Url).toString();
        } catch {
            return u;
        }
        return `${base}${PROXY_PREFIX}.${extOf(abs)}?u=${b64e(abs)}&s=${b64e(slug)}`;
    };
    return String(text || '')
        .split(/\r?\n/)
        .map((line) => {
            const t = line.trim();
            if (!t) return line;
            if (t.startsWith('#')) {
                if (!t.includes('URI="')) return line;
                return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
            }
            return wrap(t);
        })
        .join('\n');
}

/* ------------------------------------------------------------------ */
/* 图床解密                                                            */
/* ------------------------------------------------------------------ */

function sniffImage(buf) {
    if (!buf || buf.length < 12) return '';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
    if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buf.slice(4, 8).toString('ascii') === 'ftyp') return 'image/avif';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
    return '';
}

function decryptImage(buf) {
    try {
        if (!buf || buf.length < 32 || buf.length % 16 !== 0) return null;
        const d = crypto.createDecipheriv('aes-128-cbc', IMG_KEY, IMG_IV);
        d.setAutoPadding(false);
        const out = Buffer.concat([d.update(buf), d.final()]);
        return sniffImage(out) ? out : null;
    } catch {
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* 代理路由                                                            */
/* ------------------------------------------------------------------ */

async function proxyStream(req, reply) {
    const upUrl = decodeAny(req.query?.u);
    const slug = decodeAny(req.query?.s);
    if (!upUrl) return reply.code(400).send('');

    const ext = extOf(upUrl);
    const isBinary = BINARY_EXT.includes(ext);
    const range = isBinary ? String(req.headers?.range || '') : '';

    let referer = `${site}/`;
    try {
        referer = `${new URL(upUrl).origin}/`;
    } catch {
        /* 用默认 */
    }

    let res = null;
    try {
        res = await upstreamRequest(upUrl, { range, referer });
    } catch {
        return reply.code(502).send('');
    }

    if (res.status === 403 || res.status === 401 || res.status === 410) {
        try {
            res.data?.destroy?.();
        } catch {
            /* 忽略 */
        }
        const fresh = await refreshUrl(upUrl, slug);
        if (fresh) {
            try {
                res = await upstreamRequest(fresh, { range, referer: `${site}/` });
            } catch {
                /* 保持原响应 */
            }
        }
    }

    if (!res || res.status >= 400) {
        try {
            res?.data?.destroy?.();
        } catch {
            /* 忽略 */
        }
        return reply.code(res?.status || 502).send('');
    }

    const ct = String(res.headers?.['content-type'] || '');
    reply.code(res.status);
    reply.header('access-control-allow-origin', '*');

    /* 分片 / key / 视频：直接流式返回 */
    if (isBinary) {
        if (ct) reply.header('content-type', ct);
        reply.header('cache-control', 'no-store');
        const cr = res.headers?.['content-range'];
        if (cr) reply.header('content-range', cr);
        const ar = res.headers?.['accept-ranges'];
        if (ar) reply.header('accept-ranges', ar);
        const ce = res.headers?.['content-encoding'];
        if (!ce && res.headers?.['content-length']) {
            reply.header('content-length', String(res.headers['content-length']));
        }
        try {
            return reply.send(res.data);
        } catch {
            /* 退回 buffer */
        }
        return reply.code(502).send('');
    }

    /* 清单 / 图片 / 其它文本：读完整再处理 */
    let buf;
    try {
        buf = await streamToBuffer(res.data);
    } catch {
        return reply.code(502).send('');
    }

    const text = buf.toString('utf8');
    if (text.includes('#EXTM3U')) {
        reply.header('cache-control', 'no-store');
        reply.header('content-type', 'application/vnd.apple.mpegurl');
        return reply.send(rewriteM3u8(text, finalUrlOf(res, upUrl), slug, proxyBase(req)));
    }

    const plainType = sniffImage(buf);
    if (plainType) {
        reply.header('cache-control', 'public, max-age=3600');
        reply.header('content-type', plainType);
        return reply.send(buf);
    }

    /* 加密图床：AES-128-CBC 解密后就是正常图片 */
    const dec = decryptImage(buf);
    if (dec) {
        reply.header('cache-control', 'public, max-age=3600');
        reply.header('content-type', sniffImage(dec) || 'image/jpeg');
        return reply.send(dec);
    }

    if (ct) reply.header('content-type', ct);
    reply.header('cache-control', 'no-store');
    return reply.send(buf);
}

/* ------------------------------------------------------------------ */
/* 接口                                                                */
/* ------------------------------------------------------------------ */

async function init(_inReq, _outResp) {
    return {};
}

async function home(inReq, _outResp) {
    const classes = [
        { type_id: 'new', type_name: '最近更新' },
        { type_id: 'popular_today', type_name: '今日热门' },
        { type_id: 'popular_all', type_name: '总热度榜' },
    ];

    try {
        const $t = load(await fetchHtml('/theme'));
        const seen = new Set();
        $t('a[href*="/theme/detail/"]').each((_, el) => {
            const href = $t(el).attr('href') || '';
            const m = href.match(/\/theme\/detail\/(\d+)/);
            if (!m || seen.has(m[1])) return;
            const name = $t(el)
                .text()
                .replace(/[\d,，]+\s*部\s*影片\s*$/, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (!name || name.length > 20) return;
            seen.add(m[1]);
            classes.push({ type_id: `theme_${m[1]}`, type_name: name });
        });
    } catch {
        /* 主题拿不到不影响首页 */
    }

    let list = [];
    try {
        list = parseCards(await fetchHtml('/'), inReq);
    } catch {
        list = [];
    }

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const tid = String(inReq?.body?.id || 'new').trim() || 'new';
    const page = Math.max(1, parseInt(inReq?.body?.page, 10) || 1);

    let path = '';
    if (/^theme_(\d+)$/.test(tid)) {
        const id = tid.slice(6);
        path = page === 1 ? `/theme/detail/${id}` : `/theme/detail/${id}/update/${page}`;
    } else if (/^tag_(\d+)$/.test(tid)) {
        const id = tid.slice(4);
        path = page === 1 ? `/tags/${id}` : `/tags/${id}/latest/${page}`;
    } else if (/^actress_(\d+)$/.test(tid)) {
        const id = tid.slice(8);
        path = page === 1 ? `/actress/detail/${id}` : `/actress/detail/${id}/hot/${page}`;
    } else if (tid === 'popular_today') {
        path = page === 1 ? '/popular/today' : `/popular/today/${page}`;
    } else if (tid === 'popular_all') {
        path = page === 1 ? '/popular/all' : `/popular/all/${page}`;
    } else {
        path = page === 1 ? '/new' : `/new/${page}`;
    }

    let html = '';
    try {
        html = await fetchHtml(path);
    } catch {
        return { page, pagecount: page, limit: 0, total: 0, list: [] };
    }

    const $ = load(html);
    const list = parseCards(html, inReq);
    const pagecount = pageCountFrom($, page);

    return { page, pagecount, limit: list.length, total: pagecount, list };
}

async function detail(inReq, _outResp) {
    const id = normalizeId(inReq?.body?.id);
    if (!id) return { list: [] };

    let html = '';
    try {
        html = await fetchHtml(`/videos/${encodeURIComponent(id)}`);
    } catch {
        return { list: [] };
    }

    const $ = load(html);
    const ld = parseJsonLd($, 'VideoObject') || {};

    const meta = {};
    $('dl.video-detail-meta .video-detail-meta__row').each((_, el) => {
        const key = $(el).find('dt').first().text().replace(/[：:\s]/g, '');
        const $dd = $(el).find('dd').first();
        if (!key) return;
        meta[key] = $dd.text().replace(/\s+/g, ' ').trim();
        meta[`${key}_links`] = $dd
            .find('a')
            .map((__, a) => $(a).text().replace(/\s+/g, ' ').trim())
            .get()
            .filter(Boolean);
    });

    const title =
        $('#watch-video-title').first().text().replace(/\s+/g, ' ').trim() ||
        String(ld.name || '').replace(/\s+/g, ' ').trim() ||
        String($('meta[property="og:title"]').attr('content') || '').replace(/\s+/g, ' ').trim() ||
        id;

    const poster = [
        $('video#player').attr('poster'),
        String(ld.thumbnailUrl || ''),
        String($('meta[property="og:image"]').attr('content') || ''),
    ]
        .map(validPicUrl)
        .find(Boolean) || '';

    const code = meta['番号'] || '';
    const actresses = (meta['女优_links'] || []).join(',');
    const themes = (meta['主题_links'] || []).join(',');
    const duration = meta['视频时长'] || isoDurationToClock(ld.duration);

    const tags = [];
    $('.video-info .tags a[href^="/tags/"]').each((_, el) => {
        const t = $(el).text().replace(/\s+/g, ' ').trim();
        if (t && !tags.includes(t)) tags.push(t);
    });

    let intro = '';
    const introEl = $('.video-detail-panel__intro').first().clone();
    if (introEl.length) {
        introEl.find('h2').remove();
        intro = introEl.text().replace(/\s+/g, ' ').trim();
    }
    if (!intro) intro = String(ld.description || '').replace(/\s+/g, ' ').trim();
    if (!intro) intro = String($('meta[name="description"]').attr('content') || '').replace(/\s+/g, ' ').trim();

    const upload = String(ld.uploadDate || '');
    const year = (upload.match(/(\d{4})/) || [])[1] || '';
    const quality = String($('.dplayer').attr('data-video_type_name') || '').trim();

    const content = [
        code ? `番号: ${code}` : '',
        intro,
        themes ? `主题: ${themes}` : '',
        tags.length ? `标签: ${tags.join(',')}` : '',
    ]
        .filter(Boolean)
        .join('\n');

    const playUrl = `${site}/media/${encodeURIComponent(id)}`;
    const posterAbs = absUrl(poster);

    return {
        list: [
            {
                vod_id: id,
                vod_name: title,
                vod_pic: posterAbs ? proxyUrlFor(inReq, 'jpg', posterAbs, id) : '',
                vod_year: year,
                vod_area: '日本',
                vod_lang: '日语',
                vod_remarks: [duration, quality].filter(Boolean).join(' '),
                vod_actor: actresses,
                vod_director: '',
                vod_content: content,
                vod_play_from: 'AVHUB',
                vod_play_url: `正片$${playUrl}`,
            },
        ],
    };
}

async function play(inReq, _outResp) {
    const header = { 'User-Agent': UA, 'Referer': `${site}/` };
    let target = String(inReq?.body?.id || '').trim();
    if (!target) return { parse: 0, url: '', header };

    if (target.includes('$')) target = target.split('$').pop().trim();
    if (target.includes('#')) target = target.split('#').pop().trim();
    if (!target) return { parse: 0, url: '', header };

    /* 已经是本插件代理地址，直接透传 */
    if (target.includes(PROXY_PREFIX)) return { parse: 0, url: target, header };

    let slug = '';
    const m =
        target.match(/\/media\/([^/?#]+)/i) ||
        target.match(/\/embed\/([^/?#]+)/i) ||
        target.match(/\/videos\/([^/?#]+)/i);
    if (m) slug = decodeURIComponent(m[1]).toLowerCase();
    else if (!/^https?:\/\//i.test(target)) slug = decodeURIComponent(target).toLowerCase();

    if (slug) {
        const m3u8 = await resolveMediaUrl(slug, true);
        if (m3u8) {
            return { parse: 0, url: proxyUrlFor(inReq, 'm3u8', m3u8, slug), header };
        }
        /* 站点这边源失效（404/没清单）时退回详情页，交客户端开网页播 */
        return { parse: 1, url: `${site}/videos/${encodeURIComponent(slug)}`, header };
    }

    /* 直接给了个 m3u8 地址也能兜住 */
    if (/\.m3u8(\?|$)/i.test(target)) {
        return { parse: 0, url: proxyUrlFor(inReq, 'm3u8', target, slug), header };
    }

    return { parse: 1, url: target, header };
}

async function search(inReq, _outResp) {
    const wd = String(inReq?.body?.wd || '').trim();
    const page = Math.max(1, parseInt(inReq?.body?.page, 10) || 1);
    if (!wd) return { page: 1, pagecount: 1, list: [] };

    const kw = encodeURIComponent(wd.replace(/[\/?#]/g, ' ').trim());
    const path = page === 1 ? `/search/${kw}` : `/search/${kw}/${page}`;

    let html = '';
    try {
        html = await fetchHtml(path);
    } catch {
        return { page, pagecount: page, list: [] };
    }

    const $ = load(html);
    const list = parseCards(html, inReq);
    const pagecount = pageCountFrom($, page);

    return { page, pagecount, limit: list.length, total: pagecount, list };
}

export default {
    meta: {
        key: 'avhub',
        name: '🌸AVHUB',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);

        for (const ext of ALLOW_EXT) {
            fastify.get(`${PROXY_PREFIX}.${ext}`, proxyStream);
            fastify.get(`${PROXY_PREFIX}/${ext}`, proxyStream);
        }
    },
};
