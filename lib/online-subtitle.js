/**
 * TVBox Win — 在线字幕源：subtitlecat 搜索 → 集匹配 → 英文 srt → 逐句机翻中文
 *
 * 定位：网盘分享无字幕（share_sub_miss）且内嵌提取慢/不可用时的终极兜底——
 * 在线源不受网盘链路限制。已被产品内探测验证的链路：
 *   - subtitlecat 搜索/详情/直接 srt 下载（英文轨必有直链）
 *   - 中文条目需先有人机器翻译过（热门才有）→ 没有则取英文轨自己翻
 *   - 翻译走 translate.googleapis.com gtx 端点（需本机代理出网，与嗅探同出口）
 *
 * 输出契约与 /api/subtitle/embed 相同：调用方传 onBlocks({ms,text}[]) /
 * onDone({name, cues}) 渐进接收。编码/过滤失败一律抛错由端点转 error 行。
 */
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const SITE = process.env.SUBTITLECAT_BASE || 'https://www.subtitlecat.com';   // env 覆盖：测试/镜像
const GTX = process.env.GTX_BASE || 'https://translate.googleapis.com/translate_a/single';   // env 覆盖：测试
const SEARCH_TIMEOUT = 12000;
const GTX_TIMEOUT = 10000;
const GTX_CONC = 8;
const BATCH_SIZE = 24;          // 每批回调条数（渐进挂载节奏）
const CACHE_TTL = 24 * 3600e3;  // 翻译结果缓存 24h

const cache = new Map();        // key -> { cues: [{ms,text}], name, at }

