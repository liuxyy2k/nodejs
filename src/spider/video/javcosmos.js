import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javcosmos.com';

/* ------------------------------------------------------------------ */
/* Cookie 会话（站点有浏览门禁 + 播放票据绑定浏览器）                  */
/* ------------------------------------------------------------------ */

const jar = new Map();
let gateAt = 0;
let gateTask = null;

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

function passGate(force = false) {
    if (!force && gateTask && Date.now() - gateAt < 20 * 60 * 1000) return gateTask;
    if (gateTask && gateAt && Date.now() - gateAt < 1500) return gateTask;

    gateAt = Date.now();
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
            return resp;
        })
        .catch(() => null);
    return gateTask;
}

async function request(reqUrl, headers = {}) {
    await passGate();
    let resp = await axios.get(reqUrl, {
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

    // 门禁过期时补一次
    if (resp.status === 403 || resp.status === 401) {
        await passGate(true);
        resp = await axios.get(reqUrl, {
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
    }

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 把外部传进来的 id 归一成站点作品数字 id。
 * 支持：纯数字 / "99996" / "正片$99996" / "SSIS-806"（番号走搜索反查）
 */
async function normalizeWorkId(raw) {
    const text = String(raw || '').trim();
    const tail = text.split('$').pop().trim();
    const direct = tail.match(/\d{3,}/);
    if (/^\d+$/.test(tail) && direct) return direct[0];

    const code = pickCode(tail);
    if (code) {
        try {
            const html = await request(`${site}/search?q=${encodeURIComponent(code)}`);
            const $ = load(html);
            const list = parseVods($);
            const hit = list.find((v) => (v.vod_remarks || '').toUpperCase().includes(code));
            if (hit) return String(hit.vod_id);
            if (list[0]) return String(list[0].vod_id);
        } catch (e) {
            /* 反查失败返回空，避免拿错 id */
        }
        return '';
    }
    return direct ? direct[0] : '';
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
/* 播放地址                                                            */
/*                                                                     */
/* 站点两条线：                                                        */
/*   线 1  /api/video/sessions → /api/video/media/stream?ticket=...    */
/*         是本站代理的 HLS，票据和浏览器 Cookie 绑定，请求必须带      */
/*         同一份 Cookie，否则 403 Media ticket is not for this browser*/
/*   线 2  /api/video/r2      → R2 预签名 MP4 直链（4 小时有效）      */
/*         不绑 Cookie，任何播放器直接能拉，优先用这条                 */
/*                                                                     */
/* 媒体接口有严格限流（同 IP 短时间十几次就 429 rate_limited），       */
/* 所以这里做三件事：串行排队 + 失败退避重试 + 结果缓存。              */
/* ------------------------------------------------------------------ */

const playCache = new Map(); // id -> { url, kind, header, expireAt }
const deadCache = new Map(); // id -> 时间戳（确认没片源，短时间别再打接口）
const API_GAP = 900;
let apiChain = Promise.resolve();
let apiLast = 0;

function queued(fn) {
    const run = apiChain.then(async () => {
        const wait = Math.max(0, apiLast + API_GAP - Date.now());
        if (wait > 0) await sleep(wait);
        apiLast = Date.now();
        return fn();
    });
    apiChain = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

async function mediaApi(path, body, workId) {
    await passGate();
    const resp = await queued(() =>
        axios.post(`${site}${path}`, body, {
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
        })
    );
    absorb(resp);
    return { status: resp.status, data: resp.data && typeof resp.data === 'object' ? resp.data : {} };
}

function cacheGet(id) {
    const hit = playCache.get(String(id));
    if (!hit) return null;
    if (hit.expireAt && hit.expireAt < Date.now() + 60000) {
        playCache.delete(String(id));
        return null;
    }
    return hit;
}

/**
 * 取某部作品的播放地址
 * @param {string|number} workId
 * @param {{retry?: boolean}} opt
 * @returns {Promise<{url:string, kind:string, header:object}|null>}
 */
async function resolvePlay(workId, opt = {}) {
    const id = String(workId);
    const cached = cacheGet(id);
    if (cached) return cached;

    const attempts = opt.retry === false ? 1 : 3;
    let sawUnavailable = false;

    for (let i = 0; i < attempts; i++) {
        // 线 2：R2 MP4 直链（免 Cookie，最省事）
        const r2 = await mediaApi('/api/video/r2', { workId: Number(id) }, id);
        if (r2.data && r2.data.fileUrl) {
            const out = {
                url: r2.data.fileUrl,
                kind: 'mp4',
                header: { 'User-Agent': UA },
                expireAt: Date.now() + 3 * 60 * 60 * 1000,
            };
            playCache.set(id, out);
            deadCache.delete(id);
            return out;
        }
        if (r2.status === 429 || r2.status === 401 || r2.data.status === 'rate_limited' || r2.data.status === 'guest_limit') {
            if (i < attempts - 1) {
                await sleep(1800 * (i + 1));
                continue;
            }
        }
        if (r2.data.status === 'not_found' || r2.status === 404) sawUnavailable = true;

        // 线 1：播放会话 + 本站代理 HLS（要同一份 Cookie）
        const ses = await mediaApi('/api/video/sessions', { workId: Number(id), direct: true }, id);
        if (ses.data && ses.data.playlistUrl) {
            const out = {
                url: absUrl(ses.data.playlistUrl),
                kind: 'hls',
                header: {
                    'User-Agent': UA,
                    'Referer': `${site}/work/${id}`,
                    'Cookie': cookieString(),
                },
                expireAt: ses.data.expiresAt ? ses.data.expiresAt * 1000 - 120000 : Date.now() + 40 * 60 * 1000,
            };
            playCache.set(id, out);
            deadCache.delete(id);
            return out;
        }
        if (ses.status === 429 || ses.status === 401 || ses.data.status === 'rate_limited' || ses.data.status === 'guest_limit') {
            if (i < attempts - 1) {
                await sleep(1800 * (i + 1));
                continue;
            }
        }
        if (ses.status === 404 || ses.data.status === 'unavailable') {
            deadCache.set(id, Date.now());
        }
        break;
    }

    if (sawUnavailable) deadCache.set(id, Date.now());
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
    const id = await normalizeWorkId(inReq.body && inReq.body.id);
    if (!id) return { list: [] };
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

    /* 播放地址：详情里直接给真地址。
       有缓存直接复用；没缓存打一次媒体接口（不重试，避免详情页刷列表时被限流拖慢），
       万一这次碰上限流，就退回 id 形式，播放时 /play 再当场解析，不会出现空地址。 */
    let play = cacheGet(id);
    if (!play && !deadCache.has(id)) {
        play = await resolvePlay(id, { retry: false });
    }

    const knownDead = !play && deadCache.has(id);
    const playUrl = play ? play.url : knownDead ? '' : id;
    const remarks = play
        ? play.kind === 'mp4'
            ? '可播放 · MP4'
            : '可播放 · HLS'
        : knownDead
        ? '暂无片源'
        : '点击解析播放';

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
                vod_remarks: remarks,
                vod_actor: actresses.join(','),
                vod_director: facts['导演'] || '',
                vod_serial: code,
                vod_pubdate: pubdate,
                vod_duration: duration,
                vod_content: contentParts.join('\n'),
                vod_play_from: 'javcosmos',
                vod_play_url: knownDead ? '' : `正片$${playUrl}`,
            },
        ],
    };
}

async function play(inReq, _outResp) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    if (!raw) return { parse: 0, url: '' };

    // 传进来的是已经解析好的地址（详情里下发的那种），直接回给播放器
    if (/^https?:\/\//i.test(raw)) {
        const m = raw.match(/\/works\/(\d+)\//);
        if (m) {
            const fresh = await resolvePlay(m[1]);
            if (fresh) return { parse: 0, url: fresh.url, header: fresh.header };
        }
        if (/javcosmos\.com\/api\/video\//i.test(raw)) {
            return {
                parse: 0,
                url: raw,
                header: {
                    'User-Agent': UA,
                    'Referer': `${site}/`,
                    'Cookie': cookieString(),
                },
            };
        }
        return { parse: 0, url: raw };
    }

    // 传进来的是作品 id / 番号（详情里可能给的就是 id）
    const id = await normalizeWorkId(raw);
    if (!id) return { parse: 0, url: '' };

    const play = await resolvePlay(id, { retry: true });
    if (!play) return { parse: 0, url: '' };

    return { parse: 0, url: play.url, header: play.header };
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
        name: '🌸JavCosmos',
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
