import { load } from 'cheerio';
import req from '../../util/req.js';

const KEY = 'py_missav';
const NAME = '🌸Miss';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0.0.0';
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
  const match = html.match(/surrit\.com\\\/(.+?)\\\/seek\\\/_0\.jpg/);
  const streams = [];

  if (match?.[1]) {
    const uuid = match[1];
    streams.push({
      name: `${uuid.slice(0, 4).toUpperCase()} Master`,
      url: `https://c.surrit.com/${uuid}/playlist.m3u8`,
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
