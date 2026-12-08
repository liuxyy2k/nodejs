import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javtiful.com';

/* ------------------------------------------------------------------
 * 播放链路（2026-12 改版后，这套是实测通过的）
 *
 *   1) GET  /video/{id}                        → <script id="watch-config"> 里
 *                                                playback.endpoint = /playback/token=XXXX
 *                                                （新版已经没有 ticket 字段了）
 *   2) POST {endpoint}                          → 必须带 XHR 头
 *        body: ticket=xxx（旧版才有；新版传空 body）
 *        → {"success":true,"sources":[{"src":"/playback/token=YYYY","type":"video/mp4","size":720}]}
 *   3) GET  {site}{src}                         → 302 到 cdn.jav.si/v/token=... 的直链 mp4
 *        ⚠️ 这一步必须带 Origin: https://javtiful.com，否则 CDN 直接 403
 *
 * 所以「详情里没有播放链接 / 播放不了」的根因是：
 *   - endpoint 从 /video/{id}/playback 变成了 /playback/token=...
 *   - 换回来的 src 是本站的 /playback/token=...，要再换一次票才到真直链
 *   - 最终 CDN 要 Origin 头，只给 UA/Referer 会 403
 * ------------------------------------------------------------------ */

const PLAY_HEADERS = {
    'User-Agent': UA,
    Referer: site + '/',
    Origin: site,
};

const XHR_HEADERS = {
    'User-Agent': UA,
    Referer: site + '/',
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
};

function absUrl(u) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return site + s;
    return site + '/' + s;
}

async function request(reqUrl, headers = {}, retry = 2) {
    let lastErr;
    for (let i = 0; i <= retry; i++) {
        try {
            const resp = await axios.get(reqUrl, {
                headers: { 'User-Agent': UA, Referer: site + '/', ...headers },
                timeout: 25000,
                responseType: 'text',
                transformResponse: [(d) => d],
                maxRedirects: 5,
                validateStatus: (s) => s >= 200 && s < 400,
            });
            return resp.data;
        } catch (e) {
            lastErr = e;
            const code = e && e.response ? e.response.status : 0;
            if (code >= 400 && code < 500 && code !== 429) break;
            await new Promise((r) => setTimeout(r, 400 * (i + 1)));
        }
    }
    throw lastErr;
}

/* ---------------------------- 列表 ---------------------------- */

function parseVods($) {
    const videos = [];
    const seen = {};
    $('.video-card').each((_, element) => {
        const card = $(element);
        const thumb = card.find('a.video-card__thumbnail').first();
        const titleLink = card.find('a.video-card__title').first();
        const href = thumb.attr('href') || titleLink.attr('href') || '';
        const idMatch = href.match(/\/video\/(\d+)/);
        if (!idMatch) return;
        const id = idMatch[1];
        if (seen[id]) return;
        seen[id] = 1;

        const name = (titleLink.attr('title') || titleLink.text() || '').replace(/\s+/g, ' ').trim();
        if (!name) return;

        const img = card.find('img').first();
        const pic = img.attr('data-front-lazy-src') || img.attr('src') || '';

        // "FHD01:56:04" → 01:56:04
        const detailText = card.find('.video-card__details').text().trim();
        const durMatch = detailText.match(/\d{1,2}:\d{2}(?::\d{2})?/);

        videos.push({
            vod_id: id,
            vod_name: name,
            vod_pic: absUrl(pic),
            vod_remarks: durMatch ? durMatch[0] : '',
        });
    });
    return videos;
}

function pageInfo($, page) {
    const nums = [];
    let hasNext = false;
    $('.pagination a, .pagination__link').each((_, el) => {
        const a = $(el);
        const href = a.attr('href') || '';
        const text = a.text().trim();
        const m = href.match(/[?&]page=(\d+)/);
        if (m) nums.push(parseInt(m[1], 10));
        if (/next|›|»/i.test(text) || /next/i.test(a.attr('rel') || '')) hasNext = true;
    });
    const max = nums.length ? Math.max(...nums) : 0;
    let pagecount;
    if (max > page + 1) pagecount = max;            // 有末页链接（分类页常见）
    else if (hasNext) pagecount = page + 1;         // 只给到下一页，就让它继续往后滚
    else pagecount = page;
    if (pagecount < page) pagecount = page;
    return pagecount;
}

async function getClasses() {
    const classes = [
        { type_id: 'new', type_name: '最新更新' },
        { type_id: 'popular', type_name: '本周热门' },
        { type_id: 'most_viewed', type_name: '最多观看' },
        { type_id: 'most_liked', type_name: '最多点赞' },
    ];
    try {
        const $ = load(await request(site + '/categories'));
        $('a.category-card').each((_, el) => {
            const href = $(el).attr('href') || '';
            const m = href.match(/\/category\/([a-z0-9-]+)/i);
            const name = $(el).find('.category-card__name').text().trim() || $(el).find('img').attr('alt') || '';
            if (!m || !name) return;
            classes.push({ type_id: 'cat:' + m[1], type_name: name });
        });
    } catch (e) {
        /* 分类页失败时保留基础入口 */
    }
    return classes;
}

