import { load } from 'cheerio';
import https from 'node:https';
import req from '../../util/req.js';

const KEY = 'py_missav';
const NAME = '🌸Miss';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/604.1.14 (KHTML, like Gecko)';
const DEFAULT_SITE = 'https://missav.live';
const KEY_SITE = '/missavSite';
const KEY_COOKIE = '/missavCookie';

let siteBase = DEFAULT_SITE;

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

async function buildHeaders(db) {
  const headers = {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, compress, deflate, br',
  };
  const cookie = await getCookie(db);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function request(url, db, extra = {}) {
  const headers = await buildHeaders(db);
  const resp = await req.get(url, { headers: { ...headers, ...extra } });
  return resp.data;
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

function rowLabel($, el) {
  return $(el).children('span').first().text().replace(/[:：]/g, '').trim();
}

function rowValue($, el) {
  const $el = $(el);
  const links = $el.find('a').toArray().map((a) => $(a).text().trim()).filter(Boolean);
  if (links.length) return links.join(', ');
  const text = $el.find('time, .font-medium').first().text().trim();
  if (text) return text;
  const $clone = $el.clone();
  $clone.children('span').first().remove();
  return $clone.text().replace(/\s+/g, ' ').trim();
}

function parseDetailMeta($) {
  const meta = {};
  $('.text-secondary').each((_, el) => {
    const label = rowLabel($, el);
    if (!label) return;
    const value = rowValue($, el);
    if (value) meta[label] = value;
  });
  return meta;
}

function pickMeta(meta, ...keys) {
  for (const key of keys) {
    if (meta[key]) return meta[key];
  }
  for (const key of keys) {
    const hit = Object.entries(meta).find(([k]) => k.includes(key) || key.includes(k));
    if (hit) return hit[1];
  }
  return '';
}

function pickActor($, meta) {
  const fromMeta = pickMeta(meta, '女優', '女优', '演員', '演员');
  if (fromMeta) return fromMeta;
  const $row = $('.text-secondary').filter((_, el) =>
    /女優|女优|演員|演员/.test($(el).children('span').first().text())
  ).first();
  if (!$row.length) return '';
  return $row.find('a').first().text().trim() || rowValue($, $row.get(0));
}

/* ------------------------------------------------------------------
 * 播放链路（站点把正式片源放在 surrit 这条 CDN 上，按清晰度分档）
 *
 *   详情页里有 `https://c.surrit.com/{uuid}/seek/_0.jpg`（JSON 里斜杠是转义的），
 *   拿 uuid 之后每个清晰度各一条播放列表：
 *     https://c.surrit.com/{uuid}/360p/video.m3u8
 *     https://c.surrit.com/{uuid}/480p/video.m3u8
 *     https://c.surrit.com/{uuid}/720p/video.m3u8
 *     https://c.surrit.com/{uuid}/1080p/video.m3u8
 *   列表里是 videoN.jpeg 相对路径分片（内容其实是 MPEG-TS）。
 *   另外 /{uuid}/playlist.m3u8 是多码率主列表，部分播放器解析不好，所以对外一律给具体清晰度。
 *
 *   坑：CDN 前面挂了 Cloudflare，只认浏览器的 TLS 指纹 —— 普通 HTTP 客户端
 *   （包括只改 UA/Referer 的）一律 403。所以这里自己带浏览器的 cipher 套件，
 *   并且提供 local.m3u8 / local.seg 两条本机中转，播放器只访问本机就能播。
 * ------------------------------------------------------------------ */

const CDN_HOST = 'c.surrit.com';
const CDN_ORIGIN = `https://${CDN_HOST}`;
const QUALITIES = ['360p', '480p', '720p', '1080p'];
const DEFAULT_QUALITY = '720p';

const UUID_RE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

// 浏览器（Chrome）的 TLS 套件顺序，CF 认这一套
const TLS_CIPHERS = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256',
  'AES256-GCM-SHA384',
  'AES128-SHA',
  'AES256-SHA',
].join(':');

function normalizeQuality(q) {
  const s = String(q || '').toLowerCase().replace(/\s/g, '');
  if (!s) return '';
  const m = s.match(/^(\d{3,4})p?$/);
  if (m) {
    const hit = `${m[1]}p`;
    return QUALITIES.includes(hit) ? hit : '';
  }
  return '';
}

function qualityLabel(q) {
  return String(q || DEFAULT_QUALITY).toUpperCase();
}

function extractUuid(html) {
  const plain = String(html || '').replace(/\\\//g, '/');
  const pats = [
    new RegExp(`surrit\\.com/(${UUID_RE})/(?:seek|playlist)`),
    new RegExp(`surrit\\.com/(${UUID_RE})/(?:360p|480p|720p|1080p)/video\\.m3u8`),
    new RegExp(`surrit\\.com/(${UUID_RE})/`),
  ];
  for (const re of pats) {
    const m = plain.match(re);
    if (m) return m[1];
  }
  return '';
}

function uuidFromPlayUrl(raw) {
  const plain = String(raw || '').replace(/\\\//g, '/');
  const m = plain.match(new RegExp(`surrit\\.com/(${UUID_RE})`));
  return m ? m[1] : '';
}

function qualityFromPlayUrl(raw) {
  const plain = String(raw || '').replace(/\\\//g, '/');
  const m = plain.match(new RegExp(`/(${QUALITIES.map((q) => q).join('|')})/video\\.m3u8`, 'i'));
  return m ? m[1].toLowerCase() : '';
}

function qualityPlaylistUrl(uuid, quality = DEFAULT_QUALITY) {
  const q = QUALITIES.includes(quality) ? quality : DEFAULT_QUALITY;
  return `${CDN_ORIGIN}/${uuid}/${q}/video.m3u8`;
}

function masterPlaylistUrl(uuid) {
  return `${CDN_ORIGIN}/${uuid}/playlist.m3u8`;
}

function normalizePlayId(raw) {
  let s = Array.isArray(raw) ? raw[0] : raw;
  s = String(s == null ? '' : s).trim();
  if (s.includes('$')) s = s.split('$').pop().trim();
  if (s.includes('|')) s = s.split('|')[0].trim();
  return s;
}

// 名称$地址 里的清晰度（如 "720P$https://..."）
function qualityFromLabel(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = s.match(/(?:^|[^\d])(\d{3,4})\s*[pP](?:[^\d]|$)/);
  return m ? normalizeQuality(`${m[1]}p`) : '';
}

// 地址后面用 |清晰度 指定（如 "https://.../video.m3u8|1080p"）
function qualityFromSuffix(raw) {
  const s = String(raw || '');
  if (!s.includes('|')) return '';
  return normalizeQuality(s.split('|').pop());
}

function playHeader(referer) {
  const origin = String(siteBase || DEFAULT_SITE).replace(/\/+$/, '');
  const ref = String(referer || `${origin}/`);
  let refOrigin = origin;
  try {
    refOrigin = new URL(ref).origin;
  } catch {
    /* keep */
  }
  return {
    'User-Agent': UA,
    Referer: ref,
    Origin: refOrigin,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'sec-ch-ua': '"Not=A?Brand";v="99", "HeadlessChrome";v="151", "Chromium";v="151"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"iOS"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'cross-site',
  };
}

/* ---------- 带浏览器指纹的 CDN 请求（CF 只放行浏览器 TLS） ---------- */

function cdnFetch(url, referer, { range = '', timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const headers = { ...playHeader(referer) };
    if (range) headers.Range = range;
    // 不显式指定 agent：交给 Node 自己处理系统代理，避免与下面的 TLS 参数冲突
    const options = {
      host: u.hostname,
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      servername: u.hostname,
      headers,
      ciphers: TLS_CIPHERS,
      ecdhCurve: 'X25519:P-256:P-384',
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function cdnText(url, referer, opts = {}) {
  const res = await cdnFetch(url, referer, opts);
  if (res.status !== 200) return '';
  const text = res.body.toString('utf8');
  return text.includes('#EXTM3U') ? text : '';
}

/* ---------- 本机中转（播放器只看本机，绕开 CF 指纹要求） ---------- */

function requestOrigin(inReq) {
  const host = String(inReq?.headers?.host || '').split(',')[0].trim();
  if (!host) return `http://127.0.0.1:${process.env.DEV_HTTP_PORT || 9988}`;
  const proto = String(inReq?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${host}`;
}

function proxyBase(inReq) {
  const prefix = String(inReq?.server?.prefix || `/spider/${KEY}/3`).replace(/\/+$/, '');
  return `${requestOrigin(inReq)}${prefix}`;
}

function rewritePlaylist(text, baseUrl, referer, inReq) {
  const base = proxyBase(inReq);
  const out = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      out.push(line);
      continue;
    }
    let abs = line;
    try {
      abs = new URL(line, baseUrl).href;
    } catch {
      /* keep raw */
    }
    out.push(`${base}/local.seg?url=${encodeURIComponent(abs)}&referer=${encodeURIComponent(referer)}`);
  }
  return `${out.join('\n')}\n`;
}

async function localM3u8Handler(inReq, reply) {
  const url = String(inReq.query?.url || '');
  const referer = String(inReq.query?.referer || `${String(siteBase || DEFAULT_SITE).replace(/\/+$/, '')}/`);
  if (!url) return reply.code(404).send('no url');
  let text = '';
  try {
    text = await cdnText(url, referer, { timeout: 25000 });
  } catch {
    text = '';
  }
  if (!text.includes('#EXTM3U')) return reply.code(502).send('bad m3u8');
  return reply
    .type('application/vnd.apple.mpegurl')
    .header('Access-Control-Allow-Origin', '*')
    .send(rewritePlaylist(text, url, referer, inReq));
}

async function localSegHandler(inReq, reply) {
  const url = String(inReq.query?.url || '');
  const referer = String(inReq.query?.referer || `${String(siteBase || DEFAULT_SITE).replace(/\/+$/, '')}/`);
  const range = String(inReq.headers?.range || '');
  if (!url) return reply.code(404).send('');
  let res = null;
  try {
    res = await cdnFetch(url, referer, { range, timeout: 60000 });
  } catch {
    return reply.code(502).send('');
  }
  if (!res || !res.body || !res.body.length) return reply.code(502).send('');
  reply.header('Access-Control-Allow-Origin', '*');
  reply.header('Accept-Ranges', 'bytes');
  if (res.headers['content-range']) reply.header('Content-Range', res.headers['content-range']);
  reply.code(res.status === 206 ? 206 : 200);
  reply.type(/\.(mp4|m4s)$/i.test(url) ? 'video/mp4' : 'video/MP2T');
  return reply.send(res.body);
}

/* ---------- 播放地址解析 ---------- */

async function resolvePlayTarget(raw, db) {
  const s = normalizePlayId(raw);
  // 优先级：地址后缀 |清晰度 > 名称清晰度（720P$...）> 地址里的清晰度 > 默认
  const quality = qualityFromSuffix(raw) || qualityFromLabel(raw) || qualityFromPlayUrl(s) || DEFAULT_QUALITY;
  if (!s) return { url: '', quality, referer: '' };

  // 1) 已经是 surrit 的地址（主列表 / 子列表 / 分片）：统一换成具体清晰度的子列表
  const uuid = uuidFromPlayUrl(s);
  if (uuid) {
    return { url: qualityPlaylistUrl(uuid, quality), quality, referer: '' };
  }

  if (/^https?:\/\//i.test(s)) {
    if (/\.m3u8(\?|$)/i.test(s)) return { url: s, quality, referer: s };
    // 详情页链接
    try {
      const html = await request(s, db);
      const u = extractUuid(html);
      if (u) return { url: qualityPlaylistUrl(u, quality), quality, referer: s };
    } catch {
      /* ignore */
    }
    return { url: s, quality, referer: s };
  }

  // 2) 直接给 uuid
  if (new RegExp(`^${UUID_RE}$`).test(s)) {
    return { url: qualityPlaylistUrl(s, quality), quality, referer: '' };
  }

  // 3) 番号 / 详情路径（如 sone-123、/cn/sone-123、/dm27/cn/sone-123）
  let path = s.replace(/^\/+/, '');
  if (!/^cn\//.test(path) && !/^dm\d+\//.test(path)) path = `cn/${path}`;
  const detailUrl = `${siteBase}/${path}`;
  try {
    const html = await request(detailUrl, db);
    const u = extractUuid(html);
    if (u) return { url: qualityPlaylistUrl(u, quality), quality, referer: detailUrl };
  } catch {
    /* ignore */
  }
  return { url: '', quality, referer: detailUrl };
}

async function init() {
  return {};
}
async function home(inReq) {
  siteBase = await getSite(inReq.server.db);
  const classes = [
    { type_id: 'dm539/cn/new',                type_name: '最近更新' },
    { type_id: 'dm634/cn/release',            type_name: '新作上市' },
    { type_id: 'dm278/cn/chinese-subtitle',   type_name: '中文字幕' },
    { type_id: 'dm817/cn/uncensored-leak',    type_name: '无码' },
    { type_id: 'dm301/cn/today-hot',          type_name: '今日热门' },
    { type_id: 'dm170/cn/weekly-hot',         type_name: '本周热门' },
    { type_id: 'dm270/cn/monthly-hot',        type_name: '本月热门' },
    { type_id: 'dm36/siro',                   type_name: 'Siro' },
    { type_id: 'dm34/luxu',                   type_name: 'luxu' },
    { type_id: 'dm35/gana',                   type_name: 'gana' },
    { type_id: 'dm1004/maan',                 type_name: 'maan' },
    { type_id: 'dm38/scute',                  type_name: 'scute' },
    { type_id: 'dm34/ara',                    type_name: 'ara' },
    { type_id: 'dm541/cn/fc2',                type_name: 'FC2' },
    { type_id: 'dm63/cn/madou',               type_name: '麻豆' },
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
  const url = inReq.body.id;
  const html = await request(url, inReq.server.db);
  const $ = load(html);
  const meta = parseDetailMeta($);
  const name = pickMeta(meta, '標題', '标题') || '';
  const des = $('meta[property="og:description"]').attr('content') || '';
  const pic  = $('meta[property="og:image"]').attr('content') || '';
  const year = pickMeta(meta, '發行日期', '发行日期');
  const code = pickMeta(meta, '番號', '番号');
  const actor = pickActor($, meta);
  const tags = pickMeta(meta, '標籤', '标签');
  const genres = pickMeta(meta, '類型', '类型');
  const maker = pickMeta(meta, '發行商', '发行商');
  const director = pickMeta(meta, '導演', '导演');

  // 播放列表：详情页里 surrit.com/{uuid}/seek/_0.jpg（斜杠转义）拿 uuid，
  // 每个清晰度各一条播放列表，对外按清晰度分档
  const uuid = extractUuid(html);
  const streams = [];
  if (uuid) {
    for (const q of QUALITIES) {
      streams.push({
        name: qualityLabel(q),
        url: qualityPlaylistUrl(uuid, q),
      });
    }
  }

return {
    list: [{
      vod_id: url,
      vod_name: name,
      vod_pic: pic,
      vod_year: year,
      vod_area: '日本',
      vod_actor: actor,
      vod_director: director,
      vod_class: genres,
      vod_tag: tags || genres,
      vod_remarks: code,
      vod_content: des,
      vod_play_from: 'MissAV',
      vod_play_url: streams.map((s) => `${s.name}$${s.url}`).join('#'),
    }],
  };
}

async function play(inReq) {
  const db = inReq?.server?.db;
  try {
    siteBase = await getSite(db);
  } catch {
    /* keep current siteBase */
  }

  const raw = inReq?.body?.id ?? inReq?.body?.flag ?? inReq?.body?.url ?? '';
  let target = { url: '', quality: DEFAULT_QUALITY, referer: '' };
  try {
    target = await resolvePlayTarget(raw, db);
  } catch {
    target = { url: normalizePlayId(raw), quality: DEFAULT_QUALITY, referer: '' };
  }
  if (!target.url) target.url = normalizePlayId(raw);

  // 播放器只访问本机中转，避免 CF 拦非浏览器指纹
  const url = target.url
    ? `${proxyBase(inReq)}/local.m3u8?url=${encodeURIComponent(target.url)}&referer=${encodeURIComponent(target.referer || `${String(siteBase || DEFAULT_SITE).replace(/\/+$/, '')}/`)}`
    : '';

  return {
    parse: 0,
    url: target.url,
    header: playHeader(target.referer),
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
    key: KEY,
    name: NAME,
    type: 3,
  },
  api: async (fastify) => {
    fastify.post('/init', init);
    fastify.post('/home', home);
    fastify.post('/category', category);
    fastify.post('/detail', detail);
    fastify.post('/play', play);
    fastify.post('/search', search);
    fastify.get('/local.m3u8', localM3u8Handler);
    fastify.get('/local.seg', localSegHandler);
  },
};
