/**
 * JavWow (javwow.net) 采集模块
 * 格式：hipy / AppleCMS-JS —— export default { meta, api }
 *
 * 站点特性（实测 2026-12）：
 *  - WordPress（REST 可用：/wp-json/wp/v2/posts），页面是服务端渲染 HTML，无门禁、无登录、无签名。
 *  - 列表卡片：div.bg-white.shadow-lg.rounded-lg.overflow-hidden > a > img + h2 > a，每页 32 条。
 *  - 分类 7 个 /category/{slug}/，分页 /category/{slug}/page/{n}/，页脚 .page-numbers 里有总页数。
 *  - 首页等价于「最新」，分页 /page/{n}/。
 *  - 搜索 /?s={kw}，每页 17 条，站点没做搜索分页（第 2 页返回同一批），所以固定 pagecount=1。
 *  - 详情 /{slug}/：h1 标题、div.mb-6 img 封面、div.prose 简介、iframe 指向第三方播放器。
 *  - 播放：iframe 是 https://<player>/player/{uuid}，播放器页里 const encodedUrl = "<base64>"，
 *    解码就是 HLS 路径（/hls/{uuid}/index.m3u8），拼到播放器域名上就是播放地址。
 *    票据不绑 Cookie、不绑 IP，直接给播放器就行。
 */
import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javwow.net';

const http = axios.create({
    timeout: 15000,
    maxRedirects: 5,
    headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'th-TH,th;q=0.9,zh-CN;q=0.8,en;q=0.5',
        'Referer': site + '/',
    },
    validateStatus: (s) => s >= 200 && s < 400,
});

/* ---------------------------------------------------------------- 基础工具 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 带重试的 GET，返回 HTML 字符串；404 / 410 返回 null */
async function request(url, { retry = 2, referer } = {}) {
    let lastErr = null;
    for (let i = 0; i <= retry; i += 1) {
        try {
            const resp = await http.get(url, referer ? { headers: { Referer: referer } } : undefined);
            if (resp.status === 200) return resp.data;
            lastErr = new Error('HTTP ' + resp.status);
        } catch (err) {
            const st = err?.response?.status;
            if (st === 404 || st === 410) return null;
            lastErr = err;
        }
        if (i < retry) await sleep(300 * (i + 1));
    }
    throw lastErr || new Error('request failed: ' + url);
}

function absUrl(u) {
    if (!u) return '';
    const s = String(u).trim();
    if (s.startsWith('//')) return 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    return site + (s.startsWith('/') ? s : '/' + s);
}

const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.t > CACHE_TTL) {
        cache.delete(key);
        return null;
    }
    return hit.v;
}

function cacheSet(key, v) {
    if (cache.size > 500) cache.clear();
    cache.set(key, { t: Date.now(), v });
}

/** 站点上的标题形如 "JUL-586 ไข่ในหิน... Hana Shirato" */
function codeFromName(name) {
    const m = String(name || '').match(/\b([A-Za-z]{2,6}-\d{2,5})\b/);
    return m ? m[1].toUpperCase() : '';
}

