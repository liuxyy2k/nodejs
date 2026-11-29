import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javseen.tv';
const perPage = 30;

// 排序页（用 browse_videos，页码走路径 /recent/2/）和内容分类页（用 category_videos，页码走 ?page=2）是两套接口
const SORT_SLUGS = new Set(['recent', 'popular', 'releaseday', 'rated', 'discussed', 'downloaded', 'longest', 'watched']);

const classes = [
    { type_id: 'recent', type_name: '最新' },
    { type_id: 'popular', type_name: '热门' },
    { type_id: 'releaseday', type_name: '今日发售' },
    { type_id: 'rated', type_name: '评分' },
    { type_id: 'discussed', type_name: '讨论' },
    { type_id: 'downloaded', type_name: '下载' },
    { type_id: 'longest', type_name: '最长' },
    { type_id: 'watched', type_name: '最多观看' },
    { type_id: 'jav-sub', type_name: '英文字幕' },
    { type_id: 'big-tits', type_name: '巨乳' },
    { type_id: 'titty-fuck', type_name: '乳交' },
    { type_id: 'beautiful-girl', type_name: '美女' },
    { type_id: 'married-woman', type_name: '人妻' },
];

const HTML_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};

const AJAX_HEADERS = {
    ...HTML_HEADERS,
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'X-Requested-With': 'XMLHttpRequest',
};

const siteOrigin = site;

function absUrl(u, base = site) {
    if (!u) return '';
    let s = String(u).trim().replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    try {
        return new URL(s, base).href;
    } catch (e) {
        return s;
    }
}

function originOf(u) {
    try {
        return new URL(u).origin;
    } catch (e) {
        return siteOrigin;
    }
}

async function requestText(reqUrl, headers = {}, opt = {}) {
    try {
        const resp = await axios.get(reqUrl, {
            timeout: opt.timeout || 20000,
            maxRedirects: 5,
            responseType: 'text',
            transformResponse: [(d) => d],
            validateStatus: (s) => s >= 200 && s < 400,
            headers: { ...HTML_HEADERS, ...headers },
        });
        return typeof resp.data === 'string' ? resp.data : String(resp.data || '');
    } catch (e) {
        return '';
    }
}

async function requestJson(reqUrl, headers = {}, opt = {}) {
    const text = await requestText(reqUrl, { ...AJAX_HEADERS, ...headers }, opt);
    if (!text) return null;
    const t = text.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) return null;
    try {
        return JSON.parse(t);
    } catch (e) {
        return null;
    }
}

function b64decode(s) {
    try {
        return Buffer.from(String(s || '').trim(), 'base64').toString('utf8');
    } catch (e) {
        return '';
    }
}

