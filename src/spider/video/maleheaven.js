import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SITE = 'https://maleheaven.com';
const API = SITE + '/wp-json/wp/v2';
const PAGE_SIZE = 24;

const http = axios.create({
  headers: {
    'User-Agent': UA,
    'Referer': SITE + '/',
    'Accept': 'application/json, text/plain, */*',
  },
  timeout: 20000,
  validateStatus: () => true,
});

/* ================== 工具 ================== */
function htmlText(str) {
  if (!str) return '';
  try {
    return load('<div>' + String(str) + '</div>')('div').first().text().replace(/\s+/g, ' ').trim();
  } catch {
    return String(str).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
}

function normUrl(u) {
  if (!u) return '';
  let s = String(u).trim();
  if (s.startsWith('//')) s = 'https:' + s;
  if (s.startsWith('/')) s = SITE + s;
  return s;
}

function hostName(u) {
  try {
    const h = new URL(u).hostname.replace(/^www\./, '');
    if (h.includes('streamtape')) return 'Streamtape';
    if (h.includes('listeamed')) return 'Listeamed';
    if (h.includes('vidguard')) return 'VidGuard';
    if (h.includes('dood')) return 'DoodStream';
    return h;
  } catch {
    return '播放';
  }
}

function featured(p) {
  const m = p?._embedded?.['wp:featuredmedia']?.[0];
  if (!m) return '';
  return m.source_url || m.media_details?.sizes?.medium_large?.source_url || '';
}

function parseList(posts) {
  const out = [];
  const seen = new Set();
  for (const p of posts || []) {
    if (!p || !p.id) continue;
    const id = String(p.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      vod_id: id,
      vod_name: htmlText(p.title?.rendered || ''),
      vod_pic: featured(p),
      vod_remarks: (p.date || '').slice(0, 10),
      style: { ratio: 1.77, type: 'rect' },
    });
  }
  return out;
}

async function apiGet(path, params) {
  try {
    const resp = await http.get(API + path, { params });
    if (resp.status !== 200 || !Array.isArray(resp.data)) {
      return { list: [], totalPages: 0 };
    }
    const totalPages = parseInt(resp.headers?.['x-wp-totalpages'] || '0', 10) || 0;
    return { list: resp.data, totalPages };
  } catch {
    return { list: [], totalPages: 0 };
  }
}

/* ================== 分类 ================== */
let classCache = null;

async function getClasses() {
  if (classCache) return classCache;
  const classes = [];
  try {
    const [cats, tags] = await Promise.all([
      http.get(API + '/categories', { params: { per_page: 100 } }),
      http.get(API + '/tags', { params: { per_page: 100, orderby: 'count', order: 'desc' } }),
    ]);
    for (const c of Array.isArray(cats.data) ? cats.data : []) {
      if (c.count <= 0) continue;
      if (c.slug === 'uncategorized') continue;
      classes.push({ type_id: 'cat:' + c.id, type_name: htmlText(c.name) });
    }
    const skip = new Set(['streamtape', 'vidguard', 'jav', '4k-1080', 'hd-high-definition']);
    let n = 0;
    for (const t of Array.isArray(tags.data) ? tags.data : []) {
      if (n >= 24) break;
      if (!t.slug || skip.has(t.slug)) continue;
      classes.push({ type_id: 'tag:' + t.id, type_name: htmlText(t.name) });
      n++;
    }
  } catch {}
  classCache = classes;
  return classes;
}

/* ================== 首页 ================== */
async function home(_inReq, _outResp) {
  const classes = await getClasses();
  const { list } = await apiGet('/posts', { per_page: PAGE_SIZE, page: 1, _embed: 1 });
  return { class: classes, list: parseList(list) };
}

/* ================== 分类 ================== */
async function category(inReq, _outResp) {
  const tid = String(inReq.body.id || '');
  const page = Math.max(1, parseInt(inReq.body.page, 10) || 1);
  const params = { per_page: PAGE_SIZE, page, _embed: 1 };

  if (tid.startsWith('cat:')) {
    params.categories = tid.slice(4);
  } else if (tid.startsWith('tag:')) {
    params.tags = tid.slice(4);
  } else if (/^\d+$/.test(tid)) {
    params.categories = tid;
  } else {
    return { page, pagecount: page, limit: PAGE_SIZE, list: [] };
  }

  const { list, totalPages } = await apiGet('/posts', params);
  return {
    page,
    pagecount: totalPages || page,
    limit: PAGE_SIZE,
    list: parseList(list),
  };
}

