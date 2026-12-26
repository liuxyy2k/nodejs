import { load } from 'cheerio';
import crypto from 'crypto';
import req from '../../util/req.js';

// import { HttpsProxyAgent } from 'https-proxy-agent';
// const agent = new HttpsProxyAgent('http://127.0.0.1:7897');

const site = 'https://missav.run';
const detailUrl = site + '/videos/';
const searchUrl = site + '/search/';

const UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/604.1.14 (KHTML, like Gecko)';

const HEADERS = {
    'User-Agent': UA,
    'Referer': site + '/',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
};

let challengeCookie = '';

function fixUrl(u) {
    if (!u) return '';
    u = String(u).trim();
    if (u.startsWith('//')) return 'https:' + u;
    if (u.startsWith('/')) return site + u;
    return u;
}

function cleanText(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
}

/* ================== 过站点 PoW 挑战 ==================
   challengeSeed(hex) + 随机 nonce，SHA-512 前导零位数 >= complexity 即解，
   然后把 seed / solution / mac 写进 cookie 再重新请求。
*/
function solveChallenge(html) {
    const seedM = html.match(/challengeSeed\s*=\s*"([0-9a-fA-F]+)"/);
    const macM = html.match(/challengeMAC\s*=\s*"([0-9a-fA-F]+)"/);
    const cM = html.match(/complexity\s*=\s*(\d+)/);
    if (!seedM || !macM || !cM) return false;

    const seedHex = seedM[1];
    const mac = macM[1];
    const complexity = parseInt(cM[1], 10);
    const seed = Buffer.from(seedHex, 'hex');
    const buf = Buffer.alloc(seed.length * 2);
    seed.copy(buf, 0);

    for (;;) {
        const nonce = crypto.randomBytes(seed.length);
        nonce.copy(buf, seed.length);
        const digest = crypto.createHash('sha512').update(buf).digest();

        let bits = 0;
        for (const b of digest) {
            if (b === 0) {
                bits += 8;
            } else {
                bits += Math.clz32(b) - 24;
                break;
            }
        }

        if (bits >= complexity) {
            challengeCookie =
                `__challenge_seed=${seedHex}; __challenge_solution=${nonce.toString('hex')}; __challenge_mac=${mac}`;
            return true;
        }
    }
}

async function request(url) {
    let lastHtml = '';

    for (let attempt = 0; attempt < 4; attempt++) {
        const headers = { ...HEADERS };
        if (challengeCookie) headers['Cookie'] = challengeCookie;

        const resp = await req.get(url, {
            headers,
            timeout: 25000,
            maxRedirects: 5,
            validateStatus: () => true,
            responseType: 'text',
            // httpsAgent: agent
        });

        const html = typeof resp.data === 'string' ? resp.data : '';
        lastHtml = html;

        if (html.includes('challengeSeed')) {
            if (!solveChallenge(html)) break;
            continue;
        }

        if (resp.status >= 400) {
            return '';
        }
        return html;
    }

    return lastHtml && !lastHtml.includes('challengeSeed') ? lastHtml : '';
}

/* ================== 列表解析（新版结构） ==================
   <div class="video-card video-card-box"
        video-data='{"id":337661,"fh":"doa-127","title":"...","cover":"...","is_uncensored":0,"tags":[...]}'>
      <a href="/videos/doa-127">...</a>
   </div>
*/
function parseVods($) {
    const items = [];
    const seen = new Set();

    $('.video-card').each((_, el) => {
        const raw = $(el).attr('video-data');
        if (!raw) return;

        let j;
        try {
            j = JSON.parse(raw);
        } catch (e) {
            return;
        }

        const id = j.fh || (j.id ? String(j.id) : '');
        const name = cleanText(j.title);
        if (!id || !name) return;
        if (seen.has(id)) return;
        seen.add(id);

        let remark = '';
        if (j.is_uncensored) remark = '无码';

        items.push({
            vod_id: id,
            vod_name: name,
            vod_pic: fixUrl(j.cover),
            vod_remarks: remark,
            style: { ratio: 1.77, type: 'rect' }
        });
    });

    return items;
}

/* ================== 首页 ================== */
async function home() {
    const classList = [
        { type_id: 'new', type_name: '最近更新' },
        { type_id: 'releases', type_name: '新作' },
        { type_id: 'hot', type_name: '热门' },
        { type_id: 'weekly', type_name: '周榜' },
        { type_id: 'uncensored', type_name: '无码流出' },
        { type_id: 'chinese', type_name: '中文字幕' },
        { type_id: 'moods', type_name: '按心情' },
        { type_id: 'most_comment', type_name: '评论最多' },
        { type_id: 'cate/1', type_name: '衣着' },
        { type_id: 'cate/2', type_name: '身材' },
        { type_id: 'cate/3', type_name: '交合' },
        { type_id: 'cate/4', type_name: '玩法' },
        { type_id: 'cate/5', type_name: '剧情' },
        { type_id: 'cate/6', type_name: '角色' },
        { type_id: 'cate/7', type_name: '地点' },
        { type_id: 'cate/8', type_name: '杂项' },
        { type_id: 'actresses', type_name: '女优榜单' }
    ];

    const html = await request(site + '/');
    const $ = load(html);

    return { class: classList, list: parseVods($) };
}

