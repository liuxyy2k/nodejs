import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const site = 'https://javcosmos.com';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Cookie 会话（站点有浏览门禁 + 播放票据绑定浏览器）                    */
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

/**
 * 把外部传进来的 id 归一成站点作品数字 id。
 * 支持：纯数字 / "正片$99996" / "SSIS-806"（番号走搜索反查）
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
/* 播放（本次重写）                                                     */
/*                                                                     */
/* 站点现在的播放链路：                                                 */
/*   POST /api/video/sessions → playlistUrl（本站代理 HLS，票据绑 Cookie）*/
/*   主清单 → 360/480/720 三档 AVC 子清单 → 每片一个带 ticket 的分片     */
/*   所有清单和分片都必须带同一份浏览器 Cookie，否则 403                 */
/*      "Media ticket is not for this browser"                         */
/*   另一条 POST /api/video/r2 给的是预签名 MP4，不绑 Cookie，           */
/*     但那是 HEVC（hvc1），很多播放器/浏览器解不了，而且不少作品没有。   */
/*                                                                     */
/* 所以：播放器不能再直接去拉站点。这里开两条本机中转：                  */
/*   /javcosmos/p.m3u8?w=<workId>&q=<高度>   主清单 / 子清单（重写分片）  */
/*   /javcosmos/p.seg?w=&q=&i=<分片序号>     分片透传（补 Cookie）       */
/*   /javcosmos/p.mp4?w=<workId>             r2 的 MP4 透传（带 Range）  */
/* 播放器只访问本机、不需要任何自定义请求头；Cookie、票据、过期续期都在   */
/* 中转里做掉。                                                         */
/* ---------------------------------------------------------------- */

const PROXY_PREFIX = '/javcosmos/p';
const PLAY_HEADER = { 'User-Agent': UA };

const API_GAP = 1500;          // 媒体接口两次调用之间至少隔 1.5s
let apiChain = Promise.resolve();
let apiLast = 0;
let cooldownUntil = 0;         // 撞到 429 后的全局冷却

function queued(fn) {
    const run = apiChain.then(async () => {
        const now = Date.now();
        const wait = Math.max(0, apiLast + API_GAP - now, cooldownUntil - now);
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
    return queued(async () => {
        const resp = await axios.post(`${site}${path}`, body, {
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
        });
        absorb(resp);
        const data = resp.data && typeof resp.data === 'object' ? resp.data : {};
        if (resp.status === 429 || data.status === 'rate_limited' || data.status === 'guest_limit') {
            // 短窗口突发限流，实测 5 秒内恢复
            cooldownUntil = Math.max(cooldownUntil, Date.now() + 6000);
        }
        return { status: resp.status, data };
    });
}

/* 播放会话（带缓存 + 限流重试） */
const sessionCache = new Map(); // `${workId}|${variant||'auto'}` -> { playlistUrl, exp, variant, variants }
const inflight = new Map();

async function getSession(workId, variant, force = false) {
    const id = String(workId);
    const want = String(variant || '').trim();
    const key = `${id}|${want || 'auto'}`;
    const now = Date.now();
    const hit = sessionCache.get(key);
    if (!force && hit && hit.exp - 90000 > now) return hit;
    if (!force && inflight.has(key)) return inflight.get(key);

    const task = (async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
            const body = { workId: Number(id), direct: true };
            if (want) body.variant = want;
            const r = await mediaApi('/api/video/sessions', body, id);
            if (r.status === 200 && r.data && r.data.playlistUrl) {
                const item = {
                    workId: id,
                    playlistUrl: absUrl(r.data.playlistUrl),
                    exp: r.data.expiresAt ? r.data.expiresAt * 1000 : Date.now() + 40 * 60 * 1000,
                    variant: r.data.variant || want || '',
                    variants: r.data.variants || [],
                    at: Date.now(),
                    masterList: null,
                    masterAt: 0,
                };
                sessionCache.set(key, item);
                if (item.variant) sessionCache.set(`${id}|${item.variant}`, item);
                return item;
            }
            const limited = r.status === 429 || r.data?.status === 'rate_limited' || r.data?.status === 'guest_limit';
            if (limited) {
                await sleep(1500 * (attempt + 1));
                continue;
            }
            // 404 / unavailable / not_found：这部确实没片源
            break;
        }
        return null;
    })();

    inflight.set(key, task);
    try {
        return await task;
    } finally {
        if (inflight.get(key) === task) inflight.delete(key);
    }
}

