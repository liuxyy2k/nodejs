import axios from 'axios';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// 站点外壳（过浏览器校验用），接口本身在另一个域名上
const SITE = 'https://acz.aczei9t.com:51888';
const CHANNEL = 'llsjb2z';
const PAGE_SIZE = 24;

// 接口域名兜底（正常情况下会从站点配置里拿最新列表）
const API_BASES = [
    'https://920xs.xn--xlq56d.xn--fiqs8s',
    'https://whx.whxhnim.com:25118',
    'https://0b8.0b81am8.com:25118',
    'https://u1a.u1ai696.com:25118',
    'https://ag5.ag5slj5.com:51888',
];

// 播放清单域名兜底
const VIDEO_HOSTS = [
    'https://dnxs2.xn--xlq56d.xn--fiqs8s',
    'https://qgd.qgdannc.com:50000',
    'https://cov.covxzsg.com:50000',
    'https://qjn.qjndx67.com:50000',
    'https://zae.zaes9x.com:51000',
    'https://zae.zae6zm.com:51000',
    'https://z6p.z6p4ee.com:51000',
];

const HTML_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};

const API_HEADERS = {
    'User-Agent': UA,
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': SITE + '/',
    'Origin': SITE,
};

// 播放清单必须带站点来源，缺了直接 403
const PLAY_HEADERS = {
    'User-Agent': UA,
    'Accept': '*/*',
    'Referer': SITE + '/',
    'Origin': SITE,
};

// ───────────────────────── 通用工具 ─────────────────────────

// 接口返回体是 key + base64url(XOR) 的结构，解一层就是 JSON
function decryptPayload(data, key) {
    let t = String(data).replace(/[\r\n\s]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (t.length % 4)) % 4;
    if (pad > 0) t += '='.repeat(pad);
    const buf = Buffer.from(t, 'base64');
    const kb = Buffer.from(String(key), 'utf8');
    if (!kb.length) throw new Error('响应缺少解密 key');
    const out = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ kb[i % kb.length];
    return JSON.parse(out.toString('utf8'));
}

function unwrap(node) {
    if (node && typeof node === 'object') {
        if (typeof node.data === 'string' && typeof node.key === 'string') {
            let inner;
            try {
                inner = decryptPayload(node.data, node.key);
            } catch (e) {
                return node;
            }
            const merged = { ...node, data: unwrap(inner) };
            return Object.prototype.hasOwnProperty.call(node, 'code') ? merged : merged.data;
        }
        if (Array.isArray(node)) return node.map(unwrap);
        const out = {};
        for (const k of Object.keys(node)) out[k] = unwrap(node[k]);
        return out;
    }
    return node;
}

