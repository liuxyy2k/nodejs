import axios from 'axios';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SITE = 'https://hgav69.com';
const API = SITE + '/api/v1';
const PAGE_SIZE = 24;

const HEADERS = {
  'User-Agent': UA,
  'Referer': SITE + '/',
  'Accept': 'application/json, text/plain, */*',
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

async function apiGet(path, params) {
  const resp = await axios.get(API + path, {
    params,
    headers: HEADERS,
    timeout: 20000,
    validateStatus: () => true,
  });
  const data = resp.data;
  if (resp.status === 200 && data && typeof data === 'object' && (data.code === 0 || data.code === '0') && data.data) {
    return data.data;
  }
  throw new Error(`api ${path} http=${resp.status} code=${data && data.code}`);
}

async function apiPost(path, payload, params) {
  const resp = await axios.post(API + path, payload, {
    params,
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    timeout: 20000,
    validateStatus: () => true,
  });
  const data = resp.data;
  if (resp.status === 200 && data && typeof data === 'object' && (data.code === 0 || data.code === '0') && data.data) {
    return data.data;
  }
  throw new Error(`api ${path} http=${resp.status} code=${data && data.code}`);
}

/* ================= 分类（取自站点的菜单树） ================= */

let menuCache = { ts: 0, list: [] };

async function getMenus() {
  if (menuCache.list.length && Date.now() - menuCache.ts < 10 * 60 * 1000) return menuCache.list;

  const data = await apiGet('/app_menu/tree');
  const tree = Array.isArray(data && data.tree) ? data.tree : [];
  const list = [];

  const walk = (nodes) => {
    for (const n of nodes || []) {
      const slug = cleanText(n.route_slug).replace(/^\/+/, '');
      if (Number(n.menu_kind) === 1 && slug && Number(n.content_type || 1) === 1) {
        list.push({
          type_id: '/' + slug,
          type_name: cleanText(n.menu_name),
          menu_id: String(n.id || ''),
          default_sort: cleanText(n.default_sort),
        });
      }
      if (Array.isArray(n.children) && n.children.length) walk(n.children);
    }
  };
  walk(tree);

  if (list.length) menuCache = { ts: Date.now(), list };
  return list;
}

async function resolveMenu(rawId) {
  const raw = cleanText(rawId);
  const menus = await getMenus();
  if (!raw) return null;

  let hit = menus.find((m) => m.menu_id === raw);
  if (hit) return hit;

  // /av、av、https://hgav69.com/av 之类
  const path = raw.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0].replace(/^\/+|\/+$/g, '');
  hit = menus.find((m) => m.type_id === '/' + path);
  if (hit) return hit;

  const seg = path.split('/').pop();
  if (seg) {
    hit = menus.find((m) => m.type_id === '/' + seg);
    if (hit) return hit;
  }
  return null;
}

function videoUrl(id) {
  return id ? `${SITE}/video-player/${id}` : '';
}

function extractVideoId(raw) {
  const s = cleanText(raw);
  if (!s) return '';
  const m = s.match(/video-player\/([0-9a-f]{24})/i);
  if (m) return m[1];
  if (/^[0-9a-f]{24}$/i.test(s)) return s;
  return '';
}

function durationOf(item) {
  return cleanText(item && item.video && item.video.duration);
}

function toCard(item) {
  const id = cleanText(item && item.id);
  return {
    vod_id: videoUrl(id),
    vod_name: cleanText(item && item.name),
    vod_pic: absUrl((item && (item.cover_image || item.cover_imagey)) || ''),
    vod_remarks: durationOf(item),
  };
}

/* ================= 接口 ================= */

async function init(_inReq, _outResp) {
  return {};
}

async function home(_inReq, _outResp) {
  try {
    const menus = await getMenus();
    return {
      class: menus.map((m) => ({ type_id: m.type_id, type_name: m.type_name })),
      filters: {},
    };
  } catch {
    return { class: [], filters: {} };
  }
}

