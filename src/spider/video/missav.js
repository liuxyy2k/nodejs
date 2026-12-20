/**
 * MissAV — workers EH（f7e / p7e / m7e / b7e / h7e）
 * surrit CDN 多主机：c.surrit.com → surrit.com，master 解析最高码率直链
 */
import { load } from 'cheerio';
import req from '../../util/req.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0.0.0';
const DEFAULT_SITE = 'https://missav.live';
const KEY_SITE = '/missavSite';
const KEY_COOKIE = '/missavCookie';

const CDN_HOSTS = ['c.surrit.com', 'surrit.com'];
const CDN_PREFERRED_TTL_MS = 30 * 60 * 1000;
const PLAYLIST_CACHE_HIT_MS = 10 * 60 * 1000;
const PLAYLIST_CACHE_MISS_MS = 60 * 1000;
const PLAYLIST_CACHE_MAX = 200;
const RETRY_DELAYS = [0, 400, 1200];
const UPSTREAM_MAX = 8 * 1024 * 1024;

let siteBase = DEFAULT_SITE;
let cdnHost = CDN_HOSTS[0];
let cdnHostAt = 0;

const playlistCache = new Map();

async function getSite(db) {
  try {
    const val = (await db.getData(KEY_SITE))?.missav || '';
    if (!val) return DEFAULT_SITE;
    return val.startsWith('http') ? val : `https://${val}`;
  } catch {
    return DEFAULT_SITE;
  }
}

async function getCookie(db) {
  try {
    return await db.getData(KEY_COOKIE) || '';
  } catch {
    return '';
  }
}

async function buildHeaders(db, extra = {}) {
  const headers = {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, compress, deflate, br',
    ...extra,
  };
  const cookie = await getCookie(db);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function request(url, db, extra = {}) {
  const headers = await buildHeaders(db, extra);
  const resp = await req.get(url, { headers });
  return resp.data;
}

function isHttpUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function resolveUrl(raw, base) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return new URL(raw.trim(), base).href;
  } catch {
    return null;
  }
}

function isRetryableStatus(status) {
  return status === 403 || status === 429 || status === 502 || status === 503 || status === 504;
}

async function fetchUpstreamText(url, headers = {}, { attempts = 4, timeout = 20000 } = {}) {
  const referer = headers.Referer || headers.referer || '';
  const h = {
    'User-Agent': UA,
    'Accept-Encoding': 'identity',
    ...headers,
  };
  if (referer) h.Referer = referer;

  const maxTry = Math.min(4, Math.max(1, Number(attempts) || 4));
  const timeoutMs = Math.max(1000, Number(timeout) || 20000);
  let lastError = null;

  for (let i = 0; i < maxTry; i++) {
    if (i > 0 && RETRY_DELAYS[i - 1]) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[i - 1]));
    }
    try {
      const resp = await req.get(url, {
        headers: h,
        timeout: timeoutMs,
        maxContentLength: UPSTREAM_MAX + 1,
        maxBodyLength: UPSTREAM_MAX + 1,
      });
      let text = resp.data;
      if (Buffer.isBuffer(text)) text = text.toString('utf8');
      else if (typeof text !== 'string') text = JSON.stringify(text ?? '');
      if (resp.status >= 400 && isRetryableStatus(resp.status) && i < maxTry - 1) {
        lastError = new Error(`HTTP ${resp.status}`);
        continue;
      }
      return { status: resp.status, text };
    } catch (err) {
      lastError = err;
      if (i >= maxTry - 1) break;
    }
  }
  throw lastError || new Error(`upstream fetch failed: ${url}`);
}

function pickHighestVariant(masterText, baseUrl) {
  if (!masterText || typeof masterText !== 'string' || !masterText.includes('#EXT-X-STREAM-INF')) {
    return null;
  }
  const lines = masterText.split(/\r?\n/);
  let best = null;

  for (let i = 0; i < lines.length; i++) {
    const infoMatch = /^#EXT-X-STREAM-INF:(.*)$/i.exec(lines[i].trim());
    if (!infoMatch) continue;

    let uriLine = '';
    for (let j = i + 1; j < lines.length; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#')) break;
      uriLine = trimmed;
      break;
    }
    if (!uriLine) continue;

    const url = resolveUrl(uriLine, baseUrl);
    if (!url || !isHttpUrl(url)) continue;

    const resMatch = /RESOLUTION=(\d+)x(\d+)/i.exec(infoMatch[1]);
    const bwMatch = /(?:AVERAGE-)?BANDWIDTH=(\d+)/i.exec(infoMatch[1]);
    const width = resMatch ? Number(resMatch[1]) : 0;
    const height = resMatch ? Number(resMatch[2]) : 0;
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;

    if (
      !best
      || height > best.height
      || (height === best.height && width > best.width)
      || (height === best.height && width === best.width && bandwidth > best.bandwidth)
    ) {
      best = { url, width, height, bandwidth };
    }
  }
  return best;
}