function cleanText(s) {
    return String(s ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// ───────────────────────── 站点配置（含线路域名） ─────────────────────────

let sessionCache = { value: null, at: 0 };
const SESSION_TTL = 10 * 60 * 1000;

// 首页 HTML 里的接口域名是 base64 + 单字节 XOR 混淆的，配置接口全挂时用它兜底
function decodeApiUrlsFromHtml(html) {
    const m = String(html).match(/atob\("([^"]+)"\),c=>c\.charCodeAt\(0\)\),k=new TextEncoder\(\)\.encode\("([^"]+)"\)/);
    if (!m) return [];
    try {
        const data = Buffer.from(m[1], 'base64');
        const key = Buffer.from(m[2], 'utf8');
        const out = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i += 1) out[i] = data[i] ^ key[i % key.length];
        const arr = JSON.parse(out.toString('utf8'));
        return Array.isArray(arr) ? arr.map((u) => String(u).replace(/\/+$/, '')).filter(Boolean) : [];
    } catch (e) {
        return [];
    }
}

async function bootstrapApiBases() {
    try {
        const r = await axios.get(SITE + '/home', { headers: HTML_HEADERS, timeout: 20000, validateStatus: () => true, responseType: 'text', maxRedirects: 5 });
        const list = decodeApiUrlsFromHtml(r.data);
        if (list.length) return list;
    } catch (e) {
        /* 忽略 */
    }
    return [];
}

async function getSession(force = false) {
    if (!force && sessionCache.value && Date.now() - sessionCache.at < SESSION_TTL) return sessionCache.value;

    let bases = API_BASES.slice();
    const value = {
        apiUrls: bases,
        videoHosts: VIDEO_HOSTS.slice(),
        imageBase: '',
        cdnId: 4,
        imgMode: 'js',
    };

    // 配置接口挂在任一接口域名上都能取到，逐个试
    for (let round = 0; round < 2; round += 1) {
        for (const base of bases) {
            try {
                const r = await axios.get(base + '/api/v2/home/public/aed/site/channel', {
                    params: { channel: CHANNEL },
                    headers: API_HEADERS,
                    timeout: 15000,
                    validateStatus: () => true,
                });
                if (r.status !== 200) continue;
                const body = unwrap(r.data);
                const cfg = body && body.data ? body.data : body;
                if (!cfg || !cfg.channelCode) continue;

                if (Array.isArray(cfg.apiUrls) && cfg.apiUrls.length) value.apiUrls = cfg.apiUrls.map(String);
                if (Array.isArray(cfg.videoUrlCdns) && cfg.videoUrlCdns.length) value.videoHosts = cfg.videoUrlCdns.map(String);
                if (cfg.cdnId) value.cdnId = cfg.cdnId;
                if (cfg.imgShowType) value.imgMode = cfg.imgShowType === 'js' ? 'js' : 'raw';
                value.apiBase = base;

                sessionCache = { value, at: Date.now() };
                return value;
            } catch (e) {
                /* 换下一个域名 */
            }
        }
        // 全都失败：从首页把接口域名重新解一遍再试一轮
        const fresh = await bootstrapApiBases();
        if (!fresh.length) break;
        bases = fresh;
        value.apiUrls = fresh;
    }

    sessionCache = { value, at: Date.now() };
    return value;
}

// ───────────────────────── 接口请求 ─────────────────────────

async function apiRequest(path, params = {}, opt = {}) {
    const s = await getSession();
    const bases = (opt.bases && opt.bases.length ? opt.bases : s.apiUrls).slice();
    const headers = { ...API_HEADERS };
    if (opt.token) headers.Authorization = 'Bearer ' + opt.token;

    let lastErr = null;
    for (const base of bases) {
        try {
            const url = base.replace(/\/+$/, '') + path;
            const r = opt.method === 'POST'
                ? await axios.post(url, opt.body || {}, { params: { ...params, channel: CHANNEL }, headers: { ...headers, 'Content-Type': 'application/json' }, timeout: opt.timeout || 20000, validateStatus: () => true })
                : await axios.get(url, { params: { ...params, channel: CHANNEL }, headers, timeout: opt.timeout || 20000, validateStatus: () => true });
            if (r.status !== 200) {
                lastErr = new Error('接口返回 ' + r.status);
                continue;
            }
            const body = unwrap(r.data);
            if (body && typeof body === 'object' && body.code && body.code !== 200) {
                lastErr = new Error(body.message || '接口错误 ' + body.code);
                if (body.code === 401) break;
                continue;
            }
            return body;
        } catch (e) {
            lastErr = e;
        }
    }
    throw lastErr || new Error('接口不可用');
}

// ───────────────────────── 游客登录 / 图片签名 ─────────────────────────

let tokenCache = { token: '', exp: 0 };

async function getToken(force = false) {
    if (!force && tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
    const crypto = await import('node:crypto');
    const fp = crypto.createHash('sha256').update('aczei-' + Math.random() + Date.now()).digest('hex');
    const body = await apiRequest('/api-user/v2/login/fingerprint', {}, {
        method: 'POST',
        body: { channel: CHANNEL, fingerPrint: fp },
    });
    const data = (body && body.data) || {};
    const token = data.accessToken || '';
    if (!token) throw new Error('登录失败');
    const ttl = parseInt(data.accessTokenTtl, 10) || 1800;
    tokenCache = { token, exp: Date.now() + Math.max(ttl - 120, 60) * 1000 };
    return token;
}

const imageBaseCache = { value: '', at: 0 };

async function getImageBase() {
    if (imageBaseCache.value && Date.now() - imageBaseCache.at < SESSION_TTL) return imageBaseCache.value;
    const s = await getSession();
    const pick = (list) => {
        for (const it of list || []) {
            const u = it && (it.picUrl || it.picVideoUrl);
            if (u) return String(u).replace(/\/+$/, '');
        }
        return '';
    };
    let base = '';
    for (const path of ['/api/v2/home/public/cdn/image/index', '/api/v2/home/public/cdn/index']) {
        try {
            const body = await apiRequest(path, {});
            base = pick(body && body.data && body.data.list);
            if (base) break;
        } catch (e) {
            /* 换下一个 */
        }
    }
    if (!base) base = s.videoHosts[0] || '';
    imageBaseCache.value = base;
    imageBaseCache.at = Date.now();
    return base;
}

// 封面是加密文件（.enc），必须用 .enc.js 变体 + 签名路径才能拿到真图
async function signThumbs(thumbs) {
    const uniq = [...new Set(thumbs.filter(Boolean))];
    if (!uniq.length) return new Map();

    const s = await getSession();
    const mode = s.imgMode === 'js' ? '.js' : '.raw';
    const bucket = 'bucket-01';
    const paths = uniq.map((t) => bucket + (String(t).startsWith('/') ? t : '/' + t) + mode);

    const map = new Map();
    try {
        const token = await getToken();
        const base = await getImageBase();
        const body = await apiRequest('/api/v2/home/user/cdn/sign', {}, {
            method: 'POST',
            token,
            body: { paths },
        });
        const list = (body && body.data && body.data.list) || [];
        for (const it of list) {
            if (!it || !it.path || !it.url) continue;
            const raw = String(it.path).replace(new RegExp(mode.replace('.', '\\.') + '$'), '');
            const key = raw.startsWith(bucket) ? raw.slice(bucket.length) : raw;
            map.set(key, base + '/' + String(it.url).replace(/^\/+/, ''));
        }
    } catch (e) {
        /* 签名失败就把原图直链给出去，起码不空着 */
    }

    const out = new Map();
    for (const t of uniq) {
        const signed = map.get(String(t).startsWith('/') ? String(t) : '/' + t);
        out.set(t, signed || '');
    }
    return out;
}

// ───────────────────────── 列表 ─────────────────────────

function toVodList(items, picMap) {
    const list = [];
    for (const it of items || []) {
        if (!it || it.id === undefined || it.id === null) continue;
        const created = String(it.createdAt || '');
        const remarkParts = [];
        if (it.classifyTitles) remarkParts.push(String(it.classifyTitles).split(',').slice(0, 2).join('/'));
        if (it.labelTitles) remarkParts.push(String(it.labelTitles).split(',').slice(0, 1).join(''));
        list.push({
            vod_id: String(it.id),
            vod_name: cleanText(it.title) || '未命名',
            vod_pic: (picMap && picMap.get(it.thumb)) || '',
            vod_remarks: remarkParts.filter(Boolean).join(' · ') || created.slice(0, 10),
            vod_year: created.slice(0, 4),
            vod_content: cleanText(it.content || ''),
            vod_play_from: '噜噜视频',
            vod_play_url: `正片$${it.id}`,
        });
    }
    return list;
}

async function buildVodList(items) {
    const thumbs = (items || []).map((it) => it && it.thumb).filter(Boolean);
    let picMap = new Map();
    if (thumbs.length) {
        try {
            picMap = await signThumbs(thumbs);
        } catch (e) {
            picMap = new Map();
        }
    }
    return toVodList(items, picMap);
}

async function fetchList(page, type, typeId, limit) {
    const params = { page, limit, type, videoType: 'long' };
    if (typeId !== undefined && typeId !== null && String(typeId) !== '' && String(typeId) !== '0') params.typeId = typeId;
    const body = await apiRequest('/api/v2/home/public/video/list', params);
    const data = (body && body.data) || {};
    return { list: data.list || [], total: parseInt(data.total, 10) || 0 };
}

// ───────────────────────── 分类 ─────────────────────────

const FIXED_CLASSES = [
    { type_id: 'last', type_name: '最新' },
    { type_id: 'hot', type_name: '最热' },
    { type_id: 'good', type_name: '推荐' },
];

let cateCache = { value: null, at: 0 };

async function getCategories() {
    if (cateCache.value && Date.now() - cateCache.at < 30 * 60 * 1000) return cateCache.value;
    let arr = [];
    try {
        const body = await apiRequest('/api/v2/home/public/video/cate/list', { type: 'long' });
        const list = (body && body.data && body.data.list) || [];
        arr = list
            .filter((it) => it && it.id !== undefined)
            .map((it) => ({ type_id: 'cate:' + it.id, type_name: String(it.title || '').trim() }));
    } catch (e) {
        arr = [];
    }
    const value = [...FIXED_CLASSES, ...arr];
    cateCache = { value, at: Date.now() };
    return value;
}

// ───────────────────────── 接口 ─────────────────────────

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const [classes, res] = await Promise.all([
        getCategories().catch(() => FIXED_CLASSES.slice()),
        fetchList(1, 'last', null, PAGE_SIZE).catch(() => ({ list: [], total: 0 })),
    ]);

    let items = res.list;
    if (!items.length) {
        const fb = await fetchList(1, 'hot', null, PAGE_SIZE).catch(() => ({ list: [] }));
        items = fb.list;
    }

    return {
        class: classes,
        filters: {},
        list: await buildVodList(items.slice(0, PAGE_SIZE)),
    };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    let tid = String(body.id ?? body.tid ?? body.type_id ?? 'last').trim();
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!tid || tid === 'all' || tid === '0') tid = 'last';
    if (/^https?:\/\//i.test(tid)) {
        const m = tid.match(/\/category\/([^/?#]+)/);
        tid = m ? decodeURIComponent(m[1]) : 'last';
    }
    if (tid.startsWith('tid:')) tid = tid.slice(4);

    let type = 'last';
    let typeId = null;
    if (tid.startsWith('cate:')) {
        type = 'cate';
        typeId = tid.slice(5);
    } else if (['last', 'hot', 'good'].includes(tid)) {
        type = tid;
    } else if (/^\d+$/.test(tid)) {
        type = 'cate';
        typeId = tid;
    }

    const { list, total } = await fetchList(page, type, typeId, PAGE_SIZE);
    const pagecount = total > 0 ? Math.ceil(total / PAGE_SIZE) : page + (list.length >= PAGE_SIZE ? 1 : 0);

    return {
        page,
        pagecount: Math.max(pagecount, 1),
        limit: PAGE_SIZE,
        total: total || pagecount * PAGE_SIZE,
        list: await buildVodList(list),
    };
}

function parseId(raw) {
    let s = String(raw ?? '').trim();
    if (Array.isArray(raw)) s = String(raw[0] ?? '').trim();
    if (!s) return '';
    if (s.includes('$$$')) s = s.split('$$$').pop() || '';
    if (s.includes('$$')) s = s.split('$$').pop() || '';
    if (s.includes('$')) s = s.slice(s.lastIndexOf('$') + 1);
    s = s.trim();
    const m = s.match(/(\d{1,10})/);
    return m ? m[1] : '';
}

async function detail(inReq, _outResp) {
    const body = inReq.body || {};
    const id = parseId(body.id ?? body.url ?? body.vod_id ?? '');
    if (!id) return { list: [] };

    let res = null;
    try {
        res = await apiRequest('/api/v2/home/public/video/long/detail', { id });
    } catch (e) {
        return { list: [] };
    }
    const d = (res && res.data) || null;
    if (!d || !d.id) return { list: [] };

    const pieces = [];
    if (d.classifyTitles) pieces.push('分类：' + String(d.classifyTitles).split(',').join('、'));
    if (d.labelTitles) pieces.push('标签：' + String(d.labelTitles).split(',').join('、'));
    if (d.actor) pieces.push('演员：' + cleanText(d.actor));
    if (d.author) pieces.push('来源：' + d.author);
    if (d.createdAt) pieces.push('发布：' + String(d.createdAt).slice(0, 10));
    if (d.point) pieces.push('评分：' + d.point);
    const content = cleanText(d.content || '');
    if (content) pieces.push(content);

    let pic = '';
    if (d.thumb) {
        try {
            const m = await signThumbs([d.thumb]);
            pic = m.get(d.thumb) || '';
        } catch (e) {
            pic = '';
        }
    }

    return {
        list: [{
            vod_id: String(d.id),
            vod_name: cleanText(d.title) || '未命名',
            vod_pic: pic,
            vod_year: String(d.createdAt || '').slice(0, 4),
            vod_remarks: String(d.classifyTitles || '').split(',').slice(0, 2).join('/'),
            vod_content: pieces.join('\n'),
            vod_play_from: '噜噜视频',
            vod_play_url: `正片$${d.id}`,
        }],
    };
}

async function playlistOk(url) {
    try {
        const r = await axios.get(url, {
            headers: PLAY_HEADERS,
            timeout: 8000,
            validateStatus: () => true,
            responseType: 'text',
            maxRedirects: 3,
        });
        return r.status === 200 && /^#EXTM3U/.test(String(r.data || '').trim());
    } catch (e) {
        return false;
    }
}

async function play(inReq, _outResp) {
    const body = inReq.body || {};
    const id = parseId(body.id ?? body.url ?? body.play ?? body.vod_id ?? '');
    if (!id) throw new Error('缺少视频 id');

    const s = await getSession();
    const token = await getToken().catch(() => '');
    const res = await apiRequest('/api/v2/home/user/video/play/url', { id }, { token: token || undefined });
    const d = (res && res.data) || {};
    const master = d.masterUrl || '';
    if (!master) throw new Error('取不到播放地址');

    let path = d.p720Url || d.p480Url || master;

    // 清单挂在独立的线路域名上（跟接口域名不是同一个），逐个试到能出真清单为止
    const hosts = (s.videoHosts && s.videoHosts.length ? s.videoHosts : VIDEO_HOSTS).slice();
    const candidates = [];
    for (const h of hosts.slice(0, 4)) {
        const base = String(h).replace(/\/+$/, '');
        candidates.push(base + path);
        if (d.masterUrl && d.masterUrl !== path) candidates.push(base + d.masterUrl);
    }
    for (const h of hosts.slice(0, 2)) {
        const base = String(h).replace(/\/+$/, '');
        for (const p of [d.p720Url, d.masterUrl]) {
            if (p) candidates.push(base + p);
        }
    }

    let picked = '';
    for (const url of candidates.slice(0, 8)) {
        if (!url) break;
        if (await playlistOk(url)) {
            picked = url;
            break;
        }
    }

    if (!picked) {
        // 服务端这个出口被限时也照给客户端试，别把整条播放掐死
        picked = String(hosts[0] || VIDEO_HOSTS[0]).replace(/\/+$/, '') + (d.p720Url || master);
    }

    return {
        parse: 1,
        url: picked,
        header: { ...PLAY_HEADERS },
    };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd ?? body.keyword ?? body.w ?? body.search ?? '').trim();
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!wd) return { page, pagecount: 1, list: [] };

    let res = null;
    try {
        res = await apiRequest('/api/v2/home/public/video/search', {
            keyword: wd,
            page,
            limit: PAGE_SIZE,
            videoType: 'long',
        });
    } catch (e) {
        return { page, pagecount: 1, limit: PAGE_SIZE, total: 0, list: [] };
    }
    const data = (res && res.data) || {};
    const list = data.list || [];
    const total = parseInt(data.total, 10) || 0;
    const pagecount = total > 0 ? Math.ceil(total / PAGE_SIZE) : page + (list.length >= PAGE_SIZE ? 1 : 0);

    return {
        page,
        pagecount: Math.max(pagecount, 1),
        limit: PAGE_SIZE,
        total: total || pagecount * PAGE_SIZE,
        list: await buildVodList(list),
    };
}

export default {
    meta: {
        key: 'aczei',
        name: '🍑噜噜视频',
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
