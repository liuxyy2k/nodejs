import axios from 'axios';
import { load } from 'cheerio';

// import { HttpsProxyAgent } from 'https-proxy-agent';
// const agent = new HttpsProxyAgent('http://127.0.0.1:7897');

const site = 'https://hohoj.tv';
const detailUrl = site + '/video?id=';
const searchUrl = site + '/search?text=';

const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';

const HEADERS = {
    'User-Agent': UA,
    'Referer': site + '/',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
};

function fixUrl(u) {
    if (!u) return '';
    u = u.trim();
    if (u.startsWith('//')) return 'https:' + u;
    if (u.startsWith('/')) return site + u;
    return u;
}

function cleanText(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
}

async function request(url) {
    const resp = await axios.get(url, {
        headers: HEADERS,
        timeout: 20000,
        // httpsAgent: agent
    });
    return resp.data;
}

/* ================== 列表解析（新版结构） ==================
   <div class="video-item">
     <a href="/video?id=65301">
       <div class="hh-thumb">
         <img src="https://cdn-1.ggjav.com/media/video/small_326765.jpg">
         <div class="video-item-badge">無碼</div>   // 可选，中文字幕时为 .video-item-badge--sub
       </div>
       <div class="video-item-title">标题</div>
     </a>
   </div>
*/
async function parseVods($) {
    const items = [];
    $('div.video-item').each((_, el) => {
        const a = $(el).find('a').attr('href') || '';
        const id = new URL(a, site).searchParams.get('id') || (a.split('=')[1] || '').split('&')[0];
        const pic = fixUrl($(el).find('img').attr('src') || $(el).find('img').attr('data-src'));
        const name = cleanText($(el).find('.video-item-title').text());
        const remark = cleanText($(el).find('.video-item-badge').first().text());
        if (!id || !name) return;
        if (pic && pic.endsWith('.gif')) return;
        items.push({
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_remarks: remark,
            style: { ratio: 1.77, type: 'rect' }
        });
    });
    return items;
}

/* ================== 首页 ================== */
async function home() {
    let classes = [];

    const typeIdList = ["censored&order=latest", "uncensored", "chinese", "europe", "all_models"];
    const typeNameList = [" 最新日本A片", "无码", "中文字幕", "欧美", "女优"];

    for (let i = 0; i < typeNameList.length; i++) {
        classes.push({
            type_id: typeIdList[i],
            type_name: typeNameList[i]
        });
    }

    const html = await request(site + '/');
    const $ = load(html);
    let list = await parseVods($);

    return { class: classes, list: list };
}

/* ================== 分类 ================== */
async function category(inReq) {
    const tid = inReq.body.id;
    const pg = parseInt(inReq.body.page || 1) || 1;
    let list = [];

    if (tid === 'all_models') {
        // 女优列表：/all_models?p=2
        let target = site + '/all_models';
        if (pg > 1) target += '?p=' + pg;
        const html = await request(target);
        const $ = load(html);
        $('.model-list .model, .model-list a.hh-person').each((_, el) => {
            const $el = $(el);
            const a = $el.is('a') ? $el : $el.find('a').first();
            const href = a.attr('href') || '';
            const pic = fixUrl($el.find('img').attr('src'));
            const name = cleanText($el.find('.model-name').text());
            if (!href || !name) return;
            list.push({
                vod_id: 'folder_' + href,
                vod_name: name,
                vod_pic: pic,
                vod_tag: 'folder',
                style: { ratio: 1.77, type: 'rect' },
            });
        });
    } else if (typeof tid === 'string' && tid.startsWith('folder_')) {
        // 女优作品列表：/model?id=404&name=素人&p=2
        let url = tid.replace('folder_', '');
        if (!/^https?:\/\//.test(url)) url = site + url;
        url += (url.includes('?') ? '&' : '?') + 'p=' + pg;
        const html = await request(url);
        const $ = load(html);
        list = await parseVods($);
    } else {
        // 分类：/search?type=uncensored&p=2 ；type=censored&order=latest 这种拼在 tid 里
        let target = site + '/search?type=' + tid;
        if (pg > 1) target += '&p=' + pg;
        const html = await request(target);
        const $ = load(html);
        list = await parseVods($);
    }

    return {
        page: pg,
        list: list
    };
}

/* ================== 详情 ================== */
async function detail(inReq) {
    const ids = Array.isArray(inReq.body.id) ? inReq.body.id : [inReq.body.id];

    let videos = [];

    for (const id of ids) {
        const html = await request(detailUrl + id);
        const $ = load(html);

        // 标题：h1.hh-watch__title（干净的片名）；没有就退回 og:title 去掉站名后缀
        let name = cleanText($('h1.hh-watch__title').text());
        if (!name) {
            name = cleanText($('meta[property="og:title"]').attr('content') || '');
            name = name.replace(/\s*HoHoJ\s*打J好幫手.*$/, '');
        }
        const pic = fixUrl($('meta[property="og:image"]').attr('content'));
        let desc = cleanText($('meta[property="og:description"]').attr('content'));
        desc = desc.replace(/\s*HoHoJ\.tv（好好J）.*$/, '');

        // 日期：.hh-stats 里带日历图标的 span，形如 2026-12-18
        let date = '';
        $('.hh-stats span').each((_, el) => {
            if ($(el).find('i.fa-calendar, i.fa-calendar-days, i.fa-calendar-alt, i.fa-calendar-regular').length || /^\d{4}-\d{1,2}-\d{1,2}$/.test(cleanText($(el).text()))) {
                date = cleanText($(el).text());
            }
        });
        const year = (date.match(/\d{4}/) || [''])[0];

        // 播放地址：/embed?id=xxx 里的 <video id="my-video" src="...m3u8">
        const embedUrl = site + '/embed?id=' + id;
        const embedHtml = await request(embedUrl);
        const $$ = load(embedHtml);
        let playUrl = $$('video#my-video').attr('src') || $$('video source').first().attr('src') || '';
        if (!playUrl) {
            const m = embedHtml.match(/["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/);
            if (m) playUrl = m[1];
        }

        videos.push({
            vod_id: id,
            vod_name: name,
            vod_pic: pic,
            vod_year: year || date,
            vod_play_from: 'Hohoj',
            vod_play_url: '播放$' + playUrl,
            vod_content: desc,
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

    // 新版：/search?text=关键词
    const html = await request(searchUrl + wd);
    const $ = load(html);

    let list = await parseVods($);

    return {
        list: list
    };
}

export default {
    meta: {
        key: 'hhj',
        name: '🌸Hohoj',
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
