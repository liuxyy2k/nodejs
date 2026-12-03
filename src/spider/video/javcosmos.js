import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javcosmos.com';

/* ------------------------------------------------------------------ */
/* Cookie 会话（站点有浏览门禁 + 播放票据绑定浏览器）                  */
/* ------------------------------------------------------------------ */

const jar = new Map();

function cookieString() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function absorb(resp) {
    const raw = resp && resp.headers ? resp.headers['set-cookie'] : null;
    if (!raw) return;
    for (const line of [].concat(raw)) {
        const pair = String(line).split(';')[0];
        const idx = pair.indexOf('=');
        if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
}

let gateTask = null;

function passGate() {
    if (gateTask) return gateTask;
    gateTask = axios
        .post(`${site}/_browse/gate`, '', {
            headers: {
                'User-Agent': UA,
                'Accept': '*/*',
                'Accept-Language': 'zh-CN,zh;q=0.9',
                'Content-Type': 'text/plain;charset=UTF-8',
                'Origin': site,
                'Referer': `${site}/`,
                'Sec-Fetch-Dest': 'empty',
                'Sec-Fetch-Mode': 'cors',
                'Sec-Fetch-Site': 'same-origin',
                'x-site-gate': '1',
                'Cookie': cookieString(),
            },
            timeout: 20000,
            validateStatus: () => true,
        })
        .then((resp) => {
            absorb(resp);
            if (resp.status >= 400) gateTask = null;
            return resp;
        })
        .catch(() => {
            gateTask = null;
            return null;
        });
    return gateTask;
}

async function request(reqUrl, headers = {}) {
    await passGate();
    const resp = await axios.get(reqUrl, {
        headers: {
            'User-Agent': UA,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'Referer': `${site}/`,
            'Cookie': cookieString(),
            ...headers,
        },
        timeout: 25000,
        validateStatus: () => true,
    });
    absorb(resp);
    if (resp.status >= 400) throw new Error(`HTTP ${resp.status}`);
    return resp.data;
}

function absUrl(u) {
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return u;
    return site + (u.startsWith('/') ? u : `/${u}`);
}

function cleanPic(u) {
    return absUrl(u).replace(/\?.*$/, '');
}

function pickCode(text) {
    const m = String(text || '').match(/([A-Za-z]{2,10}-\d{2,6})/);
    return m ? m[1].toUpperCase() : '';
}

/* ------------------------------------------------------------------ */
/* 列表解析                                                            */
/* ------------------------------------------------------------------ */

function parseVods($) {
    const videos = [];
    const seen = new Set();

    $('a[href*="/work/"]').each((_, element) => {
        const a = $(element);
        const href = a.attr('href') || '';
        const matched = href.match(/\/work\/(\d+)/);
        if (!matched) return;

        const id = matched[1];
        if (seen.has(id)) return;

        const img = a.find('img').first();
        const pic = cleanPic(img.attr('src') || img.attr('data-src') || '');
        if (!pic) return;

        const alt = img.attr('alt') || '';
        const altName = alt.replace(/[，,].*$/, '').trim();

        const code =
            (a.find('.code-plate').first().attr('aria-label') || '').trim() ||
            pickCode(alt) ||
            pickCode(a.parent().text());

        const who = a.find('.ready-who').first().text().trim() || (altName && !pickCode(altName) ? altName : '');
        const title = a.find('h3, .rank-row-title').first().text().replace(/\s+/g, ' ').trim();

        let name = title || [code, who].filter(Boolean).join(' ');
        if (!name) name = altName || code || `作品 ${id}`;

        const dateHit = a.parent().text().match(/(\d{4})-(\d{2})-(\d{2})/);
        const year = dateHit ? dateHit[1] : '';

        seen.add(id);
        videos.push({
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: year,
            vod_remarks: [code, who].filter(Boolean).join(' · ') || code,
        });
    });

    return videos;
}

function hasNextPage($, page) {
    const wanted = String(page + 1);
    return $('a[href]').filter((_, el) => {
        const href = $(el).attr('href') || '';
        const m = href.match(/[?&]page=(\d+)/);
        return m && m[1] === wanted;
    }).length > 0;
}

/* ------------------------------------------------------------------ */
/* 播放会话                                                            */
/* ------------------------------------------------------------------ */

const sessionCache = new Map();

async function createPlaySession(workId) {
    const cached = sessionCache.get(String(workId));
    if (cached && cached.expiresAt && cached.expiresAt * 1000 > Date.now() + 30000) {
        return cached;
    }

    await passGate();
    const resp = await axios.post(
        `${site}/api/video/sessions`,
        { workId: Number(workId), direct: true },
        {
            headers: {
                'User-Agent': UA,
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'Origin': site,
                'Referer': `${site}/work/${workId}`,
                'x-site-gate': '1',
                'Cookie': cookieString(),
            },
            timeout: 25000,
            validateStatus: () => true,
        }
    );
    absorb(resp);

    const data = resp.status < 400 ? resp.data || null : null;
    if (data && data.playlistUrl) {
        sessionCache.set(String(workId), data);
        return data;
    }
    return null;
}

/* ------------------------------------------------------------------ */
/* Spider API                                                          */
/* ------------------------------------------------------------------ */

async function init(_inReq, _outResp) {
    return {};
}

async function home(_inReq, _outResp) {
    const classes = [
        { type_id: 'new', type_name: '最新上架' },
        { type_id: 'hot', type_name: '周热度榜' },
        { type_id: 'oldest', type_name: '经典旧作' },
        { type_id: 'upcoming', type_name: '即将发售' },
    ];

    const html = await request(`${site}/discover`);
    const $ = load(html);
    const list = parseVods($);

    try {
        const genreHtml = await request(`${site}/genres`);
        const $g = load(genreHtml);
        const added = new Set();
        $g('a[href*="/genre/"]').each((_, el) => {
            const href = $g(el).attr('href') || '';
            const m = href.match(/\/genre\/(\d+)/);
            if (!m || added.has(m[1]) || added.size >= 40) return;
            const name = $g(el)
                .text()
                .replace(/[\d,，]+\s*部\s*$/, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (!name) return;
            added.add(m[1]);
            classes.push({ type_id: `genre-${m[1]}`, type_name: name });
        });
    } catch (e) {
        /* 类别目录拿不到不影响首页 */
    }

    return { class: classes, list, filters: {} };
}

async function category(inReq, _outResp) {
    const tid = String(inReq.body.id || 'new');
    const page = parseInt(inReq.body.page, 10) || 1;

    let url = '';
    let pagecount = page;

    if (/^genre-\d+$/.test(tid)) {
        url = `${site}/genre/${tid.slice(6)}?page=${page}`;
    } else if (/^actress-\d+$/.test(tid)) {
        url = `${site}/actress/${tid.slice(8)}?page=${page}`;
    } else if (/^maker-\d+$/.test(tid)) {
        url = `${site}/maker/${tid.slice(6)}?page=${page}`;
    } else if (tid === 'hot') {
        url = `${site}/rankings/weekly`;
    } else if (tid === 'oldest') {
        url = `${site}/discover?sort=oldest&page=${page}`;
    } else if (tid === 'upcoming') {
        url = `${site}/discover?view=upcoming&page=${page}`;
    } else {
        url = `${site}/discover?page=${page}`;
    }

    const html = await request(url);
    const $ = load(html);
    const list = parseVods($);
    if (hasNextPage($, page)) pagecount = page + 1;

    return { page, pagecount, limit: list.length, total: pagecount, list };
}

async function detail(inReq, _outResp) {
    const id = String(inReq.body.id || '').replace(/[^\d]/g, '');
    const url = `${site}/work/${id}`;
    const html = await request(url);
    const $ = load(html);

    const title = $('h1').first().text().replace(/\s+/g, ' ').trim();

    const facts = {};
    $('.detail-facts dl > div').each((_, el) => {
        const key = $(el).find('dt').first().text().replace(/\s+/g, ' ').trim();
        if (!key) return;
        const val = $(el)
            .find('dd')
            .first()
            .text()
            .replace(/\s+/g, ' ')
            .replace(/复制$/, '')
            .trim();
        facts[key] = val;
    });

    const code =
        ($('.detail-facts .code-plate').first().attr('aria-label') || '').trim() || pickCode(title);

    const pic = cleanPic(
        $('meta[property="og:image"]').attr('content') || $('.detail-cover img').first().attr('src') || ''
    );

    const genres = [];
    $('a[href*="/genre/"]').each((_, el) => {
        const text = $(el).text().replace(/\s+/g, ' ').trim();
        if (text && !genres.includes(text)) genres.push(text);
    });

    const actresses = [];
    $('a[href*="/actress/"]').each((_, el) => {
        const text = $(el).text().replace(/\s+/g, ' ').trim();
        if (text && text.length < 30 && !text.includes('全部作品') && !actresses.includes(text)) {
            actresses.push(text);
        }
    });

    const summary = ($('meta[name="description"]').attr('content') || '').trim();
    const pubdate = facts['发售日期'] || (html.match(/(\d{4}-\d{2}-\d{2})\s*(?:发售|预定)/) || [])[1] || '';
    const year = pubdate.slice(0, 4);
    const duration = facts['时长'] || '';

    const session = await createPlaySession(id);
    const playable = Boolean(session && session.playlistUrl);

    let name = title;
    if (code && name.toUpperCase().startsWith(code.toUpperCase())) {
        name = name.slice(code.length).replace(/^[\s·\-]+/, '').trim() || title;
    }

    const contentParts = [];
    if (summary) contentParts.push(summary);
    if (genres.length) contentParts.push(`类别：${genres.join(' / ')}`);

    return {
        list: [
            {
                vod_id: id,
                vod_name: code && name !== code ? `${code} ${name}` : name,
                vod_pic: pic,
                vod_year: year,
                vod_area: '日本',
                vod_lang: '日语',
                vod_remarks: playable ? '可播放' : '暂无资源',
                vod_actor: actresses.join(','),
                vod_director: facts['导演'] || '',
                vod_serial: code,
                vod_pubdate: pubdate,
                vod_duration: duration,
                vod_content: contentParts.join('\n'),
                vod_play_from: 'javcosmos',
                vod_play_url: playable ? `正片$${id}` : '',
            },
        ],
    };
}

async function play(inReq, _outResp) {
    const id = String(inReq.body.id || '')
        .split('$')
        .pop()
        .replace(/[^\d]/g, '');
    if (!id) return { parse: 0, url: '' };

    const session = await createPlaySession(id);
    if (!session || !session.playlistUrl) return { parse: 0, url: '' };

    return {
        parse: 0,
        url: absUrl(session.playlistUrl),
        header: {
            'User-Agent': UA,
            'Referer': `${site}/work/${id}`,
            'Cookie': cookieString(),
        },
    };
}

async function search(inReq, _outResp) {
    const wd = String(inReq.body.wd || '').trim();
    const page = parseInt(inReq.body.page, 10) || 1;
    if (!wd) return { list: [] };

    const url = `${site}/search?q=${encodeURIComponent(wd)}&page=${page}`;
    const html = await request(url);
    const $ = load(html);
    const list = parseVods($);

    return { page, pagecount: hasNextPage($, page) ? page + 1 : page, list };
}

export default {
    meta: {
        key: 'javcosmos',
        name: '🌌JavCosmos',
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