function clearCaches() { cache.clear(); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** 粗调 GET：代理/编码由 proxy-preload 全局处理；返回 {status, buf, headers} */
function get(url, { headers = {}, timeout = SEARCH_TIMEOUT, gzip = true } = {}) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const reqHeaders = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...headers,
  };
  if (gzip) reqHeaders['Accept-Encoding'] = 'gzip, deflate';
  return new Promise((resolve, reject) => {
    const req = lib.get(u.href, { headers: reqHeaders, timeout }, (res) => {
      const chunks = [];
      let size = 0, over = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > 16 * 1024 * 1024) { over = true; res.destroy(); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        if (over) return reject(new Error('响应超限'));
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
        } catch (e) { /* 保底按原样解析 */ }
        resolve({ status: res.statusCode, buf, headers: res.headers });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

async function getText(url, opts = {}) {
  const r = await get(url, opts);
  if (r.status >= 300) throw new Error(`HTTP ${r.status}`);
  return r.buf.toString('utf8');
}

/** gtx 单句翻译 EN→zh-CN；失败抛错由上层保底用原文 */
async function gtxTranslate(text, sl = 'en', tl = 'zh-CN') {
  const u = `${GTX}?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await get(u, { timeout: GTX_TIMEOUT });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const body = r.buf.toString('utf8');
  const j = JSON.parse(body);
  const segs = j && j[0];
  if (!Array.isArray(segs)) throw new Error('翻译响应异常');
  let out = '';
  for (const seg of segs) if (seg && typeof seg[0] === 'string') out += seg[0];
  return out.trim() || text;
}

/** 从选集名解析 ASCII 主标题与 SxxExx 标记（release 标签剔除） */
// 发布规格噪音词：文件名里常见的码率/编码/来源标签，搜标题前剔除
const RELEASE_NOISE_RE = /^(2160p|1080[pi]|720p|4k|web-?dl|web|dl|webrip|bluray|blu-?ray|remux|h|hevc|avc|x26[45]|aac(?:2?\.0)?|ddp?\.?\d*\.?1?|dd\+?(?:5|7)\.1|atmos|truehd|hdr\d*p?\+?|dv|dolby|vision|digital|itunes|it|dsnp|amzn|nf|max|hts?rv|hmax|fri(day)?|viu|duskligh\w*|ma|mkv|mp4|ts|mov|complete|season|episode|[sS]\d{1,2})$/i;

function parseTitleAndEpisode(epName, vodName) {
  const raw = String(epName || '').replace(/\【[^】]*】/g, ' ');
  const m = raw.match(/S(\d{1,2})E(\d{1,3})/i);
  const marker = m ? `S${Number(m[1])}E${Number(m[2])}`.replace(/E(\d)$/, 'E0$1') : '';
  const markerLoose = m ? { s: Number(m[1]), e: Number(m[2]) } : null;
  let ascii = '';
  if (m) {
    const head = raw.slice(0, m.index);
    ascii = head.replace(/[.\-_]+/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (!ascii) {
    const nm = raw.match(/[A-Za-z][A-Za-z0-9.' \-]{3,60}/);
    ascii = nm ? nm[0].replace(/\s+/g, ' ').trim() : '';
  }
  if (ascii) {
    // 剔除规格噪音（"2026.2160p.iT.WEB-DL..."这类无片名文件只剩标签→置空）
    const words = ascii.split(' ').filter((w) => w && !RELEASE_NOISE_RE.test(w) && !/^\d+$/.test(w));
    ascii = words.join(' ');
  }
  const yearM = raw.match(/\b(19\d{2}|20\d{2})\b/);
  return { ascii, marker, markerLoose, cjk: String(vodName || '').trim(), year: yearM ? yearM[1] : '' };
}

/** subtitlecat 搜索：返回 [{url, slug}] */
async function searchSubtitleCat(query) {
  const html = await getText(`${SITE}/index.php?search=${encodeURIComponent(query)}`);
  const out = [];
  const re = /<a href="(subs\/[^"]+\.html)"[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 30) out.push({ url: `${SITE}/${m[1]}`, slug: m[1] });
  return out;
}

/** 从搜索 slug / 详情链接中解析 SxxExx（容忍 1x01 简写） */
function slugEpisode(slug) {
  let m = slug.match(/S(\d{1,2})E(\d{1,3})/i);
  if (m) return { s: Number(m[1]), e: Number(m[2]) };
  m = slug.match(/1x(\d{1,3})/i);
  if (m) return { s: 1, e: Number(m[1]) };
  return null;
}

/** 解析 srt 文本 → [{ms, text}] */
function parseSrt(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
  const cues = [];
  for (const block of clean.split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim());
    const ti = lines.findIndex((l) => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(l));
    if (ti < 0) continue;
    const mm = lines[ti].match(/(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/);
    const start = (+mm[1]) * 3600000 + (+mm[2]) * 60000 + (+mm[3]) * 1000 + (+mm[4]);
    const end = (+mm[5]) * 3600000 + (+mm[6]) * 60000 + (+mm[7]) * 1000 + (+mm[8]);
    const text2 = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (text2) cues.push({ ms: start, end, text: text2 });
  }
  return cues;
}

/** 主流程：搜索→选集匹配→取 srt→（必要时）机翻。渐进回调 onBlocks/onDone。 */
async function resolveOnlineSubtitle(opts = {}, onBlocks, onDone) {
  const { ascii, marker, markerLoose, cjk, year } = parseTitleAndEpisode(opts.ep, opts.title);
  const cacheKey = `${ascii || cjk}|${marker}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL) {
    // 缓存命中：分批回放（渲染层同一套渐进消费）
    for (let i = 0; i < hit.cues.length; i += BATCH_SIZE) {
      onBlocks(hit.cues.slice(i, i + BATCH_SIZE).map((c) => ({ ms: c.ms, text: c.text })));
    }
    return onDone({ name: hit.name, cues: hit.cues.length });
  }

  // ① 搜索查询级联：ASCII 标题 → 中文原名 → 中文机翻英文（subtitlecat 按
  // 原始语种标题索引，文件名无片名时"蜘蛛侠"这类中文名必须翻成 Spider-Man 才搜得到）
  const queries = [];
  for (const q of [ascii, cjk]) if (q && !queries.includes(q)) queries.push(q);
  if (cjk) {
    try {
      const en = (await gtxTranslate(cjk, 'zh-CN', 'en')).replace(/\s+/g, ' ').trim();
      if (en && en.length <= 60 && !queries.some((q) => q.toLowerCase() === en.toLowerCase())) queries.push(en);
    } catch (e) { /* 翻译不可用（无代理）→ 跳过英文查询 */ }
  }
  // ② 逐查询搜索：文件名里带年份时优先命中含年份的条目
  let entries = [], triedQueries = [];
  for (const q of queries) {
    triedQueries.push(q);
    let list;
    try { list = await searchSubtitleCat(q); } catch (e) { continue; }
    if (list.length && year) {
      const yList = list.filter((it) => it.slug.includes(year));
      if (yList.length) list = yList;
    }
    if (list.length) { entries = list; break; }
  }
  if (!entries.length) {
    const qLog = triedQueries.join(' / ').slice(0, 120) || '(无可用标题)';
    throw new Error(`在线字幕源未搜到该标题（查询：${qLog}）`);
  }

  // ② 选集匹配：slug 含 SxxExx 优先精确集；无标记时取第一个
  let pick = null;
  if (markerLoose) {
    const slugMatch = (slug) => {
      const e = slugEpisode(slug);
      return e && e.s === markerLoose.s && e.e === markerLoose.e;
    };
    // 文字轨（.en / [eng] / [chi] 等 track 形态）优先——其 srt 直接可下
    pick = entries.find((it) => slugMatch(it.slug) && /\.en\.|\[eng\]|\[chi\]/i.test(it.slug))
        || entries.find((it) => slugMatch(it.slug));
  }
  if (!pick) pick = entries[0];

  // ③ 详情页：先找现成中文直链，否则取英文 srt
  const detail = await getText(pick.url);
  const srtLinks = [...detail.matchAll(/href="(\/subs\/[^"]+\.srt)"/gi)].map((m) => `${SITE}${m[1].replace(/&amp;/g, '&')}`);
  const zhLink = srtLinks.find((u) => /-(zh-CN|zh-Hans|zh-Hant|zhTW|zh-TW|zht|zhs)\.srt$/i.test(u));
  let srtText = null, name = '';
  if (zhLink) {
    srtText = await getText(zhLink, { timeout: 20000 });
    name = `在线 · ${decodeURIComponent(zhLink.split('/').pop())}`;
  } else {
    const enLink = srtLinks.find((u) => /-(en|eng)\.srt$/i.test(u)) || srtLinks[0];
    if (!enLink) throw new Error('字幕详情页没有可下载的 srt');
    srtText = await getText(enLink, { timeout: 20000 });
    name = '在线 · 中文（机翻）';
  }
  let cues = parseSrt(srtText);
  if (!cues.length) throw new Error('srt 解析为空');

  // ④ 已是中文（zh 直链）：整段直接回放
  if (zhLink) {
    const blocks = cues.map((c) => ({ ms: c.ms, text: c.text }));
    cache.set(cacheKey, { cues: blocks, name, at: Date.now() });
    for (let i = 0; i < blocks.length; i += BATCH_SIZE) onBlocks(blocks.slice(i, i + BATCH_SIZE));
    return onDone({ name, cues: blocks.length });
  }

  // ⑤ 逐句机翻 EN→zh-CN（并发 8，单句失败重试一次，再失败保留原文）
  const translated = new Array(cues.length);
  let sent = 0, lastPushAt = 0;
  // 推送连续完成前缀（成批）：sent 与完成游标分离，绝不下发重复/丢失块
  const flushTranslated = (force = false) => {
    const ready = [];
    let i = sent;
    while (i < translated.length && translated[i] != null) { ready.push(translated[i]); i++; }
    if (!ready.length) return;
    if (!force && ready.length < BATCH_SIZE && Date.now() - lastPushAt < 1200) return;
    const base = sent;
    onBlocks(ready.map((t, k) => ({ ms: cues[base + k].ms, text: t })));
    sent = i;
    lastPushAt = Date.now();
  };
  async function translateCue(i) {
    const text = cues[i].text;
    for (let att = 0; att < 2; att++) {
      try {
        translated[i] = await gtxTranslate(text);
        return;
      } catch (e) {
        if (att === 1) translated[i] = text;   // 翻译失败保留原文，字幕不断档
        else await sleep(600);
      }
    }
  }
  // worker 领任务（take）与推送游标（sent）分离：并发翻满即推连续前缀
  let take = 0;
  async function worker() {
    for (;;) {
      const i = take++;
      if (i >= cues.length) return;
      await translateCue(i);
      flushTranslated();
    }
  }
  await Promise.all(Array.from({ length: Math.min(GTX_CONC, cues.length) }, () => worker()));
  flushTranslated(true);

  // 收尾：全量缓存 + done（带 end 时间供渲染层记忆字幕构建）
  const blocks = cues.map((c, i) => ({ ms: c.ms, text: translated[i] != null ? translated[i] : c.text }));
  cache.set(cacheKey, { cues: blocks, name, at: Date.now() });
  while (cache.size > 8) cache.delete(cache.keys().next().value);
  return onDone({ name, cues: blocks.length });
}

module.exports = { init: () => {}, resolveOnlineSubtitle, clearCaches };