/* r2 预签名 MP4（不绑 Cookie，4 小时有效） */
const r2Cache = new Map();

async function getR2(workId, force = false) {
    const id = String(workId);
    const hit = r2Cache.get(id);
    if (!force && hit && hit.exp - 300000 > Date.now()) return hit;
    const r = await mediaApi('/api/video/r2', { workId: Number(id) }, id);
    if (r.status === 200 && r.data && r.data.fileUrl) {
        const item = { url: r.data.fileUrl, exp: Date.now() + 3.5 * 60 * 60 * 1000 };
        r2Cache.set(id, item);
        return item;
    }
    return null;
}

/* 上游清单 / 分片拉取（补 Cookie） */
function upstreamHeaders(referer) {
    return {
        'User-Agent': UA,
        'Accept': '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Origin': site,
        'Referer': referer || `${site}/`,
        'Cookie': cookieString(),
    };
}

async function fetchText(url, referer) {
    try {
        const r = await axios.get(url, {
            headers: upstreamHeaders(referer),
            responseType: 'text',
            timeout: 25000,
            validateStatus: () => true,
            transformResponse: [(d) => d],
        });
        absorb(r);
        return { status: r.status, text: typeof r.data === 'string' ? r.data : String(r.data || '') };
    } catch (e) {
        return { status: 0, text: '' };
    }
}

function parseMaster(text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l.toUpperCase().startsWith('#EXT-X-STREAM-INF')) continue;
        const resM = l.match(/RESOLUTION=(\d+)x(\d+)/i);
        const bwM = l.match(/BANDWIDTH=(\d+)/i);
        let j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
        const u = (lines[j] || '').trim();
        if (!u) continue;
        let abs = u;
        try { abs = new URL(u, baseUrl).href; } catch { /* keep */ }
        out.push({
            width: resM ? parseInt(resM[1], 10) : 0,
            height: resM ? parseInt(resM[2], 10) : 0,
            bandwidth: bwM ? parseInt(bwM[1], 10) : 0,
            url: abs,
        });
    }
    return out;
}

