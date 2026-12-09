import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://www.papalah.com';
const MEDIA_BASE = 'https://media.sslah.com';

/* ------------------------------------------------------------------
 * 站点说明（2026-12 实测）
 *   1) PHP 服务端渲染，列表/详情/搜索都是纯 HTML，axios + cheerio 直接抠
 *   2) 列表卡片：div.item > a[href="v/{id}/{slug}"]，缩略图 a 上有 title
 *   3) 分页：?&page=N（首页）、hot?&sort=&page=N、tag/{tag}?&page=N
 *   4) 搜索：/?&q={关键词}&page=N（中文直接搜，不用转 slug）
 *   5) 播放地址：详情页内联一段混淆脚本
 *        const _pool  = ["videos%2", "Ffa%2Ffa", ...];
 *        const _order = [0,7,4,5,6,3,2,1];
 *        let _s=''; for(i..) _s += _pool[_order.indexOf(i)];
 *        decodeURIComponent(_s).replace('_xxxxx','')
 *      → https://media.sslah.com/videos/fa/fac4....mp4
 *      pool / order 名字每次随机，元素顺序也打乱；有时带完整域名，有时只有路径
 *      （只有路径时补 MEDIA_BASE）。直链无签名、无防盗链，实测 206/200 都能拉。
 * ------------------------------------------------------------------ */

const cache = new Map();
const CACHE_TTL = 30 * 60 * 1000;

function cacheGet(k) {
    const v = cache.get(k);
    if (!v) return null;
    if (Date.now() - v.t > CACHE_TTL) { cache.delete(k); return null; }
    return v.v;
}
function cacheSet(k, v) {
    if (cache.size > 500) cache.clear();
    cache.set(k, { v, t: Date.now() });
}

async function request(reqUrl, headers = {}, retry = 2) {
    let lastErr;
    for (let i = 0; i <= retry; i++) {
        try {
            const resp = await axios.get(reqUrl, {
                headers: {
                    'User-Agent': UA,
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                    Referer: site + '/',
                    ...headers,
                },
                timeout: 25000,
                responseType: 'text',
                transformResponse: [(d) => d],
                maxRedirects: 5,
            });
            return resp.data;
        } catch (e) {
            lastErr = e;
            const code = e && e.response ? e.response.status : 0;
            if (code >= 400 && code < 500) break;
            await new Promise((r) => setTimeout(r, 500 * (i + 1)));
        }
    }
    throw lastErr;
}

function absUrl(u) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return site + s;
    return site + '/' + s;
}

/** 从任何链接里抽作品 id */
function pickId(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const pats = [
        /\/v\/(\d+)/i,
        /\/embed\/(\d+)/i,
        /^v\/(\d+)/i,
        /^embed\/(\d+)/i,
    ];
    for (const p of pats) {
        const m = s.match(p);
        if (m) return m[1];
    }
    const m = s.match(/(\d{2,})/);
    return m ? m[1] : s.replace(/[^\d]/g, '');
}

/* ------------------------- 播放地址还原 ------------------------- */