/* ================== 分类 ================== */
async function category(inReq) {
    const tid = String(inReq.body.id || '');
    const pg = parseInt(inReq.body.page || 1) || 1;
    let list = [];

    if (tid === 'actresses') {
        // 女优榜单：/girlfriend-selection/page-N
        let target = site + '/girlfriend-selection';
        if (pg > 1) target += '/page-' + pg;

        const html = await request(target);
        const $ = load(html);

        $('a.outstanding-view-item').each((_, el) => {
            const $el = $(el);
            const href = $el.attr('href') || '';
            const m = href.match(/\/girlfriend-selection\/(\d+)/);
            const name = cleanText($el.find('.outstanding-view-item-info-name').text() || $el.attr('title') || '');
            if (!m || !name) return;

            list.push({
                vod_id: 'actress_' + m[1],
                vod_name: name,
                vod_pic: fixUrl($el.find('img').attr('src') || $el.find('img').attr('data-src')),
                vod_tag: 'folder',
                style: { ratio: 1.77, type: 'rect' }
            });
        });
    } else if (tid.startsWith('actress_')) {
        // 女优作品：/girlfriend-selection/{id}/page-N
        const id = tid.slice('actress_'.length);
        let target = site + '/girlfriend-selection/' + id;
        if (pg > 1) target += '/page-' + pg;

        const html = await request(target);
        const $ = load(html);
        list = parseVods($);
    } else if (tid.startsWith('tag:')) {
        // 标签：/tag/{name}/page-N
        const name = tid.slice(4);
        let target = site + '/tag/' + encodeURIComponent(name);
        if (pg > 1) target += '/page-' + pg;

        const html = await request(target);
        const $ = load(html);
        list = parseVods($);
    } else {
        // 分类：/new、/cate/1 ... 分页 /xxx/page-N
        let target = site + '/' + tid.replace(/^\/+/, '');
        if (pg > 1) target += '/page-' + pg;

        const html = await request(target);
        const $ = load(html);
        list = parseVods($);
    }

    return {
        page: pg,
        list: list
    };
}

/* ================== 详情 ================== */
async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];

    const videos = [];

    for (const id of ids) {
        const html = await request(detailUrl + encodeURIComponent(id));
        const $ = load(html);

        // 标题：og:title（末尾带 " | missav.run"）
        let name = cleanText($('meta[property="og:title"]').attr('content') || '');
        name = name.replace(/\s*\|\s*missav\.run\s*$/i, '').trim();
        if (!name) {
            name = cleanText($('.video-title').first().text());
        }

        const pic = fixUrl($('meta[property="og:image"]').attr('content') || '');

        // 发行日期 / 番号：详情区纯文本里取
        const bodyText = $('body').text();
        const dateM = bodyText.match(/发行日期[：:]\s*(\d{4}-\d{2}-\d{2})/);
        const date = dateM ? dateM[1] : '';
        const year = date ? date.slice(0, 4) : '';
        const codeM = bodyText.match(/番号[：:]\s*([A-Za-z0-9_\-]+)/);
        const code = codeM ? codeM[1] : '';

        // 演员
        const actors = [];
        $('a[href*="/girlfriend-selection/"]').each((_, el) => {
            const t = cleanText($(el).text()).replace(/[,，]\s*$/, '');
            if (t && !actors.includes(t)) actors.push(t);
        });

        // 标签
        const tags = [];
        $('a[href*="/tag/"]').each((_, el) => {
            const t = cleanText($(el).text()).replace(/^#/, '').replace(/[,，]\s*$/, '');
            if (t && !tags.includes(t)) tags.push(t);
        });

        // 播放地址：video-player 里的 source（m3u8），没有就退 og:video（mp4）
        let playUrl = '';
        $('video-player source').each((_, el) => {
            const src = $(el).attr('src');
            if (src && !playUrl) playUrl = src;
        });
        if (!playUrl) {
            const srcM = html.match(/<source[^>]+src="([^"]+\.(?:m3u8|mp4)[^"]*)"/);
            if (srcM) playUrl = srcM[1];
        }
        if (!playUrl) {
            playUrl = $('meta[property="og:video"]').attr('content') || '';
        }
        playUrl = fixUrl(playUrl);

        const contentParts = [];
        if (code) contentParts.push('番号：' + code);
        if (date) contentParts.push('发行日期：' + date);
        if (actors.length) contentParts.push('演员：' + actors.join('，'));
        if (tags.length) contentParts.push('标签：' + tags.map(t => '#' + t).join(' '));

        videos.push({
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: year,
            vod_actor: actors.join(','),
            vod_remarks: code || date,
            vod_play_from: 'MissAV',
            vod_play_url: '播放$' + playUrl,
            vod_content: contentParts.join('\n')
        });
    }

    return {
        list: videos
    };
}

/* ================== 播放 ================== */
async function play(inReq) {
    return {
        parse: 0,
        url: inReq.body.id,
        header: {
            'User-Agent': UA,
            'Referer': site + '/'
        }
    };
}

/* ================== 搜索 ================== */
async function search(inReq) {
    const wd = encodeURIComponent(inReq.body.wd || '');
    const pg = parseInt(inReq.body.page || 1) || 1;

    // /search/关键词/page-N
    let target = searchUrl + wd;
    if (pg > 1) target += '/page-' + pg;

    const html = await request(target);
    const $ = load(html);

    const list = parseVods($);

    return {
        list: list
    };
}

export default {
    meta: {
        key: 'msv',
        name: '🌸MissAV·R',
        type: 3
    },
    api: async (fastify) => {
        fastify.post('/home', home);
        fastify.post('/category', category);
        fastify.post('/detail', detail);
        fastify.post('/play', play);
        fastify.post('/search', search);
    }
};
