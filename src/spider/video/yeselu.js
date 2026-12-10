import axios from 'axios';

/* ------------------------------------------------------------------
 * 站点：夜撸吧（https://www.gqzfdni.vip）
 *
 * 这个站是前端渲染的 SPA（/assets/app.js），页面里没有视频数据，
 * 所有内容都走同域 JSON 接口，全部公开、无需登录、无需 Cookie、无签名：
 *
 *   GET /api/home                    首页区块（轮播 + 多个视频列表）
 *   GET /api/video/latest?page=      最新
 *   GET /api/video/popular?page=     热门
 *   GET /api/category/list?categoryId=&page=&sortBy=&sortOrder=
 *   GET /api/search?keyword=&page=
 *   GET /api/video/detail?id=        详情（含 episodes 全部分集）
 *   GET /api/video/hls.m3u8?videoId=&episodeNo=&ct=   直接返回 m3u8
 *
 * 播放：m3u8 是动态生成的播放列表，里面是绝对地址的分片（多数是
 * v.xbduanju2026.com / 2608.xbv2608.com 这类 CDN），不校验 Referer，
 * 部分片源是 AES-128（key 也在同目录、绝对地址、可直接拉），标准 HLS
 * 播放器会自己取 key。接口响应头带 access-control-allow-origin: *，
 * 浏览器里的 hls.js 也能直连，不需要本地中转。
 * ------------------------------------------------------------------ */

const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// 站点换域名只改这一处（或用环境变量 SITE_BASE 覆盖）
const site = (process.env.SITE_BASE || 'https://www.gqzfdni.vip').replace(/\/+$/, '');

const PAGE_SIZE = 24;

/* ------------------------------ HTTP ------------------------------ */

async function request(path, params = {}, retry = 2) {
    let lastErr;
    for (let i = 0; i <= retry; i++) {
        try {
            const resp = await axios.get(site + path, {
                params,
                headers: {
                    'User-Agent': UA,
                    Accept: 'application/json, text/plain, */*',
                    Referer: site + '/index',
                    Origin: site,
                },
                timeout: 20000,
                validateStatus: () => true,
            });
            const data = typeof resp.data === 'string' ? safeJson(resp.data) : resp.data;
            if (!data) throw new Error('empty response');
            if (data.code !== 1) throw new Error(data.msg || data.message || 'api error');
            return data.data;
        } catch (e) {
            lastErr = e;
            if (i < retry) await sleep(300 * (i + 1));
        }
    }
    throw lastErr;
}

