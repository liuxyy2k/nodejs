/**
 * 51AV（brief.rwekgkigx.cc）采集模块
 * 结构：服务端渲染 HTML（ThinkPHP + Vue 混合），无门禁、无签名接口，播放地址直出在详情页
 * 作者：Zaka 深度引擎
 */
import axios from 'axios';
import { load } from 'cheerio';
import crypto from 'crypto';


const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://51avhd.com';

const BASE_HEADERS = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

// 播放只需要 UA，媒体域名对 Referer 不敏感（带错 Referer 反而可能被挡）
const PLAY_HEADERS = { 'User-Agent': UA };

const http = axios.create({
    timeout: 20000,
    maxRedirects: 5,
    headers: BASE_HEADERS,
    validateStatus: () => true,
});

function e64(s) {
    try { return Buffer.from(s || '').toString('base64'); } catch { return ''; }
}

function d64(s) {
    try { return Buffer.from(s || '', 'base64').toString('utf-8'); } catch { return ''; }
}

function aesDecrypt(buf) {
    const key      = Buffer.from('f5d965df75336270');
    const iv       = Buffer.from('97b60394abc2fbe1');
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([decipher.update(buf), decipher.final()]);
}

const PORT   = process.env.DEV_HTTP_PORT || 9988;
function proxyImgUrl(raw) {
    return `http://127.0.0.1:${PORT}/spider/brief51av/3/img?url=${encodeURIComponent(e64(raw))}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(reqUrl, headers = {}) {
    let lastErr;
    for (let i = 0; i < 3; i++) {
        try {
            const resp = await http.get(reqUrl, { headers: { ...BASE_HEADERS, ...headers } });
            if (resp.status >= 500) {
                lastErr = new Error(`HTTP ${resp.status}`);
                await sleep(400 * (i + 1));
                continue;
            }
            return {
                status: resp.status,
                html: typeof resp.data === 'string' ? resp.data : String(resp.data ?? ''),
            };
        } catch (err) {
            lastErr = err;
            await sleep(400 * (i + 1));
        }
    }
    throw lastErr || new Error('request failed');
}

async function fetchHtml(reqUrl, headers) {
    try {
        const { status, html } = await request(reqUrl, headers);
        if (status >= 400 || !html || !html.includes('<html')) return '';
        return html;
    } catch {
        return '';
    }
}

function clean(str) {
    return String(str ?? '')
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function absolutePic(pic) {
    const p = clean(pic);
    if (!p) return '';
    if (p.startsWith('//')) return `https:${p}`;
    if (/^https?:\/\//i.test(p)) return p;
    if (p.startsWith('/')) return `${site}${p}`;
    return p;
}

/* ------------------------------------------------------------------ *
 * 分类表
 * ------------------------------------------------------------------ */

// 站点 /theme/ 下的全部主题（id 固定，名称随行站点一致）
const THEMES = [
    ['2', '角色剧情'],
    ['3', '中文字幕'],
    ['4', '制服诱惑'],
    ['5', '直接开啪'],
    ['6', '丝袜美腿'],
    ['7', '捆绑调教'],
    ['8', '多P群交'],
    ['9', '男友视角'],
    ['10', '强制凌辱'],
    ['11', '无码高清'],
    ['12', '盗摄偷拍'],
    ['13', '女同百合'],
    ['14', '家庭乱伦'],
    ['15', '人妻诱惑'],
    ['17', '成人动漫'],
    ['18', '国产精品'],
    ['19', '国产探花'],
    ['20', '国产主播'],
    ['21', 'AI精品'],
];

const TAGS = [
    ['3361', '无码影片'],
    ['3131', '日本素人'],
];

function buildClasses() {
    const classes = [
        { type_id: 'new', type_name: '最新上市' },
        { type_id: 'recent', type_name: '最近更新' },
        { type_id: 'popular-today', type_name: '今日热门' },
        { type_id: 'popular-week', type_name: '本周热门' },
        { type_id: 'popular-month', type_name: '本月热门' },
        { type_id: 'recommend', type_name: '推荐给你' },
    ];
    for (const [id, name] of THEMES) classes.push({ type_id: `theme-${id}`, type_name: name });
    for (const [id, name] of TAGS) classes.push({ type_id: `tag-${id}`, type_name: name });
    return classes;
}

const CLASSES = buildClasses();

/**
 * 分类 id → 列表页 URL
 * 支持：new / recent / popular-today|day / popular-week / popular-month / recommend
 *       theme-<id> / tag-<id> / actress-<id> / 纯数字（当主题） / 以 / 开头的站内路径
 */
function buildCategoryUrl(tid, page) {
    const p = Math.max(1, parseInt(page, 10) || 1);
    let t = String(tid ?? '').trim();
    if (!t) t = 'new';

    if (t.startsWith('/')) return `${site}${t}${t.endsWith('/') ? '' : '/'}${p > 1 ? `${p}/` : ''}`;

    if (t.startsWith('theme-')) {
        const id = t.slice(6).replace(/\D/g, '');
        return id ? `${site}/theme/detail/${id}/all/${p}/` : '';
    }
    if (t.startsWith('tag-')) {
        const id = t.slice(4).replace(/\D/g, '');
        return id ? `${site}/tags/${id}/all/${p}/` : '';
    }
    if (t.startsWith('actress-')) {
        const id = t.slice(8).replace(/\D/g, '');
        return id ? `${site}/actress/detail/${id}/latest/${p}/` : '';
    }
    if (/^\d+$/.test(t)) return `${site}/theme/detail/${t}/all/${p}/`;

    switch (t) {
        case 'new':
            return `${site}/new/all/${p}/`;
        case 'recent':
            return `${site}/recent/all/${p}/`;
        case 'popular':
        case 'popular-week':
        case 'week':
            return `${site}/popular/week/all/${p}/`;
        case 'popular-today':
        case 'popular-day':
        case 'today':
            return `${site}/popular/today/all/${p}/`;
        case 'popular-month':
        case 'month':
            return `${site}/popular/month/all/${p}/`;
        case 'recommend':
            return `${site}/recommend/all/${p}/`;
        case 'movie':
        case 'review':
            return `${site}/movie/${p > 1 ? `${p}/` : ''}`;
        default:
            return t.includes('/') ? `${site}/${t.replace(/^\/+/, '')}` : `${site}/new/all/${p}/`;
    }
}

/* ------------------------------------------------------------------ *
 * 通用解析
 * ------------------------------------------------------------------ */

function parseMaxPage($) {
    const raw = $('[data-max-page]').first().attr('data-max-page');
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function slugOf(href) {
    const m = String(href || '').match(/\/videos\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
}

/**
 * 列表解析：站内所有影片卡片都是 <a href="/videos/{slug}/" class="xqbj-list-item ...">
 * 广告卡、影评卡（/article/）一律跳过
 */
function parseList($) {
    const list = [];
    const seen = new Set();

    $('a[href*="/videos/"]').each((_, el) => {
        const $a = $(el);
        const href = $a.attr('href') || '';
        const id = slugOf(href);
        if (!id || seen.has(id)) return;

        const $img = $a.find('img').first();
        const pic = absolutePic(
            $img.attr('z-image-loader-url') || $img.attr('data-src') || $img.attr('src') || ''
        );

        let name = clean($a.attr('data-video_title'));
        if (!name) name = clean($a.find('.xqbj-list-item-title').first().text());
        if (!name) name = clean($img.attr('alt'));
        if (!name) return;

        const remarks = clean($a.find('.xqbj-list-item-video-duration').first().text());

        seen.add(id);
        list.push({
            vod_id: id,
            vod_name: name,
            vod_pic: proxyImgUrl(pic),
            vod_remarks: remarks,
        });
    });

    return list;
}

function readLd($) {
    const out = {};
    let found = false;
    $('script[type="application/ld+json"]').each((_, el) => {
        if (found) return;
        let data;
        try {
            data = JSON.parse($(el).text());
        } catch {
            return;
        }
        const graph = Array.isArray(data?.['@graph']) ? data['@graph'] : [data];
        for (const node of graph) {
            if (!node || node['@type'] !== 'VideoObject') continue;
            out.uploadDate = clean(node.uploadDate);
            out.duration = clean(node.duration);
            out.description = clean(node.description);
            found = true;
            break;
        }
    });
    return out;
}

function isoDurationToText(iso) {
    const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(clean(iso));
    if (!m) return '';
    const h = Number(m[1] || 0);
    const mi = Number(m[2] || 0);
    const s = Number(m[3] || 0);
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(mi)}:${pad(s)}` : `${mi}:${pad(s)}`;
}

