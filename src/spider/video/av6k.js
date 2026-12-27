import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SITE = 'https://av6kx.com';

const CLASS_LIST = [
  { type_id: '/page/', type_name: '最新影片' },
  { type_id: '/rihanwuma/', type_name: '日韓無碼' },
  { type_id: '/rihanyouma/', type_name: '日韓有碼' },
  { type_id: '/jxny/', type_name: '中文字幕' },
  { type_id: '/chinese-av-porn/', type_name: '國產AV' },
  { type_id: '/fc2/', type_name: 'FC2無碼' },
  { type_id: '/surenzipai/', type_name: '自拍偷拍' },
  { type_id: '/oumeiwuma/', type_name: '歐美無碼' },
  { type_id: '/chengrendongman/', type_name: '成人動漫' },
];

// 分类页翻页格式为 <base><catid>_<page>.html，catid 每个栏目不同，第一次访问时从分页里抓出来缓存
const CAT_ID_CACHE = new Map();

async function request(url, referer = SITE + '/') {
  const resp = await axios.get(url, {
    headers: {
      'User-Agent': UA,
      'Referer': referer,
      'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
    },
    timeout: 20000,
    maxRedirects: 5,
    validateStatus: () => true,
  });
  return typeof resp.data === 'string' ? resp.data : '';
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function cleanText(s) {
  return decodeEntities(String(s || '').replace(/\s+/g, ' ').trim());
}

function fixUrl(href, base = SITE + '/') {
  const raw = cleanText(href);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  try {
    return new URL(raw, base).href;
  } catch {
    return raw;
  }
}

function parseCards($, baseUrl = SITE + '/') {
  const list = [];
  const seen = new Set();

  $('div.listA').each((_, el) => {
    const item = $(el);
    const a = item.find('div.listAC a[href]').first();
    const href = fixUrl(a.attr('href') || '', baseUrl);
    if (!href || !/\.html(\?|$)/.test(href)) return;

    const title = cleanText(a.attr('title') || item.find('div.listACT').text());
    if (!title) return;

    const pic = fixUrl(item.find('div.listACP img').attr('src') || '', baseUrl);
    const remarks = cleanText(item.find('div.video-added').text());

    if (seen.has(href)) return;
    seen.add(href);

    list.push({
      vod_id: href,
      vod_name: title,
      vod_pic: pic,
      vod_remarks: remarks,
    });
  });

  return list;
}

function parsePageCount($) {
  let count = 0;
  $('div.pages_c a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/_(\d+)\.html/) || href.match(/-(\d+)\.html/);
    if (m) count = Math.max(count, parseInt(m[1], 10) || 0);
  });
  return count;
}

function findCatPrefix($) {
  let prefix = '';
  $('div.pages_c a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/(?:^|\/)(\d+)_\d+\.html/);
    if (m) prefix = m[1];
  });
  return prefix;
}

function normalizeBase(tid) {
  const raw = cleanText(tid) || '/page/';
  let base = /^https?:\/\//i.test(raw) ? raw : fixUrl(raw.startsWith('/') ? raw : '/' + raw);
  if (!base.endsWith('/')) base += '/';
  return base;
}

async function init(_inReq, _outResp) {
  return {};
}

async function home(_inReq, _outResp) {
  return { class: CLASS_LIST, filters: {} };
}

async function category(inReq, _outResp) {
  const body = inReq.body || {};
  const base = normalizeBase(body.id);
  const page = parseInt(body.page, 10) || 1;

  let html = '';
  if (page <= 1) {
    html = await request(base);
    const prefix = findCatPrefix(load(html));
    if (prefix) CAT_ID_CACHE.set(base, prefix);
  } else {
    let prefix = CAT_ID_CACHE.get(base);
    if (!prefix) {
      const firstHtml = await request(base);
      prefix = findCatPrefix(load(firstHtml));
      if (prefix) CAT_ID_CACHE.set(base, prefix);
    }
    if (prefix) {
      html = await request(`${base}${prefix}_${page}.html`);
    }
    if (!html) html = await request(base);
  }

  const $ = load(html);
  const list = parseCards($, base);
  const pagecount = Math.max(parsePageCount($), page);

  return {
    page,
    pagecount,
    limit: list.length || 24,
    list,
  };
}

