// 对应原代码中的 ae（定制 axios 实例）和 kt（持久化 Cookie）
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import { CookieJar } from 'tough-cookie';

// 原版路径由 oy() 决定，这里改为当前目录
const COOKIE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cookies.json');

let jar;
try {
  jar = CookieJar.fromJSON(JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf-8')));
} catch {
  jar = new CookieJar();
}

let saveTimer = null;
function saveCookies() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.promises.writeFile(COOKIE_FILE, JSON.stringify(jar.toJSON(), null, 2)).catch(() => {});
  }, 1000);
}

const keepAlive = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16, maxFreeSockets: 8 };

const CIPHERS = [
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

const client = axios.create({
  httpsAgent: new https.Agent({
    ...keepAlive,
    rejectUnauthorized: false, // 原版如此：不校验证书，有中间人风险，建议改为 true
    ALPNProtocols: ['http/1.1'],
    ciphers: CIPHERS,
    honorCipherOrder: true,
    ecdhCurve: 'X25519:P-256:P-384',
  }),
  httpAgent: new http.Agent(keepAlive),
  headers: {
    Accept: 'application/json,text/plain,*/*',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'max-age=0',
    DNT: '1',
  },
  timeout: 10000,
});

client.interceptors.request.use(async (config) => {
  if (config.url) {
    const cookie = await jar.getCookieString(config.url);
    if (cookie && !config.headers.Cookie) config.headers.Cookie = cookie;
  }
  return config;
});

client.interceptors.response.use(async (res) => {
  const setCookie = res.headers['set-cookie'];
  if (setCookie?.length && res.config.url) {
    for (const c of setCookie) {
      await jar.setCookie(c, res.config.url).catch(() => {});
    }
    saveCookies();
  }
  return res;
});

// 连接被重置时，GET/HEAD 重试一次
client.interceptors.response.use(undefined, async (err) => {
  const config = err?.config;
  if (!config || config.__socketRetried) throw err;

  const method = String(config.method || 'get').toLowerCase();
  const retryable =
    (method === 'get' || method === 'head') &&
    ['ECONNRESET', 'EPIPE'].includes(err.code) &&
    config.responseType !== 'stream' &&
    !config.signal;
  if (!retryable) throw err;

  config.__socketRetried = true;
  await new Promise((r) => setTimeout(r, 80));
  return client.request(config);
});

export default client;