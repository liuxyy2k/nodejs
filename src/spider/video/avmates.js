import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://avmates.com';
const perPage = 34;

// 站点是 WordPress：列表页服务端直出（article.entry-card），首页/排行榜是 block 模板，热门页是另一套 popular-item
const classes = [
    { type_id: 'new', type_name: '最新' },
    { type_id: 'popular', type_name: '热门' },
    { type_id: 'uncensored', type_name: '无码' },
    { type_id: 'ranking', type_name: '排行榜' },
    { type_id: 'playlist/lesbian', type_name: '专题·女同' },
    { type_id: 'playlist/ntr', type_name: '专题·NTR' },
    { type_id: 'playlist/school-girls', type_name: '专题·校服' },
    { type_id: 'playlist/uniform', type_name: '专题·制服' },
    { type_id: 'playlist/married-woman-housewife', type_name: '专题·人妻' },
    { type_id: 'playlist/beautiful-breasts', type_name: '专题·美乳' },
    { type_id: 'playlist/big-butt', type_name: '专题·大臀' },
    { type_id: 'playlist/cowgirl', type_name: '专题·骑乘' },
    { type_id: 'playlist/blowjob', type_name: '专题·口交' },
    { type_id: 'playlist/amateur', type_name: '专题·素人' },
    { type_id: 'playlist/mature-woman', type_name: '专题·熟女' },
    { type_id: 'playlist/freevideo', type_name: '专题·免费' },
    { type_id: 'playlist/harem', type_name: '专题·后宫' },
    { type_id: 'playlist/tickling', type_name: '专题·挠痒' },
];

// 单页展示、无翻页的分类
const SINGLE_PAGE = new Set(['popular', 'ranking']);

const HTML_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Upgrade-Insecure-Requests': '1',
};

// 播放页是第三方站点，挂在 avmates 的 iframe 里，必须带 iframe 指纹头
function embedHeaders(embedUrl) {
    let origin = '';
    try {
        origin = new URL(embedUrl).origin;
    } catch (e) {
        origin = '';
    }
    return {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'sec-ch-ua': '"Chromium";v="120", "Not:A-Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site',
        'Upgrade-Insecure-Requests': '1',
        'Referer': site + '/',
        ...(origin ? { 'Origin': origin } : {}),
    };
}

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
        return site;
    }
}

function hostOf(u) {
    try {
        return new URL(u).hostname.toLowerCase();
    } catch (e) {
        return '';
    }
}

function decodeEntities(s) {
    return String(s || '')
        .replace(/&#(\d+);/g, (_, n) => {
            const c = parseInt(n, 10);
            return Number.isFinite(c) ? String.fromCharCode(c) : _;
        })
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
            const c = parseInt(n, 16);
            return Number.isFinite(c) ? String.fromCharCode(c) : _;
        })
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&hellip;/g, '…')
        .replace(/&mdash;/g, '—')
        .replace(/&ndash;/g, '–')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