async function detail(inReq, _outResp) {
  const body = inReq.body || {};
  const ids = Array.isArray(body.id) ? body.id : [body.id];
  const list = [];

  for (const rawId of ids) {
    const url = fixUrl(rawId);
    if (!url) continue;

    const html = await request(url, url);
    const $ = load(html);

    const name = cleanText($('h2').first().text()) || cleanText(String($('title').text() || '').split('|')[0]);
    const pic = fixUrl(
      $('.video-img img').first().attr('src') || $('video#video').attr('poster') || '',
      url
    );
    const desc = cleanText($('.video-img').next('p').text());
    const hls = cleanText(
      $('video[data-hls-src]').attr('data-hls-src') ||
      (html.match(/data-hls-src="([^"]+)"/) || [])[1] ||
      ''
    );
    const num = (html.match(/影片編號[：:]\s*(\d+)/) || [])[1] || '';

    const playUrl = hls || url;

    list.push({
      vod_id: url,
      vod_name: name,
      vod_pic: pic,
      vod_content: desc,
      vod_remarks: num ? `編號 ${num}` : '',
      vod_play_from: 'AV6K',
      vod_play_url: `播放$${playUrl}`,
    });
  }

  return { list };
}

function pickBestVariant(text, m3u8) {
  const lines = String(text || '').split(/\r?\n/);
  let best = { height: 0, band: 0, url: '' };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const next = (lines[i + 1] || '').trim();
    if (!next || next.startsWith('#')) continue;

    const height = parseInt((line.match(/RESOLUTION=\d+x(\d+)/) || [])[1] || '0', 10);
    const band = parseInt((line.match(/BANDWIDTH=(\d+)/) || [])[1] || '0', 10);

    if (!best.url || height > best.height || (height === best.height && band > best.band)) {
      best = { height, band, url: next };
    }
  }

  if (!best.url) return '';
  try {
    return new URL(best.url, m3u8).href;
  } catch {
    return best.url;
  }
}

async function play(inReq, _outResp) {
  const body = inReq.body || {};
  const id = cleanText(body.id);
  const header = { 'User-Agent': UA, 'Referer': SITE + '/' };

  if (!id) {
    return { parse: 0, url: '', header };
  }

  let candidate = id;
  if (!/\.m3u8(\?|$)/i.test(candidate)) {
    const html = await request(candidate, candidate);
    const m = html.match(/data-hls-src="([^"]+)"/) || html.match(/data-hls-src='([^']+)'/);
    candidate = cleanText(m && m[1] ? m[1] : '');
  }

  if (!candidate) {
    return { parse: 1, url: id, header };
  }

  let finalUrl = candidate;
  try {
    const resp = await axios.get(candidate, {
      headers: { 'User-Agent': UA, 'Referer': SITE + '/' },
      timeout: 15000,
      validateStatus: () => true,
    });
    const text = typeof resp.data === 'string' ? resp.data : '';
    if (text.includes('#EXT-X-STREAM-INF')) {
      const best = pickBestVariant(text, candidate);
      if (best) finalUrl = best;
    }
  } catch {}

  return {
    parse: 0,
    url: finalUrl,
    header: { 'User-Agent': UA, 'Referer': SITE + '/' },
  };
}

async function search(inReq, _outResp) {
  const body = inReq.body || {};
  const wd = cleanText(body.wd);
  const page = parseInt(body.page, 10) || 1;

  if (!wd) return { list: [] };

  const kw = encodeURIComponent(wd).replace(/%20/g, '+');
  const url = `${SITE}/search/${kw}-${page}.html`;
  const html = await request(url, SITE + '/');
  const $ = load(html);

  return {
    page,
    pagecount: Math.max(parsePageCount($), page),
    limit: 12,
    list: parseCards($, SITE + '/'),
  };
}

export default {
  meta: {
    key: 'av6kx',
    name: '🌸Av6k',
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
