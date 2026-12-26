import axios from 'axios';
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SITE = 'https://jav.direct';

const PACKER_FN = String.raw`function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*d\s*\)`;
const PACKED_EVAL_RE = new RegExp(
  String.raw`eval\(${PACKER_FN}[\s\S]+?}\(\s*'[\s\S]+?',\s*\d+,\s*\d+,\s*'[\s\S]+?'\.split\('\|'\)\s*\)+`
);
const DETAIL_PACKER_RE = /eval\(function\(p,a,c,k,e,d\)[\s\S]+?\.split\('\|'\),0,\{\}\)\)/;

const LINE_NAMES = {
  'embedorigin.cc': 'SO',
  'vsembed.com': 'VS',
  'lplaygo.com': 'LU',
  'streamtape.com': 'ST',
  'iplayerhls.com': 'HG',
  'minochinos.com': 'EV',
};

async function request(url, referer = SITE + '/') {
  const resp = await axios.get(url, {
    headers: { 'User-Agent': UA, Referer: referer },
    timeout: 20000,
    validateStatus: () => true,
  });
  return resp.data;
}

function parsePackerArgs(code) {
  const patterns = [
    /}\(\s*'([\s\S]+)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/,
    /}\(\s*'([\s\S]+)',\s*(\d+),\s*(\d+),\s*"([\s\S]*?)"\.split\('\|'\)/,
    /}\(\s*"([\s\S]+)",\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/,
  ];
  for (const re of patterns) {
    const m = code.match(re);
    if (m) return m;
  }
  return null;
}

function unpackPacker(code) {
  const args = parsePackerArgs(code);
  if (!args) return '';
  let payload = args[1];
  const base = parseInt(args[2], 10);
  const count = parseInt(args[3], 10);
  if (!Number.isFinite(base) || base < 2 || base > 36) return '';
  if (!Number.isFinite(count) || count < 0 || count > 100000) return '';
  const dict = args[4].split('|');
  for (let i = count - 1; i >= 0; i--) {
    if (!dict[i]) continue;
    payload = payload.replace(new RegExp('\\b' + i.toString(base) + '\\b', 'g'), dict[i]);
  }
  return payload;
}

function unpackDetailScript(html) {
  const match = String(html || '').match(DETAIL_PACKER_RE);
  if (!match) return '';
  try {
    return eval(match[0].replace(/^eval/, ''));
  } catch {
    return '';
  }
}

// 把页面里所有 eval(function(p,a,c,k,e,d){...}(...)) 之外对播放有用的脚本都解出来
function unpackAllScripts(html) {
  const src = String(html || '');
  const out = [];
  const marker = 'eval(function(p,a,c,k,e,d)';
  let from = 0;
  while (true) {
    const idx = src.indexOf(marker, from);
    if (idx < 0) break;
    from = idx + marker.length;
    const unpacked = unpackPacker(src.slice(idx, idx + 40000));
    if (unpacked && !out.includes(unpacked)) out.push(unpacked);
  }
  return out;
}

function lineName(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    for (const [key, name] of Object.entries(LINE_NAMES)) {
      if (host.includes(key)) return name;
    }
  } catch {}
  return '播放';
}

function extractEmbeds(unpacked) {
  const urls = [...unpacked.matchAll(/src="(https?:\/\/[^"]+\/(?:e|v)\/[^"?]+)"/gi)]
    .map((m) => m[1]);
  return [...new Set(urls)];
}