function parseSub(text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/);
    const segs = [];
    let dur = 0;
    let target = 4;
    for (const raw of lines) {
        const l = raw.trim();
        if (!l) continue;
        const dm = l.match(/^#EXT-X-TARGETDURATION:([\d.]+)/i);
        if (dm) { target = parseFloat(dm[1]) || target; continue; }
        const em = l.match(/^#EXTINF:([\d.]+)/i);
        if (em) { dur = parseFloat(em[1]) || target; continue; }
        if (l.startsWith('#')) continue;
        let abs = l;
        try { abs = new URL(l, baseUrl).href; } catch { /* keep */ }
        segs.push({ url: abs, dur: dur || target });
        dur = 0;
    }
    return { segs, target };
}

/* 取某个作品某一档的子清单（解析后缓存） */
const subCache = new Map(); // `${workId}|${variant}|${height}` -> { segs, target, exp, subUrl }

async function loadVariants(session, force = false) {
    const now = Date.now();
    if (!force && session.masterList && session.masterAt > now - 10 * 60 * 1000 && session.exp - 90000 > now) {
        return session.masterList;
    }
    const r = await fetchText(session.playlistUrl, `${site}/work/${session.workId}`);
    if (r.status !== 200) return null;

    let list = parseMaster(r.text, session.playlistUrl);
    let subMusic = false;
    if (!list.length) {
        // 没有多档主清单，说明它本身就是子清单
        list = [{ width: 0, height: 0, bandwidth: 0, url: session.playlistUrl }];
        subMusic = true;
    }
    session.masterList = list;
    session.masterAt = Date.now();
    session.single = subMusic;
    return list;
}

async function loadSub(session, pick, force = false) {
    const key = `${session.workId}|${session.variant || ''}|${pick.height || 0}`;
    const now = Date.now();
    const hit = subCache.get(key);
    if (!force && hit && hit.exp - 90000 > now) return hit;

    const r = await fetchText(pick.url, session.playlistUrl);
    if (r.status !== 200 || !r.text.includes('#EXTINF')) return null;

    const parsed = parseSub(r.text, pick.url);
    if (!parsed.segs.length) return null;

    const item = {
        segs: parsed.segs,
        target: parsed.target || 4,
        exp: session.exp,
        subUrl: pick.url,
        at: Date.now(),
    };
    subCache.set(key, item);
    return item;
}

/* 归一：workId + 线路 → 会话 + 选中档位 + 子清单 */
async function resolveStream(workId, variant, height, force = false) {
    const session = await getSession(workId, variant, force);
    if (!session) return null;
    const list = await loadVariants(session, force);
    if (!list || !list.length) return null;
    const want = String(height || '');
    const pick = (want && list.find((v) => String(v.height) === want)) || list[0];
    const sub = await loadSub(session, pick, force);
    if (!sub) return null;
    return { session, pick, sub, list };
}

function proxyBase(req) {
    const prefix = String(req?.server?.prefix || '/spider/javcosmos/3').replace(/\/+$/, '');
    let host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
    const addr = (() => {
        try {
            const inst = req?.server?.server || req?.server;
            const a = inst?.address?.();
            return a && typeof a === 'object' ? a : null;
        } catch {
            return null;
        }
    })();
    const port = req?.socket?.localPort ?? addr?.port ?? 0;
    if (!host) host = port ? `127.0.0.1:${port}` : '127.0.0.1:9978';
    if (port && port !== 80 && port !== 443 && !host.includes(':')) host = `${host}:${port}`;
    const proto = String(req?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
    return `${proto}://${host}${prefix}`;
}

function buildMasterPlaylist(base, workId, variant, list) {
    const out = ['#EXTM3U', '#EXT-X-VERSION:3'];
    const vqs = encodeURIComponent(variant || '');
    for (const item of list) {
        const res = item.width && item.height ? `,RESOLUTION=${item.width}x${item.height}` : '';
        out.push(`#EXT-X-STREAM-INF:BANDWIDTH=${item.bandwidth || 1200000}${res}`);
        out.push(`${base}${PROXY_PREFIX}.m3u8?w=${workId}&v=${vqs}&q=${item.height || 0}`);
    }
    return out.join('\n') + '\n';
}

function buildSubPlaylist(base, workId, variant, height, sub) {
    const out = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        `#EXT-X-TARGETDURATION:${Math.ceil(sub.target || 4)}`,
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
    ];
    const vqs = encodeURIComponent(variant || '');
    sub.segs.forEach((s, i) => {
        out.push(`#EXTINF:${s.dur},`);
        out.push(`${base}${PROXY_PREFIX}.seg?w=${workId}&v=${vqs}&q=${height || 0}&i=${i}`);
    });
    out.push('#EXT-X-ENDLIST');
    return out.join('\n') + '\n';
}

/* GET /javcosmos/p.m3u8 —— 主清单 / 子清单（都重写到本机） */
async function handlePlaylist(req, reply) {
    const w = String(req.query?.w || '').replace(/\D/g, '');
    const v = String(req.query?.v || '').trim();
    const q = String(req.query?.q || '').replace(/\D/g, '');
    if (!w) return reply.code(400).send('#EXTM3U\n');

    reply.header('content-type', 'application/vnd.apple.mpegurl');
    reply.header('cache-control', 'no-store');
    reply.header('access-control-allow-origin', '*');

    const base = proxyBase(req);

    for (let attempt = 0; attempt < 2; attempt++) {
        const session = await getSession(w, v, attempt > 0);
        if (!session) break;
        const list = await loadVariants(session, attempt > 0);
        if (!list || !list.length) continue;

        if (!q) {
            // 主清单：三档都写进来，播放器自己选清晰度
            if (list.length === 1 && list[0].url === session.playlistUrl) {
                const sub = await loadSub(session, list[0], attempt > 0);
                if (sub) return reply.send(buildSubPlaylist(base, w, session.variant || v, 0, sub));
                continue;
            }
            return reply.send(buildMasterPlaylist(base, w, session.variant || v, list));
        }

        const pick = list.find((x) => String(x.height) === q) || list[0];
        const sub = await loadSub(session, pick, attempt > 0);
        if (!sub) continue;
        return reply.send(buildSubPlaylist(base, w, session.variant || v, String(pick.height), sub));
    }

    // HLS 拿不到时，退到 r2 的 MP4（若存在）
    const r2 = await getR2(w);
    if (r2) {
        const vqs = encodeURIComponent(v || '');
        return reply.redirect(`${base}${PROXY_PREFIX}.mp4?w=${w}&v=${vqs}`);
    }
    return reply.code(502).send('#EXTM3U\n');
}

/* GET /javcosmos/p.seg —— 分片透传（补 Cookie，支持 Range） */
async function handleSeg(req, reply) {
    const w = String(req.query?.w || '').replace(/\D/g, '');
    const v = String(req.query?.v || '').trim();
    const q = String(req.query?.q || '').replace(/\D/g, '');
    const i = parseInt(String(req.query?.i || '0'), 10) || 0;
    if (!w) return reply.code(400).send('');

    reply.header('access-control-allow-origin', '*');
    reply.header('cache-control', 'no-store');

    for (let attempt = 0; attempt < 2; attempt++) {
        const stream = await resolveStream(w, v, q, attempt > 0);
        if (!stream || !stream.sub.segs[i]) break;

        const target = stream.sub.segs[i].url;
        let up;
        try {
            up = await axios.get(target, {
                headers: {
                    ...upstreamHeaders(stream.session.playlistUrl),
                    ...(req.headers?.range ? { Range: req.headers.range } : {}),
                },
                responseType: 'arraybuffer',
                timeout: 30000,
                validateStatus: () => true,
                maxRedirects: 4,
            });
            absorb(up);
        } catch (e) {
            break;
        }

        if (up.status === 200 || up.status === 206) {
            reply.code(up.status);
            reply.header('content-type', up.headers?.['content-type'] || 'video/mp2t');
            reply.header('accept-ranges', 'bytes');
            if (up.headers?.['content-range']) reply.header('content-range', up.headers['content-range']);
            if (up.headers?.['content-length']) reply.header('content-length', up.headers['content-length']);
            return reply.send(Buffer.from(up.data));
        }

        // 403：票据和当前会话对不上 / 过期了 → 下一轮强制重取会话
        if (up.status === 403 || up.status === 401) continue;
        break;
    }

    return reply.code(502).send('');
}

/* GET /javcosmos/p.mp4 —— r2 预签名 MP4 透传（带 Range） */
async function handleMp4(req, reply) {
    const w = String(req.query?.w || '').replace(/\D/g, '');
    if (!w) return reply.code(400).send('');

    reply.header('access-control-allow-origin', '*');
    reply.header('cache-control', 'no-store');

    for (let attempt = 0; attempt < 2; attempt++) {
        const r2 = await getR2(w, attempt > 0);
        if (!r2) break;

        const headers = { 'User-Agent': UA, Accept: '*/*' };
        if (req.headers?.range) headers.Range = req.headers.range;

        let up;
        try {
            up = await fetch(r2.url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30000) });
        } catch {
            break;
        }

        if (up.status !== 200 && up.status !== 206) {
            if (up.status === 403 || up.status === 401) continue;
            break;
        }

        reply.code(up.status);
        reply.header('content-type', up.headers.get('content-type') || 'video/mp4');
        reply.header('accept-ranges', 'bytes');
        const cr = up.headers.get('content-range');
        const cl = up.headers.get('content-length');
        if (cr) reply.header('content-range', cr);
        if (cl) reply.header('content-length', cl);
        return reply.send(Buffer.from(await up.arrayBuffer()));
    }

    return reply.code(502).send('');
}

