import { load } from 'cheerio';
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
 * 播放链路（站点现在把正式片源放在 surrit 这条 CDN 上）
 *
 *   详情页里藏着 `https://c.surrit.com/{uuid}/seek/_0.jpg`（JSON 里斜杠是转义的），
 *   播放列表是 `https://c.surrit.com/{uuid}/playlist.m3u8`，
 *   主列表里是 360p / 480p / 720p 三条子列表，子列表里是 videoN.jpeg 分片（实际是 TS）。
 *
 *   两个坑：
 *   1) 旧域名 surrit.com 现在会 403（BucketPunish），统一换回 c.surrit.com；
 *   2) CDN 的 WAF 只放行「镜像站页面发出的跨站子资源请求」，
 *      请求头必须带 Origin + Referer(镜像站源) + Sec-Fetch-Dest/Mode/Site，
 *      只给 UA + Referer 一律 403，表现就是地址出来了但一播就失败。
 * ------------------------------------------------------------------ */

const UUID_RE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

function extractUuid(html) {
  const plain = String(html || '').replace(/\\\//g, '/');
  const pats = [
    new RegExp(`surrit\\.com/(${UUID_RE})/(?:seek|playlist)`),
    new RegExp(`surrit\\.com/(${UUID_RE})/`),
    new RegExp(`/(${UUID_RE})/(?:360p|480p|720p|1080p)/video\\.m3u8`),
  ];
  for (const re of pats) {
    const m = plain.match(re);
    if (m) return m[1];
  }
  return '';
}

function playlistUrl(uuid) {
  return `https://c.surrit.com/${uuid}/playlist.m3u8`;
}

function uuidFromPlayUrl(raw) {
  const plain = String(raw || '').replace(/\\\//g, '/');
  const m = plain.match(new RegExp(`surrit\\.com/(${UUID_RE})`));
  return m ? m[1] : '';
}

function normalizePlayId(raw) {
  let s = Array.isArray(raw) ? raw[0] : raw;
  s = String(s == null ? '' : s).trim();
  if (s.includes('$')) s = s.split('$').pop().trim();
  if (s.includes('|')) s = s.split('|')[0].trim();
  return s;
}

function playHeader() {
  const origin = String(siteBase || DEFAULT_SITE).replace(/\/+$/, '');
  return {
    'User-Agent': UA,
    Referer: `${origin}/`,
    Origin: origin,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'cross-site',
  };
}

async function resolvePlayTarget(raw, db) {
  const s = normalizePlayId(raw);
  if (!s) return '';

  // 1) 已经是 surrit 的地址（播放列表 / 子列表 / 分片）：统一换到 c.surrit.com 的主列表
  const uuid = uuidFromPlayUrl(s);
  if (uuid) return playlistUrl(uuid);

  if (/^https?:\/\//i.test(s)) {
    if (/\.m3u8(\?|$)/i.test(s)) return s;
    // 详情页链接
    try {
      const html = await request(s, db);
      const u = extractUuid(html);
      if (u) return playlistUrl(u);
    } catch {
      /* ignore */
    }
    return s;
  }

  // 2) 直接给 uuid
  if (new RegExp(`^${UUID_RE}$`).test(s)) return playlistUrl(s);

  // 3) 番号 / 详情路径（如 sone-123、/cn/sone-123、/dm27/cn/sone-123）
  let path = s.replace(/^\/+/, '');
  if (!/^cn\//.test(path) && !/^dm\d+\//.test(path)) path = `cn/${path}`;
  try {
    const html = await request(`${siteBase}/${path}`, db);
    const u = extractUuid(html);
    if (u) return playlistUrl(u);
  } catch {
    /* ignore */
  }
  return '';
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
  // 旧域名 surrit.com 会 403，播放列表统一走 c.surrit.com
  const uuid = extractUuid(html);
  const streams = [];
  if (uuid) {
    streams.push({
      name: `${uuid.slice(0, 4).toUpperCase()} Master`,
      url: playlistUrl(uuid),
    });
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
  let url = '';
  try {
    url = await resolvePlayTarget(raw, db);
  } catch {
    url = '';
  }
  if (!url) url = normalizePlayId(raw);

  return {
    parse: 0,
    url,
    header: playHeader(),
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
  },
};