function extractStreamUrl(unpacked) {
  if (!unpacked) return '';
  // jwplayer: sources:[{file:"https://....m3u8"}]
  const src = unpacked.match(/sources\s*:\s*\[\s*\{[^\}]*?file\s*:\s*["']([^"']+)["']/);
  if (src?.[1]) return src[1];
  // 任意位置出现的 m3u8 字面量
  const anyM3u8 = unpacked.match(/["'](https?:\/\/[^"']+?\.m3u8[^"']*)["']/);
  if (anyM3u8?.[1]) return anyM3u8[1];
  // 老结构：hls4 / hls3 / hls2
  for (const key of ['hls4', 'hls3', 'hls2']) {
    const m = unpacked.match(new RegExp(`["']${key}["']\\s*:\\s*["']([^"']+)["']`));
    if (m?.[1]) return m[1];
  }
  return '';
}

function fixSiteUrl(href) {
  if (!href) return href;
  if (href.startsWith('http')) return href;
  return href.startsWith('/') ? `${SITE}${href}` : `${SITE}/${href}`;
}

function buildPageUrl(tid, page) {
  let path = String(tid || '/censored/').trim();
  if (!path.startsWith('http')) {
    path = path.startsWith('/') ? path : `/${path}`;
    if (!path.endsWith('/')) path += '/';
    path = `${SITE}${path}`;
  }
  if (page > 1) {
    path += path.endsWith('/') ? `page/${page}/` : `/page/${page}/`;
  }
  return path;
}

function parseCards($) {
  const list = [];
  const seen = new Set();
  $('.post-list a').each((_, element) => {
    const href = fixSiteUrl($(element).attr('href') || '');
    const title = $(element).find('img').attr('alt') || $(element).text().trim();
    const cover = $(element).find('img').attr('src') || '';
    if (!href || !title || seen.has(href)) return;
    seen.add(href);
    list.push({ vod_id: href, vod_name: title, vod_pic: cover, vod_remarks: '' });
  });
  return list;
}

async function pickBestM3u8(m3u8, referer) {
  let best = m3u8;
  try {
    const resp = await axios.get(m3u8, {
      headers: { 'User-Agent': UA, Referer: referer },
      timeout: 15000,
      validateStatus: () => true,
    });
    const text = String(resp.data || '');
    if (!text.includes('#EXT-X-STREAM-INF')) return best;
    const lines = text.split('\n');
    let pick = { height: 0, url: '' };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('#EXT-X-STREAM-INF')) continue;
      const m = line.match(/RESOLUTION=\d+x(\d+)/);
      let streamUrl = '';
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        if (!next) continue;
        if (next.startsWith('#')) break;
        streamUrl = next;
        break;
      }
      if (!streamUrl) continue;
      const height = m ? parseInt(m[1], 10) : 0;
      if (height >= pick.height) {
        pick = { height, url: streamUrl };
      }
    }
    if (pick.url) {
      best = new URL(pick.url, m3u8).toString();
    }
  } catch {}
  return best;
}

