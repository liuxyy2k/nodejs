import client from '../../util/http.js';
import * as cheerio from 'cheerio';

// ==================== 常量 ====================

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0.0.0';

const DEFAULT_SITE = 'https://missav.live';
const SITE_DB_KEY = '/missavSite';
const COOKIE_DB_KEY = '/missavCookie';
const ACTORS_DB_KEY = '/missavActors';

const CDN_HOSTS = ['c.surrit.com', 'surrit.com'];
const CDN_PREFER_TTL = 30 * 60 * 1000;

const CACHE_TTL_HIT = 10 * 60 * 1000;
const CACHE_TTL_MISS = 60 * 1000;
const CACHE_MAX_SIZE = 200;

let siteUrl = DEFAULT_SITE;
let preferredCdn = CDN_HOSTS[0];
let preferredCdnAt = 0;
const masterCache = new Map();

// ==================== 播放列表请求与解析 ====================

const MAX_BODY = 8 * 1024 * 1024;
const RETRY_DELAYS = [0, 400, 1200];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function upstreamError(url, status, body) {
  let host = '';
  try { host = new URL(url).host; } catch {}
  const blocked = /just a moment|cf-browser-verification|cf_chl|attention required|enable javascript and cookies/i.test(body || '');
  const err = new Error(`upstream ${status}${blocked ? ' (Cloudflare/WAF 质询页，非浏览器 TLS 指纹被拒)' : ''} ${host}`);
  err.status = 502;
  err.upstreamStatus = status;
  return err;
}

// 原函数 Ch
async function requestText(url, extra = {}, options = {}) {
  const referer = extra.Referer || extra.referer || '';
  const headers = {
    'User-Agent': USER_AGENT,
    'Accept-Encoding': 'identity',
    'Sec-Fetch-Dest': null,
    'Sec-Fetch-Mode': null,
    'Sec-Fetch-Site': null,
    'Sec-Fetch-User': null,
  };
  if (referer) headers.Referer = referer;

  const attempts = Math.min(4, Math.max(1, Number(options.attempts) || 4));
  const timeout = Math.max(1000, Number(options.timeout) || 20000);
  let lastError = null;

  for (let i = 0; i < attempts; i++) {
    if (i > 0 && RETRY_DELAYS[i - 1]) await sleep(RETRY_DELAYS[i - 1]);
    try {
      const res = await client.get(url, {
        headers,
        timeout,
        maxContentLength: MAX_BODY + 1,
        maxBodyLength: MAX_BODY + 1,
        validateStatus: () => true,
      });
      let text = res.data;
      if (Buffer.isBuffer(text)) text = text.toString('utf8');
      else if (typeof text !== 'string') text = JSON.stringify(text ?? '');

      if (res.status >= 400 && [403, 429, 502, 503, 504].includes(res.status)) {
        lastError = upstreamError(url, res.status, text);
        if (i < attempts - 1) continue;
      }
      return { status: res.status, text };
    } catch (err) {
      lastError = err;
      if (i >= attempts - 1) break;
    }
  }
  throw lastError || new Error(`upstream fetch failed: ${url}`);
}

// 原函数 M5
function pickBestVariant(text, baseUrl) {
  if (!text || typeof text !== 'string' || !text.includes('#EXT-X-STREAM-INF')) return null;

  const lines = text.split(/\r?\n/);
  let best = null;

  for (let i = 0; i < lines.length; i++) {
    const tag = /^#EXT-X-STREAM-INF:(.*)$/i.exec(lines[i].trim());
    if (!tag) continue;

    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j].trim();
      if (!line) continue;
      if (!line.startsWith('#')) uri = line;
      break;
    }
    if (!uri) continue;

    let url;
    try { url = new URL(uri, baseUrl); } catch { continue; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;

    const size = /RESOLUTION=(\d+)x(\d+)/i.exec(tag[1]);
    const rate = /(?:AVERAGE-)?BANDWIDTH=(\d+)/i.exec(tag[1]);
    const item = {
      url: url.href,
      width: size ? Number(size[1]) : 0,
      height: size ? Number(size[2]) : 0,
      bandwidth: rate ? Number(rate[1]) : 0,
    };

    if (
      !best ||
      item.height > best.height ||
      (item.height === best.height && item.width > best.width) ||
      (item.height === best.height && item.width === best.width && item.bandwidth > best.bandwidth)
    ) {
      best = item;
    }
  }
  return best;
}

