import { load } from 'cheerio';

/* ========================= 配置区 ========================= */
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const SITE = process.env.SITE || 'https://www4.24-jav.com';   // ← 必改
const site = String(SITE).replace(/\/+$/, '');

const PLAYER_REFERER = 'https://mee18player.com/';
const DEBUG = true;          // 上线关掉
const VERIFY = true;         // 只对最终地址做一次 #EXTM3U 探测
const MAX_DEPTH = 4;

const log = (...a) => DEBUG && console.log('[24jav]', ...a);

/* ========================= HTTP ========================= */
const cookieJar = new Map();
const cookieHeader = () => [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; ');

async function request(url, opt = {}) {
  const headers = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(opt.headers || {}),
  };
  if (opt.referer) headers.Referer = opt.referer;
  if (cookieJar.size) headers.Cookie = cookieHeader();

  const res = await fetch(url, {
    method: opt.method || 'GET',
    headers,
    body: opt.body,
    redirect: 'follow',
    signal: AbortSignal.timeout(opt.timeout || 20000),
  });

  const setCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of setCookies || []) {
    const m = /^([^=]+)=([^;]*)/.exec(c);
    if (m) cookieJar.set(m[1].trim(), m[2]);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  let text = buf.toString('utf8');
  if (/charset\s*=\s*(gb|big5)/i.test(res.headers.get('content-type') || '')) {
    try { text = new TextDecoder('gbk').decode(buf); } catch { /* ignore */ }
  }
  log(res.status, url, text.length + 'B');
  return text;
}

/* ========================= 工具 ========================= */
function unescapeJs(s) {
  return String(s || '')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u003[aA]/g, ':')
    .replace(/\\x2[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x2[fF];/gi, '/');
}