/* 播放入参解析：id / 番号 / 详情链接 / 代理地址 / 带后缀 `|720` `|standard` `|mp4` */
function parseSpec(raw) {
    const spec = { idPart: '', quality: '', variant: '', kind: 'hls' };
    const parts = String(raw || '').split('|');
    spec.idPart = parts[0].trim();
    for (let k = 1; k < parts.length; k++) {
        const s = parts[k].trim().toLowerCase();
        if (!s) continue;
        if (/^\d{3,4}$/.test(s)) { spec.quality = s; continue; }
        if (['mp4', 'r2', 'line2', '线路2'].includes(s)) { spec.kind = 'mp4'; continue; }
        if (['hls', 'line1', '线路1'].includes(s)) { spec.kind = 'hls'; continue; }
        if (s === 'standard') spec.variant = 'standard';
        else if (s === 'leak' || s === 'uncensored' || s === 'uncensored-leak') spec.variant = 'uncensored-leak';
    }
    return spec;
}

function playUrlFor(base, id, variant, quality, kind) {
    const vqs = encodeURIComponent(variant || '');
    if (kind === 'mp4') return `${base}${PROXY_PREFIX}.mp4?w=${id}&v=${vqs}`;
    return `${base}${PROXY_PREFIX}.m3u8?w=${id}&v=${vqs}&q=${quality || ''}`;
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

    /* 播放地址：不再在详情里打媒体接口（看一个详情就耗一次限流额度）。
       这里下发本机中转地址，播放器直接能播；再传给 /play 也原样透传。 */
    const playUrl = playUrlFor(proxyBase(inReq), id, '', '', 'hls');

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
                vod_remarks: '可播放',
                vod_actor: actresses.join(','),
                vod_director: facts['导演'] || '',
                vod_serial: code,
                vod_pubdate: pubdate,
                vod_duration: duration,
                vod_content: contentParts.join('\n'),
                vod_play_from: 'javcosmos',
                vod_play_url: `正片$${playUrl}`,
            },
        ],
    };
}