/* ---------------------------- 详情 ---------------------------- */

function readWatchConfig(html) {
    const m = String(html).match(/<script id="watch-config" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) return null;
    try {
        const cfg = JSON.parse(m[1].trim());
        if (!cfg || !cfg.playback || !cfg.playback.endpoint) return null;
        return {
            endpoint: cfg.playback.endpoint,
            ticket: cfg.playback.ticket || '',
            poster: cfg.videoPoster || '',
            title: cfg.videoTitle || '',
        };
    } catch (e) {
        return null;
    }
}

async function normalizeId(raw) {
    let id = String(raw || '').trim();
    if (!id) return '';
    if (id.indexOf('$') >= 0) id = id.split('$').pop();

    // 页面链接 / 直链都先抠 id
    let m = id.match(/\/video\/(\d+)/);
    if (m) return m[1];
    if (/^\d+$/.test(id)) return id;
    if (/^https?:\/\//i.test(id)) return id;

    // 番号（SSIS-806 之类）→ 搜索反查
    const wd = id.replace(/\s+/g, ' ').trim();
    const $ = load(await request(site + '/search?q=' + encodeURIComponent(wd)));
    const href = $('.video-card a[href*="/video/"]').first().attr('href') || '';
    m = href.match(/\/video\/(\d+)/);
    return m ? m[1] : '';
}

/* ---------------------------- 稿件 ---------------------------- */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = await getClasses();
    const $ = load(await request(site + '/main'));
    return { class: classes, list: parseVods($), filters: {} };
}

async function category(inReq, _outResp) {
    const tid = String((inReq.body && inReq.body.id) || 'new');
    const page = parseInt(inReq.body && inReq.body.page) || 1;

    let url;
    if (tid.indexOf('cat:') === 0) {
        url = `${site}/category/${encodeURIComponent(tid.slice(4))}?page=${page}`;
    } else if (tid === 'popular') {
        url = `${site}/videos?sort=popular_week&page=${page}`;
    } else if (tid === 'most_viewed') {
        url = `${site}/videos?sort=most_viewed&page=${page}`;
    } else if (tid === 'most_liked') {
        url = `${site}/videos?sort=most_liked&page=${page}`;
    } else {
        url = `${site}/videos?page=${page}`;
    }

    const $ = load(await request(url));
    const list = parseVods($);
    return { page, pagecount: pageInfo($, page), list };
}

async function detail(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    const id = await normalizeId(raw);
    if (!id || !/^\d+$/.test(id)) return { list: [] };

    const html = await request(`${site}/video/${id}`);
    const $ = load(html);
    const cfg = readWatchConfig(html);

    const name = ($('h1').first().text().trim() || (cfg && cfg.title) || '').replace(/\s+/g, ' ').trim();

    let pic = '';
    const og = $('meta[property="og:image"]').attr('content');
    if (og) pic = absUrl(og);
    else if (cfg && cfg.poster) pic = absUrl(cfg.poster);
    else pic = absUrl($('video#front-player').attr('poster') || '');

    const typeName = $('a[href*="/category/"]').first().text().trim();

    const tags = [];
    $('a[href*="/actress/"]').each((_, el) => {
        const t = $(el).text().trim();
        if (t && t.length <= 40 && tags.indexOf(t) < 0) tags.push(t);
    });

    return {
        list: [{
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: (name.match(/\b(20\d{2})\b/) || [])[1] || '',
            vod_area: 'JP',
            vod_remarks: '',
            type_name: typeName,
            vod_content: $('meta[name="description"]').attr('content') || name,
            vod_play_from: 'Javtiful',
            vod_play_url: `正片$${id}`,
            vod_tag: tags.slice(0, 8).join(','),
        }],
    };
}

/* ------------------------- 播放（本次修复重点） ------------------------- */

// endpoint / 直链都短命，做一层短缓存，避免同一个片子连续播反复换票
const cache = new Map();
function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expireAt) {
        cache.delete(key);
        return null;
    }
    return hit.value;
}
function cacheSet(key, value, ttlMs) {
    if (cache.size > 300) cache.clear();
    cache.set(key, { value, expireAt: Date.now() + ttlMs });
}