/* ================== 详情 ================== */
async function findPost(id) {
  const raw = String(id || '').trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const resp = await http.get(API + '/posts/' + raw, { params: { _embed: 1 } });
    if (resp.status === 200 && resp.data && resp.data.id) return resp.data;
    return null;
  }

  let slug = raw;
  if (/^https?:/i.test(raw)) {
    try {
      const parts = new URL(raw).pathname.split('/').filter(Boolean);
      slug = parts[parts.length - 1] || '';
    } catch {}
  }
  slug = decodeURIComponent(slug).replace(/\/+$/, '');
  if (!slug) return null;

  const resp = await http.get(API + '/posts', { params: { slug, _embed: 1 } });
  if (resp.status === 200 && Array.isArray(resp.data) && resp.data[0]) return resp.data[0];
  return null;
}

function extractEmbeds(contentHtml) {
  const urls = [];
  const re = /<iframe[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(contentHtml || ''))) {
    const u = normUrl(m[1]);
    if (!u) continue;
    if (!urls.includes(u)) urls.push(u);
  }
  return urls;
}

async function detail(inReq, _outResp) {
  const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];
  const videos = [];

  for (const id of ids) {
    const p = await findPost(id);
    if (!p) continue;

    const contentHtml = p.content?.rendered || '';
    const embeds = extractEmbeds(contentHtml);
    const froms = embeds.map(hostName);
    const playUrls = embeds.map((u) => '播放$' + u);

    videos.push({
      vod_id: String(p.id),
      vod_name: htmlText(p.title?.rendered || ''),
      vod_pic: featured(p),
      vod_year: (p.date || '').slice(0, 4),
      vod_play_from: froms.join('$$$'),
      vod_play_url: playUrls.join('$$$'),
      vod_content: htmlText(contentHtml).slice(0, 600),
    });
  }

  return { list: videos };
}

/* ================== 播放 ================== */
function extractStreamtapeLink(html) {
  const re = /getElementById\(['"](?:botlink|robotlink)['"]\)\.innerHTML\s*=\s*([^;]+);/g;
  let m;
  while ((m = re.exec(html || ''))) {
    try {
      const val = Function('"use strict";return (' + m[1] + ')')();
      if (typeof val === 'string' && /get_video\?/.test(val)) return val;
    } catch {}
  }
  // 静态兜底：div 里直接写的链接
  const m2 = String(html || '').match(/id=["']robotlink["'][^>]*>([^<]+)/);
  if (m2 && /get_video\?/.test(m2[1])) return m2[1].trim();
  return '';
}

async function resolveStreamtape(embedUrl) {
  const headers = { 'User-Agent': UA, Referer: SITE + '/' };
  try {
    const page = await axios.get(embedUrl, { headers, timeout: 20000, validateStatus: () => true });
    const html = typeof page.data === 'string' ? page.data : '';
    let path = extractStreamtapeLink(html);
    if (!path) return { parse: 1, url: embedUrl, header: { 'User-Agent': UA, Referer: embedUrl } };

    let getUrl = path.startsWith('//') ? 'https:' + path : path;
    if (!/^https?:/i.test(getUrl)) getUrl = 'https://streamtape.com' + getUrl;
    getUrl += (getUrl.includes('?') ? '&' : '?') + 'stream=1';

    const resp = await axios.get(getUrl, {
      headers: { 'User-Agent': UA, Referer: embedUrl },
      maxRedirects: 0,
      timeout: 20000,
      validateStatus: () => true,
    });
    const loc = resp.headers?.location;
    if (loc) {
      return {
        parse: 0,
        url: loc.startsWith('http') ? loc : new URL(loc, 'https://streamtape.com').href,
        header: { 'User-Agent': UA, Referer: embedUrl },
      };
    }
    const body = typeof resp.data === 'string' ? resp.data : '';
    const mp4 = body.match(/https?:\/\/[^"'\s]+\.mp4[^"'\s]*/)?.[0];
    if (mp4) return { parse: 0, url: mp4, header: { 'User-Agent': UA, Referer: embedUrl } };
  } catch {}
  return { parse: 1, url: embedUrl, header: { 'User-Agent': UA, Referer: embedUrl } };
}

async function play(inReq, _outResp) {
  const url = String(inReq.body.id || '').trim();
  if (!url) {
    return { parse: 0, url: '', header: { 'User-Agent': UA, Referer: SITE + '/' } };
  }
  if (/streamtape\.com/i.test(url)) {
    return await resolveStreamtape(url);
  }
  return {
    parse: 1,
    url,
    header: { 'User-Agent': UA, Referer: SITE + '/' },
  };
}

/* ================== 搜索 ================== */
async function search(inReq, _outResp) {
  const wd = String(inReq.body.wd || '').trim();
  if (!wd) return { list: [] };
  const page = Math.max(1, parseInt(inReq.body.page, 10) || 1);
  const { list, totalPages } = await apiGet('/posts', {
    search: wd,
    per_page: PAGE_SIZE,
    page,
    _embed: 1,
  });
  return {
    page,
    pagecount: totalPages || page,
    limit: PAGE_SIZE,
    list: parseList(list),
  };
}

async function init(_inReq, _outResp) {
  return {};
}

export default {
  meta: {
    key: 'maleheaven',
    name: '🌸MaleHeaven',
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
