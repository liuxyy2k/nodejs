import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://www4.24-jav.com';
const player = 'https://player.meeheeplayer.com';

/* ========================= 基础请求 ========================= */
async function request(reqUrl, headers = {}) {
    const resp = await axios.get(reqUrl, {
        headers: {
            'User-Agent': UA,
            'Accept-Language': 'th,en;q=0.8,zh;q=0.9',
            'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            'Referer': site + '/',
            ...headers,
        },
        timeout: 20000,
        maxRedirects: 5,
        responseType: 'text',
        validateStatus: () => true,
    });
    return resp.data || '';
}

async function requestJson(reqUrl, headers = {}) {
    const txt = await request(reqUrl, { 'Accept': 'application/json', ...headers });
    try { return typeof txt === 'string' ? JSON.parse(txt) : (txt || {}); } catch { return {}; }
}

/* ========================= 列表解析 ========================= */
function parseVods($) {
    const videos = [];
    const seen = new Set();

    $('article.box').each((_, element) => {
        const $el = $(element);
        const $a = $el.find('a.tip').first();
        const href = $a.attr('href') || $el.find('a[href]').first().attr('href') || '';

        const id = href.replace(/[?#].*$/, '').split('/').filter(Boolean).pop() || '';
        const name = (
            $el.find('.entry-title').first().text() ||
            $a.attr('title') ||
            $el.find('img').attr('alt') ||
            ''
        ).trim();
        if (!id || !name) return;

        const pic =
            $el.find('img.entry-image').attr('src') ||
            $el.find('img').attr('data-src') ||
            $el.find('img').attr('src') ||
            '';

        const year = $el.find('.addyear').first().text().trim();
        const quality = $el.find('.quality').first().text().trim();
        const genres = $el.find('.note .g a').map((_, g) => $(g).text().trim()).get().filter(Boolean);

        if (seen.has(id)) return;
        seen.add(id);

        videos.push({
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: year,
            vod_remarks: quality,
            vod_content: genres.join(' / '),
        });
    });

    return videos;
}

/* ========================= 播放源解析 ========================= */
/* 详情页 iframe: mee18player.com/play/{32位hash}
 * 播放页:       player.meeheeplayer.com/embed/{hash}  内含 ticket
 * 元数据:       GET  /api/video/{hash}?t={ticket}     -> md5 / subtitle
 * 取流:         POST /api/resolve {md5,hasSubtitle,videoId,token} -> videoUrl(多码率 m3u8)
 */
async function resolveStream(hash) {
    if (!hash) return '';
    try {
        const embedHtml = await request(`${player}/embed/${hash}`, { 'Referer': site + '/' });
        const tm = embedHtml.match(/"ticket"\s*:\s*"([^"]+)"/);
        const ticket = tm ? tm[1] : '';

        const info = await requestJson(
            `${player}/api/video/${hash}${ticket ? '?t=' + encodeURIComponent(ticket) : ''}`,
            { 'Referer': `${player}/` }
        );

        const md5 = (info.video && info.video.md5) || hash;
        const hasSubtitle = !!(info.video && info.video.subtitle);

        const resp = await axios.post(
            `${player}/api/resolve`,
            {
                md5,
                hasSubtitle,
                videoId: hash,
                ...(ticket ? { token: ticket } : {}),
            },
            {
                headers: {
                    'User-Agent': UA,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'Referer': `${player}/`,
                    'Origin': player,
                },
                timeout: 20000,
                validateStatus: () => true,
            }
        );

        const data = resp.data || {};
        const url = data.videoUrl || data.url || '';
        return typeof url === 'string' ? url : '';
    } catch (e) {
        return '';
    }
}

function pickHash(text) {
    const s = String(text || '');
    const m = s.match(/[a-f0-9]{32}/i);
    return m ? m[0].toLowerCase() : '';
}

/* ========================= 接口 ========================= */
async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = [
        { type_id: 'new', type_name: '最新' },
        { type_id: 'genre/mature', type_name: 'Mature' },
        { type_id: 'genre/big-tits', type_name: 'นมใหญ่' },
        { type_id: 'genre/pretty-girl', type_name: 'สาวสวย' },
        { type_id: 'genre/married', type_name: 'แต่งงานแล้ว' },
        { type_id: 'country/japan', type_name: 'ญี่ปุ่น' },
        { type_id: 'director', type_name: 'ผู้กำกับ' },
        { type_id: 'actor', type_name: 'นักแสดง' },
    ];

    const html = await request(site + '/');
    const $ = load(html);
    const list = parseVods($);

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const body = inReq.body || {};
    const tid = String(body.id || body.tid || body.type_id || 'new').replace(/^\/+|\/+$/g, '');
    const page = parseInt(body.page, 10) || 1;

    let url;
    if (!tid || tid === 'new' || tid === 'latest') {
        url = page > 1 ? `${site}/page/${page}/` : `${site}/`;
    } else {
        url = page > 1 ? `${site}/${tid}/page/${page}/` : `${site}/${tid}/`;
    }

    const html = await request(url);
    const $ = load(html);
    const list = parseVods($);

    return { page, pagecount: page + 1, list };
}

