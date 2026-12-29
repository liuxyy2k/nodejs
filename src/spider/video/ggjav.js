import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SITE = 'https://ggjav.tv';
const PAGE_SIZE = 24;

const HEADERS = {
  'User-Agent': UA,
  'Referer': SITE + '/',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-TW,zh;q=0.9,zh-CN;q=0.8,en;q=0.7',
};

function cleanText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

function absUrl(u) {
  const raw = cleanText(u);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  try {
    return new URL(raw, SITE + '/').href;
  } catch {
    return raw;
  }
}

async function fetchHtml(url, referer) {
  const headers = referer ? { ...HEADERS, Referer: referer } : HEADERS;
  const resp = await axios.get(url, {
    headers,
    timeout: 25000,
    validateStatus: () => true,
    maxRedirects: 5,
  });
  return { status: resp.status, html: typeof resp.data === 'string' ? resp.data : '' };
}

function extractVideoId(raw) {
  const s = cleanText(raw);
  if (!s) return '';
  const m = s.match(/[?&]id=(\d+)/i);
  if (m) return m[1];
  if (/^\d+$/.test(s)) return s;
  return '';
}

function videoUrl(id) {
  return id ? `${SITE}/main/video?id=${id}` : '';
}

/* ================= 列表卡片 ================= */

function parseCards(html) {
  const $ = load(html);
  const list = [];

  $('div.item').each((_, el) => {
    const $el = $(el);
    const $a = $el.find('.item_title a').first();
    const $thumb = $el.find('a.item_thumb').first();

    const href = $a.attr('href') || $thumb.attr('href') || '';
    const id = extractVideoId(href);
    if (!id) return;

    const name = cleanText($a.text() || $el.find('.item_title').text() || $el.find('img').attr('alt'));
    if (!name) return;

    const pic = absUrl($el.find('img.item_image').attr('src') || $thumb.find('img').attr('src') || '');

    // 观看数与好评率
    const viewsRaw = cleanText($el.find('.item_views').text());
    const remarks = viewsRaw ? viewsRaw.replace(/\s+/g, ' ') : '';

    list.push({
      vod_id: videoUrl(id),
      vod_name: name,
      vod_pic: pic,
      vod_remarks: remarks,
    });
  });

  return list;
}

function maxPage(html, fallback) {
  let max = 0;
  const re = /[?&]page=(\d+)/g;
  let m;
  while ((m = re.exec(html))) {
    const n = parseInt(m[1], 10);
    if (n > max) max = n;
  }
  return Math.max(max, fallback || 1);
}

/* ================= 首页 / 分类菜单 ================= */

const MAIN_CATE_RE = /^\/main\/(censored|uncensored|amateur|chinese|europe|cartoon|all_censored_ctg|all_uncensored_ctg|all_censored_model|all_uncensored_model)$/;

async function getMenus() {
  const { html } = await fetchHtml(SITE + '/');
  const $ = load(html);
  const seen = new Set();
  const list = [];

  $('a[href]').each((_, el) => {
    const href = cleanText($(el).attr('href'));
    if (!href) return;

    const isCtg = /^\/main\/ctg\?/.test(href) && /ctgs=/.test(href);
    const isMain = MAIN_CATE_RE.test(href) || /^\/main\/ctg\?ctgs=[^&]+(&type=[^&]+)?$/.test(href);
    if (!isCtg && !isMain) return;

    const name = cleanText($(el).text());
    if (!name) return;

    const key = href;
    if (seen.has(key)) return;
    seen.add(key);

    // 统一成 /main/ctg?ctgs=xxx&type=all 形式，去掉排序参数
    let path = href;
    if (isCtg) {
      const ctgs = (href.match(/ctgs=([^&]+)/) || [])[1] || '';
      if (!ctgs) return;
      path = `/main/ctg?ctgs=${ctgs}&type=all`;
    }

    list.push({ type_id: path, type_name: name });
  });

  return list;
}

/* ================= 详情页解析 ================= */

function parseDetail(html) {
  const $ = load(html);
  const name = cleanText($('h2.title_text').first().text());
  const pic = absUrl($('.video_cover img').first().attr('src') || '');
  const code = cleanText($('.video_number').first().text());
  const tags = [];

  $('.ctg_list .ctg_tag').each((_, el) => {
    const t = cleanText($(el).text());
    if (t && !tags.includes(t)) tags.push(t);
  });

  const lines = [];
  if (code) lines.push(`番號：${code}`);
  if (tags.length) lines.push(`類別：${tags.join(' / ')}`);

  return {
    name,
    pic,
    code,
    tags,
    content: lines.join('\n'),
  };
}

/* ================= 播放地址解码 ================= */