async function resolveStreamtape(embedUrl) {
  const html = String(await request(embedUrl, embedUrl));
  const m = html.match(/id="robotlink"[^>]*>([^<]+)/);
  const path = m?.[1]?.trim().replace(/^\/streamtape\.com/, '');
  if (!path) return { parse: 1, url: embedUrl };
  const getUrl = `https://streamtape.com${path}`;
  try {
    const resp = await axios.get(getUrl, {
      headers: { 'User-Agent': UA, Referer: embedUrl },
      maxRedirects: 5,
      timeout: 15000,
      validateStatus: () => true,
    });
    const loc = resp.headers?.location;
    if (loc?.includes('.mp4')) {
      return { parse: 0, url: loc };
    }
    const body = typeof resp.data === 'string' ? resp.data : '';
    const mp4 = body.match(/https?:\/\/[^"'\s]+\.mp4[^"'\s]*/)?.[0];
    if (mp4) return { parse: 0, url: mp4 };
  } catch {}
  return { parse: 1, url: embedUrl };
}

// ---- embedorigin.cc (SO) ----
// 页面里的 <script id="so-play" type="application/json"> 只有 view/ad 令牌，
// 要先用这套令牌 POST 一次 /app/v1/play/<code>/beat 签到，再带 ad 参数重取页面才会给 hls/mp4。
function parseSoPlay(html) {
  const m = String(html || '').match(/<script[^>]*id=["']so-play["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    if (j && j.data) return j.data;
    return j || null;
  } catch {
    return null;
  }
}

async function resolveEmbedOrigin(embedUrl) {
  const ref = SITE + '/';
  const header = { 'User-Agent': UA, Referer: ref };
  const fail = { parse: 1, url: embedUrl, header };
  const code = (embedUrl.match(/\/e\/([A-Za-z0-9]+)/) || [])[1];
  if (!code) return fail;
  const origin = 'https://' + new URL(embedUrl).hostname;

  const html = String(await request(embedUrl, ref));
  let data = parseSoPlay(html);
  if (!data || data.error) return fail;

  let playUrl = data.hls || data.mp4 || '';

  if (!playUrl && data.view) {
    try {
      await axios.post(
        `${origin}/app/v1/play/${code}/beat`,
        {
          session: Math.random().toString(36).slice(2) + Date.now().toString(36),
          watched_sec: 0,
          adblock: false,
          ref,
          pos: 0,
          len: 0,
          view: data.view,
        },
        {
          headers: { 'User-Agent': UA, Referer: embedUrl, 'Content-Type': 'application/json' },
          timeout: 15000,
          validateStatus: () => true,
        }
      );
    } catch {}

    const qs = new URLSearchParams();
    qs.set('ref', ref);
    if (data.ad) qs.set('ad', data.ad);
    if (data.rn) qs.set('rn', data.rn);
    if (data.fb) qs.set('fb', data.fb);
    if (data.view) qs.set('view', data.view);

    const html2 = String(await request(`${embedUrl}?${qs.toString()}`, ref));
    const d2 = parseSoPlay(html2);
    if (d2 && !d2.error) {
      const url2 = d2.hls || d2.mp4 || '';
      if (url2) playUrl = url2;
    }
  }

  if (!playUrl) return fail;
  if (!playUrl.startsWith('http')) playUrl = new URL(playUrl, embedUrl).toString();
  return { parse: 0, url: playUrl, header };
}

// ---- lplaygo.com (LU) ----
async function resolveLplaygo(embedUrl) {
  const ref = SITE + '/';
  const header = { 'User-Agent': UA, Referer: ref };
  const fail = { parse: 1, url: embedUrl, header };

  const html = String(await request(embedUrl, ref));
  const scripts = unpackAllScripts(html);
  for (const unpacked of scripts) {
    let playUrl = extractStreamUrl(unpacked);
    if (!playUrl) continue;
    if (!playUrl.startsWith('http')) playUrl = new URL(playUrl, embedUrl).toString();
    playUrl = await pickBestM3u8(playUrl, embedUrl);
    return { parse: 0, url: playUrl, header };
  }
  return fail;
}

// ---- vsembed.com (VS) ----
async function resolveVsembed(embedUrl) {
  const ref = SITE + '/';
  const header = { 'User-Agent': UA, Referer: ref };
  const fail = { parse: 1, url: embedUrl, header };
  const slug = (embedUrl.match(/vsembed\.com\/([A-Za-z0-9]+)/) || [])[1];
  if (!slug) return fail;

  for (const q of ['ld=1', 'ld=1&h=1']) {
    try {
      const resp = await axios.get(`https://vsembed.com/api/stream?s=${encodeURIComponent(slug)}&${q}`, {
        headers: { 'User-Agent': UA, Referer: embedUrl, Accept: 'application/json' },
        timeout: 15000,
        validateStatus: () => true,
      });
      const d = resp.data?.data || {};
      const playUrl = d.hls || d.direct || '';
      if (playUrl) {
        return { parse: 0, url: playUrl, header };
      }
    } catch {}
  }
  return fail;
}

async function init(_inReq, _outResp) {
  return {};
}

async function home(_inReq, _outResp) {
  const classes = [
    { type_id: '/censored/', type_name: '有码' },
    { type_id: '/uncensored/', type_name: '无码' },
    { type_id: '/amateur/', type_name: '素人' },
    { type_id: '/popularity/', type_name: '人气' },
  ];
  return { class: classes, filters: {} };
}

async function category(inReq, _outResp) {
  const tid = inReq.body.id || '/censored/';
  const page = parseInt(inReq.body.page, 10) || 1;
  const url = buildPageUrl(tid, page);
  const html = await request(url);
  const $ = load(html);
  return {
    page,
    pagecount: page + 1,
    limit: 40,
    list: parseCards($),
  };
}

async function detail(inReq, _outResp) {
  const href = fixSiteUrl(inReq.body.id);
  const html = String(await request(href, href));
  const $ = load(html);

  const name = $('h1').first().text().trim().replace(/ライブ配信中\s*$/, '').trim();
  const pic = $('#iframe img').attr('src') || $('.nx_mfbox img').attr('src') || '';

  const unpacked = unpackDetailScript(html);
  const embeds = extractEmbeds(unpacked);
  const fromArr = [];
  const urlArr = [];
  embeds.forEach((url) => {
    fromArr.push(lineName(url));
    urlArr.push(`播放$${url}`);
  });

  return {
    list: [{
      vod_id: href,
      vod_name: name,
      vod_pic: pic,
      vod_content: '',
      vod_play_from: fromArr.join('$$$'),
      vod_play_url: urlArr.join('$$$'),
    }],
  };
}

async function play(inReq, _outResp) {
  const url = inReq.body.id;
  if (!url) {
    return { parse: 0, url: '', header: { 'User-Agent': UA, Referer: SITE + '/' } };
  }

  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {}

  if (host.includes('streamtape.com')) {
    const st = await resolveStreamtape(url);
    return {
      ...st,
      header: { 'User-Agent': UA, Referer: url },
    };
  }

  if (host.includes('embedorigin.cc')) return resolveEmbedOrigin(url);
  if (host.includes('lplaygo.com')) return resolveLplaygo(url);
  if (host.includes('vsembed.com')) return resolveVsembed(url);

  // 其它站点：通用页面解包兜底
  const ref = SITE + '/';
  const header = { 'User-Agent': UA, Referer: ref };
  try {
    const html = String(await request(url, ref));
    for (const unpacked of unpackAllScripts(html)) {
      let playUrl = extractStreamUrl(unpacked);
      if (!playUrl) continue;
      if (!playUrl.startsWith('http')) playUrl = new URL(playUrl, url).toString();
      playUrl = await pickBestM3u8(playUrl, url);
      return { parse: 0, url: playUrl, header };
    }
  } catch {}

  return { parse: 1, url, header: { 'User-Agent': UA, Referer: url } };
}

async function search(inReq, _outResp) {
  const wd = encodeURIComponent((inReq.body.wd || '').trim());
  if (!wd) return { list: [] };
  const html = await request(`${SITE}/search/${wd}/`);
  const $ = load(html);
  return { list: parseCards($) };
}

export default {
  meta: {
    key: 'javdirect',
    name: '🌸JAV.direct',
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
