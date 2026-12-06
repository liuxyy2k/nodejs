/**
 * 偷心视频 (txvideo.online) 采集模块
 * 格式：hipy / AppleCMS-JS —— export default { meta, api }
 *
 * 站点特性（实测 2026-12）：
 *  - Next.js App Router，服务端渲染 HTML，无门禁、无登录、无签名票据，axios + cheerio 直接抠。
 *  - 播放地址直接写在页面里（JSON-LD 的 contentUrl + 播放器组件 src），不需要调接口换票。
 *  - HLS 为 AES-128（EXT-X-KEY: enc.key，同目录相对路径），播放器走标准 HLS 即可解。
 *  - 列表页每页 30 条（/videos 首页每页 60 条），分页 pager 里有 "1 / 656" 这样的总页数。
 *  - 短剧：/drama/{id} 是剧集详情，分集在 aside.watch-side 的 a.drama-ep -> /play/{dramaId}/{partId}，
 *    每集 m3u8 是 <hash>-{集号}/index.m3u8，序号可推算。
 */
import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://txvideo.online';

const http = axios.create({
    timeout: 15000,
    maxRedirects: 5,
    headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.5',
        'Referer': site + '/',
    },
    validateStatus: (s) => s >= 200 && s < 400,
});

/* ---------------------------------------------------------------- 基础工具 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 带重试的 GET，默认返回 HTML 字符串；404 返回 null */
async function request(url, { retry = 2 } = {}) {
    let lastErr = null;
    for (let i = 0; i <= retry; i += 1) {
        try {
            const resp = await http.get(url);
            if (resp.status === 200) return resp.data;
            if (resp.status === 404) return null;
            lastErr = new Error('HTTP ' + resp.status);
        } catch (err) {
            lastErr = err;
            // 404 直接当没内容，别重试
            if (err?.response?.status === 404) return null;
        }
        if (i < retry) await sleep(400 * (i + 1));
    }
    throw lastErr || new Error('request failed: ' + url);
}

function absUrl(u) {
    if (!u) return '';
    const s = String(u).trim();
    if (s.startsWith('//')) return 'https:' + s;
    if (s.startsWith('http')) return s;
    return site + (s.startsWith('/') ? s : '/' + s);
}

const cache = new Map();
const CACHE_TTL = 120 * 1000;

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
    if (cache.size > 800) cache.clear();
    cache.set(key, { t: Date.now(), v });
}