async function category(inReq, _outResp) {
  const body = inReq.body || {};
  const page = parseInt(body.page, 10) || 1;

  try {
    const menu = await resolveMenu(body.id);
    if (!menu) return { page, pagecount: page, limit: PAGE_SIZE, list: [] };

    const params = {
      content_type: 1,
      menu_id: menu.menu_id,
      page,
      page_size: PAGE_SIZE,
    };
    if (menu.default_sort) params.sort = menu.default_sort;

    const data = await apiGet('/content/list', params);
    const list = (Array.isArray(data.list) ? data.list : []).map(toCard).filter((x) => x.vod_id);
    const total = parseInt(data.total, 10) || 0;
    const pagecount = Math.max(Math.ceil(total / PAGE_SIZE), page);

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
      const data = await apiGet('/content/detail', { id, content_type: 1 });
      const c = data && data.content;
      if (!c) continue;

      const tags = (Array.isArray(c.tags) ? c.tags : [])
        .map((t) => cleanText(t && t.name))
        .filter(Boolean);

      let content = cleanText(c.description);
      if (tags.length) {
        const tagLine = tags.map((t) => '#' + t).join(' ');
        content = content ? `${content}\n${tagLine}` : tagLine;
      }

      const year = (String(c.published_at || '').match(/^(\d{4})/) || [])[1] || '';
      const dur = durationOf(c);
      const score = cleanText(c.video && c.video.score);
      const remarks = [dur, score ? `评分 ${score}` : ''].filter(Boolean).join(' · ');

      // 分集：单集直接播，多集按 ?ep=<detail_id> 区分
      let episodes = [];
      try {
        const eps = await apiGet('/content/episodes', {
          resource_id: c.resource_id,
          content_type: 1,
          page: 1,
          page_size: 100,
        });
        episodes = Array.isArray(eps.list) ? eps.list : [];
      } catch {}

      const base = videoUrl(c.id);
      const playLines = [];
      if (episodes.length > 1) {
        episodes.forEach((e, idx) => {
          const did = cleanText(e.detail_id || e.id);
          const rawName = cleanText(e.name) || String(idx + 1);
          const label = /^\d+$/.test(rawName) ? `第${rawName}集` : rawName;
          playLines.push(`${label}$${base}${did ? `?ep=${did}` : ''}`);
        });
      } else if (episodes.length === 1 && cleanText(episodes[0].detail_id)) {
        playLines.push(`播放$${base}?ep=${cleanText(episodes[0].detail_id)}`);
      } else {
        playLines.push(`播放$${base}`);
      }

      list.push({
        vod_id: base,
        vod_name: cleanText(c.name),
        vod_pic: absUrl(c.cover_image || c.cover_imagey || ''),
        vod_year: year,
        vod_remarks: remarks,
        vod_content: content,
        vod_play_from: 'HGA',
        vod_play_url: playLines.join('$$$'),
      });
    } catch {}
  }

  return { list };
}

async function play(inReq, _outResp) {
  const raw = cleanText((inReq.body || {}).id);
  const header = { 'User-Agent': UA, 'Referer': SITE + '/' };

  if (!raw) return { parse: 0, url: '', header };

  // 已经是直链 m3u8：原样返回
  if (/\.m3u8(\?|$)/i.test(raw) && !/hgav69\.com\/video-player/i.test(raw)) {
    return { parse: 0, url: raw, header };
  }
  if (/hgav69\.com\/api\/v1\/(content\/playback-playlist|seo\/)/i.test(raw)) {
    return { parse: 0, url: raw, header };
  }

  const id = extractVideoId(raw);
  if (!id) return { parse: 1, url: raw, header };

  const epMatch = raw.match(/[?&#]ep=([0-9a-z]+)/i);
  const ep = epMatch ? epMatch[1] : '';

  try {
    const data = await apiGet('/content/detail', { id, content_type: 1 });
    const resourceId = cleanText(data && data.content && data.content.resource_id);
    if (!resourceId) return { parse: 1, url: raw, header };

    let detailId = ep;
    if (!detailId) {
      try {
        const eps = await apiGet('/content/episodes', {
          resource_id: resourceId,
          content_type: 1,
          page: 1,
          page_size: 100,
        });
        const first = (Array.isArray(eps.list) ? eps.list : []).find((e) => cleanText(e.detail_id));
        detailId = first ? cleanText(first.detail_id) : '';
      } catch {}
    }
    if (!detailId) detailId = resourceId;

    const bodyData = await apiGet('/content/body', {
      resource_id: resourceId,
      detail_id: detailId,
      content_type: 1,
    });

    const sources = (Array.isArray(bodyData && bodyData.playback_sources) ? bodyData.playback_sources : [])
      .map((s) => absUrl(s && s.url))
      .filter(Boolean);

    for (const src of sources) {
      try {
        const resp = await axios.get(src, {
          headers: header,
          timeout: 15000,
          responseType: 'text',
          validateStatus: () => true,
        });
        const text = typeof resp.data === 'string' ? resp.data : '';
        if (resp.status === 200 && text.includes('#EXTM3U')) {
          return { parse: 0, url: src, header };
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
    let cursor = '';
    let data = null;

    for (let p = 1; p <= page; p++) {
      const payload = {
        keyword: wd,
        content_type: 1,
        sort: 'latest',
        page_size: PAGE_SIZE,
      };
      if (cursor) payload.cursor = cursor;

      data = await apiPost('/content/search', payload);

      if (p < page) {
        cursor = cleanText(data && data.next_cursor);
        if (!cursor) break;
      }
    }

    const list = (Array.isArray(data && data.list) ? data.list : []).map(toCard).filter((x) => x.vod_id);
    const total = parseInt(data && data.total, 10) || 0;
    const pagecount = Math.max(Math.ceil(total / PAGE_SIZE), page);

    return { page, pagecount, limit: PAGE_SIZE, list };
  } catch {
    return { page, pagecount: page, limit: PAGE_SIZE, list: [] };
  }
}

export default {
  meta: {
    key: 'hgav',
    name: '🌸黄果AV',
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