// ==================== 配置与请求 ====================

async function getSiteUrl(db) {
  try {
    const site = (await db.getData(SITE_DB_KEY)).missav || '';
    if (!site) return DEFAULT_SITE;
    return site.startsWith('http') ? site : `https://${site}`;
  } catch {
    return DEFAULT_SITE;
  }
}

async function getCookie(db) {
  try {
    return (await db.getData(COOKIE_DB_KEY)) || '';
  } catch {
    return '';
  }
}

async function buildHeaders(db) {
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, compress, deflate, br',
  };
  const cookie = await getCookie(db);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function fetchPage(url, db, extraHeaders = {}) {
  const headers = await buildHeaders(db);
  const res = await client.get(url, { headers: { ...headers, ...extraHeaders } });
  return res.data;
}

// ==================== 缓存 ====================

function getCache(key) {
  const entry = masterCache.get(key);
  if (!entry) return undefined;

  const ttl = entry.value ? CACHE_TTL_HIT : CACHE_TTL_MISS;
  if (Date.now() - entry.at > ttl) {
    masterCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setCache(key, value) {
  masterCache.set(key, { value, at: Date.now() });
  while (masterCache.size > CACHE_MAX_SIZE) {
    const oldest = masterCache.keys().next().value;
    if (oldest === undefined) break;
    masterCache.delete(oldest);
  }
}

// ==================== CDN 与播放列表 ====================

function getOrigin(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch {
    // 忽略无效 URL
  }
  return siteUrl;
}

function buildMasterUrl(videoId, host) {
  return `https://${host || preferredCdn}/${videoId}/playlist.m3u8`;
}

function setPreferredCdn(host) {
  if (host && host !== preferredCdn) {
    console.log(`[missav] CDN 主机切换 ${preferredCdn} -> ${host}`);
  }
  preferredCdn = host || CDN_HOSTS[0];
  preferredCdnAt = Date.now();
}

function getCdnOrder() {
  const first = Date.now() - preferredCdnAt < CDN_PREFER_TTL ? preferredCdn : CDN_HOSTS[0];
  return [first, ...CDN_HOSTS.filter((h) => h !== first)];
}

async function resolveStream(videoId, referer) {
  const cached = getCache(videoId);
  if (cached !== undefined) return cached;

  for (const host of getCdnOrder()) {
    const masterUrl = buildMasterUrl(videoId, host);
    try {
      const res = await requestText(
        masterUrl,
        { Referer: referer || siteUrl },
        { attempts: 2, timeout: 6000 },
      );
      if ((res.status !== 200 && res.status !== 206) || !res.text.includes('#EXTM3U')) {
        continue;
      }

      setPreferredCdn(host);

      const best = pickBestVariant(res.text, masterUrl);
      let result;
      if (!best) {
        result = { url: masterUrl, name: 'Master' };
      } else {
        let name = 'Highest';
        if (best.height) name = `${best.height}p`;
        else if (best.bandwidth) name = `${Math.round(best.bandwidth / 1e6)}M`;
        result = { url: best.url, name };
      }

      setCache(videoId, result);
      return result;
    } catch (err) {
      console.warn(`[missav] ${host} master 拉取失败: ${err.message}`);
    }
  }

  setCache(videoId, null);
  return null;
}

// ==================== 页面解析 ====================

function parseList(html, page) {
  const $ = cheerio.load(html);
  const list = [];

  $('.thumbnail').each((_, el) => {
    const item = $(el);
    const link = item.find('.text-secondary');

    list.push({
      vod_id: link.attr('href'),
      vod_name: link.text().trim().replace(/\s+/g, ' '),
      vod_pic: item.find('.w-full').attr('data-src') || '',
      vod_remarks: item.find('.left-1').text().trim(),
      vod_duration: item.find('.right-1').text().trim(),
    });
  });

  return { page, pagecount: list.length < 12 ? page : page + 1, list };
}

// ==================== 路由处理 ====================

async function home(req) {
  const db = req.server.db;
  siteUrl = await getSiteUrl(db);

  const classes = [
    { type_id: 'dm278/cn/chinese-subtitle', type_name: '中文字幕' },
    { type_id: 'dm539/cn/new', type_name: '最近更新' },
    { type_id: 'dm634/cn/release', type_name: '新作上市' },
    { type_id: 'dm817/cn/uncensored-leak', type_name: '无码' },
    { type_id: 'dm170/cn/weekly-hot', type_name: '本週热门' },
    { type_id: 'dm270/cn/monthly-hot', type_name: '本月热门' },
    { type_id: 'dm541/cn/fc2', type_name: 'FC2' },
    { type_id: 'dm63/cn/madou', type_name: '麻豆' },
  ];

  let actors = [];
  try {
    actors = ((await db.getData(ACTORS_DB_KEY)) || [])
      .filter((a) => a.enabled)
      .map((a) => a.name);
  } catch {
    actors = [];
  }

  const filterList = [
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
      value: [{ n: '全部', v: 'all' }, ...actors.map((n) => ({ n, v: n }))],
    },
  ];

  const filters = {};
  for (const c of classes) filters[c.type_id] = filterList;

  return { class: classes, filters };
}

async function category(req) {
  let path = req.body.id;
  const page = req.body.page || 1;
  const filters = req.body.filters || {};

  if (filters.actor && filters.actor !== 'all') {
    path = `dm74/cn/actresses/${encodeURIComponent(filters.actor)}`;
  }
  if (filters.filt && filters.filt !== 'all') {
    path += `?filters=${filters.filt}`;
  }
  if (filters.sort) {
    path += `${path.includes('?') ? '&' : '?'}sort=${filters.sort}`;
  }
  path += `${path.includes('?') ? '&' : '?'}page=${page}`;

  const html = await fetchPage(`${siteUrl}/${path}`, req.server.db);
  return parseList(html, page);
}

async function detail(req) {
  const url = req.body.id;
  const html = await fetchPage(url, req.server.db);
  const match = html.match(/surrit\.com\\\/(.+?)\\\/seek\\\/_0\.jpg/);
  const plays = [];

  if (match && match[1]) {
    const videoId = match[1];
    const stream = await resolveStream(videoId, getOrigin(url));
    plays.push(
      stream
        ? { name: stream.name, url: stream.url }
        : { name: `${videoId.slice(0, 4).toUpperCase()} Master`, url: buildMasterUrl(videoId) },
    );
  }

  return {
    list: [
      {
        vod_id: url,
        vod_name: '',
        vod_pic: '',
        vod_play_from: 'MissAV',
        vod_play_url: plays.map((p) => `${p.name}$${p.url}`).join('#'),
      },
    ],
  };
}

async function play(req) {
  const url = req.body.id;
  siteUrl = await getSiteUrl(req.server.db);
  return { url, header: { 'User-Agent': USER_AGENT, Referer: siteUrl } };
}

async function search(req) {
  const page = req.body.page || 1;
  const keyword = encodeURIComponent(req.body.wd);
  const html = await fetchPage(`${siteUrl}/cn/search/${keyword}?page=${page}`, req.server.db);
  return parseList(html, page);
}

// ==================== 导出（Fastify 插件） ====================

export default {
  meta: { key: 'missav', name: '🌸MissAV', type: 3 },
  api: async (fastify) => {
    fastify.post('/init', async () => ({}));
    fastify.post('/home', home);
    fastify.post('/category', category);
    fastify.post('/detail', detail);
    fastify.post('/play', play);
    fastify.post('/search', search);
  },
};