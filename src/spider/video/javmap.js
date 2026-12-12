import axios from 'axios';
import { load } from 'cheerio';

/* ------------------------------------------------------------------
 * Javmap (https://javmap.com)
 *
 * 站点是帝国 CMS（EmpireCMS）改的，页面服务端渲染，不需要登录、也没有门禁。
 * 但播放链路是三跳，拿不到就是「详情有内容、点开播不了」：
 *
 *   1) GET  /{slug}/{id}.html
 *          → 页面里 <script>var vid=281493,cid=1;</script>
 *   2) POST /e/DownSys/Player/  (classid=cid&id=vid&pathid=N)
 *          → {"player":"<iframe src=\"https://mmvh02.com/v/xxxx\"></iframe>"}
 *   3) GET  {iframe 地址}
 *          → 第三方播放器（vidhide 系）页面里有一段 Dean Edwards packer 混淆脚本
 *            eval(function(p,a,c,k,e,d){...}('...',36,534,'...'.split('|'),0,{}))
 *            解开后是 var links = {"hls4":"/stream/...","hls2":"https://.../master.m3u8?..."}
 *
 * 两个坑（都踩过并处理了）：
 *   · pathid 不止 0：同一部片会挂 0/1 两条线路，0 常常落在 Cloudflare 防护的
 *     播放器（7mmtv.sx / playmogo.com）或已经解析不到的域名（playereb.com），
 *     而 pathid=1 往往就是能解开的那条 vidhide 线路。所以按 0→4 依次试，
 *     谁先解出来用谁；全都解不出来才返回 parse:1 把 iframe 页交给客户端内嵌。
 *   · links 里 hls4 是「广告线路」：它是本站 /stream/ 的相对路径，播放列表里
 *     全是 tiktok 广告图，真片源在 hls2（CDN 绝对地址）。所以解析完要探一次
 *     播放列表，只认能拉到真实 .ts 分片的那条，hls4 排最后。
 *
 * 接口清单：
 *   GET  /                                        首页（4 个分类各 8 条）
 *   GET  /e/action/ListInfo/index.php?page=N&classid=C   分类（page 从 0 开始）
 *   GET  /popular/index_N.html                    热门榜（page 从 1 开始）
 *   GET  /e/tags/index.php?page=N&tagname=X&line=20&tempid=2   标签
 *   GET  /e/search/?searchget=1&keyboard=K&show=title  搜索 → 302 searchid
 *   GET  /e/search/result/index.php?page=N&searchid=S  搜索结果分页
 *   GET  /{slug}/{id}.html                        详情
 *   POST /e/DownSys/Player/                       播放地址（换 iframe）
 * ------------------------------------------------------------------ */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javmap.com';

const CATS = [
    { cid: 1, slug: 'censored', name: 'CENSORED' },
    { cid: 2, slug: 'uncensored', name: 'UNCENSORED' },
    { cid: 3, slug: 'amateur', name: 'AMATEUR' },
    { cid: 4, slug: 'europe', name: 'EUROPE' },
    { cid: 5, slug: 'chinese-subtitles', name: 'CHINESE-SUB' },
];
const NAME_BY_SLUG = new Map(CATS.map((c) => [c.slug, c.name]));
const CID_BY_SLUG = new Map(CATS.map((c) => [c.slug, c.cid]));

const LIST_PER_PAGE = 20;   // 分类 / 标签 / 首页 每页条数
const SEARCH_PER_PAGE = 12; // 搜索结果每页条数

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 缓存 ---------------- */
const slugCache = new Map();     // id -> 分类 slug
const searchIdCache = new Map(); // show:keyword -> searchid
const playCache = new Map();     // id -> { at, value }
const tagCache = { at: 0, list: [] };

/* ---------------- 基础请求 ---------------- */
async function rawRequest(url, opts = {}) {
    const {
        method = 'GET',
        data = null,
        headers = {},
        retry = 3,
        timeout = 25000,
        maxRedirects = 5,
    } = opts;

    let lastErr;
    for (let i = 0; i <= retry; i++) {
        try {
            const resp = await axios.request({
                url,
                method,
                data,
                headers: { 'User-Agent': UA, Referer: site + '/', ...headers },
                timeout,
                responseType: 'text',
                transformResponse: [(d) => d],
                maxRedirects,
                validateStatus: () => true,
            });
            return resp;
        } catch (e) {
            lastErr = e;
            await sleep(350 * (i + 1));
        }
    }
    throw lastErr || new Error('request failed');
}