async function detail(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    const slug = raw.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').filter(Boolean).pop() || '';
    if (!slug) return { list: [] };

    const url = /^https?:\/\//i.test(raw) ? raw : `${site}/${slug}/`;
    const html = await request(url, { 'Referer': site + '/' });
    const $ = load(html);

    const name = (
        $('meta[property="og:title"]').attr('content') ||
        $('h1.entry-title').first().text() ||
        $('title').text() ||
        slug
    ).trim().replace(/\s*-\s*24-Jav.*$/i, '');

    const pic = $('meta[property="og:image"]').attr('content') || '';
    const content = ($('meta[property="og:description"]').attr('content') || '').trim();

    const year =
        ($('time[itemprop="datePublished"]').attr('datetime') || '').slice(0, 4) ||
        $('.addyear').first().text().trim();

    /* 从 iframe / 页面脚本里取播放器 hash */
    let hash = '';
    const im = html.match(/mee18player\.com\/play\/([a-f0-9]{32})/i);
    if (im) hash = im[1];
    if (!hash) {
        const im2 = html.match(/\/embed\/([a-f0-9]{32})/i);
        if (im2) hash = im2[1];
    }

    /* 直取 m3u8；失败则把播放页交给 play() 现场解析 */
    let playUrl = '';
    if (hash) {
        const stream = await resolveStream(hash);
        playUrl = stream
            ? `第1集$${stream}`
            : `第1集$https://player.meeheeplayer.com/embed/${hash}`;
    }

    return {
        list: [{
            vod_id: slug,
            vod_name: name,
            vod_pic: pic,
            vod_year: year,
            vod_content: content,
            vod_play_from: playUrl ? '24Jav' : '',
            vod_play_url: playUrl,
        }],
    };
}

async function play(inReq, _outResp) {
    let id = String((inReq.body && inReq.body.id) || '').trim();
    if (!id) return { parse: 0, url: '', header: { 'User-Agent': UA, 'Referer': site + '/' } };

    /* 兼容 第1集$url / from$$$url */
    if (id.includes('$')) id = id.split('$').pop();
    if (id.includes('#')) id = id.split('#').pop();

    const header = { 'User-Agent': UA, 'Referer': player + '/' };
    const headerSite = { 'User-Agent': UA, 'Referer': site + '/' };

    /* 已经是直链（m3u8 / playerlist.txt / mp4） */
    if (/^https?:\/\//i.test(id) && /(\.m3u8|playerlist\.txt|\.mp4)(\?|#|$)/i.test(id)) {
        return { parse: 0, url: id, header };
    }
    if (/\/api\/hls\//i.test(id)) {
        return { parse: 0, url: id, header };
    }

    /* 播放页 / embed / 纯 hash -> 现场解析 */
    const hash = pickHash(id);
    if (hash) {
        const stream = await resolveStream(hash);
        if (stream) return { parse: 0, url: stream, header };
        return {
            parse: 1,
            url: `https://player.meeheeplayer.com/embed/${hash}`,
            header: headerSite,
        };
    }

    /* 兜底：当成播放页交给客户端嗅探 */
    return { parse: 1, url: id, header: headerSite };
}

async function search(inReq, _outResp) {
    const body = inReq.body || {};
    const wd = String(body.wd || body.key || body.keyword || '').trim();
    if (!wd) return { list: [] };

    const page = parseInt(body.page, 10) || 1;
    const q = encodeURIComponent(wd);
    const url = page > 1
        ? `${site}/search-jav/page/${page}/?q=${q}`
        : `${site}/search-jav/?q=${q}`;

    const html = await request(url);
    const $ = load(html);

    return { list: parseVods($) };
}

export default {
    meta: {
        key: '24jav',
        name: '🌸Jav·24',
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