function absUrl(u, base = site + '/') {
  if (!u) return '';
  u = unescapeJs(String(u).trim().replace(/^["']|["']$/g, ''));
  if (!u || u === '#' || /^(javascript|data|about):/i.test(u)) return '';
  try {
    if (u.startsWith('//')) return new URL('https:' + u).toString();
    return new URL(u, base).toString();
  } catch { return ''; }
}

const isMedia = (u) => /\.(m3u8|mp4|flv|m4v)(\?|#|$)/i.test(String(u || ''));

function findM3u8(text, base = site + '/') {
  if (!text) return [];
  const t = unescapeJs(text);
  const out = new Set();
  const push = (v) => {
    const a = absUrl(v, base);
    if (a && /\.m3u8/i.test(a)) out.add(a);
  };
  for (const m of t.match(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi) || []) push(m);
  for (const m of t.match(/\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/gi) || []) push('https:' + m);
  for (const m of t.match(/["'](\/[^"']*?\.m3u8[^"']*)["']/gi) || []) push(m.slice(1, -1));
  return [...out];
}

function findPlayers(html, base = site + '/') {
  if (!html) return [];
  const t = unescapeJs(html);
  const out = new Set();
  const add = (v) => {
    const a = absUrl(v, base);
    if (/^https?:/i.test(a) && !isMedia(a)) out.add(a);
  };
  for (const m of t.match(/<iframe[^>]+src\s*=\s*["']([^"']+)["']/gi) || []) {
    const v = /src\s*=\s*["']([^"']+)["']/i.exec(m);
    if (v) add(v[1]);
  }
  for (const m of t.match(/["'](https?:\/\/[^"']*(?:embed|player|\/e\/|\/play)[^"']*)["']/gi) || []) {
    add(m.slice(1, -1));
  }
  return [...out];
}

async function probe(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: site + '/', Range: 'bytes=0-4096' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    });
    const head = (await res.text()).slice(0, 4096);
    return res.ok && /#EXTM3U/i.test(head);
  } catch { return false; }
}

/* ============ 播放地址解析（核心修复） ============ */
async function resolveStream(raw, depth = 0) {
  if (!raw || depth > MAX_DEPTH) return '';

  // 兼容 "第1集$url" / "from$$$url" / 已含 # 的串
  let u = String(raw).trim();
  if (u.includes('$')) u = u.split('$').pop();
  if (u.includes('#')) u = u.split('#').pop();
  u = absUrl(u);
  if (!u) return '';

  // 1) 本身已经是媒体直链
  if (isMedia(u)) return u;

  // 2) 抓这一层页面，找 m3u8
  let html = '';
  try { html = await request(u, { referer: site + '/' }); } catch (e) { log('fetch fail', u, e.message); }

  const hits = findM3u8(html, u);
  if (hits.length) {
    if (hits.length > 1 && VERIFY) {
      for (const h of hits) if (await probe(h)) return h;
    }
    return hits[0];
  }

  // 3) 还找不到就进一层 iframe / 播放页（新版播放器基本都是两层）
  for (const p of findPlayers(html, u)) {
    if (p === u) continue;
    const s = await resolveStream(p, depth + 1);
    if (s) return s;
  }
  return '';
}

/* ========================= 列表解析 ========================= */
function parseVods($, base = site + '/') {
  const list = [];
  const seen = new Set();
  const ID_RE = /\/(?:v|video|watch|play|detail)\/([A-Za-z0-9_\-]{1,64})/i;

  $('a[href]').each((_, el) => {
    const $a = $(el);
    const href = $a.attr('href') || '';
    const m = ID_RE.exec(href);
    if (!m) return;
    const id = m[1];
    if (seen.has(id)) return;

    const box = $a.closest('.item, li, .card, article, .video-item');
    const name = (
      $a.attr('title') ||
      $a.find('h1,h2,h3,h4,.title,.name').first().text() ||
      $a.text() ||
      ''
    ).trim();
    if (!name) return;

    const imgEl = $a.find('img').first().length ? $a.find('img').first() : box.find('img').first();
    const pic =
      imgEl.attr('data-src') || imgEl.attr('data-original') || imgEl.attr('src') || '';

    seen.add(id);
    list.push({
      vod_id: id,
      vod_name: name.slice(0, 120),
      vod_pic: absUrl(pic, base),
      vod_content: '',
      vod_remarks: box.find('.tag, .remarks, .duration, .time').first().text().trim(),
      vod_play_from: '',
      vod_play_url: '',
    });
  });
  return list;
}

/* ========================= 接口 ========================= */
async function init(inReq) {
  return {
    class: [
      { type_id: 'new', type_name: '最新' },
      { type_id: 'hot', type_name: '热门' },
      { type_id: 'tag/jav', type_name: 'JAV' },
      { type_id: 'tag/chinese', type_name: '中文字幕' },
    ],
    filters: {},
  };
}

async function home(inReq) {
  const html = await request(`${site}/`, { referer: site + '/' });
  const $ = load(html);
  return { list: parseVods($) };
}


async function category(inReq) {
    const tid = String(inReq.body.tid || inReq.body.t || 'new');
    const pg = Number(inReq.body.page || inReq.body.pg || 1) || 1;
    const url = `${site}/${tid.replace(/^\/+/, '')}${pg > 1 ? `?page=${pg}` : ''}`;
    const html = await request(url, { referer: site + '/' });
    const $ = load(html);
    return { list: parseVods($, url) };
  }
  
  async function detail(inReq) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    if (!raw) return { list: [] };
  
    const url = /^https?:\/\//i.test(raw) || raw.startsWith('/')
      ? absUrl(raw)
      : `${site}/v/${encodeURIComponent(raw)}`;
  
    let html = '';
    try { html = await request(url, { referer: site + '/' }); } catch (e) { log('detail fail', e.message); }
    const $ = load(html || '');
  
    const name = (
      $('meta[property="og:title"]').attr('content') ||
      $('h1').first().text() ||
      $('title').text() ||
      ''
    ).trim();
  
    const pic = absUrl(
      $('meta[property="og:image"]').attr('content') ||
      $('.cover img, .player-cover img, .poster img').first().attr('src') || ''
    );
  
    const content = (
      $('meta[property="og:description"]').attr('content') ||
      $('.desc, .description, #description').first().text() ||
      ''
    ).trim();
  
    /* 候选播放地址：直链 m3u8 优先，其次 iframe/播放页 */
    const cands = [];
    const push = (v) => { if (v && !cands.includes(v)) cands.push(v); };
    findM3u8(html, url).forEach(push);
    findPlayers(html, url).forEach(push);
  
    /* 候选都是播放页时，往下一层把 m3u8 挖出来（最多挖 2 个） */
    const players = findPlayers(html, url).slice(0, 2);
    for (const p of players) {
      try {
        const h2 = await request(p, { referer: url });
        findM3u8(h2, p).forEach(push);
      } catch { /* ignore */ }
    }
  
    /* 什么都没有 -> 用本站播放页兜底，交给 play() 现场解析 */
    if (!cands.length) push(`${site}/play/${encodeURIComponent(raw)}`);
  
    const lines = cands.slice(0, 8).map((c, i) => `${i === 0 ? '正片' : '线路' + (i + 1)}$${c}`);
  
    return {
      list: [{
        vod_id: raw,
        vod_name: name,
        vod_pic: pic,
        vod_content: content,
        vod_play_from: lines.length ? '24Jav' : '',
        vod_play_url: lines.join('#'),
      }],
    };
  }
  
  async function play(inReq) {
    const raw = String((inReq.body && inReq.body.id) || '').trim();
    const fail = { parse: 0, url: '', header: { 'User-Agent': UA, Referer: site + '/' } };
    if (!raw) return fail;
  
    const stream = await resolveStream(raw, 0);
    if (!stream) {
      log('resolve failed, fallback to player page', raw);
      const page = /^https?:/i.test(raw) ? absUrl(raw) : `${site}/play/${encodeURIComponent(raw)}`;
      return {
        parse: 1,
        url: page,
        header: { 'User-Agent': UA, Referer: site + '/', Origin: site },
      };
    }
  
    const ref = /mee18player\.com/i.test(stream) ? PLAYER_REFERER : site + '/';
    const ok = VERIFY ? await probe(stream) : true;
    log('play ->', stream, 'probe=' + ok);
  
    return {
      parse: 0,
      url: stream,
      header: {
        'User-Agent': UA,
        Referer: ref,
        Origin: new URL(ref).origin,
        Accept: '*/*',
      },
    };
  }
  
  async function search(inReq) {
    const wd = String((inReq.body && inReq.body.wd) || '').trim();
    if (!wd) return { list: [] };
    const html = await request(`${site}/search?q=${encodeURIComponent(wd)}`, { referer: site + '/' });
    const $ = load(html);
    return { list: parseVods($) };
  }
  
  export default {
    meta: { key: '24jav', name: '🌸Jav·24', type: 3 },
    api: async (fastify) => {
      fastify.post('/init', init);
      fastify.post('/home', home);
      fastify.post('/category', category);
      fastify.post('/detail', detail);
      fastify.post('/play', play);
      fastify.post('/search', search);
    },
  };
  