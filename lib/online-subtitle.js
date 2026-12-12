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
 * 最后返回 {name, cues}。编码/过滤失败一律抛错由端点转 error 行。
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
const { setTimeout: sleep } = require('node:timers/promises');
function remember(key, cues, name) {
  cache.set(key, { cues, name, at: Date.now() });
  while (cache.size > 8) cache.delete(cache.keys().next().value);
}

/** 粗调 GET：代理/编码由 proxy-preload 全局处理；返回 {status, buf, headers} */
function get(url, { headers = {}, timeout = SEARCH_TIMEOUT, gzip = true, signal } = {}) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const reqHeaders = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...headers,
  };
  if (gzip) reqHeaders['Accept-Encoding'] = 'gzip, deflate';
  return new Promise((resolve, reject) => {
    const req = lib.get(u.href, { headers: reqHeaders, timeout, signal }, (res) => {
      const chunks = [];
      let size = 0, over = false;
      res.on('data', (c) => {
        size += c.length;
        if (size > 16 * 1024 * 1024) { over = true; res.destroy(new Error('响应超限')); return; }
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
async function gtxTranslate(text, sl = 'en', tl = 'zh-CN', signal) {
  const u = `${GTX}?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await get(u, { timeout: GTX_TIMEOUT, signal });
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

function episodeOf(value) {
  const s = String(value || '');
  let m = s.match(/S(\d{1,2})[\s._-]*E(\d{1,3})(?!\d)/i) ||
    s.match(/(?:^|[^\d])(\d{1,2})x(\d{1,3})(?!\d)/i) ||
    s.match(/第\s*(\d{1,2})\s*季\s*第?\s*(\d{1,3})\s*[集话]/);
  if (m) return { s: +m[1], e: +m[2], index: m.index };
  m = s.match(/第\s*(\d{1,3})\s*[集话]/) || s.match(/(?:^|[^a-z])EP?[\s._-]*(\d{1,3})(?!\d)/i) ||
    s.match(/^\s*(\d{1,3})\s*$/);
  return m ? { s: null, e: +m[1], index: m.index } : null;
}

function parseTitleAndEpisode(epName, vodName) {
  const raw = String(epName || '').replace(/【[^】]*】|\[[^\]]*\]/g, tag => {
    const label = tag.slice(1, -1).trim();
    return episodeOf(label) || /^(?:19|20)\d{2}$/.test(label) ? ' ' + label + ' ' : ' ';
  }).trim();
  const episode = episodeOf(raw);
  const title = String(vodName || '').trim();
  const year = raw.match(/\b(19\d{2}|20\d{2})\b/)?.[1] || title.match(/\b(19\d{2}|20\d{2})\b/)?.[1] || '';
  const stem = raw.slice(0, episode?.index ?? raw.length).split(/\b(?:19\d{2}|20\d{2}|2160p|1080[pi]|720p)\b/i)[0];
  const ascii = (stem.match(/[A-Za-z][A-Za-z0-9.' _-]{1,80}/)?.[0] || '')
    .replace(/[._-]+/g, ' ').split(/\s+/).filter(word => word && !RELEASE_NOISE_RE.test(word)).join(' ');
  const cjk = /^https?:\/\//i.test(title) ? '' : title;
  return { ascii, cjk, episode, year };
}

// 有集号时只接受匹配项。缺季号且同一集有多季结果时，宁可留给手动选轨。
function selectCandidate(entries, episode, year) {
  let list = entries;
  if (episode) {
    const candidates = entries.map(item => ({ item, ep: episodeOf(item.slug) }))
      .filter(({ ep }) => ep && ep.e === episode.e && (episode.s == null || episode.s === ep.s));
    if (episode.s == null && new Set(candidates.map(c => c.ep.s).filter(s => s != null)).size > 1) return null;
    list = candidates.map(c => c.item);
  } else {
    list = entries.filter(item => !episodeOf(item.slug));
  }
  if (year) {
    const dated = list.filter(item => item.slug.includes(year));
    list = dated.length ? dated : list.filter(item => !/\b(?:19|20)\d{2}\b/.test(item.slug));
  }
  return list.find(it => /\.en\.|\[eng\]|\[chi\]/i.test(it.slug)) || list[0] || null;
}

/** subtitlecat 搜索：返回 [{url, slug}] */
async function searchSubtitleCat(query, signal) {
  const html = await getText(`${SITE}/index.php?search=${encodeURIComponent(query)}`, { signal });
  const out = [];
  const re = /<a href="(subs\/[^"]+\.html)"[^>]*>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 30) out.push({ url: `${SITE}/${m[1]}`, slug: m[1] });
  return out;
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
    const start = (+mm[1]) * 3600000 + (+mm[2]) * 60000 + (+mm[3]) * 1000 + Number(mm[4].padEnd(3, '0'));
    const end = (+mm[5]) * 3600000 + (+mm[6]) * 60000 + (+mm[7]) * 1000 + Number(mm[8].padEnd(3, '0'));
    const text2 = lines.slice(ti + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (text2) cues.push({ ms: start, end, text: text2 });
  }
  return cues;
}

/** 主流程：搜索→选集匹配→取 srt→（必要时）机翻。渐进回调 onBlocks。 */
async function resolveOnlineSubtitle(opts = {}, onBlocks) {
  const { signal } = opts;
  signal?.throwIfAborted();
  const { ascii, cjk, episode, year } = parseTitleAndEpisode(opts.ep, opts.title);
  const cacheKey = JSON.stringify([ascii, cjk, year, episode?.s, episode?.e, episode ? '' : opts.ep]);
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL) {
    for (let i = 0; i < hit.cues.length; i += BATCH_SIZE) onBlocks(hit.cues.slice(i, i + BATCH_SIZE));
    return { name: hit.name, cues: hit.cues.length };
  }

  // 原始标题可用时直接搜索，只有未命中才为中文名额外请求翻译。
  const queries = new Set([ascii, cjk].filter(Boolean));
  let pick = null, anyResults = false, responded = false;
  async function search(q) {
    signal?.throwIfAborted();
    try {
      const entries = await searchSubtitleCat(q, signal);
      responded = true;
      anyResults ||= entries.length > 0;
      return selectCandidate(entries, episode, year);
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }
  for (const q of queries) {
    pick = await search(q);
    if (pick) break;
  }
  if (!pick && /[\u3400-\u9fff]/.test(cjk)) {
    try {
      const en = (await gtxTranslate(cjk, 'zh-CN', 'en', signal)).replace(/\s+/g, ' ').trim();
      if (en && en.length <= 80 && !queries.has(en)) pick = await search(en);
    } catch { signal?.throwIfAborted(); }
  }
  if (!pick) {
    if (!queries.size) throw new Error('缺少有效字幕标题');
    if (!responded) throw new Error('字幕服务暂时不可用');
    throw new Error(anyResults ? '在线字幕源没有匹配的年份或剧集' : '在线字幕源未搜到该标题');
  }

  // ③ 详情页：先找现成中文直链，否则取英文 srt
  const detail = await getText(pick.url, { signal });
  const srtLinks = [...detail.matchAll(/href="(\/subs\/[^"]+\.srt)"/gi)].map((m) => `${SITE}${m[1].replace(/&amp;/g, '&')}`);
  const zhLink = srtLinks.find((u) => /-(zh-CN|zh-Hans|zh-Hant|zhTW|zh-TW|zht|zhs)\.srt$/i.test(u));
  let srtText = null, name = '';
  if (zhLink) {
    srtText = await getText(zhLink, { timeout: 20000, signal });
    name = `在线 · ${decodeURIComponent(zhLink.split('/').pop())}`;
  } else {
    const enLink = srtLinks.find((u) => /-(en|eng)\.srt$/i.test(u)) || srtLinks[0];
    if (!enLink) throw new Error('字幕详情页没有可下载的 srt');
    srtText = await getText(enLink, { timeout: 20000, signal });
    name = '在线 · 中文（机翻）';
  }
  signal?.throwIfAborted();
  const cues = parseSrt(srtText);
  if (!cues.length) throw new Error('srt 解析为空');

  // ④ 已是中文（zh 直链）：整段直接回放
  if (zhLink) {
    const blocks = cues;
    remember(cacheKey, blocks, name);
    for (let i = 0; i < blocks.length; i += BATCH_SIZE) onBlocks(blocks.slice(i, i + BATCH_SIZE));
    return { name, cues: blocks.length };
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
    onBlocks(ready.map((t, k) => ({ ...cues[base + k], text: t })));
    sent = i;
    lastPushAt = Date.now();
  };
  async function translateCue(i) {
    const text = cues[i].text;
    for (let att = 0; att < 2; att++) {
      try {
        translated[i] = await gtxTranslate(text, 'en', 'zh-CN', signal);
        return;
      } catch (e) {
        signal?.throwIfAborted();
        if (att === 1) translated[i] = text;   // 翻译失败保留原文，字幕不断档
        else await sleep(600, undefined, { signal });
      }
    }
  }
  // worker 领任务（take）与推送游标（sent）分离：并发翻满即推连续前缀
  let take = 0;
  async function worker() {
    for (;;) {
      signal?.throwIfAborted();
      const i = take++;
      if (i >= cues.length) return;
      await translateCue(i);
      flushTranslated();
    }
  }
  await Promise.all(Array.from({ length: Math.min(GTX_CONC, cues.length) }, () => worker()));
  signal?.throwIfAborted();
  flushTranslated(true);

  // 收尾：全量缓存 + done（带 end 时间供渲染层记忆字幕构建）
  const blocks = cues.map((c, i) => ({ ...c, text: translated[i] ?? c.text }));
  remember(cacheKey, blocks, name);
  return { name, cues: blocks.length };
}

module.exports = { resolveOnlineSubtitle, clearCaches, parseTitleAndEpisode, selectCandidate };