function decodeMaybe(v) {
    const s = String(v || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    const d = b64decode(s);
    return /^https?:\/\//i.test(d) ? d : '';
}

function cleanTitle(s) {
    return String(s || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&#0?39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// ───────────────────────── 列表解析 ─────────────────────────

function cardList(html) {
    if (!html) return [];
    const $ = load(html);
    const nodes = $('li[id^="video-"]');
    const out = [];
    nodes.each((_, el) => {
        const item = $(el);
        const a = item.find('a.thumbnail').first();
        let href = a.attr('href') || '';
        if (!href) href = item.find('a[href]').first().attr('href') || '';
        if (!href) return;

        const url = absUrl(href);
        const idMatch = url.match(/\/(\d+)\//) || (item.attr('id') || '').match(/video-(\d+)/);
        const vid = idMatch ? idMatch[1] : '';

        const img = item.find('img').first();
        let pic = img.attr('src') || img.attr('data-src') || img.attr('data-original') || '';
        pic = absUrl(pic);

        let name = cleanTitle(item.find('span.video-title').first().text());
        if (!name) name = cleanTitle(a.attr('title') || img.attr('alt') || '');
        if (!name) return;

        let remarks = '';
        const overlays = item.find('span.video-overlay');
        overlays.each((__, ov) => {
            const t = cleanTitle($(ov).text());
            if (t && /[\d:]/.test(t)) remarks = t;
        });

        let date = '';
        const left = item.find('span.badgetime .left').first().text();
        const dm = String(left || '').match(/(\d{4}-\d{2}-\d{2})/);
        if (dm) date = dm[1];

        out.push({
            vod_id: vid || url,
            vod_name: name,
            vod_pic: pic,
            vod_year: date ? date.slice(0, 4) : '',
            vod_remarks: remarks || date,
            vod_url: url,
        });
    });
    return out;
}

function maxPageFrom(json, page) {
    const p = (json && json.pagination) || '';
    let max = 0;
    const re = /href="[^"]*?(?:\/|page=|paged=)(\d+)\/?"/g;
    let m;
    while ((m = re.exec(p))) {
        const n = parseInt(m[1], 10);
        if (n > max && n < 200000) max = n;
    }
    return max;
}

function toVodList(list) {
    return (list || []).map((v) => ({
        vod_id: v.vod_url || v.vod_id,
        vod_name: v.vod_name,
        vod_pic: v.vod_pic,
        vod_year: v.vod_year,
        vod_remarks: v.vod_remarks,
    }));
}

async function listPage(pathUrl, ajaxKey) {
    const sep = pathUrl.includes('?') ? '&' : '?';
    const url = `${pathUrl}${sep}ajax=${ajaxKey}`;
    const json = await requestJson(url, { Referer: pathUrl });
    if (!json) {
        const html = await requestText(pathUrl, { Referer: site + '/' });
        return { list: cardList(html), pagecount: 0, total: 0, raw: html };
    }
    const list = cardList(json.html || '');
    return { list, pagecount: maxPageFrom(json, 1), total: parseInt(json.total, 10) || 0, raw: json };
}

// ───────────────────────── 详情 ─────────────────────────

function extractServers(html) {
    const urls = [];
    const push = (u) => {
        const s = decodeMaybe(u);
        if (s && !urls.includes(s)) urls.push(s);
    };

    const multi = html.match(/data-embeds="([^"]+)"/g) || [];
    for (const block of multi) {
        const raw = block.replace(/^data-embeds="/, '').replace(/"$/, '');
        const txt = b64decode(raw);
        if (!txt) continue;
        try {
            const arr = JSON.parse(txt);
            if (Array.isArray(arr)) arr.forEach(push);
        } catch (e) {
            // 不是 JSON 就按单值兜底
            push(raw);
        }
    }

    const single = html.match(/data-embed="([^"]+)"/g) || [];
    for (const block of single) {
        push(block.replace(/^data-embed="/, '').replace(/"$/, ''));
    }

    return urls;
}

function durationOf(html) {
    const m = String(html).match(/og:video:duration"\s+content="(\d+)"/);
    if (!m) return '';
    const sec = parseInt(m[1], 10);
    if (!sec || sec < 60) return '';
    const h = Math.floor(sec / 3600);
    const mi = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(mi)}:${pad(s)}` : `${mi}:${pad(s)}`;
}

async function fetchDetailHtml(videoUrl) {
    const html = await requestText(videoUrl, { Referer: site + '/' });
    if (html && /<h1/i.test(html)) return { html, url: videoUrl };
    if (html && !/\/(\d+)\//.test(videoUrl)) return { html, url: videoUrl };
    return { html, url: videoUrl };
}

async function buildDetail(videoUrl) {
    const { html } = await fetchDetailHtml(videoUrl);
    if (!html) return null;

    const $ = load(html);

    let name = cleanTitle($('h1').first().text());
    if (!name) name = cleanTitle($('meta[property="og:title"]').attr('content') || $('title').text() || '');

    let pic = $('meta[property="og:image"]').attr('content') || '';
    if (!pic) pic = $('img').first().attr('src') || '';
    pic = absUrl(pic);

    const text = $('body').text().replace(/\s+/g, ' ');
    const grab = (label, src) => {
        const m = String(src || '').match(new RegExp(label + ':\\s*(?:<[^>]+>\\s*)*([^<\\n]{1,80})', 'i'));
        return m ? cleanTitle(m[1]).replace(/\s+/g, ' ').trim() : '';
    };

    const date = (text.match(/Release Day:\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
    const studio = grab('Studio', html);
    const director = grab('Director', html);
    const label = grab('Label', html);
    const duration = durationOf(html);

    const genres = [];
    $('a[href^="/"] i.fa-th-list').each((_, el) => {
        const t = cleanTitle($(el).parent().text());
        if (t && !genres.includes(t)) genres.push(t);
    });

    const tags = [];
    $('a[href^="/tag/"] i.fa-tag').each((_, el) => {
        const t = cleanTitle($(el).parent().text());
        if (t && !tags.includes(t)) tags.push(t);
    });

    let desc = cleanTitle($('p.description').first().text());
    if (!desc) desc = cleanTitle($('meta[name="description"]').attr('content') || '');

    const pieces = [];
    if (date) pieces.push(`发售：${date}`);
    if (duration) pieces.push(`时长：${duration}`);
    if (studio && studio !== duration) pieces.push(`片商：${studio}`);
    if (director) pieces.push(`导演：${director}`);
    if (label) pieces.push(`厂牌：${label}`);
    if (genres.length) pieces.push(`分类：${genres.slice(0, 12).join('、')}`);
    if (tags.length) pieces.push(`标签：${tags.join('、')}`);
    if (desc) pieces.push(desc);

    const servers = extractServers(html);

    return {
        url: videoUrl,
        name: name || cleanTitle(videoUrl.split('/').filter(Boolean).pop() || ''),
        pic,
        year: date ? date.slice(0, 4) : '',
        remarks: duration || date,
        content: pieces.filter(Boolean).join('\n'),
        servers,
    };
}

function normalizeVideoUrl(id) {
    const raw = String(id || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    if (/^\d+$/.test(raw)) return `${site}/${raw}/`;
    return absUrl(raw);
}

// ───────────────────────── 播放 ─────────────────────────

function parseFirst(html, embedUrl) {
    if (!html) return '';

    // 播放页把真实地址放在 var FIRST = {...} / var SOURCES = [...] 里
    const first = html.match(/var\s+FIRST\s*=\s*(\{[\s\S]*?\})\s*;/);
    if (first) {
        try {
            const obj = JSON.parse(first[1]);
            const src = obj.src || obj.file || obj.url || '';
            if (src) return absUrl(src, embedUrl);
        } catch (e) {
            const src = (first[1].match(/"src"\s*:\s*"([^"]+)"/) || [])[1];
            if (src) return absUrl(src, embedUrl);
        }
    }

    const cands = [];
    const patterns = [
        /"src"\s*:\s*"([^"]+\.m3u8[^"]*)"/i,
        /"file"\s*:\s*"([^"]+\.m3u8[^"]*)"/i,
        /["']([^"']*\/universal-stream-hls\/[^"']+)["']/i,
        /["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i,
        /["'](\/[^"']+\.m3u8[^"']*)["']/i,
        /["'](https?:\/\/[^"']+\.mp4[^"']*)["']/i,
    ];
    for (const re of patterns) {
        const m = html.match(re);
        if (m) cands.push(absUrl(m[1], embedUrl));
    }
    return cands[0] || '';
}

async function playlistOk(url, header) {
    try {
        const head = await axios.head(url, {
            timeout: 8000,
            headers: header,
            validateStatus: (s) => s >= 200 && s < 400,
        });
        const ct = String(head.headers['content-type'] || '');
        if (head.status === 200 && (/mpegurl/i.test(ct) || /octet-stream/i.test(ct))) return true;
    } catch (e) {
        // HEAD 被拒就走 GET
    }

    try {
        const resp = await axios.get(url, {
            timeout: 12000,
            responseType: 'text',
            transformResponse: [(d) => d],
            headers: { ...header, 'Range': 'bytes=0-1023' },
            validateStatus: (s) => s >= 200 && s < 400,
        });
        return /#EXTM3U|#EXTINF/.test(String(resp.data || '').slice(0, 4096));
    } catch (e) {
        return false;
    }
}

async function resolvePlay(videoUrl, servers) {
    const candidates = Array.isArray(servers) && servers.length ? servers.slice() : [];
    let fallback = null;

    if (!candidates.length) {
        const idMatch = videoUrl.match(/\/(\d+)\//);
        if (idMatch) {
            const embedPage = await requestText(`${site}/embed/${idMatch[1]}/`, { Referer: site + '/' });
            extractServers(embedPage || '').forEach((u) => {
                if (!candidates.includes(u)) candidates.push(u);
            });
        }
    }

    for (const embedUrl of candidates.slice(0, 6)) {
        const html = await requestText(embedUrl, { Referer: site + '/', 'Accept': '*/*' }, { timeout: 15000 });
        const streamUrl = parseFirst(html, embedUrl);
        if (!streamUrl) continue;

        const origin = originOf(streamUrl);
        const header = {
            'User-Agent': UA,
            'Referer': origin + '/',
            'Origin': origin,
            'Accept': '*/*',
        };

        if (/\.mp4(\?|$)/i.test(streamUrl)) {
            return { parse: 0, url: streamUrl, header };
        }
        if (await playlistOk(streamUrl, header)) {
            return { parse: 0, url: streamUrl, header };
        }
        // 清单这次没验通也先留着，全部失败时兜底用
        if (!fallback) fallback = { url: streamUrl, header };
    }

    if (fallback) return { parse: 0, url: fallback.url, header: fallback.header };
    return null;
}

// ───────────────────────── 接口 ─────────────────────────

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const first = await listPage(`${site}/recent/`, 'browse_videos');
    let list = first.list;

    if (!list.length) {
        const html = await requestText(`${site}/recent/`, { Referer: site + '/' });
        list = cardList(html);
    }

    return { class: classes, filters: {}, list: toVodList(list) };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    let tid = String(body.id || body.tid || 'recent').trim().replace(/^\/+|\/+$/g, '');
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!tid || tid === 'all' || tid === '0') tid = 'recent';
    if (/^https?:\/\//i.test(tid)) {
        tid = new URL(tid).pathname.replace(/^\/+|\/+$/g, '');
    }

    const useSort = SORT_SLUGS.has(tid);
    const ajaxKey = useSort ? 'browse_videos' : 'category_videos';
    const base = useSort && page > 1 ? `${site}/${tid}/${page}/` : `${site}/${tid}/`;
    const url = !useSort && page > 1 ? `${base}?page=${page}` : base;

    let data = await listPage(url, ajaxKey);
    let list = data.list;
    let pagecount = data.pagecount;

    if (!list.length) {
        const html = await requestText(base, { Referer: site + '/' });
        list = cardList(html);
        const $ = load(html);
        let max = 0;
        $('a[href*="page="], a[href*="/' + tid + '/"]').each((_, el) => {
            const href = $(el).attr('href') || '';
            const m = href.match(/page=(\d+)|\/(\d+)\/?$/);
            if (m) max = Math.max(max, parseInt(m[1] || m[2], 10));
        });
        if (max) pagecount = max;
    }

    if (!pagecount || pagecount <= page) pagecount = list.length >= perPage ? page + 1 : page;

    return { page, pagecount, limit: perPage, total: pagecount, list: toVodList(list) };
}

async function detail(inReq, _outResp) {
    const body = inReq.body || {};
    let raw = body.id ?? body.url ?? body.vod_id ?? '';
    if (Array.isArray(raw)) raw = raw[0];
    raw = String(raw ?? '').trim();
    if (raw.includes('$')) raw = raw.slice(raw.lastIndexOf('$') + 1);

    const videoUrl = normalizeVideoUrl(raw);
    if (!videoUrl) return { list: [] };

    const info = await buildDetail(videoUrl);
    if (!info) return { list: [] };

    return {
        list: [{
            vod_id: videoUrl,
            vod_name: info.name,
            vod_pic: info.pic,
            vod_year: info.year,
            vod_remarks: info.remarks,
            vod_content: info.content,
            vod_play_from: 'JavSeen',
            vod_play_url: `正片$${videoUrl}`,
        }],
    };
}

async function play(inReq, _outResp) {
    const body = inReq.body || {};
    let raw = body.id ?? body.url ?? body.play ?? body.vod_id ?? '';
    if (Array.isArray(raw)) raw = raw[0];
    raw = String(raw ?? '').trim();
    if (!raw) throw new Error('缺少视频 id');

    if (raw.includes('$$$')) raw = raw.split('$$$').pop() || '';
    if (raw.includes('$$')) raw = raw.split('$$').pop() || '';
    if (raw.includes('$') && !/^https?:\/\//i.test(raw)) raw = raw.slice(raw.lastIndexOf('$') + 1);

    const videoUrl = normalizeVideoUrl(raw);
    if (!videoUrl) throw new Error('缺少视频 id');

    const info = await buildDetail(videoUrl);
    const servers = info ? info.servers : [];

    const result = await resolvePlay(videoUrl, servers);
    if (result) return result;

    // 兜底：把 embed 页交给播放器自己处理
    const idMatch = videoUrl.match(/\/(\d+)\//);
    const fallback = idMatch ? `${site}/embed/${idMatch[1]}/` : videoUrl;
    return {
        parse: 1,
        url: fallback,
        header: { 'User-Agent': UA, 'Referer': site + '/' },
    };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.keyword || body.w || '').trim();
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!wd) return { page, pagecount: 1, list: [] };

    const url = `${site}/search/video/?ajax=search_results&s=${encodeURIComponent(wd)}&o=recent&t=all&d=all&c=0&page=${page}`;
    const json = await requestJson(url, { Referer: `${site}/search/video/?s=${encodeURIComponent(wd)}` });

    let list = [];
    let pagecount = 0;
    if (json) {
        list = cardList(json.html || '');
        pagecount = maxPageFrom(json, page);
    } else {
        const html = await requestText(`${site}/search/video/?s=${encodeURIComponent(wd)}`, { Referer: site + '/' });
        list = cardList(html);
    }

    if (!pagecount || pagecount <= page) pagecount = list.length >= perPage ? page + 1 : page;

    return { page, pagecount, limit: perPage, list: toVodList(list) };
}

export default {
    meta: {
        key: 'javseen',
        name: '🌸JavSeen',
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