function parseMeta($) {
    const meta = {};
    $('.detail-info-section .text-secondary').each((_, el) => {
        const $row = $(el);
        const label = clean($row.find('.info-label').first().text()).replace(/[:：]/g, '');
        if (!label) return;

        if (label === '发行日期') {
            const $t = $row.find('time').first();
            const raw = clean($t.attr('datetime') || $t.text());
            meta.date = raw.slice(0, 10) || raw;
            return;
        }
        if (label === '番号') {
            meta.code = clean($row.find('.font-medium').first().text());
            return;
        }
        if (label === '标题') {
            meta.subTitle = clean($row.find('.font-medium').first().text());
            return;
        }
        if (label === '类型' || label === '标签') {
            const arr = $row
                .find('.tag-item')
                .map((i, e) => clean($(e).text()))
                .get()
                .filter(Boolean);
            if (label === '类型') meta.typeName = arr.join(',');
            else meta.tags = arr.join(',');
            return;
        }
    });
    return meta;
}

function parseDetailHtml(html, slugHint) {
    const $ = load(html);
    const $player = $('#dplayer').first();

    const name =
        clean($('h1.detail-text').first().text()) ||
        clean($player.attr('data-video_title')) ||
        clean($('meta[property="og:title"]').attr('content')).replace(/\s*-\s*51AV\s*$/, '');
    if (!name) return null;

    let pic = clean($player.attr('data-pic'));
    if (!pic) pic = clean($('img.xqbj-list-item-poster[z-image-loader-url]').first().attr('z-image-loader-url'));
    if (!pic) pic = clean($('meta[property="og:image"]').attr('content'));

    let m3u8 = clean($player.attr('data-m3u8'));
    if (!m3u8) {
        const m = html.match(/data-m3u8="([^"]+)"/);
        if (m) m3u8 = clean(m[1]);
    }
    m3u8 = m3u8.replace(/&amp;/g, '&');

    const meta = parseMeta($);
    const ld = readLd($);
    const content = clean($('#summary-text').text()) || ld.description;
    const date = meta.date || clean(ld.uploadDate).slice(0, 10);
    const duration = isoDurationToText(ld.duration);

    const slug = slugHint || '';
    const playUrl = m3u8 ? `第1集$${m3u8}` : `第1集$video:${slug}`;

    return {
        vod_id: slug,
        vod_name: name,
        vod_pic: absolutePic(pic),
        vod_year: (date || '').slice(0, 4),
        vod_pubdate: date,
        vod_remarks: duration || date,
        vod_content: content,
        vod_serial: meta.code || '',
        vod_type_name: meta.typeName || '',
        vod_tag: meta.tags || '',
        vod_play_from: 'BriefHLS',
        vod_play_url: playUrl,
    };
}