/** 取文本；404 / 4xx 返回 null（站点对不存在的 id 直接 404） */
async function request(url, opts = {}) {
    const resp = await rawRequest(url, opts);
    const code = resp.status;
    if (code === 404) return null;
    if (code >= 200 && code < 300) return resp.data;
    if (code >= 300 && code < 400) return null;
    if (code >= 400 && code < 500) return null;
    return null;
}

function absUrl(u, base = site) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    if (s.startsWith('/')) return base.replace(/\/$/, '') + s;
    return base.replace(/\/$/, '') + '/' + s;
}

/* ---------------- 列表解析 ---------------- */
function rememberSlug(id, slug) {
    if (id && slug && !slugCache.has(String(id))) slugCache.set(String(id), slug);
}

function parseVods($) {
    const videos = [];
    const seen = new Set();

    $('div.th').each((_, el) => {
        const $el = $(el);
        const linkEl = $el.find('a.th-description').first().length
            ? $el.find('a.th-description').first()
            : $el.find('.th-image a').first();
        const href = linkEl.attr('href') || '';
        const m = href.match(/\/([a-z0-9][a-z0-9-]*)\/(\d+)\.html/i);
        if (!m) return;

        const slug = m[1].toLowerCase();
        const id = m[2];
        if (seen.has(id)) return;

        const img = $el.find('.th-image img').first();
        let name = $el.find('a.th-description').first().text().trim();
        if (!name) name = (img.attr('alt') || '').trim();
        if (!name) return;

        seen.add(id);
        rememberSlug(id, slug);

        const date = $el.find('.th-duration').text().trim();
        const hd = $el.find('.th-hd').text().trim();

        videos.push({
            vod_id: id,
            vod_name: name.replace(/\s+/g, ' ').trim(),
            vod_pic: absUrl(img.attr('src') || ''),
            vod_remarks: [hd, date].filter(Boolean).join(' '),
            type_id: slug,
            type_name: NAME_BY_SLUG.get(slug) || slug,
        });
    });

    return videos;
}

/** 从分页器读总页数：优先后台的 Last 链接，其次 "140778 Videos" 总数 */
function readPageCount($, page, list, perPage = LIST_PER_PAGE) {
    let last = 0;
    let total = 0;

    $('footer.pagination a').each((_, el) => {
        const t = $(el).text().trim();
        const href = $(el).attr('href') || '';
        if (/^last$/i.test(t)) {
            const m = href.match(/[?&]page=(\d+)/);
            if (m) last = parseInt(m[1], 10) + 1;
        }
    });

    $('footer.pagination span').each((_, el) => {
        const m = $(el).text().trim().match(/^([\d,]+)\s+Videos?$/i);
        if (m) total = parseInt(m[1].replace(/,/g, ''), 10);
    });

    if (last > 0) return last;
    if (total > 0) return Math.max(1, Math.ceil(total / perPage));
    // 兜底：能翻就说明还有下一页
    return list.length ? page + 1 : Math.max(page - 1, 1);
}

/* ---------------- 标签云 ---------------- */
async function tagList() {
    if (tagCache.list.length && Date.now() - tagCache.at < 10 * 60 * 1000) return tagCache.list;
    try {
        const html = await request(site + '/popular/');
        if (!html) return tagCache.list;
        const $ = load(html);
        const out = [];
        const seen = new Set();
        $('a[href*="tagname="]').each((_, el) => {
            const name = $(el).find('span.tag').text().trim() || $(el).text().trim();
            if (!name || name.length > 40 || seen.has(name)) return;
            seen.add(name);
            out.push(name);
        });
        tagCache.list = out.slice(0, 40);
        tagCache.at = Date.now();
        return tagCache.list;
    } catch (e) {
        return tagCache.list;
    }
}

/* ---------------- 搜索 ---------------- */
async function resolveSearchId(keyword, show = 'title') {
    const key = show + ':' + keyword;
    const hit = searchIdCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.sid;

    let sid = '';
    try {
        // 站点搜索走 302 → result/?searchid=xxx，location 是相对路径
        const resp = await rawRequest(
            `${site}/e/search/?searchget=1&keyboard=${encodeURIComponent(keyword)}&show=${encodeURIComponent(show)}`,
            { maxRedirects: 0, retry: 2 }
        );
        const loc = (resp.headers && (resp.headers.location || resp.headers.Location)) || '';
        const m = String(loc).match(/searchid=(\d+)/);
        if (m) sid = m[1];
        if (!sid && resp.status === 200 && typeof resp.data === 'string') {
            const m2 = resp.data.match(/searchid=(\d+)/);
            if (m2) sid = m2[1];
        }
    } catch (e) {
        sid = '';
    }

    if (sid) searchIdCache.set(key, { sid, at: Date.now() });
    return sid;
}