function getCachedStream(uuid) {
  const entry = playlistCache.get(uuid);
  if (!entry) return undefined;
  const ttl = entry.value ? PLAYLIST_CACHE_HIT_MS : PLAYLIST_CACHE_MISS_MS;
  if (Date.now() - entry.at > ttl) {
    playlistCache.delete(uuid);
    return undefined;
  }
  return entry.value;
}

function setCachedStream(uuid, value) {
  playlistCache.set(uuid, { value, at: Date.now() });
  while (playlistCache.size > PLAYLIST_CACHE_MAX) {
    const first = playlistCache.keys().next().value;
    if (first === undefined) break;
    playlistCache.delete(first);
  }
}

function pageOrigin(pageUrl) {
  try {
    const t = new URL(String(pageUrl));
    if (t.protocol === 'http:' || t.protocol === 'https:') return t.origin;
  } catch { /* ignore */ }
  return siteBase;
}

function playlistUrl(uuid, host) {
  return `https://${host || cdnHost}/${uuid}/playlist.m3u8`;
}

function setPreferredCdn(host) {
  const next = host || CDN_HOSTS[0];
  if (next && next !== cdnHost) {
    console.log(`[missav] CDN 主机切换 ${cdnHost} -> ${next}`);
  }
  cdnHost = next;
  cdnHostAt = Date.now();
}

function cdnHostOrder() {
  const preferred = Date.now() - cdnHostAt < CDN_PREFERRED_TTL_MS ? cdnHost : CDN_HOSTS[0];
  return [preferred, ...CDN_HOSTS.filter((h) => h !== preferred)];
}

async function resolveBestStream(uuid, refererOrigin) {
  const cached = getCachedStream(uuid);
  if (cached !== undefined) return cached;

  for (const host of cdnHostOrder()) {
    const masterUrl = playlistUrl(uuid, host);
    try {
      const resp = await fetchUpstreamText(
        masterUrl,
        { Referer: refererOrigin || siteBase },
        { attempts: 2, timeout: 6000 },
      );
      if (resp.status !== 200 && resp.status !== 206) continue;
      if (!resp.text || !resp.text.includes('#EXTM3U')) continue;

      setPreferredCdn(host);
      const variant = pickHighestVariant(resp.text, masterUrl);
      if (!variant) {
        const fallback = { url: masterUrl, name: 'Master' };
        setCachedStream(uuid, fallback);
        return fallback;
      }
      const name = variant.height
        ? `${variant.height}p`
        : variant.bandwidth
          ? `${Math.round(variant.bandwidth / 1e6)}M`
          : 'Highest';
      const result = { url: variant.url, name };
      setCachedStream(uuid, result);
      return result;
    } catch (err) {
      console.warn(`[missav] ${host} master 拉取失败: ${err.message}`);
    }
  }

  setCachedStream(uuid, null);
  return null;
}

function parseList(html) {
  const $ = load(html);
  const list = [];
  $('.thumbnail').each((_, el) => {
    list.push({
      vod_id: $(el).find('.text-secondary').attr('href'),
      vod_name: $(el).find('.text-secondary').text().trim().replace(/\s+/g, ' '),
      vod_pic: $(el).find('.w-full').attr('data-src') || '',
      vod_remarks: $(el).find('.left-1').text().trim(),
      vod_duration: $(el).find('.right-1').text().trim(),
    });
  });
  return list;
}

async function init() {
  return {};
}