function safeJsonArray(text) {
    try {
        const a = JSON.parse(text);
        if (Array.isArray(a)) return a;
    } catch (e) { /* 尝试单引号 */ }
    try {
        const a = JSON.parse(text.replace(/'/g, '"'));
        if (Array.isArray(a)) return a;
    } catch (e) { /* ignore */ }
    return null;
}

/**
 * 详情页把播放地址用「字符串池 + 顺序数组」打乱后写在脚本里。
 * 这里只取 decodeURIComponent 之前那小段，按同样规则还原，不跑页面脚本。
 */
function extractPlayUrl(html) {
    const src = String(html || '');

    // 形态 0：有的页面直接写了 src
    const direct = src.match(/<source[^>]+src=["'](https?:\/\/[^"']+?\.(?:mp4|m3u8)[^"']*)["']/i);
    if (direct) return direct[1];

    const anchor = src.indexOf('decodeURIComponent');
    if (anchor < 0) return '';

    // 只截 decodeURIComponent 往前的一段，避免撞到页面上别的数组
    const head = src.slice(Math.max(0, anchor - 5000), anchor);
    const arrRe = /(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(\[[^\[\]]*\])\s*;/g;
    const found = [];
    let m;
    while ((m = arrRe.exec(head))) {
        const arr = safeJsonArray(m[1]);
        if (arr && arr.length) found.push(arr);
    }
    if (found.length < 2) return '';

    let pool = null;
    let order = null;

    // 从后往前找：离 decodeURIComponent 最近的那两个就是
    for (let i = found.length - 1; i >= 0; i--) {
        const a = found[i];
        const allNum = a.every((x) => typeof x === 'number' || /^\d+$/.test(String(x)));
        if (allNum) {
            if (!order) order = a.map((x) => parseInt(x, 10));
        } else if (a.every((x) => typeof x === 'string' || typeof x === 'number')) {
            if (!pool) pool = a.map((x) => String(x));
        }
        if (pool && order) break;
    }
    if (!pool || !order) return '';
    if (pool.length !== order.length) return '';

    // 页面逻辑：out[_order[i]] = pool[i]
    const out = new Array(order.length).fill('');
    for (let k = 0; k < order.length; k++) {
        const idx = order[k];
        if (idx >= 0 && idx < out.length) out[idx] = pool[k];
    }

    let url = '';
    try {
        url = decodeURIComponent(out.join(''));
    } catch (e) {
        url = out.join('');
    }

    // 去掉拼进去的垃圾后缀，例如 ...mp4_eea251
    const tail = src.slice(anchor, anchor + 600).match(/\.replace\(\s*['"]([^'"]*)['"]\s*,\s*['"]['"]\s*\)/);
    if (tail && tail[1]) url = url.replace(tail[1], '');

    url = url.trim();
    if (!url) return '';
    if (url.startsWith('//')) return 'https:' + url;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith('/')) return MEDIA_BASE + url;
    // 只有路径：videos/fa/xxx.mp4
    if (/\.(mp4|m3u8)(\?|$)/i.test(url)) return MEDIA_BASE + '/' + url.replace(/^\/+/, '');
    return '';
}

/* --------------------------- 列表解析 --------------------------- */

function parseVods($) {
    const videos = [];
    const seen = {};

    $('a[href]').each((_, el) => {
        const a = $(el);
        const href = a.attr('href') || '';
        const idm = href.match(/\/v\/(\d+)(?:\/|$)/) || href.match(/^v\/(\d+)(?:\/|$)/);
        if (!idm) return;
        const id = idm[1];
        if (seen[id]) return;

        let name = (a.attr('title') || '').trim();
        if (!name) name = (a.find('[data-name]').first().attr('data-name') || '').trim();
        if (!name) name = (a.find('.v-name, .tb-name, h2, h3').first().text() || '').trim();
        if (!name) name = (a.find('img').first().attr('alt') || '').trim();
        if (!name) return;

        seen[id] = 1;

        let pic = (a.find('[data-thumb]').first().attr('data-thumb') || '').trim();
        if (!pic) pic = (a.find('img').first().attr('src') || '').trim();
        if (!pic) pic = (a.find('img').first().attr('data-src') || '').trim();
        if (!pic) pic = (a.find('source').first().attr('srcset') || a.find('[data-srcset]').first().attr('data-srcset') || '').trim();
        if (pic && pic.indexOf('loading.gif') >= 0) pic = '';
        if (pic && pic.indexOf(' ') > 0) pic = pic.split(' ')[0];

        let dur = (a.find('[data-duration]').first().attr('data-duration') || '').trim();
        if (!dur) dur = (a.find('.v-duration, .tb-dur').first().text() || '').trim();
        if (!dur) {
            const t = a.attr('data-duration') || '';
            if (t) dur = t;
        }

        let views = '';
        const footer = a.closest('.item, .tb-row, li, .v-related-item').find('.item-footer, .tb-meta').text().trim();
        if (footer) {
            const vm = footer.match(/([\d.,]+[kKmM]?)\s*(?:次)?觀看/);
            if (vm) views = vm[1];
        }

        const item = {
            vod_id: id,
            vod_name: name,
            vod_pic: absUrl(pic),
            vod_remarks: dur,
        };
        if (views) item.vod_douban_score = '';
        videos.push(item);
    });

    return videos;
}

function maxPage($) {
    let max = 0;
    $('a[href]').each((_, el) => {
        const href = $(el).attr('href') || '';
        const m = href.match(/[?&]page=(\d+)/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
    });
    if (!max) {
        const body = $.html() || '';
        const re = /[?&]page=(\d+)/g;
        let m;
        while ((m = re.exec(body))) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
    }
    return max;
}

/* --------------------------- 分类 --------------------------- */

let classCache = null;

async function getClasses() {
    if (classCache && Date.now() - classCache.t < CACHE_TTL) return classCache.v;

    const classes = [
        { type_id: 'new', type_name: '最新上架' },
        { type_id: 'hot', type_name: '熱門' },
    ];

    try {
        const html = await request(site + '/tag-list');
        const $ = load(html);
        $('.tag-list a.tag-item, a.tag-item').each((_, el) => {
            const a = $(el);
            const href = a.attr('href') || '';
            const m = href.match(/tag\/([^/?#]+)/);
            if (!m) return;
            const tag = decodeURIComponent(m[1]);
            const name = (a.attr('title') || a.find('.title').text() || tag).trim();
            if (!name) return;
            if (classes.some((c) => c.type_id === 'tag:' + tag)) return;
            classes.push({ type_id: 'tag:' + tag, type_name: name });
        });
    } catch (e) {
        // 分类获取失败时保留基础入口
    }

    const result = classes.slice(0, 60);
    classCache = { v: result, t: Date.now() };
    return result;
}

/* --------------------------- 接口 --------------------------- */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = await getClasses();
    const html = await request(site + '/');
    const $ = load(html);

    return {
        class: classes,
        list: parseVods($),
        filters: {
            duration: [
                { key: '1', name: '1星期內' },
                { key: '2', name: '2星期內' },
                { key: '3', name: '1個月內' },
                { key: '4', name: '3個月內' },
                { key: '5', name: '半年內' },
                { key: '6', name: '1年內' },
            ],
            length: [
                { key: '1', name: '<4分鐘' },
                { key: '2', name: '5-10分鐘' },
                { key: '3', name: '11-30分鐘' },
            ],
        },
    };
}

function buildQuery(page, filters) {
    const qs = [];
    const dur = filters && (filters.duration || filters.area);
    const len = filters && (filters.length || filters.year);
    if (dur) qs.push('duration=' + encodeURIComponent(dur));
    if (len) qs.push('length=' + encodeURIComponent(len));
    qs.push('page=' + page);
    return qs.join('&');
}

async function category(inReq, _outResp) {
    const tid = String((inReq.body && inReq.body.id) || 'new');
    const page = parseInt(inReq.body && inReq.body.page, 10) || 1;
    const filters = (inReq.body && (inReq.body.filters || inReq.body)) || {};

    let base;
    if (tid.indexOf('tag:') === 0) {
        base = site + '/tag/' + encodeURIComponent(tid.slice(4));
    } else if (tid === 'hot') {
        base = site + '/hot';
    } else {
        base = site + '/';
    }

    const url = base + '?&' + buildQuery(page, filters);
    const html = await request(url);
    const $ = load(html);
    const list = parseVods($);

    let pagecount = maxPage($);
    if (!pagecount || pagecount < page) pagecount = list.length > 0 ? page + 1 : page;

    return { page, pagecount, list, limit: list.length };
}

async function detail(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    const id = pickId(raw);
    if (!id) return { list: [] };

    let html;
    try {
        html = await request(site + '/v/' + id);
    } catch (e) {
        // 不存在的作品站点直接 404
        return { list: [] };
    }
    const $ = load(html);

    let name = ($('h1.page-title').first().text() || '').trim().replace(/\s+/g, ' ');
    if (!name) name = ($('meta[property="og:title"]').attr('content') || '').trim();
    if (!name || name.indexOf('啪啪啦') === 0) {
        const og = ($('meta[property="og:title"]').attr('content') || '').trim();
        if (og) name = og;
    }
    if (!name) return { list: [] };

    const pic = absUrl($('meta[property="og:image"]').attr('content') || '');
    const desc = ($('meta[property="og:description"]').attr('content') || '').trim();

    const dateStr = ($('meta[property="video:release_date"]').attr('content') || '').trim();
    const year = (dateStr.match(/(\d{4})/) || [])[1] || '';

    let dur = '';
    const dl = $('.v-label [data-duration]').first().attr('data-duration');
    if (dl) dur = dl;
    if (!dur) {
        const sec = parseInt($('meta[property="video:duration"]').attr('content') || '0', 10);
        if (sec > 0) {
            const h = Math.floor(sec / 3600);
            const mnt = Math.floor((sec % 3600) / 60);
            const s = sec % 60;
            dur = (h > 0 ? h + ':' : '') + String(mnt).padStart(2, '0') + ':' + String(s).padStart(2, '0');
        }
    }

    const tags = [];
    $('.v-keywords a').each((_, el) => {
        const t = $(el).text().trim();
        if (t && tags.indexOf(t) < 0 && tags.length < 10) tags.push(t);
    });

    let playUrl = '';
    try {
        playUrl = extractPlayUrl(html);
    } catch (e) {
        playUrl = '';
    }

    return {
        list: [{
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: year,
            vod_area: 'TW',
            vod_lang: 'zh',
            vod_remarks: dur,
            vod_content: desc,
            vod_tag: tags.join(','),
            vod_play_from: 'Papalah',
            vod_play_url: playUrl ? ('正片$' + playUrl) : ('正片$' + id),
        }],
    };
}

async function play(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    const header = { 'User-Agent': UA, Referer: site + '/' };

    if (/^https?:\/\//i.test(raw) && /\.(mp4|m3u8)(\?|$)/i.test(raw)) {
        return { parse: 0, url: raw, header };
    }

    const id = pickId(raw);
    if (!id) return { parse: 0, url: '', header };

    const cached = cacheGet('p:' + id);
    if (cached) return { parse: 0, url: cached, header };

    try {
        const html = await request(site + '/v/' + id);
        const url = extractPlayUrl(html);
        if (url) {
            cacheSet('p:' + id, url);
            return { parse: 0, url, header };
        }
    } catch (e) {
        // 落到下面的空返回
    }

    return { parse: 0, url: '', header };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.key || body.keyword || '').trim();
    const page = parseInt(body.page, 10) || 1;
    if (!wd) return { list: [] };

    const url = site + '/?&q=' + encodeURIComponent(wd) + '&page=' + page;
    const html = await request(url);
    const $ = load(html);

    // 站点搜不到时会显示 .no-record，后面那批是「你可能有兴趣」的推荐位，不算搜索结果
    if ($('.no-record').length > 0) {
        return { page: 1, pagecount: 1, list: [] };
    }

    const list = parseVods($);

    let pagecount = maxPage($);
    if (!pagecount || pagecount < page) pagecount = list.length > 0 ? page + 1 : page;

    return { page, pagecount, list };
}

/* --------------------------- 媒体中转 --------------------------- */

async function proxyHandler(inReq, reply) {
    const target = decodeURIComponent(String((inReq.query && inReq.query.url) || '').trim());
    if (!/^https?:\/\//i.test(target)) {
        return reply.code(404).type('text/plain').send('');
    }

    const headers = { 'User-Agent': UA, Referer: site + '/', Accept: '*/*' };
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
            return reply.code(r.status).type('text/plain').send('');
        }

        const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
        for (const h of passthrough) {
            if (r.headers[h]) reply.header(h, r.headers[h]);
        }

        return reply
            .header('Access-Control-Allow-Origin', '*')
            .code(r.status === 206 ? 206 : 200)
            .send(r.data);
    } catch (e) {
        return reply.code(502).type('text/plain').send('');
    }
}

export default {
    meta: {
        key: 'papalah',
        name: '🌸Papalah',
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