async function searchPageHtml(keyword, show, page) {
    const sid = await resolveSearchId(keyword, show);
    if (!sid) return null;
    const url = page <= 1
        ? `${site}/e/search/result/?searchid=${sid}`
        : `${site}/e/search/result/index.php?page=${page - 1}&searchid=${sid}`;
    return request(url);
}

/* ---------------- 详情 ---------------- */
async function fetchDetailHtml(id, slug) {
    if (slug) {
        const html = await request(`${site}/${slug}/${id}.html`);
        if (html) {
            rememberSlug(id, slug);
            return { html, slug };
        }
    }
    for (const c of CATS) {
        if (c.slug === slug) continue;
        const html = await request(`${site}/${c.slug}/${id}.html`);
        if (html) {
            rememberSlug(id, c.slug);
            return { html, slug: c.slug };
        }
    }
    return null;
}

/** 把各种入参统一成 { id, slug }：数字 / 正片$id / 完整链接 / 番号 */
async function resolveRef(input) {
    let s = String(input == null ? '' : input).trim();
    if (!s) return null;
    if (s.includes('$')) s = s.split('$').pop().trim();

    const urlMatch = s.match(/javmap\.com\/([a-z0-9-]+)\/(\d+)\.html/i);
    if (urlMatch) return { id: urlMatch[2], slug: urlMatch[1].toLowerCase() };

    if (/^\d{1,10}$/.test(s)) return { id: s, slug: slugCache.get(s) || '' };

    // 番号 / 中文标题 → 走搜索反查
    try {
        const html = await searchPageHtml(s, 'title', 1);
        if (!html) return null;
        const $ = load(html);
        const list = parseVods($);
        if (!list.length) return null;
        return { id: list[0].vod_id, slug: list[0].type_id || '' };
    } catch (e) {
        return null;
    }
}

/* ---------------- 播放解析 ---------------- */
/** Dean Edwards packer 解包 */
function unpack(p, a, c, k) {
    while (c--) {
        if (k[c]) {
            p = p.replace(new RegExp('\\b' + c.toString(a) + '\\b', 'g'), k[c]);
        }
    }
    return p;
}