async function play(inReq, _outResp) {
    const raw = String((inReq.body && (inReq.body.id ?? inReq.body.url)) || '').trim();
    if (!raw) return { parse: 0, url: '', header: PLAY_HEADER };

    const base = proxyBase(inReq);

    let text = raw;
    if (text.includes('$')) text = text.split('$').pop().trim();
    if (!text) return { parse: 0, url: '', header: PLAY_HEADER };

    // 已经是本插件的本机中转地址 → 原样返回
    if (text.includes(`${PROXY_PREFIX}.`) || text.includes(`${PROXY_PREFIX}/`)) {
        return { parse: 0, url: text, header: PLAY_HEADER };
    }

    // 直链 / 详情页链接
    if (/^https?:\/\//i.test(text)) {
        const workM = text.match(/\/work\/(\d+)/);
        if (workM) return playById(inReq, workM[1], base);
        const local = `${site}/api/video/media/stream`;
        if (text.startsWith(local)) {
            return { parse: 0, url: text, header: { ...PLAY_HEADER, Referer: `${site}/`, Cookie: cookieString() } };
        }
        return { parse: 0, url: text, header: PLAY_HEADER };
    }

    // id / 番号（可带 `|720` `|standard` `|mp4` 后缀）
    const spec = parseSpec(text);
    const id = await normalizeWorkId(spec.idPart);
    if (!id) return { parse: 0, url: '', header: PLAY_HEADER };
    return playById(inReq, id, base, spec);
}

async function playById(inReq, id, base, spec = { quality: '', variant: '', kind: 'hls' }) {
    // 先确认这部能不能拿 HLS（顺带把线路定下来）
    if (spec.kind !== 'mp4') {
        const session = await getSession(id, spec.variant, false);
        if (session) {
            return {
                parse: 0,
                url: playUrlFor(base, id, session.variant || spec.variant, spec.quality, 'hls'),
                header: PLAY_HEADER,
            };
        }
    }

    // HLS 没有就退到 r2 的 MP4
    const r2 = await getR2(id);
    if (r2) {
        return { parse: 0, url: playUrlFor(base, id, '', '', 'mp4'), header: PLAY_HEADER };
    }

    if (spec.kind === 'mp4') {
        const session = await getSession(id, spec.variant, false);
        if (session) {
            return { parse: 0, url: playUrlFor(base, id, session.variant || spec.variant, spec.quality, 'hls'), header: PLAY_HEADER };
        }
    }

    return { parse: 0, url: '', header: PLAY_HEADER };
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

        // 播放本机中转
        fastify.get(`${PROXY_PREFIX}.m3u8`, handlePlaylist);
        fastify.get(`${PROXY_PREFIX}/m3u8`, handlePlaylist);
        fastify.get(`${PROXY_PREFIX}.seg`, handleSeg);
        fastify.get(`${PROXY_PREFIX}/seg`, handleSeg);
        fastify.get(`${PROXY_PREFIX}.mp4`, handleMp4);
        fastify.get(`${PROXY_PREFIX}/mp4`, handleMp4);
    },
};