// 详情页里 var l = "<base64>"，atob 后逐字符 -0x58 得到播放源 JSON
function decodeLinks(html) {
  const m = html.match(/var\s+l\s*=\s*"([^"]+)"/);
  if (!m) return null;
  try {
    const raw = Buffer.from(m[1], 'base64').toString('latin1');
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      out += String.fromCharCode(raw.charCodeAt(i) - 0x58);
    }
    const data = JSON.parse(out);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function parseEmbedSrc(html) {
  if (!html) return '';
  const patterns = [
    /var\s+videoSrc\s*=\s*"([^"]+)"/i,
    /<video[^>]+id=["']my-video["'][^>]+src=["']([^"']+)["']/i,
    /<video[^>]+src=["']([^"']+)["'][^>]+id=["']my-video["']/i,
    /<source[^>]+src=["']([^"']+\.m3u8[^"']*)["']/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return m[1].replace(/&amp;/g, '&');
  }
  // 兜底：直接找 m3u8 地址
  const m = html.match(/https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*/i);
  return m ? m[0] : '';
}

function encodeSpaces(u) {
  return String(u || '').replace(/ /g, '%20');
}

/* ================= 接口 ================= */

async function init(_inReq, _outResp) {
  return {};
}

async function home(_inReq, _outResp) {
  try {
    const menus = await getMenus();
    return {
      class: menus,
      filters: {},
    };
  } catch {
    return { class: [], filters: {} };
  }
}

async function category(inReq, _outResp) {
  const body = inReq.body || {};
  const page = parseInt(body.page, 10) || 1;
  const rawId = cleanText(body.id || body.type_id || body.tid || '');

  if (!rawId) return { page, pagecount: page, limit: PAGE_SIZE, list: [] };

  try {
    let url;
    if (/^https?:\/\//i.test(rawId)) {
      url = new URL(rawId);
    } else {
      const path = rawId.startsWith('/') ? rawId : '/' + rawId;
      url = new URL(path, SITE + '/');
    }
    url.searchParams.set('page', String(page));

    const { status, html } = await fetchHtml(url.href);
    if (status !== 200 || !html) {
      return { page, pagecount: page, limit: PAGE_SIZE, list: [] };
    }

    const list = parseCards(html);
    const pagecount = list.length ? maxPage(html, page) : page;

    return { page, pagecount, limit: PAGE_SIZE, list };
  } catch {
    return { page, pagecount: page, limit: PAGE_SIZE, list: [] };
  }
}

async function detail(inReq, _outResp) {
  const body = inReq.body || {};
  const ids = Array.isArray(body.id) ? body.id : [body.id];
  const list = [];

  for (const raw of ids) {
    const id = extractVideoId(raw);
    if (!id) continue;

    try {
      const { status, html } = await fetchHtml(videoUrl(id));
      if (status !== 200 || !html) continue;

      const d = parseDetail(html);
      if (!d.name) continue;

      const base = videoUrl(id);
      const remarks = [d.code, cleanText((d.tags || []).slice(0, 2).join(' '))].filter(Boolean).join(' · ');

      list.push({
        vod_id: base,
        vod_name: d.name,
        vod_pic: d.pic,
        vod_remarks: remarks,
        vod_content: d.content,
        vod_play_from: 'GGJAV',
        vod_play_url: `播放$${base}`,
      });
    } catch {}
  }

  return { list };
}

async function play(inReq, _outResp) {
  const raw = cleanText((inReq.body || {}).id);
  const header = { 'User-Agent': UA, 'Referer': 'https://ggjav.com/' };

  if (!raw) return { parse: 0, url: '', header };

  // 已经是 m3u8 直链
  if (/\.m3u8(\?|$)/i.test(raw) && !/ggjav\.(tv|com)\/main\//i.test(raw)) {
    return { parse: 0, url: raw, header };
  }

  const id = extractVideoId(raw);
  if (!id) return { parse: 1, url: raw, header };

  try {
    const { status, html } = await fetchHtml(videoUrl(id));
    if (status !== 200 || !html) return { parse: 1, url: raw, header };

    const links = decodeLinks(html);
    if (!links) return { parse: 1, url: raw, header };

    // 值可能是字符串也可能是数组，统一摊平
    const flat = (v) => (Array.isArray(v) ? v : [v]).map((x) => cleanText(x)).filter((x) => /^https?:\/\//i.test(x));

    const ordered = [];
    for (const key of ['ggjav', 'mmsi01', 'mmvh01', 'tapewithadblock', 'streamtape', 'vidoza', 'mixdrop', 'asianclub']) {
      for (const u of flat(links[key])) ordered.push(u);
    }
    for (const k of Object.keys(links)) {
      for (const u of flat(links[k])) if (!ordered.includes(u)) ordered.push(u);
    }

    // 主源 ggjav：embed 页里直接有 m3u8
    for (const embed of ordered) {
      let host = '';
      try {
        host = new URL(embed).hostname;
      } catch {
        continue;
      }
      if (!/ggjav\.(com|tv)$/i.test(host)) continue;

      try {
        const { status: es, html: ehtml } = await fetchHtml(embed, 'https://ggjav.com/');
        if (es !== 200 || !ehtml) continue;

        const src = parseEmbedSrc(ehtml);
        if (src && /\.m3u8(\?|$)|\.mp4(\?|$)/i.test(src)) {
          return { parse: 0, url: encodeSpaces(absUrl(src)), header };
        }
      } catch {}
    }

    // 兜底：其它源页面里直接找 m3u8 / mp4
    for (const embed of ordered) {
      try {
        const { status: es, html: ehtml } = await fetchHtml(embed, SITE + '/');
        if (es !== 200 || !ehtml) continue;
        const src = parseEmbedSrc(ehtml);
        if (src && /\.m3u8(\?|$)|\.mp4(\?|$)/i.test(src)) {
          return { parse: 0, url: encodeSpaces(absUrl(src)), header };
        }
      } catch {}
    }
  } catch {}

  return { parse: 1, url: raw, header };
}

async function search(inReq, _outResp) {
  const body = inReq.body || {};
  const wd = cleanText(body.wd);
  const page = parseInt(body.page, 10) || 1;

  if (!wd) return { list: [] };

  try {
    const url = `${SITE}/main/search?string=${encodeURIComponent(wd)}&type=all&order=recommended&page=${page}`;
    const { status, html } = await fetchHtml(url);
    if (status !== 200 || !html) {
      return { page, pagecount: page, limit: PAGE_SIZE, list: [] };
    }

    const list = parseCards(html);
    const pagecount = list.length ? maxPage(html, page) : page;

    return { page, pagecount, limit: PAGE_SIZE, list };
  } catch {
    return { page, pagecount: page, limit: PAGE_SIZE, list: [] };
  }
}

export default {
  meta: {
    key: 'ggjav',
    name: '🌸GGJAV',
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