/** 从任意字符串里揪出 m3u8（页面里可能带 JSON 转义的反斜杠） */
function findM3u8(html) {
    if (!html) return '';
    const m = String(html).match(/https?:\/\/[^\s"'\\<>]+?\.m3u8[^\s"'\\<>]*/);
    return m ? m[0] : '';
}

/** 第 N 集地址：/xxx-hash-1/index.m3u8 -> /xxx-hash-N/index.m3u8 */
function epUrl(base, n) {
    if (!base) return '';
    if (/-1\/index\.m3u8$/.test(base)) return base.replace(/-1\/index\.m3u8$/, `-${n}/index.m3u8`);
    return '';
}

/** ISO 时间转 2026-11-10 */
function isoDate(s) {
    if (!s) return '';
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

/* ---------------------------------------------------------------- 解析：列表 */

function parsePageCount($, fallback) {
    const txt = ($('.pager-link.is-current').first().text() || '').replace(/\s+/g, ' ').trim();
    const m = txt.match(/(\d+)\s*\/\s*(\d+)/);
    if (m) {
        const n = parseInt(m[2], 10);
        if (Number.isFinite(n) && n > 0) return n;
    }
    // 兜底：看下一页链接
    const next = $('a.pager-link').filter((_, el) => ($(el).text() || '').includes('下一页')).first().attr('href');
    const pm = next && next.match(/[?&]page=(\d+)/);
    if (pm) return parseInt(pm[1], 10);
    return fallback || 1;
}

function parseVods($) {
    const out = [];
    const seen = new Set();

    $('article.media-card').each((_, el) => {
        const $el = $(el);
        const a = $el.find('a.media-card-link').first();
        const href = (a.attr('href') || '').trim();
        if (!href) return;

        let vodId = '';
        let kind = '';
        let m = href.match(/^\/videos\/(\d+)/);
        if (m) {
            vodId = m[1];
            kind = 'video';
        } else if ((m = href.match(/^\/drama\/(\d+)/))) {
            vodId = m[1];
            kind = 'drama';
        } else {
            // /comic/xxx 之类纯图文，没播放源，丢掉
            return;
        }

        const img = a.find('img').first();
        const pic = absUrl(img.attr('src') || img.attr('data-src') || img.attr('data-original') || img.attr('data-lazy-src') || '');
        const name = (
            $el.find('.media-card-title h3').first().text()
            || a.attr('title')
            || img.attr('alt')
            || ''
        ).trim();
        if (!name) return;

        const tag = ($el.find('.media-card-tag').first().text() || '').trim();
        const key = kind + ':' + vodId;
        if (seen.has(key)) return;
        seen.add(key);

        out.push({
            vod_id: key,
            vod_name: name,
            vod_pic: pic,
            vod_remarks: kind === 'drama' ? '短剧' : (tag || ''),
        });
    });

    return out;
}

/* ---------------------------------------------------------------- 解析：详情 */

function parseJsonLd($) {
    const out = {};
    $('script[type="application/ld+json"]').each((_, el) => {
        try {
            const obj = JSON.parse($(el).text());
            const list = Array.isArray(obj) ? obj : [obj];
            for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                if (item['@type'] === 'VideoObject' || item.contentUrl) {
                    Object.assign(out, item);
                }
            }
        } catch (e) {
            /* 页面里可能有非 JSON 的 ld 块，忽略 */
        }
    });
    return out;
}

/** 普通视频详情 */
async function detailVideo(id) {
    const html = await request(`${site}/videos/${id}`);
    if (!html) return null;

    const $ = load(html);
    const ld = parseJsonLd($);

    const name = ($('h1.video-title').first().text() || ld.name || '').trim();
    const pic = absUrl(ld.thumbnailUrl || $('meta[property="og:image"]').attr('content') || '');
    const playUrl = ld.contentUrl && /\.m3u8/.test(ld.contentUrl) ? ld.contentUrl : findM3u8(html);
    const tags = $('.video-chips a').map((_, el) => $(el).text().trim()).get().filter(Boolean);

    return {
        vod_id: 'video:' + id,
        vod_name: name,
        vod_pic: pic,
        vod_year: isoDate(ld.uploadDate).slice(0, 4),
        vod_pubdate: isoDate(ld.uploadDate),
        vod_content: ($('meta[name="description"]').attr('content') || ld.description || '').trim(),
        vod_type_name: tags[0] || '',
        vod_tag: tags.join(','),
        vod_play_from: 'TXVideo',
        vod_play_url: playUrl ? `正片$${playUrl}` : '',
        vod_remarks: playUrl ? '' : '暂无片源',
        _kind: 'video',
        _play: playUrl ? [playUrl] : [],
    };
}

/** 校验一个 m3u8 能不能拉（只取头部一小段） */
async function probeM3u8(url) {
    if (!url) return false;
    try {
        const resp = await http.get(url, { headers: { Range: 'bytes=0-1023' }, validateStatus: (s) => s >= 200 && s < 400 });
        const body = typeof resp.data === 'string' ? resp.data : '';
        return resp.status < 400 && /#EXTM3U/.test(body);
    } catch (e) {
        return false;
    }
}

/** 短剧详情：分集地址走序号推算，推算不成立再逐集抓播放页 */
async function detailDrama(id) {
    const html = await request(`${site}/drama/${id}`);
    if (!html) return null;

    const $ = load(html);
    const ld = parseJsonLd($);

    const name = ($('h1.video-title').first().text() || ld.name || '').trim();
    const pic = absUrl(ld.thumbnailUrl || $('meta[property="og:image"]').attr('content') || '');
    const tags = $('.video-chips a').map((_, el) => $(el).text().trim()).get().filter(Boolean);

    let base = ld.contentUrl && /\.m3u8/.test(ld.contentUrl) ? ld.contentUrl : findM3u8(html);

    // 分集：aside 里的 a.drama-ep，按 DOM 顺序就是集号
    const eps = [];
    $('aside.watch-side a.drama-ep').each((_, el) => {
        const href = $(el).attr('href') || '';
        const m = href.match(/^\/play\/\d+\/(\d+)/);
        if (m) eps.push(m[1]);
    });

    const total = eps.length || 1;
    const urls = [];

    if (base && epUrl(base, total)) {
        // 先验第一集和最后一集，规律成立就全用推算，省一串请求
        const okFirst = await probeM3u8(epUrl(base, 1));
        const okLast = total === 1 ? okFirst : await probeM3u8(epUrl(base, total));
        if (okFirst && okLast) {
            for (let n = 1; n <= total; n += 1) urls.push(epUrl(base, n));
        }
    }

    if (urls.length !== total) {
        // 兜底：逐集抓播放页取真实地址（限并发，防止把站点打崩）
        urls.length = 0;
        const limit = Math.min(eps.length, 80);
        for (let i = 0; i < limit; i += 4) {
            const batch = eps.slice(i, i + 4);
            const got = await Promise.all(batch.map(async (partId) => {
                try {
                    const page = await request(`${site}/play/${id}/${partId}`, { retry: 1 });
                    return page ? findM3u8(page) : '';
                } catch (e) {
                    return '';
                }
            }));
            urls.push(...got);
        }
        if (!urls.filter(Boolean).length && base) urls.push(base);
    }

    const playable = urls.filter(Boolean);
    const playUrl = playable
        .map((u, i) => `第${i + 1}集$${u}`)
        .join('#');

    return {
        vod_id: 'drama:' + id,
        vod_name: name,
        vod_pic: pic,
        vod_year: isoDate(ld.uploadDate).slice(0, 4),
        vod_pubdate: isoDate(ld.uploadDate),
        vod_content: ($('meta[name="description"]').attr('content') || ld.description || '').trim(),
        vod_type_name: '短剧',
        vod_tag: tags.join(','),
        vod_play_from: 'TXVideo',
        vod_play_url: playUrl,
        vod_remarks: playable.length > 1 ? `共${playable.length}集` : (playable.length ? '' : '暂无片源'),
        _kind: 'drama',
        _play: playable,
    };
}

/** 番号 / 关键词反查 -> vod_id */
async function resolveByKeyword(keyword) {
    const first = await searchOnce(keyword);
    if (first.length) return first[0].vod_id;

    // 带连字符的番号（QQOG-045 / SSIS-806）站内常被拆成两段，拆开再搜一次并核对番号
    const m = keyword.match(/^([A-Za-z]{2,})[-\s_]?(\d{2,})$/);
    if (m) {
        const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const target = norm(keyword);
        const list = await searchOnce(m[1]);
        const hit = list.find((v) => norm(v.vod_name).includes(target));
        if (hit) return hit.vod_id;
        // 只搜字母段再核一次（标题里番号可能写成 LSJAI-AV104 这种多段）
        const loose = list.find((v) => norm(v.vod_name).includes(norm(m[2])));
        if (loose) return loose.vod_id;
    }

    return '';
}

/** 搜索一页，返回卡片列表 */
async function searchOnce(keyword) {
    try {
        const html = await request(`${site}/search?q=${encodeURIComponent(keyword)}`, { retry: 1 });
        if (!html) return [];
        return parseVods(load(html));
    } catch (e) {
        return [];
    }
}

/* ---------------------------------------------------------------- 接口实现 */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = [
        { type_id: 'latest', type_name: '最新影片' },
        { type_id: 'shorts', type_name: '短视频' },
        { type_id: 'dramas', type_name: '热门短剧' },
        { type_id: 'av', type_name: 'AV视频' },
        { type_id: 'adult', type_name: '成人影片' },
        { type_id: 'tag-guochang', type_name: '国产视频' },
        { type_id: 'tag-duanshipin', type_name: '短视频标签' },
        { type_id: 'tag-av', type_name: 'AV标签' },
    ];

    let html = '';
    try {
        html = await request(site + '/');
    } catch (e) {
        return { class: classes, list: [], filters: {} };
    }
    if (!html) return { class: classes, list: [], filters: {} };

    const $ = load(html);
    const list = parseVods($);

    return { class: classes, list, filters: {} };
}

const CATEGORY_MAP = {
    latest: '/videos',
    videos: '/videos',
    shorts: '/shorts',
    dramas: '/dramas',
    drama: '/dramas',
    av: '/m/av',
    adult: '/m/m_0_66679427',
    comic: '/m/m_0_84707477',
    'tag-guochang': '/tags/国产视频',
    'tag-duanshipin': '/tags/短视频',
    'tag-av': '/tags/AV',
};

async function category(inReq, _outResp) {
    const rawId = String(inReq.body.id ?? 'latest').trim() || 'latest';
    const page = Math.max(1, parseInt(inReq.body.page, 10) || 1);

    let path = CATEGORY_MAP[rawId];
    if (!path) {
        if (rawId.startsWith('/')) path = rawId;
        else if (/^tag-(.+)$/.test(rawId)) path = '/tags/' + rawId.replace(/^tag-/, '');
        else if (/^\d+$/.test(rawId)) path = '/videos'; // 纯数字当全部
        else path = '/videos';
    }

    // 去掉旧 page 参数再拼
    path = path.split('?')[0];
    const url = page > 1 ? `${site}${path}?page=${page}` : `${site}${path}`;

    let html = null;
    try {
        html = await request(url);
    } catch (e) {
        return { page, pagecount: page, limit: 30, total: 0, list: [] };
    }
    if (!html) return { page, pagecount: page, limit: 30, total: 0, list: [] };

    const $ = load(html);
    const list = parseVods($);

    // 标签页没有分页器（page 参数无效，翻页返回同一批），别让上层一直翻
    const hasPager = $('.pager-link').length > 0;
    if (!hasPager && page > 1) {
        return { page, pagecount: 1, limit: 0, total: 0, list: [] };
    }
    const pagecount = hasPager ? parsePageCount($, page) : 1;

    return {
        page,
        pagecount: Math.max(page, pagecount),
        limit: list.length,
        total: pagecount * 30,
        list,
    };
}

async function detail(inReq, _outResp) {
    const raw = String(inReq.body.id ?? '').trim();
    if (!raw) return { list: [] };

    const cached = cacheGet('detail:' + raw);
    if (cached) return { list: [cached] };

    let kind = '';
    let id = '';
    let m;

    // 播放串（第1集$https://...）先把尾巴剥掉
    let probe = raw;
    if (probe.includes('$')) probe = probe.split('$').pop();

    if ((m = probe.match(/^drama[:_-]?(\d+)/i))) {
        kind = 'drama';
        id = m[1];
    } else if ((m = probe.match(/^video[:_-]?(\d+)/i))) {
        kind = 'video';
        id = m[1];
    } else if ((m = probe.match(/^(\d+)$/))) {
        id = m[1];
    } else if ((m = probe.match(/^https?:\/\/[^/]*txvideo\.online\/drama\/(\d+)/i))) {
        kind = 'drama';
        id = m[1];
    } else if ((m = probe.match(/^https?:\/\/[^/]*txvideo\.online\/videos\/(\d+)/i))) {
        kind = 'video';
        id = m[1];
    } else if ((m = probe.match(/^https?:\/\/[^/]*txvideo\.online\/play\/(\d+)\/(\d+)/i))) {
        kind = 'drama';
        id = m[1];
    } else if (/^https?:\/\//i.test(probe)) {
        // 别的站外地址，没有可解析的详情
        return { list: [] };
    } else {
        // 番号 / 关键词 -> 站内搜索反查
        const found = await resolveByKeyword(probe);
        if (!found) return { list: [] };
        [kind, id] = found.split(':');
    }

    let vod = null;
    if (kind === 'drama') {
        vod = await detailDrama(id);
    } else if (kind === 'video') {
        vod = await detailVideo(id);
    } else {
        // 纯数字：先按影片找，找不到再按短剧找
        vod = await detailVideo(id);
        if (!vod) {
            vod = await detailDrama(id);
        }
    }

    if (!vod) return { list: [] };

    const publicVod = { ...vod };
    delete publicVod._kind;
    delete publicVod._play;

    cacheSet('detail:' + raw, publicVod);
    cacheSet('detail:' + vod.vod_id, publicVod);
    return { list: [publicVod] };
}

async function play(inReq, _outResp) {
    let raw = String(inReq.body.id ?? '').trim();
    if (!raw) return { parse: 0, url: '', header: {} };

    let idx = 0;
    let m;

    // 第3集$https://...
    if ((m = raw.match(/^第(\d+)集\$/))) {
        idx = parseInt(m[1], 10) - 1;
        raw = raw.split('$').slice(1).join('$');
    }

    // drama:24691#3
    if ((m = raw.match(/^(?:drama|video):(\d+)#(\d+)$/i))) {
        raw = raw.replace(/#\d+$/, '');
        idx = parseInt(m[2], 10) - 1;
    }

    // 多集串：取对应集
    if (raw.includes('#')) {
        const parts = raw.split('#');
        raw = parts[Math.min(Math.max(idx, 0), parts.length - 1)] || parts[0];
        if ((m = raw.match(/^第(\d+)集\$/))) raw = raw.split('$').slice(1).join('$');
        if (raw.includes('$')) raw = raw.split('$').pop();
    } else if (raw.includes('$')) {
        raw = raw.split('$').pop();
    }

    const header = {
        'User-Agent': UA,
        'Referer': site + '/',
        'Origin': site,
    };

    // 已经是直链
    if (/\.m3u8/i.test(raw) || /\.mp4/i.test(raw)) {
        return { parse: 0, url: raw, header };
    }

    // 是 vod_id，现取一次
    const res = await detail({ body: { id: raw } }, null);
    const vod = res.list && res.list[0];
    if (!vod || !vod.vod_play_url) return { parse: 0, url: '', header };

    const eps = vod.vod_play_url.split('#').filter(Boolean);
    const pick = eps[Math.min(Math.max(idx, 0), eps.length - 1)] || eps[0];
    const url = pick.includes('$') ? pick.split('$').pop() : pick;

    return { parse: 0, url, header };
}

async function search(inReq, _outResp) {
    const wd = String(inReq.body.wd ?? inReq.body.key ?? '').trim();
    const page = Math.max(1, parseInt(inReq.body.page, 10) || 1);
    if (!wd) return { page, pagecount: 1, limit: 0, total: 0, list: [] };

    const url = page > 1
        ? `${site}/search?q=${encodeURIComponent(wd)}&page=${page}`
        : `${site}/search?q=${encodeURIComponent(wd)}`;

    let html = null;
    try {
        html = await request(url, { retry: 1 });
    } catch (e) {
        return { page, pagecount: page, limit: 0, total: 0, list: [] };
    }
    if (!html) return { page, pagecount: page, limit: 0, total: 0, list: [] };

    const $ = load(html);
    const list = parseVods($);
    const hasPager = $('.pager-link').length > 0;
    const pagecount = hasPager && list.length ? parsePageCount($, page) : page;

    return {
        page,
        pagecount: Math.max(page, pagecount),
        limit: list.length,
        total: list.length ? pagecount * 30 : 0,
        list,
    };
}

export default {
    meta: {
        key: 'txvideo',
        name: '🌸偷心视频',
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