/* ------------------------------------------------------------------ *
 * id 处理
 * ------------------------------------------------------------------ */

function pickId(inReq) {
    const b = inReq?.body ?? {};
    return b.id ?? b.vod_id ?? inReq?.query?.id ?? '';
}

function normalizeId(raw) {
    let s = String(raw ?? '').trim();
    if (!s) return '';
    try {
        s = decodeURIComponent(s);
    } catch {
        /* 保留原样 */
    }
    // 兼容 "第1集$https://...m3u8" / "正片$video:xxx" 这类播放串
    const m = /^[^$]{1,16}\$(.+)$/.exec(s);
    if (m) s = m[1].trim();
    if (s.startsWith('video:')) s = s.slice(6).trim();
    return s;
}

function extractSlug(raw) {
    const s = clean(raw);
    if (!s) return '';
    const fromUrl = slugOf(s);
    if (fromUrl) return fromUrl;
    if (/^[A-Za-z0-9._-]{1,80}$/.test(s)) return s;
    return '';
}

/* ------------------------------------------------------------------ *
 * 详情解析（含影评页 / 番号搜索兜底）
 * ------------------------------------------------------------------ */

async function fetchDetailBySlug(slug) {
    const html = await fetchHtml(`${site}/videos/${encodeURIComponent(slug)}/`);
    if (!html || !html.includes('id="dplayer"')) return null;
    return parseDetailHtml(html, slug);
}

async function resolveVideo(rawId) {
    const slug = extractSlug(rawId);

    if (slug) {
        const direct = await fetchDetailBySlug(slug);
        if (direct) return direct;
    }

    // 影评页（/article/{id}/）：正文里挂着对应影片链接
    if (/^\d+$/.test(rawId) || /^article/i.test(rawId)) {
        const articleId = rawId.replace(/\D/g, '');
        if (articleId) {
            const html = await fetchHtml(`${site}/article/${articleId}/`);
            if (html) {
                const m = html.match(/href="\/videos\/([^"\/?#]+)\//);
                if (m) {
                    const vod = await fetchDetailBySlug(decodeURIComponent(m[1]));
                    if (vod) return vod;
                }
            }
        }
    }

    // 番号 / 标题兜底：站内搜索取第一条
    const kw = clean(rawId);
    if (kw) {
        const html = await fetchHtml(`${site}/search/${encodeURIComponent(kw)}/`);
        if (html) {
            const $ = load(html);
            const first = parseList($)[0];
            if (first) {
                const vod = await fetchDetailBySlug(first.vod_id);
                if (vod) return vod;
            }
        }
    }

    return null;
}

/* ------------------------------------------------------------------ *
 * 播放地址（m3u8 带时效签名，按需现取）
 * ------------------------------------------------------------------ */

const m3u8Cache = new Map(); // slug -> { url, exp }
const M3U8_TTL = 60 * 1000;

async function resolveM3u8(rawId) {
    const slug = extractSlug(rawId) || clean(rawId);
    if (!slug) return '';

    const hit = m3u8Cache.get(slug);
    if (hit && hit.exp > Date.now()) return hit.url;

    const html = await fetchHtml(`${site}/videos/${encodeURIComponent(slug)}/`);
    if (!html) return '';

    const m = html.match(/data-m3u8="([^"]+)"/);
    if (!m) return '';

    const url = clean(m[1]).replace(/&amp;/g, '&');
    if (!url) return '';
    m3u8Cache.set(slug, { url, exp: Date.now() + M3U8_TTL });
    return url;
}