/** ISO 时间 → 2026-12-07 */
function isoDate(s) {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

/** 主域名，例如 https://azxver.com/player/xx -> https://azxver.com */
function originOf(u) {
    const m = String(u || '').match(/^(https?:\/\/[^/]+)/i);
    return m ? m[1] : '';
}

function b64decode(s) {
    try {
        return Buffer.from(String(s), 'base64').toString('utf8');
    } catch (e) {
        return '';
    }
}

/* ---------------------------------------------------------------- 解析：列表 */

/** 页脚 .page-numbers 里最大的页码；没有就认为只有 1 页 */
function parsePageCount($, current) {
    let max = 0;
    $('a.page-numbers, span.page-numbers').each((_, el) => {
        const txt = $(el).text().trim();
        const n = parseInt(txt, 10);
        if (Number.isFinite(n) && n > max) max = n;
    });
    if (max > 0) return max;
    const next = $('link[rel="next"]').attr('href') || $('a.next.page-numbers').attr('href') || '';
    const m = next.match(/\/page\/(\d+)\//);
    if (m) return parseInt(m[1], 10);
    return current || 1;
}

/** 首页 / 分类页的卡片墙 */
function parseCards($) {
    const out = [];
    const seen = new Set();
    $('div.bg-white.shadow-lg.rounded-lg.overflow-hidden').each((_, el) => {
        const $el = $(el);
        const a = $el.find('a[href]').first();
        const href = absUrl(a.attr('href'));
        const img = $el.find('img').first();
        const pic = absUrl(img.attr('src') || img.attr('data-src') || img.attr('data-lazy-src'));
        const name = ($el.find('h2 a').first().text() || img.attr('alt') || '').trim();
        if (!href || !name) return;
        const slug = href.replace(site + '/', '').replace(/\/$/, '');
        if (!slug || slug.includes('/') || seen.has(slug)) return;
        seen.add(slug);
        out.push({ vod_id: slug, vod_name: name, vod_pic: pic });
    });
    return out;
}

/** 搜索结果页的竖排列表 */
function parseSearchItems($) {
    const out = [];
    const seen = new Set();
    $('h2.text-xl a[href], div.mb-4.border-b a[href]').each((_, el) => {
        const $a = $(el);
        const href = absUrl($a.attr('href'));
        if (!href.includes(site)) return;
        const slug = href.replace(site + '/', '').replace(/\/$/, '');
        if (!slug || slug.includes('/') || seen.has(slug)) return;
        const name = ($a.text() || $a.find('img').attr('alt') || '').trim();
        if (!name) return;
        const box = $a.closest('div.mb-4.border-b');
        const img = box.find('img').first();
        const pic = absUrl(img.attr('src') || '');
        seen.add(slug);
        out.push({ vod_id: slug, vod_name: name, vod_pic: pic });
    });
    return out;
}

/* ---------------------------------------------------------------- 播放地址 */

/**
 * 从播放器页里取真正的 HLS 地址。
 * 播放器页形如 https://azxver.com/player/{uuid}，里面：
 *   const encodedUrl = "<base64>";   // 解码后是 /hls/{uuid}/index.m3u8
 */
async function resolvePlayer(iframeUrl) {
    if (!iframeUrl) return '';
    const hit = cacheGet('player:' + iframeUrl);
    if (hit !== null) return hit;

    let html = null;
    try {
        html = await request(iframeUrl, { retry: 1, referer: site + '/' });
    } catch (e) {
        html = null;
    }
    if (!html) {
        cacheSet('player:' + iframeUrl, '');
        return '';
    }

    let out = '';

    // 1) 播放器页里的 base64 地址（主线路）
    const m = html.match(/const\s+encodedUrl\s*=\s*["']([A-Za-z0-9+/=]+)["']/);
    if (m) {
        const decoded = b64decode(m[1]).trim();
        if (/^https?:\/\//i.test(decoded)) {
            out = decoded;
        } else if (decoded) {
            const origin = originOf(iframeUrl);
            out = origin + (decoded.startsWith('/') ? decoded : '/' + decoded);
        }
    }

    // 2) 兜底：页面里直接写了 m3u8
    if (!out) {
        const mm = html.match(/https?:\/\/[^\s"'\\<>]+?\.m3u8[^\s"'\\<>]*/);
        if (mm) out = mm[0];
    }

    // 3) 再兜底：data-src / video source
    if (!out) {
        const ms = html.match(/(?:data-src|src)=["']([^"']+\.m3u8[^"']*)["']/);
        if (ms) out = absUrl(ms[1]);
    }

    cacheSet('player:' + iframeUrl, out);
    return out;
}

/** 详情页里找播放器 iframe */
function findIframe($, html) {
    let out = '';
    $('iframe[src]').each((_, el) => {
        const src = String($(el).attr('src') || '').trim();
        if (/^https?:\/\//i.test(src) && !out) out = src;
    });
    if (out) return out;
    // 有些文章 iframe 被过滤器写坏了，直接从原文里抓
    const m = String(html || '').match(/<iframe[^>]*?src=["'](https?:\/\/[^"']+)["']/i);
    return m ? m[1] : '';
}

/* ---------------------------------------------------------------- 解析：详情 */

async function fetchPostBySlug(slug) {
    try {
        const resp = await http.get(`${site}/wp-json/wp/v2/posts`, {
            params: { slug, _fields: 'id,slug,link,title,date,content' },
        });
        if (Array.isArray(resp.data) && resp.data.length) return resp.data[0];
    } catch (e) {
        /* 忽略，走 HTML 解析 */
    }
    return null;
}

async function fetchPostById(id) {
    try {
        const resp = await http.get(`${site}/wp-json/wp/v2/posts/${id}`, {
            params: { _fields: 'id,slug,link,title,date,content' },
        });
        if (resp.data && resp.data.slug) return resp.data;
    } catch (e) {
        /* 忽略 */
    }
    return null;
}

/**
 * 把用户传进来的 id 归一成 slug：
 *   jul-586 / JUL-586 / 完整链接 / 纯数字 post id / 正片$xxx
 */
async function normalizeId(raw) {
    let id = String(raw || '').trim();
    if (!id) return '';
    // 播放串 第1集$url 或 正片$url
    if (id.includes('$')) id = id.split('$').pop().trim();
    // 完整链接
    const lm = id.match(/^https?:\/\/[^/]+\/([^/?#]+)\/?(?:[?#].*)?$/);
    if (lm) {
        const seg = decodeURIComponent(lm[1]);
        if (/^\d+$/.test(seg)) {
            const p = await fetchPostById(seg);
            return p ? p.slug : '';
        }
        if (!['category', 'tag', 'page', 'search'].includes(seg)) return seg;
        return '';
    }
    if (/^\d+$/.test(id)) {
        const p = await fetchPostById(id);
        return p ? p.slug : '';
    }
    // 番号：JUL-586 / JUL 586 / jul_586 → 站内搜索反查
    if (/^[A-Za-z]{2,6}[-_ ]?\d{2,5}$/.test(id)) {
        const code = id.replace(/[_ ]/g, '-').toUpperCase();
        const hit = cacheGet('code:' + code);
        if (hit !== null) return hit;
        const list = await searchByKeyword(code);
        let slug = '';
        if (list.length) {
            const exact = list.find((v) => codeFromName(v.vod_name) === code);
            slug = (exact || list[0]).vod_id;
        }
        cacheSet('code:' + code, slug);
        return slug;
    }
    return id.toLowerCase();
}

async function searchByKeyword(kw) {
    const url = `${site}/?s=${encodeURIComponent(kw)}`;
    const html = await request(url);
    if (!html) return [];
    return parseSearchItems(load(html));
}

async function buildDetail(slug) {
    const url = `${site}/${slug}/`;
    const html = await request(url);
    if (!html) return null;

    const $ = load(html);
    const name = ($('h1').first().text() || $('meta[property="og:title"]').attr('content') || slug).trim();
    const pic = absUrl(
        $('meta[property="og:image"]').attr('content') ||
        $('div.mb-6 img').first().attr('src') ||
        $('img').first().attr('src') ||
        '',
    );
    const content = ($('div.prose').first().text() || $('meta[property="og:description"]').attr('content') || '')
        .replace(/\s+/g, ' ')
        .trim();
    const published = $('meta[property="article:published_time"]').attr('content') || '';

    let iframe = findIframe($, html);

    // 少数文章的 iframe 被写坏了（src 不是合法地址），去 REST 的正文里再找一遍
    if (!iframe) {
        const post = await fetchPostBySlug(slug);
        const rendered = post?.content?.rendered || '';
        const m = rendered.match(/<iframe[^>]*?src=["'](https?:\/\/[^"']+)["']/i);
        if (m) iframe = m[1];
    }

    let playUrl = '';
    let from = 'JavWow';
    if (iframe) {
        playUrl = await resolvePlayer(iframe);
        if (!playUrl) {
            // 播放器暂时取不到地址时，把 iframe 原样留给播放器（部分客户端能内嵌）
            from = 'JavWow·iframe';
            playUrl = iframe;
        }
    }

    const code = codeFromName(name);

    return {
        vod_id: slug,
        vod_name: name,
        vod_pic: pic,
        vod_year: isoDate(published).slice(0, 4),
        vod_area: '日本',
        vod_remarks: code,
        vod_content: content,
        vod_pubdate: isoDate(published),
        vod_play_from: from,
        vod_play_url: playUrl ? `正片$${playUrl}` : '',
        _iframe: iframe,
    };
}

/* ---------------------------------------------------------------- 分类 */

/** 站点 7 个分类（REST 取，拿不到就用兜底表） */
async function fetchCategories() {
    const hit = cacheGet('cats');
    if (hit) return hit;
    let cats = [];
    try {
        const resp = await http.get(`${site}/wp-json/wp/v2/categories`, {
            params: { per_page: 100, _fields: 'id,slug,name,count' },
        });
        if (Array.isArray(resp.data)) {
            cats = resp.data
                .filter((c) => c.count > 0 && c.slug !== 'uncategorized')
                .sort((a, b) => b.count - a.count)
                .map((c) => ({ type_id: c.slug, type_name: c.name.trim() }));
        }
    } catch (e) {
        /* 兜底 */
    }
    if (!cats.length) {
        cats = [
            { type_id: 'jav', type_name: 'หนังโป๊ญี่ปุ่น' },
            { type_id: 'javsubthai', type_name: 'หนังโป๊ญี่ปุ่นซับไทย' },
            { type_id: 'jav-studen', type_name: 'หนังโป๊ญี่ปุ่นนักเรียน' },
            { type_id: 'javcosplay', type_name: 'หนังโป๊ญี่ปุ่นคอสเพลย์' },
            { type_id: 'javlesbian', type_name: 'หนังโป๊ญี่ปุ่นเลสเบี้ยน' },
            { type_id: 'jav-family', type_name: 'หนังโป๊ญี่ปุ่นครอบครัว' },
            { type_id: 'javuncenser', type_name: 'หนังโป๊ญี่ปุ่นไม่เซ็น' },
        ];
    }
    cacheSet('cats', cats);
    return cats;
}

/** type_id -> 列表页 URL（不带页码） */
async function categoryBase(tid) {
    const t = String(tid || '').trim();
    if (!t || t === 'new' || t === 'home' || t === 'latest') return site;
    if (t.startsWith('cat-')) {
        const id = t.slice(4);
        try {
            const resp = await http.get(`${site}/wp-json/wp/v2/categories/${id}`, { params: { _fields: 'slug' } });
            if (resp.data?.slug) return `${site}/category/${resp.data.slug}`;
        } catch (e) { /* 忽略 */ }
        return site;
    }
    if (t.startsWith('tag-')) return `${site}/tag/${t.slice(4)}`;
    if (t.startsWith('http')) return t.replace(/\/$/, '');
    return `${site}/category/${t}`;
}

function pageUrl(base, page) {
    if (page <= 1) return base + '/';
    return `${base}/page/${page}/`;
}

/* ---------------------------------------------------------------- 接口 */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const [html, cats] = await Promise.all([request(site + '/'), fetchCategories()]);
    const $ = load(html || '<html></html>');
    const list = parseCards($);

    return {
        class: [{ type_id: 'new', type_name: '最新更新' }, ...cats],
        list,
        filters: {},
    };
}

async function categoryList(inReq, _outResp) {
    const tid = inReq?.body?.id || inReq?.body?.tid || 'new';
    const page = Math.max(1, parseInt(inReq?.body?.page, 10) || 1);

    const base = await categoryBase(tid);
    const html = await request(pageUrl(base, page));
    if (!html) return { page, pagecount: page, list: [] };

    const $ = load(html);
    return {
        page,
        pagecount: parsePageCount($, page),
        limit: 32,
        list: parseCards($),
    };
}

async function detail(inReq, _outResp) {
    const slug = await normalizeId(inReq?.body?.id);
    if (!slug) return { list: [] };
    const item = await buildDetail(slug);
    return { list: item ? [item] : [] };
}

async function play(inReq, _outResp) {
    const raw = String(inReq?.body?.id || '').trim();
    let url = raw.includes('$') ? raw.split('$').pop().trim() : raw;

    // 直接给的 m3u8
    if (/\.m3u8(\?|#|$)/i.test(url)) {
        return { parse: 0, url, header: { 'User-Agent': UA, Referer: site + '/' } };
    }

    // 给的是播放器页
    if (/\/player\/[^/?#]+/i.test(url)) {
        const real = await resolvePlayer(url);
        return {
            parse: 0,
            url: real || url,
            header: { 'User-Agent': UA, Referer: site + '/' },
        };
    }

    // 给的是 slug / 番号 / 数字 id：现场解析一次
    const slug = await normalizeId(url);
    if (slug) {
        const html = await request(`${site}/${slug}/`);
        if (html) {
            const iframe = findIframe(load(html), html);
            const real = await resolvePlayer(iframe);
            if (real) {
                return { parse: 0, url: real, header: { 'User-Agent': UA, Referer: site + '/' } };
            }
            if (iframe) {
                return { parse: 0, url: iframe, header: { 'User-Agent': UA, Referer: site + '/' } };
            }
        }
    }
    return { parse: 0, url: '', header: {} };
}

async function search(inReq, _outResp) {
    const kw = String(inReq?.body?.wd || inReq?.body?.keyword || '').trim();
    if (!kw) return { list: [] };
    const list = await searchByKeyword(kw);
    return { page: 1, pagecount: 1, list };
}

export default {
    meta: {
        key: 'javwow',
        name: '🌸JavWow',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', categoryList);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    },
};