const PACKER_RE = /eval\(function\(p,a,c,k,e,[a-z]\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/;

function extractIframe(rawBody) {
    if (!rawBody) return '';
    const t = String(rawBody).trim();
    if (!t.startsWith('{')) return ''; // <script>alert('此影片不存在')</script>
    try {
        const obj = JSON.parse(t);
        const html = String(obj.player || '');
        const m = html.match(/src=["']([^"']+)["']/i);
        return m ? absUrl(m[1]) : '';
    } catch (e) {
        const m = t.match(/src=["']([^"']+)["']/i);
        return m ? absUrl(m[1]) : '';
    }
}

/** 探一下播放列表里有没有真实分片（hls4 那条全是 tiktok 广告图） */
async function isPlayable(playlistUrl) {
    try {
        const master = await request(playlistUrl, { retry: 1 });
        if (!master || !master.includes('#EXTM3U')) return false;

        const lines = master.split('\n').map((x) => x.trim()).filter(Boolean);
        const variantIdx = lines.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF'));

        let media = master;
        if (variantIdx >= 0) {
            let variant = '';
            for (let i = variantIdx + 1; i < lines.length; i++) {
                if (!lines[i].startsWith('#')) { variant = lines[i]; break; }
            }
            if (!variant) return false;
            const variantUrl = /^https?:\/\//i.test(variant)
                ? variant
                : new URL(variant, playlistUrl).href;
            media = await request(variantUrl, { retry: 1 });
            if (!media || !media.includes('#EXTM3U')) return false;
        }

        const segments = media
            .split('\n')
            .map((x) => x.trim())
            .filter((l) => l && !l.startsWith('#'));
        if (!segments.length) return false;

        // 真实分片：非 tiktok 广告图
        return segments.some((s) => !/tiktokcdn/i.test(s));
    } catch (e) {
        return false;
    }
}

/** 把第三方播放器 iframe 页解成最终播放地址；解不出来返回 null */
async function resolveIframe(iframeUrl) {
    let html;
    try {
        html = await request(iframeUrl, { headers: { Referer: site + '/' }, retry: 1 });
    } catch (e) {
        return null;
    }
    if (!html) return null;

    // Cloudflare 人机校验（7mmtv.sx / playmogo.com 这类）纯 HTTP 过不去
    if (/Just a moment|__CF\$cv\$params|cf-chl|challenge-platform/i.test(html)) return null;

    const origin = new URL(iframeUrl).origin;

    let src = html;
    const packed = html.match(PACKER_RE);
    if (packed) {
        try {
            src = unpack(packed[1], parseInt(packed[2], 10), parseInt(packed[3], 10), packed[4].split('|'));
        } catch (e) {
            src = html;
        }
    }

    const links = {};
    const kvRe = /["']([a-zA-Z0-9_]+)["']\s*:\s*["']([^"']*(?:\.m3u8|\.mp4)[^"']*)["']/g;
    let mm;
    while ((mm = kvRe.exec(src))) links[mm[1]] = mm[2];

    const order = ['hls2', 'hls1', 'hls3', 'hls4'];
    const keys = Object.keys(links).sort((a, b) => {
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });

    const header = { 'User-Agent': UA, Referer: origin + '/' };

    for (const k of keys.slice(0, 3)) {
        const candidate = absUrl(links[k], origin);
        if (await isPlayable(candidate)) return { url: candidate, header, source: k };
    }
    // 都能探但都不通 → 退回第一条，别留空（播放器自己还能试）
    if (keys.length) {
        return { url: absUrl(links[keys[0]], origin), header, source: keys[0] };
    }
    // 有的播放器不打包，直接写死在页面里
    const raw = src.match(/https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*/);
    if (raw) return { url: raw[0], header, source: 'raw' };

    return null;
}

async function postPlayer(cid, vid, pathid, referer) {
    try {
        const body = new URLSearchParams({
            classid: String(cid),
            id: String(vid),
            pathid: String(pathid),
        }).toString();

        const resp = await axios.post(`${site}/e/DownSys/Player/`, body, {
            headers: {
                'User-Agent': UA,
                Referer: referer || site + '/',
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
                Accept: 'application/json, text/javascript, */*; q=0.01',
            },
            timeout: 20000,
            responseType: 'text',
            transformResponse: [(d) => d],
            validateStatus: () => true,
        });
        if (resp.status !== 200) return '';
        return typeof resp.data === 'string' ? resp.data : '';
    } catch (e) {
        return '';
    }
}

/* ---------------- 苹果CMS 接口 ---------------- */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const html = await request(site + '/');
    const $ = load(html || '');

    const classes = [
        { type_id: 'new', type_name: '最新更新' },
        ...CATS.map((c) => ({ type_id: String(c.cid), type_name: c.name })),
        { type_id: 'hot', type_name: '热门榜' },
    ];

    for (const t of await tagList()) {
        classes.push({ type_id: 'tag:' + t, type_name: t });
    }

    return { class: classes, list: parseVods($), filters: {} };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    const tid = String(body.id != null ? body.id : (body.tid != null ? body.tid : 'new')).trim();
    const page = Math.max(1, parseInt(body.page, 10) || 1);

    let url;
    let perPage = LIST_PER_PAGE;

    if (tid === 'hot' || tid === 'popular') {
        url = page <= 1 ? `${site}/popular/` : `${site}/popular/index_${page}.html`;
    } else if (tid.startsWith('tag:')) {
        const name = tid.slice(4);
        url = `${site}/e/tags/index.php?page=${page - 1}&tagname=${encodeURIComponent(name)}&line=${LIST_PER_PAGE}&tempid=2`;
    } else if (tid.startsWith('studio:')) {
        const name = tid.slice(7);
        const html = await searchPageHtml(name, 'studio', page);
        const $ = load(html || '');
        const list = parseVods($);
        return { page, pagecount: readPageCount($, page, list, SEARCH_PER_PAGE), list };
    } else if (tid === 'new') {
        url = `${site}/e/action/ListInfo/index.php?page=${page - 1}&classid=1`;
    } else {
        const cid = /^\d+$/.test(tid) ? tid : String(CID_BY_SLUG.get(tid) || 1);
        url = `${site}/e/action/ListInfo/index.php?page=${page - 1}&classid=${cid}`;
    }

    const html = await request(url);
    if (!html) return { page, pagecount: Math.max(page - 1, 1), list: [] };

    const $ = load(html);
    const list = parseVods($);

    return { page, pagecount: readPageCount($, page, list, perPage), list };
}

async function detail(inReq, _outResp) {
    const ref = await resolveRef((inReq.body || {}).id);
    if (!ref) return { list: [] };

    const found = await fetchDetailHtml(ref.id, ref.slug);
    if (!found) return { list: [] };

    const { html, slug } = found;
    const $ = load(html);

    let name = $('h1.av-big-title .inner-title').first().text().trim();
    if (!name) name = $('h1').first().text().trim();
    name = name.replace(/\s+/g, ' ').trim();
    if (!name) return { list: [] };

    // 封面：站点没放 og:image，封面是播放器容器的 background
    let pic = '';
    const og = $('meta[property="og:image"]').attr('content');
    if (og) {
        pic = absUrl(og);
    } else {
        const style = $('.player').first().attr('style') || '';
        const m = style.match(/url\((['"]?)([^'")]+)\1\)/);
        if (m) pic = absUrl(m[2]);
    }
    if (!pic) {
        const img = $('.th-image img').first().attr('src');
        if (img) pic = absUrl(img);
    }

    const date = $('.video-duration').text().trim();
    const year = (date.match(/^(\d{4})/) || [])[1] || '';

    const tags = [];
    $('div.tags a span.tag').each((_, el) => {
        const t = $(el).text().trim();
        if (t && t.length <= 60 && !tags.includes(t)) tags.push(t);
    });

    const studio = $('div.tags a span.studio').first().text().trim();

    return {
        list: [{
            vod_id: ref.id,
            vod_name: name,
            vod_pic: pic,
            vod_year: year,
            vod_area: 'JP',
            vod_remarks: date,
            vod_lang: 'JP',
            type_id: slug,
            type_name: NAME_BY_SLUG.get(slug) || slug,
            vod_actor: '',
            vod_director: '',
            vod_content: studio ? `Studio: ${studio}` : name,
            vod_play_from: 'Javmap',
            // 播放地址带时效（十几分钟到几小时），详情里只放 id，播放时现取
            vod_play_url: `正片$${ref.id}`,
            vod_tag: tags.slice(0, 10).join(','),
        }],
    };
}

async function play(inReq, _outResp) {
    const ref = await resolveRef((inReq.body || {}).id);
    if (!ref) return { parse: 0, url: '' };

    const cached = playCache.get(ref.id);
    if (cached && Date.now() - cached.at < 60 * 1000) return { ...cached.value };

    const found = await fetchDetailHtml(ref.id, ref.slug);
    if (!found) return { parse: 0, url: '' };

    const m = found.html.match(/var\s+vid\s*=\s*(\d+)\s*,\s*cid\s*=\s*(\d+)/);
    if (!m) return { parse: 0, url: '' };

    const vid = m[1];
    const cid = m[2];
    const referer = `${site}/${found.slug || 'censored'}/${vid}.html`;

    let fallbackIframe = '';

    for (let pathid = 0; pathid <= 4; pathid++) {
        const player = await postPlayer(cid, vid, pathid, referer);
        const iframe = extractIframe(player);
        if (!iframe) continue;

        const resolved = await resolveIframe(iframe);
        if (resolved) {
            const value = { parse: 0, url: resolved.url, header: resolved.header };
            playCache.set(ref.id, { at: Date.now(), value });
            return value;
        }
        if (!fallbackIframe) fallbackIframe = iframe;
    }

    // 全都解不开（Cloudflare 防护 / 域名挂了）→ 交给客户端内嵌 iframe 页
    if (fallbackIframe) {
        return {
            parse: 1,
            url: fallbackIframe,
            header: { 'User-Agent': UA, Referer: site + '/' },
        };
    }

    return { parse: 0, url: '' };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.key || body.keyword || '').trim();
    const page = Math.max(1, parseInt(body.page, 10) || 1);

    if (!wd) return { page, pagecount: 0, list: [] };

    const html = await searchPageHtml(wd, 'title', page);
    if (!html) return { page, pagecount: 0, list: [] };

    const $ = load(html);
    const list = parseVods($);

    return { page, pagecount: readPageCount($, page, list, SEARCH_PER_PAGE), list };
}

/* ---------------- 媒体中转（给不能带请求头的播放器兜底） ---------------- */
async function proxyHandler(inReq, reply) {
    const target = String((inReq.query && inReq.query.url) || '').trim();
    if (!/^https?:\/\//i.test(target)) {
        return reply.code(404).type('text/plain').send('');
    }
    const referer = String((inReq.query && inReq.query.referer) || (site + '/')).trim();

    const headers = { 'User-Agent': UA, Referer: referer, Accept: '*/*' };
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
        if (r.headers['content-length']) reply.header('Content-Length', r.headers['content-length']);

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
        key: 'javmap',
        name: '🔞Javmap',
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