function safeJson(s) {
    try {
        return JSON.parse(s);
    } catch (e) {
        return null;
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 工具 ------------------------------ */

function absUrl(u) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return site + s;
    return site + '/' + s;
}

/** 秒 → mm:ss / h:mm:ss */
function fmtDuration(secs) {
    const n = parseInt(secs, 10);
    if (!n || n < 0) return '';
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = n % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 构造某一集的 m3u8 地址（detail 里的 currentEpisode.playUrl 就是这个模板） */
function hlsUrl(videoId, episodeNo) {
    return `${site}/api/video/hls.m3u8?videoId=${encodeURIComponent(videoId)}&episodeNo=${episodeNo}&ct=`;
}

function playHeader() {
    return { 'User-Agent': UA, Referer: site + '/', Origin: site };
}

/* ------------------------------ 列表映射 ------------------------------ */

function toVod(v) {
    if (!v || !v.id) return null;
    const a = v.access || {};
    let remarks = fmtDuration(v.durationSecs);
    if (a.canWatchFull === false) {
        if (a.needVip) remarks = (remarks ? remarks + ' ' : '') + 'VIP';
        else if (a.needPurchase) remarks = (remarks ? remarks + ' ' : '') + '付费';
        else if (a.needLogin) remarks = (remarks ? remarks + ' ' : '') + '登录';
    }
    return {
        vod_id: String(v.id),
        vod_name: v.title || '',
        vod_pic: absUrl(v.coverUrl || v.thumbnailUrl || ''),
        vod_remarks: remarks,
        vod_year: (v.createdAt || '').slice(0, 4),
        vod_content: '',
    };
}

function pushVod(list, seen, v) {
    const vod = toVod(v);
    if (!vod || seen[vod.vod_id]) return;
    seen[vod.vod_id] = 1;
    list.push(vod);
}

function paged(list, total, page) {
    const size = PAGE_SIZE;
    const pagecount = Math.max(1, Math.ceil((Number(total) || 0) / size));
    return { page, pagecount, limit: size, total: Number(total) || 0, list };
}

/* ------------------------------ 分类 ------------------------------ */

let classCache = { at: 0, data: null };

async function getClasses() {
    if (classCache.data && Date.now() - classCache.at < 10 * 60 * 1000) {
        return classCache.data;
    }

    const classes = [
        { type_id: 'latest', type_name: '最新视频' },
        { type_id: 'popular', type_name: '热门视频' },
    ];
    const seen = { latest: 1, popular: 1 };

    try {
        const init = await request('/api/init');
        const menus = Array.isArray(init && init.menus) ? init.menus : [];
        for (const m of menus) {
            if (!m || m.hidden || m.disabled) continue;
            const mm = String(m.path || '').match(/^\/category\/(\d+)$/);
            if (!mm) continue;
            const tid = 'cat-' + mm[1];
            if (seen[tid]) continue;
            const name = String(m.label || '').trim() || '分类 ' + mm[1];
            seen[tid] = 1;
            classes.push({ type_id: tid, type_name: name });
        }
    } catch (e) {
        // 分类拉取失败时至少保留最新 / 热门
    }

    classCache = { at: Date.now(), data: classes };
    return classes;
}

const SORTS = [
    { key: 'created_at-desc', name: '最新' },
    { key: 'created_at-asc', name: '最早' },
    { key: 'views_count-desc', name: '最多播放' },
    { key: 'views_count-asc', name: '最少播放' },
    { key: 'like_count-desc', name: '最多点赞' },
    { key: 'like_count-asc', name: '最少点赞' },
];

/** filters 允许三种写法：sortBy/sortOrder、filters.sort、filters.sortBy */
function readSort(body) {
    const f = (body && body.filters) || {};
    let sortBy = body.sortBy || f.sortBy || '';
    let sortOrder = body.sortOrder || f.sortOrder || '';
    const sort = body.sort || f.sort || '';
    if (!sortBy && sort) {
        const p = String(sort).split('-');
        sortBy = p[0] || '';
        sortOrder = p[1] || '';
    }
    if (!sortBy) sortBy = 'created_at';
    if (!sortOrder) sortOrder = 'desc';
    if (!/^(created_at|views_count|like_count)$/.test(sortBy)) sortBy = 'created_at';
    sortOrder = /^asc$/i.test(sortOrder) ? 'asc' : 'desc';
    return { sortBy, sortOrder };
}

/* ------------------------------ 接口 ------------------------------ */

async function init(_inReq, _outResp) {
    return { class: await getClasses(), filters: {} };
}

async function home(_inReq, _outResp) {
    const classes = await getClasses();
    const data = await request('/api/home');
    const sections = Array.isArray(data && data.sections) ? data.sections : [];

    const list = [];
    const seen = {};
    for (const s of sections) {
        if (!s || s.type !== 'video_list') continue;
        const items = Array.isArray(s.data)
            ? s.data
            : Array.isArray(s.data && s.data.items)
            ? s.data.items
            : [];
        for (const it of items) pushVod(list, seen, it);
    }

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || 'latest').trim();
    const page = Math.max(1, parseInt(inReq.body && inReq.body.page, 10) || 1);

    let data;
    let tid = raw.toLowerCase();

    if (tid === 'latest' || tid === 'new' || tid === '') {
        data = await request('/api/video/latest', { page, pageSize: PAGE_SIZE });
    } else if (tid === 'popular' || tid === 'hot') {
        data = await request('/api/video/popular', { page, pageSize: PAGE_SIZE });
    } else {
        let cid = tid;
        if (cid.startsWith('cat-')) cid = cid.slice(4);
        else if (cid.startsWith('cat:')) cid = cid.slice(4);
        else cid = cid.replace(/^\/category\//, '');
        if (!/^\d+$/.test(cid)) throw new Error('bad category id: ' + raw);

        const { sortBy, sortOrder } = readSort(inReq.body || {});
        data = await request('/api/category/list', {
            categoryId: cid,
            page,
            pageSize: PAGE_SIZE,
            sortBy,
            sortOrder,
        });
    }

    const items = (data && data.list) || [];
    const list = [];
    const seen = {};
    for (const it of items) pushVod(list, seen, it);

    const res = paged(list, data && data.total, page);
    const name = (data && (data.categoryName || data.categoryTypeName)) || '';
    res.filters = { sort: SORTS.map((s) => ({ ...s })) };
    if (name) res.type_name = name;
    return res;
}

/** 从各种形态的 id 里解析出作品数字 id：数字 / video/123 / 完整链接 / 第1集$xxx / 番号 */
async function resolveVideoId(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';

    // 第1集$xxx、正片$xxx
    const dollar = s.lastIndexOf('$');
    if (dollar >= 0 && dollar < s.length - 1) s = s.slice(dollar + 1).trim();

    if (/^https?:\/\//i.test(s)) {
        const m = s.match(/\/video\/(\d+)/);
        if (m) return m[1];
        const q = s.match(/[?&]id=(\d+)/);
        if (q) return q[1];
    }

    const mv = s.match(/\/video\/(\d+)/);
    if (mv) return mv[1];

    if (/^\d+$/.test(s)) return s;

    // 番号（SSIS-806 / abc123）→ 搜索反查
    if (/[a-z]/i.test(s)) {
        try {
            const data = await request('/api/search', { keyword: s, page: 1, pageSize: 24 });
            const items = (data && data.list) || [];
            if (!items.length) return '';
            const norm = s.toUpperCase().replace(/[\s_]/g, '-');
            const hit =
                items.find((v) => String(v.title || '').toUpperCase().includes(norm)) || items[0];
            return hit && hit.id ? String(hit.id) : '';
        } catch (e) {
            return '';
        }
    }

    return '';
}

async function detail(inReq, _outResp) {
    const id = await resolveVideoId(inReq.body && (inReq.body.id || inReq.body.url));
    if (!id) return { list: [] };

    let d;
    try {
        d = await request('/api/video/detail', { id });
    } catch (e) {
        return { list: [] };
    }
    if (!d || !d.id) return { list: [] };

    const access = d.access || {};
    const cats = Array.isArray(d.categories) ? d.categories.map((c) => c.name).filter(Boolean) : [];
    const actors = Array.isArray(d.actors)
        ? d.actors.map((a) => a.name || a.actorName || '').filter(Boolean)
        : [];
    const issuers = Array.isArray(d.issuers) ? d.issuers.map((a) => a.name || '').filter(Boolean) : [];
    const tags = Array.isArray(d.tags) ? d.tags.map((t) => t.name || '').filter(Boolean) : [];

    // 分集：episodes 是全集清单；少数作品没有 episodes 时退回 currentEpisode
    const eps = [];
    if (Array.isArray(d.episodes) && d.episodes.length) {
        for (const e of d.episodes) {
            const no = parseInt(e.episodeNo, 10);
            if (Number.isFinite(no) && no > 0) eps.push({ no, dur: e.durationSecs });
        }
    }
    if (!eps.length && d.currentEpisode) {
        eps.push({ no: parseInt(d.currentEpisode.episodeNo, 10) || 1, dur: d.currentEpisode.durationSecs });
    }
    eps.sort((a, b) => a.no - b.no);

    const playParts = eps.map((e) => {
        const name = d.episodeCount > 1 ? `第${e.no}集` : '正片';
        return `${name}$${hlsUrl(d.id, e.no)}`;
    });

    let remarks = d.episodeCount > 1 ? `共${d.episodeCount}集` : fmtDuration(d.durationSecs);
    if (access.canWatchFull === false) {
        const flag = access.needVip ? 'VIP' : access.needPurchase ? '付费' : access.needLogin ? '需登录' : '试看';
        remarks = (remarks ? remarks + ' ' : '') + flag;
    }

    const fullTitle = d.title || '';

    return {
        list: [
            {
                vod_id: String(d.id),
                vod_name: fullTitle,
                vod_pic: absUrl(d.coverUrl || d.thumbnailUrl || ''),
                vod_year: String(d.year || (d.createdAt || '').slice(0, 4) || ''),
                vod_area: d.area || '',
                vod_lang: d.lang || '',
                vod_remarks: remarks,
                type_name: cats[0] || '',
                vod_content: d.description || fullTitle,
                vod_actor: actors.join(','),
                vod_director: issuers.join(','),
                vod_tag: tags.join(','),
                vod_pubdate: d.createdAt || '',
                vod_play_from: '夜撸吧',
                vod_play_url: playParts.join('#') || `正片$${hlsUrl(d.id, 1)}`,
            },
        ],
    };
}

async function play(inReq, _outResp) {
    const body = inReq.body || {};
    let raw = String(body.id || body.url || body.play || '').trim();

    if (!raw) return { parse: 0, url: '', header: playHeader() };

    // 已经是完整 m3u8 地址：拆出 videoId / episodeNo，按当前域名重建
    if (/^https?:\/\//i.test(raw) || raw.startsWith('/api/video/hls')) {
        const vid = raw.match(/[?&]videoId=(\d+)/);
        const ep = raw.match(/[?&]episodeNo=(\d+)/);
        if (vid) return { parse: 0, url: hlsUrl(vid[1], ep ? ep[1] : 1), header: playHeader() };
        return { parse: 0, url: raw, header: playHeader() };
    }

    // 第1集$xxx
    let epNo = 1;
    const dollar = raw.lastIndexOf('$');
    if (dollar >= 0) {
        const head = raw.slice(0, dollar);
        const m = head.match(/(\d+)/);
        if (m) epNo = parseInt(m[1], 10) || 1;
        raw = raw.slice(dollar + 1).trim();
    }

    const id = await resolveVideoId(raw);
    if (!id) return { parse: 0, url: '', header: playHeader() };

    let target = hlsUrl(id, epNo);

    // 校验一下这一集是否真的有片源，没有就退回第 1 集 / 当前集
    try {
        const d = await request('/api/video/detail', { id });
        const nums = Array.isArray(d && d.episodes) ? d.episodes.map((e) => parseInt(e.episodeNo, 10)) : [];
        if (nums.length && !nums.includes(epNo)) {
            const cur = d.currentEpisode ? parseInt(d.currentEpisode.episodeNo, 10) : 1;
            epNo = nums.includes(cur) ? cur : nums[0];
            target = hlsUrl(id, epNo);
        }
    } catch (e) {
        // 详情失败了也不要紧，直接用原始地址
    }

    return {
        parse: 0,
        url: target,
        header: playHeader(),
        episodes: epNo,
    };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.key || body.keyword || '').trim();
    const page = Math.max(1, parseInt(body.page, 10) || 1);
    if (!wd) return { page, pagecount: 1, limit: PAGE_SIZE, total: 0, list: [] };

    let data;
    try {
        data = await request('/api/search', { keyword: wd, page, pageSize: PAGE_SIZE });
    } catch (e) {
        return { page, pagecount: 1, limit: PAGE_SIZE, total: 0, list: [] };
    }

    const items = (data && data.list) || [];
    const list = [];
    const seen = {};
    for (const it of items) pushVod(list, seen, it);

    return paged(list, data && data.total, page);
}

/* ------------------------------------------------------------------
 * 媒体中转（可选）：本站 m3u8 与分片都不校验 Referer、且带 CORS，
 * 正常播放器直接用 /play 返回的地址即可。个别客户端会强制要求
 * Referer / 自定义头，或者跨域取分片被拦时，用这个兜底。
 * 用法：/proxy?url=<encodeURIComponent(地址)>
 * ------------------------------------------------------------------ */
async function proxyHandler(inReq, reply) {
    const target = decodeURIComponent(String((inReq.query && inReq.query.url) || '').trim());
    if (!/^https?:\/\//i.test(target)) {
        return reply.code(400).type('text/plain').send('');
    }

    const headers = { 'User-Agent': UA, Accept: '*/*', Referer: site + '/' };
    if (inReq.headers.range) headers.Range = inReq.headers.range;

    try {
        const r = await axios.get(target, {
            headers,
            responseType: 'arraybuffer',
            timeout: 60000,
            maxRedirects: 5,
            validateStatus: () => true,
        });
        if (r.status >= 400) return reply.code(r.status).type('text/plain').send('');

        const ct = r.headers['content-type'] || 'application/octet-stream';
        if (r.headers['content-range']) reply.header('Content-Range', r.headers['content-range']);
        if (r.headers['accept-ranges']) reply.header('Accept-Ranges', r.headers['accept-ranges']);

        return reply
            .header('Access-Control-Allow-Origin', '*')
            .type(ct)
            .code(r.status === 206 ? 206 : 200)
            .send(Buffer.from(r.data));
    } catch (e) {
        return reply.code(502).type('text/plain').send('');
    }
}

export default {
    meta: {
        key: 'yeluba',
        name: '🌸夜撸吧',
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