function cleanText(s) {
    return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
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

async function requestJson(reqUrl, headers = {}) {
    try {
        const resp = await axios.get(reqUrl, {
            timeout: 25000,
            responseType: 'json',
            validateStatus: (s) => s >= 200 && s < 300,
            headers: { ...HTML_HEADERS, 'Accept': 'application/json, */*;q=0.8', ...headers },
        });
        return resp.data;
    } catch (e) {
        return null;
    }
}

// 列表卡片：article.entry-card / li.wp-block-post / .popular-item 三套都兼容
function parseCards(html) {
    if (!html) return [];
    const $ = load(html);
    const out = [];
    const seen = new Set();

    const push = (href, title, pic, remarks) => {
        const url = absUrl(href);
        if (!url || seen.has(url)) return;
        if (!/avmates\.com\/\d+\/[^/]+\/?$/.test(url)) return;
        seen.add(url);
        out.push({
            vod_id: url,
            vod_name: cleanText(title) || url,
            vod_pic: absUrl(pic),
            vod_remarks: cleanText(remarks),
        });
    };

    $('article.entry-card').each((_, el) => {
        const card = $(el);
        const a = card.find('a.ct-media-container').first().length
            ? card.find('a.ct-media-container').first()
            : card.find('h2.entry-title a, a[rel="bookmark"]').first();
        const href = a.attr('href') || card.find('a').first().attr('href');
        const title = card.find('h2.entry-title').text() || a.attr('aria-label') || card.find('img').attr('alt');
        const pic = card.find('img').attr('src') || card.find('img').attr('data-src');
        const meta = card.find('.entry-meta').text();
        push(href, title, pic, meta);
    });

    if (!out.length) {
        $('li.wp-block-post').each((_, el) => {
            const card = $(el);
            const a = card.find('h3.wp-block-post-title a, a').first();
            const href = a.attr('href');
            const title = card.find('h3, h2').first().text() || a.text();
            const pic = card.find('img').attr('src') || card.find('img').attr('data-src');
            const date = card.find('time').attr('datetime') || card.find('.wp-block-post-date').text();
            push(href, title, pic, date);
        });
    }

    if (!out.length) {
        $('.popular-item').each((_, el) => {
            const card = $(el);
            const a = card.find('a[href]').first();
            const href = a.attr('href');
            const title = card.find('.popular-title').text() || card.find('img').attr('alt');
            const pic = card.find('img').attr('src') || card.find('img').attr('data-src');
            const like = card.find('.popular-likes').text();
            push(href, title, pic, like);
        });
    }

    // 最后兜底：整页捞详情链接
    if (!out.length) {
        $('a[href]').each((_, el) => {
            const a = $(el);
            const href = a.attr('href') || '';
            if (!/^https?:\/\/avmates\.com\/\d+\/[^/]+\/?$/.test(href)) return;
            const img = a.find('img').first();
            const title = a.attr('aria-label') || img.attr('alt') || a.text();
            push(href, title, img.attr('src') || img.attr('data-src'), '');
        });
    }

    return out;
}

function pageCountOf(html, page, listLength) {
    let max = 0;
    if (html) {
        const $ = load(html);
        $('nav.ct-pagination a.page-numbers, a.page-numbers, a[rel="next"]').each((_, el) => {
            const n = parseInt(cleanText($(el).text()), 10);
            if (Number.isFinite(n)) max = Math.max(max, n);
            const href = $(el).attr('href') || '';
            const m = href.match(/\/page\/(\d+)/);
            if (m) max = Math.max(max, parseInt(m[1], 10));
        });
    }
    if (max) return max;
    if (listLength >= perPage) return page + 1;
    return Math.max(page, 1);
}

function toVodList(list) {
    return (list || []).map((it) => ({
        vod_id: it.vod_id,
        vod_name: it.vod_name,
        vod_pic: it.vod_pic,
        vod_remarks: it.vod_remarks || '',
        vod_content: '',
    }));
}

function normalizeDetailUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    if (s.includes('$$$')) s = s.split('$$$').pop() || '';
    if (s.includes('$$')) s = s.split('$$').pop() || '';
    if (s.includes('$') && !/^https?:\/\//i.test(s)) s = s.slice(s.lastIndexOf('$') + 1);
    s = s.trim();
    if (/^https?:\/\//i.test(s)) return absUrl(s);
    if (/^\d+(\/|$)/.test(s)) return `${site}/${s.replace(/^\/+/, '')}${/\/$/.test(s) ? '' : '/'}`;
    if (/^[a-z0-9-]+(\/[a-z0-9-]+)?$/i.test(s)) return `${site}/${s}/`;
    return '';
}

// 从页面里抠播放器列表（站点把 iframePlayers 写在内联 JS 里）
function parsePlayers(html) {
    if (!html) return [];
    const m = html.match(/var\s+iframePlayers\s*=\s*(\[[\s\S]*?\])\s*;/);
    if (!m) return [];
    try {
        const arr = JSON.parse(m[1].replace(/\\\//g, '/'));
        return (Array.isArray(arr) ? arr : [])
            .filter((x) => x && x.url)
            .map((x) => ({ name: String(x.name || '').trim(), url: absUrl(x.url) }));
    } catch (e) {
        return [];
    }
}

function durationFrom(ld) {
    const raw = ld && ld.duration ? String(ld.duration) : '';
    const m = raw.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
    if (!m) return '';
    const h = parseInt(m[1] || '0', 10);
    const mi = parseInt(m[2] || '0', 10);
    const total = h * 60 + mi;
    if (!total) return '';
    if (h) return `${h}:${String(mi).padStart(2, '0')}:00`;
    return `${total}分钟`;
}

function parseDetail(html, pageUrl) {
    if (!html) return null;
    const $ = load(html);

    // JSON-LD 里有一份干净的 VideoObject（标题、简介、封面、时长）
    let video = null;
    $('script[type="application/ld+json"]').each((_, el) => {
        try {
            const j = JSON.parse($(el).html() || '{}');
            const nodes = j['@graph'] ? j['@graph'] : [j];
            for (const n of nodes) {
                if (n && n['@type'] === 'VideoObject') video = n;
            }
        } catch (e) {
            // 忽略坏 JSON
        }
    });

    const info = {};
    info.name = cleanText($('h1.post-title').first().text())
        || cleanText(video && video.name)
        || cleanText($('meta[property="og:title"]').attr('content'));
    info.pic = absUrl(
        $('meta[property="og:image"]').attr('content')
        || (video && (Array.isArray(video.thumbnailUrl) ? video.thumbnailUrl[0] : video.thumbnailUrl))
        || ''
    );
    info.content = cleanText($('meta[property="og:description"]').attr('content'))
        || cleanText(video && video.description);

    // 详情属性表：data-key 是稳定标识
    const infoMap = {};
    $('.video-info-item').each((_, el) => {
        const key = $(el).attr('data-key') || '';
        if (!key) return;
        infoMap[key] = cleanText($(el).find('.video-info-value').text());
    });

    info.date = infoMap.release_date || cleanText(video && video.uploadDate).slice(0, 10) || '';
    info.actors = infoMap.actor || '';
    info.maker = infoMap.maker || '';
    info.label = infoMap.label || '';
    info.series = infoMap.series || infoMap.product_series || '';
    info.code = infoMap.product_code || '';
    info.duration = durationFrom(video);

    const tags = [];
    $('meta[property="article:tag"]').each((_, el) => {
        const t = cleanText($(el).attr('content'));
        if (t) tags.push(t);
    });
    info.tags = tags;

    info.players = parsePlayers(html);

    // 下载线路（大多是 rapidgator 这类网盘，作为附加信息）
    info.downloads = [];
    $('.video-info-item[data-key="download"], a[href*="rapidgator"], a[href*="katfile"], a[href*="nitroflare"]').each((_, el) => {
        const a = $(el).is('a') ? $(el) : $(el).find('a').first();
        const href = a.attr('href');
        if (href && /^https?:\/\//i.test(href) && !info.downloads.includes(href)) info.downloads.push(href);
    });

    const lines = [];
    if (info.code) lines.push(`品番：${info.code}`);
    if (info.date) lines.push(`发售日：${info.date}`);
    if (info.duration) lines.push(`时长：${info.duration}`);
    if (info.actors) lines.push(`出演：${info.actors}`);
    if (info.maker) lines.push(`片商：${info.maker}`);
    if (info.label && info.label !== info.maker) lines.push(`厂牌：${info.label}`);
    if (info.series) lines.push(`系列：${info.series}`);
    if (tags.length) lines.push(`标签：${tags.join(' / ')}`);
    if (info.downloads.length) lines.push(`下载：${info.downloads.slice(0, 3).join(' ')}`);
    lines.push('');
    lines.push(info.content || '');
    info.fullContent = lines.join('\n').trim();

    return info;
}

async function buildDetail(pageUrl) {
    const url = normalizeDetailUrl(pageUrl);
    if (!url) return null;
    const html = await requestText(url, { Referer: site + '/' });
    if (!html) return null;
    const info = parseDetail(html, url);
    if (!info) return null;
    info.url = url;
    return info;
}

// ---------------------------------------------------------------- 播放解析

function isChallenge(html) {
    if (!html) return true;
    if (html.length < 2000) return true;
    return /Just a moment|Checking your browser|DDoS-Guard|cf-browser-verification|Enable JavaScript and cookies to continue|Please wait a few seconds/i.test(html.slice(0, 8000))
        && !/get_video\?|\.m3u8|application\/ld\+json/i.test(html);
}

function isDead(html) {
    return /Video not found|File is no longer available|deleted by the (creator|user)|404 Not Found/i.test(html);
}

async function fetchEmbed(embedUrl) {
    try {
        const resp = await axios.get(embedUrl, {
            timeout: 20000,
            maxRedirects: 5,
            responseType: 'text',
            transformResponse: [(d) => d],
            validateStatus: (s) => s >= 200 && s < 400,
            headers: embedHeaders(embedUrl),
        });
        return typeof resp.data === 'string' ? resp.data : String(resp.data || '');
    } catch (e) {
        return '';
    }
}

// 同一个播放页在一次请求里可能被看两次（先解析、后兜底），缓存一份省一次往返
const embedCache = new Map();

async function getEmbedPage(url) {
    if (embedCache.has(url)) return embedCache.get(url);
    const html = await fetchEmbed(url);
    const res = {
        html,
        dead: isDead(html),
        blocked: !html || isChallenge(html),
    };
    embedCache.set(url, res);
    return res;
}

// VOE 把 embed 页放在 DDoS-Guard 后面，但带 ?autoplay=1 会给一个跳转页，里面写着当前在用的播放域名
async function resolveVoeMirror(embedUrl) {
    const m = String(embedUrl || '').match(/^https?:\/\/[^/]+\/e\/([^/?#]+)/i);
    if (!m) return '';
    const id = m[1];
    const probes = [
        `https://voe.sx/e/${id}?autoplay=1`,
        `https://voe.sx/e/${id}`,
    ];
    for (const probe of probes) {
        const html = await requestText(probe, { Referer: site + '/' }, { timeout: 12000 });
        if (!html) continue;
        const mm = html.match(/window\.location\.href\s*=\s*'(https?:\/\/[^']+\/e\/[^']+)'/i);
        if (mm) return decodeEntities(mm[1]);
    }
    return '';
}

// 把脚本里所有字符串字面量拼起来（一半以上的这类站点都是把地址拆成几段拼的）
function concatLiterals(script) {
    const out = [];
    const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(script))) {
        out.push(m[1] !== undefined ? m[1] : m[2]);
    }
    return out.join('');
}

function collectMediaCandidates(html) {
    const un = decodeEntities(String(html || '')).replace(/\\\//g, '/');
    const cands = [];

    const push = (u) => {
        let s = String(u || '').trim();
        if (!s) return;
        if (s.startsWith('//')) s = 'https:' + s;
        if (!/^https?:\/\//i.test(s)) return;
        if (!cands.includes(s)) cands.push(s);
    };

    // 1. 直连清单 / 直连 mp4
    (un.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/g) || []).forEach(push);
    (un.match(/https?:\/\/[^"'\s<>\\]+\.mp4[^"'\s<>\\]*/g) || []).forEach(push);

    // 2. streamtape 这类：get_video?id=...&token=...
    (un.match(/https?:\/\/[^"'\s<>\\]*get_video\?[^"'\s<>\\]+/g) || []).forEach(push);

    // 3. JSON 配置里的 file / source / hls 字段
    const jsonBlocks = un.match(/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/g) || [];
    for (const block of jsonBlocks) {
        const body = block.replace(/^[\s\S]*?>/, '').replace(/<\/script>$/, '').trim();
        try {
            const j = JSON.parse(body);
            walkStrings(j, push, 0);
        } catch (e) {
            // 不是合法 JSON 就靠下面的正则
        }
    }
    (un.match(/"(?:file|source|hls|src|url|playlist|direct_access_url)"\s*:\s*"([^"]+)"/g) || []).forEach((seg) => {
        const m = seg.match(/:\s*"([^"]+)"/);
        if (m) push(m[1]);
    });

    // 4. 最后兜底：拼接字面量后再找一次
    if (!cands.length) {
        const scripts = un.match(/<script[^>]*>([\s\S]*?)<\/script>/g) || [];
        for (const s of scripts) {
            if (!/m3u8|get_video|video|source|link/i.test(s)) continue;
            const joined = concatLiterals(s);
            (joined.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/g) || []).forEach(push);
            (joined.match(/https?:\/\/[^"'\s<>\\]*get_video\?[^"'\s<>\\]+/g) || []).forEach(push);
        }
    }

    return cands;
}

function walkStrings(node, push, depth) {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node === 'string') {
        if (/\.m3u8|\.mp4|get_video\?/i.test(node)) push(node);
        return;
    }
    if (Array.isArray(node)) {
        node.forEach((it) => walkStrings(it, push, depth + 1));
        return;
    }
    if (typeof node === 'object') {
        Object.values(node).forEach((it) => walkStrings(it, push, depth + 1));
    }
}

async function mediaOk(url, embedUrl) {
    const headers = {
        ...embedHeaders(embedUrl),
        'Accept': '*/*',
        'Range': 'bytes=0-1024',
        'Referer': originOf(embedUrl) + '/',
        'Origin': originOf(embedUrl),
    };
    delete headers['Sec-Fetch-Dest'];
    delete headers['Sec-Fetch-Mode'];
    delete headers['Sec-Fetch-Site'];
    headers['Sec-Fetch-Dest'] = 'video';
    headers['Sec-Fetch-Mode'] = 'no-cors';

    try {
        const resp = await axios.get(url, {
            timeout: 15000,
            responseType: 'text',
            transformResponse: [(d) => d],
            maxRedirects: 5,
            validateStatus: (s) => s >= 200 && s < 400,
            headers,
        });
        const ct = String(resp.headers['content-type'] || '').toLowerCase();
        const body = String(resp.data || '').slice(0, 4096);
        if (/\.m3u8/i.test(url) || /mpegurl/i.test(ct)) {
            return /#EXTM3U/.test(body);
        }
        if (/^(video\/|application\/octet-stream)/.test(ct)) return true;
        return resp.status === 206 || resp.status === 200;
    } catch (e) {
        return false;
    }
}

async function resolveEmbed(embedUrl) {
    const page = await getEmbedPage(embedUrl);
    if (!page.html || page.blocked || page.dead) return null;

    const cands = collectMediaCandidates(page.html);
    if (!cands.length) return null;

    // 清单优先，其次直连文件
    cands.sort((a, b) => {
        const sa = /\.m3u8/i.test(a) ? 0 : 1;
        const sb = /\.m3u8/i.test(b) ? 0 : 1;
        return sa - sb;
    });

    for (const url of cands.slice(0, 4)) {
        if (await mediaOk(url, embedUrl)) {
            const o = originOf(embedUrl);
            return {
                url,
                header: {
                    'User-Agent': UA,
                    'Referer': o + '/',
                    'Origin': o,
                },
            };
        }
    }
    return null;
}

function pickPlayers(info) {
    const all = (info && info.players) || [];
    const main = all.filter((p) => !/trailer|預告|预告/i.test(p.name));
    const list = (main.length ? main : all).slice();
    // streamtape 上的片源被大批删除（实测新片老片都返回 Video not found），兜底时优先给 VOE
    const rank = (p) => {
        const h = hostOf(p.url);
        if (/voe\./.test(h)) return 0;
        if (/streamtape/.test(h)) return 1;
        return 2;
    };
    return list.sort((a, b) => rank(a) - rank(b));
}

// ---------------------------------------------------------------- 接口

async function init(_inReq, _outResp) {
    return {};
}

async function home(inReq, _outResp) {
    const body = inReq.body || {};
    const page = Math.max(parseInt(body.page, 10) || 1, 1);
    const url = page > 1 ? `${site}/new/page/${page}/` : `${site}/new/`;
    const html = await requestText(url, { Referer: site + '/' });
    const list = parseCards(html);
    const pagecount = pageCountOf(html, page, list.length);

    return { class: classes, filters: {}, page, pagecount, limit: perPage, total: pagecount, list: toVodList(list) };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    let tid = String(body.id || body.tid || body.type_id || 'new').trim();
    const page = Math.max(parseInt(body.page, 10) || 1, 1);

    if (!tid || tid === 'all' || tid === '0') tid = 'new';
    if (/^https?:\/\//i.test(tid)) {
        tid = new URL(tid).pathname.replace(/^\/+|\/+$/g, '');
    }
    tid = tid.replace(/^\/+|\/+$/g, '');

    const single = SINGLE_PAGE.has(tid);
    if (single && page > 1) {
        return { page, pagecount: 1, limit: perPage, total: 1, list: [] };
    }

    const url = page > 1 ? `${site}/${tid}/page/${page}/` : `${site}/${tid}/`;
    const html = await requestText(url, { Referer: site + '/' });

    let list = parseCards(html);
    let pagecount = pageCountOf(html, page, list.length);

    // 越界页/不存在的分类：站点直接 404，回头拿第一页算出真实总页数，返回空列表收尾
    if (!list.length && page > 1) {
        const firstHtml = await requestText(`${site}/${tid}/`, { Referer: site + '/' });
        const firstList = parseCards(firstHtml);
        pagecount = pageCountOf(firstHtml, 1, firstList.length);
    }

    return { page, pagecount, limit: perPage, total: pagecount, list: toVodList(list) };
}

async function detail(inReq, _outResp) {
    const body = inReq.body || {};
    const raw = Array.isArray(body.id) ? body.id[0] : (body.id ?? body.url ?? body.vod_id ?? '');
    const pageUrl = normalizeDetailUrl(raw);
    if (!pageUrl) return { list: [] };

    const info = await buildDetail(pageUrl);
    if (!info) return { list: [] };

    return {
        list: [{
            vod_id: pageUrl,
            vod_name: info.name,
            vod_pic: info.pic,
            vod_year: (info.date || '').slice(0, 4),
            vod_remarks: info.code || '',
            vod_content: info.fullContent,
            vod_play_from: 'AvMates',
            vod_play_url: `正片$${pageUrl}`,
        }],
    };
}

async function play(inReq, _outResp) {
    const body = inReq.body || {};
    let raw = Array.isArray(body.id) ? body.id[0] : (body.id ?? body.url ?? body.play ?? body.vod_id ?? '');
    raw = String(raw ?? '').trim();
    if (!raw) throw new Error('缺少视频 id');

    const pageUrl = normalizeDetailUrl(raw);
    if (!pageUrl) throw new Error('缺少视频 id');

    const info = await buildDetail(pageUrl);
    const players = pickPlayers(info);

    // 1) 先挨个解第三方播放页，哪路出真清单用哪路
    for (const p of players) {
        const r = await resolveEmbed(p.url);
        if (r) return { parse: 0, url: r.url, header: r.header };
    }

    // 2) 解不出来（机房 IP 被防护挡，或片源被删）：把播放页交给播放器
    //    VOE 优先换成它当前在用的播放域名——voe.sx/e 本身上了 DDoS-Guard，直接给会白屏
    for (const p of players) {
        if (!/voe\./i.test(hostOf(p.url))) continue;
        const mirror = await resolveVoeMirror(p.url);
        if (mirror) {
            const o = originOf(mirror);
            return { parse: 1, url: mirror, header: { 'User-Agent': UA, 'Referer': o + '/' } };
        }
    }

    // 3) 剩下的线路里挑一条没被删的
    for (const p of players) {
        const page = await getEmbedPage(p.url);
        if (page.dead) continue;
        const o = originOf(p.url);
        return {
            parse: 1,
            url: p.url,
            header: { 'User-Agent': UA, 'Referer': o + '/' },
        };
    }

    // 4) 连播放器都没有，回详情页
    return { parse: 1, url: pageUrl, header: { 'User-Agent': UA, 'Referer': site + '/' } };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.keyword || body.w || '').trim();
    const page = Math.max(parseInt(body.page, 10) || 1, 1);
    if (!wd) return { page, pagecount: 1, list: [] };

    // 站点的 /?s= 会被 WAF 拦，走 WP 自己的接口
    const api = `${site}/wp-json/wp/v2/posts?search=${encodeURIComponent(wd)}&per_page=30&page=${page}`;
    const json = await requestJson(api, { Referer: site + '/' });

    let list = [];
    let pagecount = 0;

    if (Array.isArray(json)) {
        list = json.map((x) => ({
            vod_id: absUrl(x.link),
            vod_name: cleanText(x.title && (x.title.rendered || x.title)),
            vod_pic: absUrl((x.acf && (x.acf.poster || x.acf.cover_r2_url || x.acf.r2_thumb)) || ''),
            vod_remarks: cleanText(x.date || '').slice(0, 10),
        }));
        pagecount = list.length >= 30 ? page + 1 : page;
    } else {
        const html = await requestText(`${site}/wp-json/wp/v2/posts?search=${encodeURIComponent(wd)}&per_page=30&page=${page}`, { Referer: site + '/' });
        list = parseCards(html);
        pagecount = list.length >= perPage ? page + 1 : page;
    }

    if (!list.length && page > 1) pagecount = page - 1;

    return { page, pagecount, limit: 30, total: pagecount, list: toVodList(list) };
}

export default {
    meta: {
        key: 'avmates',
        name: '🌸AvMates',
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