/* ------------------------------------------------------------------ *
 * 接口
 * ------------------------------------------------------------------ */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const html = await fetchHtml(`${site}/`);
    let list = [];
    if (html) {
        const $ = load(html);
        list = parseList($);
    }
    return { class: CLASSES, list, filters: {} };
}

async function category(inReq, _outResp) {
    const tid = inReq?.body?.id ?? inReq?.body?.tid ?? inReq?.query?.id ?? 'new';
    const page = Math.max(1, parseInt(inReq?.body?.page ?? inReq?.query?.page, 10) || 1);

    const url = buildCategoryUrl(tid, page);
    if (!url) return { page, pagecount: page, list: [] };

    const html = await fetchHtml(url);
    if (!html) return { page, pagecount: page, list: [] };

    const $ = load(html);
    const list = parseList($);
    const maxPage = parseMaxPage($);

    return {
        page,
        pagecount: maxPage || page,
        limit: list.length,
        total: maxPage ? maxPage * list.length : list.length,
        list,
    };
}

async function detail(inReq, _outResp) {
    const rawId = normalizeId(pickId(inReq));
    if (!rawId) return { list: [] };

    const vod = await resolveVideo(rawId);
    if (!vod) return { list: [] };
    return { list: [vod] };
}

async function play(inReq, _outResp) {
    const rawId = normalizeId(pickId(inReq));

    if (/^https?:\/\//i.test(rawId)) {
        return { parse: 0, url: rawId, header: PLAY_HEADERS };
    }
    if (!rawId) return { parse: 0, url: '', header: PLAY_HEADERS };

    const url = await resolveM3u8(rawId);
    return { parse: 0, url, header: PLAY_HEADERS };
}

async function search(inReq, _outResp) {
    const wd = clean(inReq?.body?.wd ?? inReq?.body?.keyword ?? inReq?.query?.wd);
    const page = Math.max(1, parseInt(inReq?.body?.page ?? inReq?.query?.page, 10) || 1);
    if (!wd) return { page, pagecount: page, list: [] };

    // 注意：/search/{kw}/1/ 会 301 到 /search/{kw}/，而站点的 Location 头是原始 UTF-8，
    // 跟随跳转会被二次编码成乱码关键字、查不到东西 —— 第 1 页直接走不带页号的地址
    const url =
        page > 1
            ? `${site}/search/${encodeURIComponent(wd)}/${page}/`
            : `${site}/search/${encodeURIComponent(wd)}/`;
    const html = await fetchHtml(url);
    if (!html) return { page, pagecount: page, list: [] };

    const $ = load(html);
    const list = parseList($);
    const maxPage = parseMaxPage($);

    return {
        page,
        pagecount: maxPage || page,
        limit: list.length,
        total: maxPage ? maxPage * list.length : list.length,
        list,
    };
}

async function imgProxy(inReq, reply) {
    try {
        let raw = d64(inReq.query.url);
        const match = raw.match(/loadBannerDirect\('([^']*)'/);
        if (match) raw = match[1];
        if (!raw) return reply.code(404).send('');

        const resp = await axios.get(raw, {
            headers: {
                'User-Agent': UA,
                'Referer':    `${site}/`,
                'Origin':     site,
            },
            responseType: 'arraybuffer',
            timeout:      10000,
        });

        const decrypted = aesDecrypt(Buffer.from(resp.data));
        let   ct        = 'image/jpeg';
        if (decrypted[0] === 0x89 && decrypted[1] === 0x50) ct = 'image/png';
        else if (decrypted.slice(0, 4).toString() === 'GIF8')  ct = 'image/gif';

        reply.header('Content-Type', ct).send(decrypted);
    } catch (e) {
        console.error('imgProxy error:', e.message);
        reply.code(500).send('');
    }
}

export default {
    meta: {
        key: 'brief51av',
        name: '🌸51AV',
        type: 3,
    },
    api: async (fastify) => {
        fastify.post('/init', init);
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
        fastify.get('/img',  imgProxy);
    },
};