async function home(inReq) {
  siteBase = await getSite(inReq.server.db);
  const classes = [
    { type_id: 'dm278/cn/chinese-subtitle', type_name: '中文字幕' },
    { type_id: 'dm539/cn/new',              type_name: '最近更新' },
    { type_id: 'dm634/cn/release',          type_name: '新作上市' },
    { type_id: 'dm817/cn/uncensored-leak',   type_name: '无码' },
    { type_id: 'dm170/cn/weekly-hot',       type_name: '本周热门' },
    { type_id: 'dm270/cn/monthly-hot',      type_name: '本月热门' },
    { type_id: 'dm541/cn/fc2',              type_name: 'FC2' },
    { type_id: 'dm63/cn/madou',             type_name: '麻豆' },
  ];

  let actors = [];
  try {
    actors = (await inReq.server.db.getData('/missavActors') || [])
      .filter((v) => v.enabled)
      .map((v) => v.name);
  } catch {
    actors = [];
  }

  const options = [
    {
      key: 'filt',
      name: '筛选',
      init: 'all',
      value: [
        { n: '全部', v: 'all' },
        { n: '单人作品', v: 'individual' },
        { n: '多人作品', v: 'multiple' },
        { n: '中文字幕', v: 'chinese-subtitle' },
      ],
    },
    {
      key: 'sort',
      name: '排序',
      init: 'released_at',
      value: [
        { n: '发行时间', v: 'released_at' },
        { n: '最近更新', v: 'published_at' },
        { n: '收藏数', v: 'saved' },
        { n: '今日浏览数', v: 'today_views' },
        { n: '本周浏览数', v: 'weekly_views' },
        { n: '本月浏览数', v: 'monthly_views' },
        { n: '总浏览数', v: 'views' },
      ],
    },
    {
      key: 'actor',
      name: '演员筛选',
      init: 'all',
      value: [
        { n: '全部', v: 'all' },
        ...actors.map((n) => ({ n, v: n })),
      ],
    },
  ];

  const filters = {};
  for (const c of classes) filters[c.type_id] = options;
  return { class: classes, filters };
}

async function category(inReq) {
  let id = inReq.body.id;
  const filters = inReq.body.filters || {};
  let page = inReq.body.page || 1;
  if (page === 0) page = 1;

  if (filters.actor && filters.actor !== 'all') {
    id = `dm74/cn/actresses/${encodeURIComponent(filters.actor)}`;
  }
  if (filters.filt && filters.filt !== 'all') {
    id += `?filters=${filters.filt}`;
  }
  if (filters.sort) {
    const sep = id.includes('?') ? '&' : '?';
    id += `${sep}sort=${filters.sort}`;
  }
  id += id.includes('?') ? `&page=${page}` : `?page=${page}`;

  const html = await request(`${siteBase}/${id}`, inReq.server.db);
  const list = parseList(html);
  return {
    page,
    pagecount: list.length < 12 ? page : page + 1,
    list,
  };
}

async function detail(inReq) {
  const pageUrl = inReq.body.id;
  const html = await request(pageUrl, inReq.server.db);
  const match = String(html).match(/surrit\.com\\\/(.+?)\\\/seek\\\/_0\.jpg/);
  const streams = [];

  if (match?.[1]) {
    const uuid = match[1];
    const best = await resolveBestStream(uuid, pageOrigin(pageUrl));
    if (best) {
      streams.push({ name: best.name, url: best.url });
    } else {
      streams.push({
        name: `${uuid.slice(0, 4).toUpperCase()} Master`,
        url: playlistUrl(uuid),
      });
    }
  }

  return {
    list: [{
      vod_id: pageUrl,
      vod_name: '',
      vod_pic: '',
      vod_play_from: 'MissAV',
      vod_play_url: streams.map((s) => `${s.name}$${s.url}`).join('#'),
    }],
  };
}

async function play(inReq) {
  siteBase = await getSite(inReq.server.db);
  return {
    url: inReq.body.id,
    header: {
      'User-Agent': UA,
      Referer: siteBase,
    },
  };
}

async function search(inReq) {
  let page = inReq.body.page || 1;
  if (page === 0) page = 1;

  const wd = encodeURIComponent(inReq.body.wd);
  const html = await request(`${siteBase}/cn/search/${wd}?page=${page}`, inReq.server.db);
  const list = parseList(html);
  return {
    page,
    pagecount: list.length < 12 ? page : page + 1,
    list,
  };
}

export default {
  meta: {
    key: 'missav',
    name: '🌸MissAV',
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