/** POST 换票：拿到 sources（兼容旧版 body 里带 ticket 的形态） */
async function fetchSources(cfg, retried) {
    const endpoint = absUrl(cfg.endpoint);
    let resp;
    try {
        resp = await axios.post(endpoint, cfg.ticket ? 'ticket=' + encodeURIComponent(cfg.ticket) : '', {
            headers: XHR_HEADERS,
            timeout: 20000,
            responseType: 'text',
            transformResponse: [(d) => d],
            validateStatus: () => true,
        });
    } catch (e) {
        throw new Error('playback request failed: ' + e.message);
    }

    let data = {};
    try {
        data = typeof resp.data === 'string' ? JSON.parse(resp.data) : resp.data;
    } catch (e) {
        data = {};
    }

    // 票据过期：服务端给 renewTicket，换新的 endpoint 再来一次
    if (resp.status === 409 && data && data.renewTicket && !retried) {
        return fetchSources({ endpoint: '/playback/token=' + data.renewTicket, ticket: '' }, true);
    }

    if (resp.status < 200 || resp.status >= 300 || !data || !data.success || !Array.isArray(data.sources) || !data.sources.length) {
        const msg = (data && data.message) || ('HTTP ' + resp.status);
        const err = new Error('playback: ' + msg);
        err.noSource = resp.status === 200 || resp.status === 404 || resp.status === 422;
        throw err;
    }

    return data.sources
        .filter((s) => s && s.src)
        .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
}

/** 二次换票：/playback/token=xxx → 302 → cdn 直链 */
async function resolveMedia(src) {
    const full = absUrl(src);
    if (!/\/playback\/token=/i.test(full)) return full;

    const r = await axios.get(full, {
        headers: { ...PLAY_HEADERS, Range: 'bytes=0-1' },
        maxRedirects: 0,
        timeout: 20000,
        responseType: 'arraybuffer',
        validateStatus: () => true,
    });
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
        return absUrl(r.headers.location);
    }
    if (r.status === 200 || r.status === 206) return full;
    throw new Error('resolve media failed: HTTP ' + r.status);
}

async function play(inReq, _outResp) {
    const raw = String((inReq.body && (inReq.body.id || inReq.body.url)) || '').trim();

    // 客户端把 play 返回的直链原样丢回来
    if (/^https?:\/\//i.test(raw) && !/\/video\/\d+/.test(raw)) {
        return { parse: 0, url: raw, header: PLAY_HEADERS };
    }

    const id = await normalizeId(raw);
    if (!id || !/^\d+$/.test(id)) return { parse: 0, url: '', header: PLAY_HEADERS };

    const cached = cacheGet('play:' + id);
    if (cached) return { parse: 0, url: cached, header: PLAY_HEADERS };

    try {
        const html = await request(`${site}/video/${id}`);
        const cfg = readWatchConfig(html);
        if (!cfg) throw new Error('watch-config missing');

        const sources = await fetchSources(cfg, false);

        // 优先 mp4，其次 m3u8
        const mp4 = sources.find((s) => !/mpegurl|\.m3u8/i.test(s.type || s.src));
        const picked = mp4 || sources[0];
        const url = await resolveMedia(picked.src);

        cacheSet('play:' + id, url, 5 * 60 * 1000);
        return { parse: 0, url, header: PLAY_HEADERS };
    } catch (e) {
        // 片子确实没资源（未发售 / 上游没收录）：返回空，让详情标「暂无」
        return { parse: 0, url: '', header: PLAY_HEADERS };
    }
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.key || body.keyword || '').trim();
    const page = parseInt(body.page) || 1;
    if (!wd) return { page, pagecount: 1, list: [] };

    const url = `${site}/search?q=${encodeURIComponent(wd)}${page > 1 ? '&page=' + page : ''}`;
    const $ = load(await request(url));
    return { page, pagecount: pageInfo($, page), list: parseVods($) };
}

/* ------------------------------------------------------------------
 * 媒体中转（可选兜底）：客户端不支持自定义请求头时，用这个地址播。
 *   /proxy?url=<encodeURIComponent(直链)> [&referer=...]
 * 服务端补上 Origin / Referer，再按 Range 透传。
 * ------------------------------------------------------------------ */
async function proxyHandler(inReq, reply) {
    const target = decodeURIComponent(String((inReq.query && inReq.query.url) || '').trim());
    if (!/^https?:\/\//i.test(target)) {
        return reply.code(404).type('text/plain').send('');
    }

    const headers = {
        'User-Agent': UA,
        Referer: String(inReq.query.referer || site + '/'),
        Origin: site,
        Accept: '*/*',
    };
    if (inReq.headers.range) headers.Range = inReq.headers.range;

    try {
        const r = await axios.get(target, {
            headers,
            responseType: 'stream',
            timeout: 60000,
            maxRedirects: 5,
            validateStatus: () => true,
        });
        if (r.status >= 400) {
            if (r.data && r.data.destroy) r.data.destroy();
            return reply.code(r.status).type('text/plain').send('');
        }

        reply
            .header('Access-Control-Allow-Origin', '*')
            .header('Accept-Ranges', 'bytes')
            .type(r.headers['content-type'] || 'application/octet-stream')
            .code(r.status === 206 ? 206 : 200);

        if (r.headers['content-range']) reply.header('Content-Range', r.headers['content-range']);
        if (r.headers['content-length']) reply.header('Content-Length', r.headers['content-length']);

        return reply.send(r.data);
    } catch (e) {
        return reply.code(502).type('text/plain').send('');
    }
}

export default {
    meta: {
        key: 'javtiful',
        name: '🌸Javtiful',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
        fastify.get('/proxy', proxyHandler);
    },
};
