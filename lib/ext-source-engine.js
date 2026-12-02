'use strict';
/**
 * External TVBox source engine.
 *
 * Turns arbitrary TVBox config URLs (饭太硬-style "JPEG + base64" payloads, commented
 * JSON, plain JSON) into annotated configs, and executes their sites on Node without
 * the Android Dex runtime:
 *   - type 0/1  CMS (苹果CMS provide/vod, JSON & XML)        -> cmsEngine
 *   - csp_AppYsV2 / csp_AppYsV3 generic app APIs             -> appysEngine
 *   - js: inline / *.js drpy-style spiders                   -> drpyEngine (worker sandbox)
 *   - csp_* classes with a native built-in equivalent        -> backend alias proxy
 *   - type 4 sites + config.lives (m3u/txt/json)             -> livesEngine (incl. a
 *     virtual "📺 直播" site rendered through the normal video grid)
 *   - everything else (dex jar spiders)                      -> honest per-site error
 *
 * Zero runtime dependencies; runs inside gateway.js (port 8999), never touches the
 * minified backend bundle.
 */
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const dns = require('dns');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { parseHtml, nodeText } = require('./ext-dom');

const UA_DEFAULT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BACKEND_PORTS = []; // filled by init() from backendUrl
const HTTP_TIMEOUT = 15000;
const MAX_REDIRECTS = 6;
const MAX_BODY = 8 * 1024 * 1024;
const CONFIG_CACHE_MS = 10 * 60 * 1000;
const DRPY_MAX_ACTIVE = 6;
const DRPY_CALL_TIMEOUT = 35000;
const LIVES_MAX_GROUPS = 40;
const LIVES_MAX_CHANNELS = 4000;

let backendUrl = 'http://127.0.0.1:9988';
let backendOkCache = { at: 0, ok: false };
let gatewayUrl = '';

function init(opts) {
  if (opts && opts.backendUrl) {
    backendUrl = opts.backendUrl;
    try { BACKEND_PORTS.push(new URL(opts.backendUrl).port); } catch (e) {}
  }
  if (opts && opts.gatewayUrl) {
    gatewayUrl = String(opts.gatewayUrl).replace(/\/+$/, '');
  }
  if (opts && opts.corpusDir) {
    corpusDir = opts.corpusDir;
    corpusRegistryCache = null;
  }
}

/* ================================================================
 * Built-in drpy JS corpus (vendored in drpy-corpus/, zero-install)
 *
 * 1. External configs' jar sites (csp_*) get name-matched to a local JS
 *    equivalent when no better engine exists.
 * 2. The whole corpus is exposed as a virtual source `drpy-corpus://`
 *    (~280 sites) the frontend can add with one click.
 * ================================================================ */
const CORPUS_URL = 'drpy-corpus://';
let corpusDir = path.join(__dirname, '..', 'drpy-corpus');
let corpusRegistryCache = null; // { entries: [{file, title, name}], byNorm: Map }

function normalizeName(s) {
  return String(s || '').toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[\s┃|｜·・:：\-—_*#()（）【】]/g, '');
}

function buildCorpusRegistry() {
  const entries = [];
  for (const dir of ['js', 'js_dr2', 'js_dr2_old', 'catvod']) {
    const dirPath = path.join(corpusDir, dir);
    let names = [];
    try { names = fs.readdirSync(dirPath); } catch (e) { continue; }
    for (const f of names) {
      if (!f.endsWith('.js')) continue;
      const file = path.join(dirPath, f);
      let title = '';
      try {
        // 只读前 4KB：语料文件普遍 100KB+，全量读取 × 280 个文件是一口
        // 数十 MB 的同步 IO，而 title 就在文件头
        const fd = fs.openSync(file, 'r');
        const headBuf = Buffer.alloc(4096);
        const n = fs.readSync(fd, headBuf, 0, 4096, 0);
        fs.closeSync(fd);
        const head = headBuf.subarray(0, n).toString('utf8');
        const tm = head.match(/title\s*:\s*['"]([^'"]+)['"]/);
        if (tm) title = tm[1];
      } catch (e) { /* unreadable — skip below */ }
      const nameFrom = f.replace(/\.js$/, '').replace(/\[[^\]]*\]/g, '');
      entries.push({ file, dir, title, nameFrom });
    }
  }
  const byNorm = new Map();
  for (const e of entries) {
    for (const key of [normalizeName(e.title), normalizeName(e.nameFrom)]) {
      if (key && key.length >= 2 && !byNorm.has(key)) byNorm.set(key, e);
    }
  }
  return { entries, byNorm };
}

function getCorpusRegistry() {
  if (!corpusRegistryCache) corpusRegistryCache = buildCorpusRegistry();
  return corpusRegistryCache;
}

let corpusCryptoJsCache = null;
function getCorpusCryptoJs() {
  if (corpusCryptoJsCache === null) {
    try {
      corpusCryptoJsCache = fs.readFileSync(path.join(corpusDir, 'catLib', 'crypto-js.js'), 'utf8');
    } catch (e) {
      corpusCryptoJsCache = '';
    }
  }
  return corpusCryptoJsCache;
}

function matchCorpusSite(siteName) {
  const reg = getCorpusRegistry();
  const norm = normalizeName(siteName);
  if (!norm || norm.length < 2) return null;
  // exact / containment match against corpus titles (longest titles first)
  let best = null;
  for (const [key, entry] of reg.byNorm) {
    if (norm.includes(key) || key.includes(norm)) {
      if (!best || key.length > best.keyLen) best = { entry, keyLen: key.length };
    }
  }
  return best ? best.entry : null;
}

function buildCorpusSourceState() {
  const reg = getCorpusRegistry();
  const sites = reg.entries.map((e, i) => {
    const name = e.title || e.nameFrom;
    return {
      key: 'js_' + i + '_' + normalizeName(e.nameFrom),
      name: name,
      type: 3,
      api: 'drpy-corpus',
      searchable: 1,
      _drpy: { kind: 'corpus', file: e.file, baseUrl: '' }
    };
  });
  const config = { sites };
  const state = {
    url: CORPUS_URL,
    baseUrl: '',
    config,
    sites,
    byKey: new Map(),
    livesPromise: null,
    livesGroups: null,
    drpyWorkers: new Map(),
    appysCache: new Map(),
    createdAt: Date.now()
  };
  let playable = 0;
  for (const s of sites) {
    s._ext = true;
    s._engine = 'drpy';
    s._ok = true;
    s._extSrc = CORPUS_URL;
    playable++;
    state.byKey.set(s.key, s);
  }
  state.stats = { total: sites.length, playable, unsupported: 0, hasLives: false };
  state.warnings = [];
  return state;
}
/* ================================================================
 * PanSoo (九七盘搜, pansoo.cn) native adapter.
 *
 * The bundled backend spider for this site times out on detail (multi-round
 * guard handshake), so we talk to the upstream API directly: a sha256
 * proof-of-work ticket (site-guard bootstrap → sync) followed by
 * /api/search and /api/get_share. This restores the rich netdisk search
 * listings (quark/baidu/115/xunlei share links) without any sandbox.
 * ================================================================ */
const PANSOO_HOST = 'https://pansoo.cn';
const pansooState = { visitorId: '', cookie: '', ticketUntil: 0 };

function pansooHeaders(referer) {
  return {
    'User-Agent': UA_DEFAULT,
    'Accept': 'application/json',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Referer': referer || `${PANSOO_HOST}/search?type=online`,
    'Origin': PANSOO_HOST,
    'X-Pan-So-Visitor-Id': pansooState.visitorId,
    ...(pansooState.cookie ? { Cookie: pansooState.cookie } : {})
  };
}

function pansooAbsorbCookies(res) {
  const set = res.headers && res.headers['set-cookie'];
  if (!set) return;
  const jar = new Map();
  for (const kv of String(pansooState.cookie || '').split(';').map(x => x.trim()).filter(Boolean)) {
    const eq = kv.indexOf('=');
    if (eq > 0) jar.set(kv.slice(0, eq), kv.slice(eq + 1));
  }
  for (const line of set) {
    const kv = String(line).split(';')[0];
    const eq = kv.indexOf('=');
    if (eq > 0) jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
  }
  pansooState.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function pansooSolvePow(ch) {
  const { createHash } = require('crypto');
  const prefix = '0'.repeat(Math.max(1, Number(ch.difficulty) || 3));
  const cid = String(ch.challenge_id || '');
  const nonce = String(ch.nonce || '');
  const salt = String(ch.salt || '');
  const YIELD_EVERY = 50000;
  for (let i = 0; i <= 5000000; i++) {
    const h = createHash('sha256').update(`${cid}:${nonce}:${salt}:${i}`, 'utf8').digest('hex');
    if (h.startsWith(prefix)) return { counter: i, hash: h };
    // 网关跑在 Electron 主进程：同步循环数百万次会冻结整个应用
    // （IPC/托盘/正在播放的视频流代理全部停摆）——定期让出事件循环
    if (i % YIELD_EVERY === YIELD_EVERY - 1) await new Promise(r => setImmediate(r));
  }
  throw new Error('PanSoo 工作量证明求解超限');
}

async function pansooEnsureTicket() {
  if (Date.now() < pansooState.ticketUntil) return;
  if (!pansooState.visitorId) {
    pansooState.visitorId = require('crypto').randomUUID();
  }
  const REF = `${PANSOO_HOST}/search?type=online`;
  // 1. initial cookie
  if (!pansooState.cookie) {
    const home = await httpRequest(`${PANSOO_HOST}/`, { headers: pansooHeaders(PANSOO_HOST), timeout: 15000 });
    pansooAbsorbCookies(home);
  }
  // 2. challenge
  const boot = await httpRequest(`${PANSOO_HOST}/api/site-guard/bootstrap`, { headers: pansooHeaders(REF), timeout: 15000 });
  pansooAbsorbCookies(boot);
  if (boot.statusCode !== 200) throw new Error(`PanSoo guard bootstrap HTTP ${boot.statusCode}`);
  const ch = (tryJsonParse(boot.body.toString('utf8')) || {}).data || {};
  // 3. solve + submit
  const t0 = Date.now();
  const proof = await pansooSolvePow(ch);
  const elapsed = Math.max(1, Date.now() - t0);
  const sync = await httpRequest(`${PANSOO_HOST}/api/site-guard/sync`, {
    method: 'POST',
    headers: { ...pansooHeaders(REF), 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      challenge_id: String(ch.challenge_id || ''),
      nonce: String(ch.nonce || ''),
      salt: String(ch.salt || ''),
      counter: proof.counter,
      proof: proof.hash,
      elapsed_ms: elapsed
    }),
    timeout: 15000
  });
  pansooAbsorbCookies(sync);
  const sj = tryJsonParse(sync.body.toString('utf8')) || {};
  if (String(sj.status || '').toLowerCase() !== 'success') {
    pansooState.ticketUntil = 0;
    throw new Error('PanSoo guard 拒绝: ' + String(sj.message || sync.statusCode));
  }
  const ttl = Number(sj.data && sj.data.expires_in) || 60;
  pansooState.ticketUntil = Date.now() + Math.max(1, ttl - 10) * 1000;
}

const PANSOO_PAN_NAME = { 1: '百度网盘', 2: '夸克网盘', 4: '迅雷云盘', 5: '123网盘', 6: '115网盘' };

/** 推送蜘蛛 HTTP 端点（后端直连）。旧实现优先走网关自请求（主进程→自身
 *  8990→再转发后端）——实测在网关进程会偶发「后端 345ms 已应答、主进程侧
 *  55s 零字节」的响应丢失（GUI 主进程网络挂死类的又一实例），55s 超时后
 *  被误判为「分享失效」走回退路径，实际分享解析是成功的。直连后端消灭
 *  这一类故障；推流 URL 由后端按 Host 生成（9989 端口），流代理两端口号
 *  均可处理，无兼容问题 */
function pushEndpoint(action) {
  return `${backendUrl}/spider/push/${action}`;
}

async function pushResolveDetail(shareUrl) {
  const attempt = (timeoutMs) => httpRequest(pushEndpoint('detail'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: shareUrl }),
    timeout: timeoutMs,
    allowLoopback: true
  });
  let r;
  try {
    r = await attempt(55000);
  } catch (e) {
    // 网络类瞬时故障重试一次短超时（响应丢失类故障重试实测毫秒级成功）；
    // 超大分享的合法慢解析（>55s）重试同样超时走回退，与旧行为一致
    const flaky = /请求超时|socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE/i.test(String(e.message || e));
    if (!flaky) throw e;
    r = await attempt(20000);
  }
  if (r.statusCode >= 400) throw new Error(`推送解析 HTTP ${r.statusCode}`);
  const pj = tryJsonParse(r.body.toString('utf8'));
  const vod = pj && Array.isArray(pj.list) && pj.list[0];
  if (!vod || !vod.vod_play_url) throw new Error(String((pj && pj.msg) || '未解析到可播放文件'));
  return vod;
}

async function pansooEngineCall(site, action, payload) {
  const REF = `${PANSOO_HOST}/search?type=online`;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    return { class: [], list: [] };
  }
  if (action === 'search') {
    await pansooEnsureTicket();
    const pg = Number(payload.pg) || 1;
    const url = `${PANSOO_HOST}/api/search?keyword=${encodeURIComponent(payload.wd || '')}&pan_types=0&page=${pg}&limit=30&sort_by=updated_at&sort_order=desc`;
    const r = await httpRequest(url, { headers: pansooHeaders(REF), timeout: 20000 });
    pansooAbsorbCookies(r);
    if (r.statusCode === 403) { // ticket expired mid-flight — refresh once
      pansooState.ticketUntil = 0;
      await pansooEnsureTicket();
      const r2 = await httpRequest(url, { headers: pansooHeaders(REF), timeout: 20000 });
      pansooAbsorbCookies(r2);
      return pansooParseSearch(r2.body);
    }
    return pansooParseSearch(r.body);
  }
  if (action === 'detail') {
    const raw = String(payload.id || '');
    if (!raw.startsWith('ps:')) throw new Error('无效的九七资源 id');
    let info;
    try { info = JSON.parse(Buffer.from(raw.slice(3), 'base64').toString('utf8')); } catch (e) { throw new Error('九七资源 id 解析失败'); }
    const platform = ({ 1: 'baidu', 2: 'quark', 4: 'xunlei', 5: 'pan123', 6: 'pan115' })[Number(info.pan_type)] || 'quark';
    await pansooEnsureTicket();
    const r = await httpRequest(`${PANSOO_HOST}/api/get_share?platform=${platform}&resource_id=${encodeURIComponent(info.resource_id || '')}`, {
      method: 'POST',
      headers: { ...pansooHeaders(REF), 'Content-Type': 'application/json; charset=utf-8' },
      body: '',
      timeout: 20000
    });
    pansooAbsorbCookies(r);
    const j = tryJsonParse(r.body.toString('utf8')) || {};
    const shareUrl = String((j.data && j.data.share_url) || j.share_url || '');
    if (!shareUrl) throw new Error('九七未返回分享链接（资源可能已失效）');

    // 关键修复：把分享链接交给后端推送蜘蛛「转存+解析」，文件列表直接变成
    // 选集——此前这里把原始分享链接当播放地址透传，播放器去流式拉取分享页
    // HTML，必然报「浏览器无法解码该资源」
    try {
      const pushVod = await pushResolveDetail(shareUrl);
      return {
        list: [{
          vod_id: raw,
          vod_name: (payload._name || pushVod.vod_name || '网盘资源'),
          vod_pic: pushVod.vod_pic || '',
          vod_remarks: PANSOO_PAN_NAME[Number(info.pan_type)] || '网盘',
          vod_content: `分享链接（可复制到网盘APP打开）：${shareUrl}`,
          vod_play_from: pushVod.vod_play_from || '网盘',
          vod_play_url: pushVod.vod_play_url
        }]
      };
    } catch (e) {
      // push 解析失败（资源失效/无媒体/超时）：回退为分享链接选集，
      // 播放时仍透传原链——错误信息真实可见，不再误报解码问题
      return {
        list: [{
          vod_id: raw,
          vod_name: (payload._name || '网盘资源'),
          vod_pic: '',
          vod_remarks: PANSOO_PAN_NAME[Number(info.pan_type)] || '网盘',
          vod_content: `分享链接（可复制到网盘APP打开）：${shareUrl}（转存解析未成功：${String(e.message || e).slice(0, 120)}）`,
          vod_play_from: PANSOO_PAN_NAME[Number(info.pan_type)] || '网盘',
          vod_play_url: `打开分享链接$${shareUrl}`
        }]
      };
    }
  }
  if (action === 'play') {
    const u = String(payload.id || '');
    // 回退路径：detail 阶段 push 解析失败时，选集 id 就是分享链接本身。
    // 不再透传（播放器会去拉分享页 HTML 误报「浏览器无法解码」），直接给出
    // 真实原因与可行动指引
    if (/^https?:\/\//i.test(u)) {
      throw new Error('该分享链接无法转存解析（分享可能已失效、已被取消或不含视频文件）——可复制链接到网盘 APP 打开，或重新搜索其他资源');
    }
    // 正常路径：detail 已 push 解析，选集 id 是推送蜘蛛的文件 id——转发 push
    // play 拿「转存+多线程代理」流（与「打开分享链接」入口完全同路径）
    const r = await httpRequest(pushEndpoint('play'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: u, flag: String(payload.flag || '') }),
      timeout: 90000,
      allowLoopback: true
    });
    const obj = tryJsonParse(r.body.toString('utf8'));
    if (obj && obj.url && typeof obj.url === 'string') return obj;
    throw new Error(String((obj && (obj.msg || obj.error || obj.message)) || `推送解析失败 (HTTP ${r.statusCode})`));
  }
  throw new Error('未知操作: ' + action);
}

function pansooParseSearch(bodyBuf) {
  const j = tryJsonParse(bodyBuf.toString('utf8')) || {};
  const results = Array.isArray(j.results) ? j.results : (Array.isArray(j.data && j.data.results) ? j.data.results : []);
  const list = [];
  for (const m of results) {
    if (!m) continue;
    const panType = Number(m.pan_type) || 0;
    if (!PANSOO_PAN_NAME[panType]) continue;
    const id = 'ps:' + Buffer.from(JSON.stringify({ resource_id: m.resource_id, pan_type: panType })).toString('base64');
    const remark = `${PANSOO_PAN_NAME[panType]} ${String(m.file_size || m.updated_at || '').trim()}`.trim();
    const name = String(m.file_name || m.title || '').trim();
    if (!name) continue;
    list.push({ vod_id: id, vod_name: name, vod_pic: String(m.thumbnail || ''), vod_remarks: remark });
  }
  return { list };
}

/* ================================================================
 * Android Dex engine bridge
 *
 * jar spiders (csp_*) can only execute on Android. When the user runs this
 * project's Android APK (phone / emulator / WSA) on the LAN, its built-in
 * WebServer acts as a Dex engine service: we feed it the ALREADY-normalized
 * config (so image+base64 饭太硬-style sources work there too) via
 * /api/fetch_source pointing back at this gateway's /api/ext/config_raw,
 * then proxy spider calls to /api/spider/<origKey>/<action>.
 * ================================================================ */
/* Dex 桥已移除（2026-11-14）：不再支持安卓端桥接与 jar 站解析 */

/* ================================================================
 * HTTP client (redirects, gzip/deflate/br, timeout, size cap)
 * ================================================================ */
function httpRequest(targetUrl, opts = {}) {
  const isGet = (opts.method || 'GET').toUpperCase() === 'GET';

  const single = (pinnedLookup, timeoutOverride) => new Promise((resolve, reject) => {
    let redirects = 0;
    const timeoutMs = timeoutOverride || opts.timeout || HTTP_TIMEOUT;

    const attempt = (u) => {
      let parsed;
      try {
        parsed = new URL(u);
      } catch (e) {
        return reject(new Error('无效地址: ' + u));
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return reject(new Error('仅支持 http/https: ' + u));
      }
      // refuse fetches aimed at our own gateway/backend ports from config-driven
      // code (self-amplification loops); other loopback targets are legitimate in
      // this product (local subscriptions and local spiders are common)
      const isLoopback = /^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/i.test(parsed.hostname);
      const selfPort = parsed.port === '8999' || BACKEND_PORTS.includes(parsed.port);
      if (isLoopback && selfPort && !opts.allowLoopback) {
        return reject(new Error('不允许访问本网关服务自身'));
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      const headers = {
        'User-Agent': UA_DEFAULT,
        'Accept': '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'gzip, deflate',
        ...(opts.headers || {})
      };
      const reqOpts = {
        method: opts.method || 'GET',
        headers,
        rejectUnauthorized: false
      };
      if (pinnedLookup) reqOpts.lookup = pinnedLookup;
      if (parsed.hostname && !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname) && !parsed.hostname.includes(':')) {
        reqOpts.servername = parsed.hostname;
      }
      const req = lib.request(parsed, reqOpts, (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (++redirects > MAX_REDIRECTS) return reject(new Error('重定向次数过多'));
          let next;
          try {
            next = new URL(res.headers.location, u).href;
          } catch (e) {
            return reject(new Error('重定向地址无效'));
          }
          if ((opts.method || 'GET') !== 'GET' && (status === 301 || status === 302 || status === 303)) {
            opts = { ...opts, method: 'GET', body: null };
          }
          return attempt(next);
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) {
            req.destroy();
            return reject(new Error('响应过大 (>8MB)'));
          }
          chunks.push(c);
        });
        res.on('end', async () => {
          let body = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          // 异步解压：同步 zlib 在 1~8MB 响应上是 10~100ms 的主进程事件循环
          // 冻结（本引擎与播放代理/托盘共用主进程），点浏览时表现为点击卡顿
          const zdec = (fn) => new Promise((res2, rej2) => zlib[fn](body, (e2, out2) => e2 ? rej2(e2) : res2(out2)));
          try {
            if (enc === 'gzip' || enc === 'x-gzip') body = await zdec('gunzip');
            else if (enc === 'deflate') body = await zdec('inflate');
            else if (enc === 'br') body = await zdec('brotliDecompress');
          } catch (e) { /* keep raw body */ }
          resolve({ statusCode: status, headers: res.headers, body, finalUrl: u });
        });
        res.on('error', (e) => reject(e));
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('请求超时 (' + Math.round(timeoutMs / 1000) + 's)'));
      });
      req.on('error', (e) => reject(e));
      if (opts.body != null) req.write(opts.body);
      req.end();
    };

    attempt(targetUrl);
  });

  return single(null).catch(async (firstErr) => {
    // 网络类瞬时故障两层自救（GET 幂等才重试；POST 不重试避免重复提交）
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { throw firstErr; }
    const host = parsed.hostname;
    const isLoopback = /^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/i.test(host);
    const flaky = firstErr && (
      ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(firstErr.code)
      || /请求超时|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(firstErr.message || '')));
    if (!isGet || !flaky || isLoopback) throw firstErr;
    const retryTimeout = Math.min(opts.timeout || HTTP_TIMEOUT, 10000);
    const stillFlaky = (e) => e && (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(e.code)
      || /请求超时|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(e.message || '')));

    // 第一层：同址原样重试（换一条全新连接）。Clash TUN/代理环境两类高发
    // 故障都在此收敛：① keep-alive 池化 socket 被 TUN 闲置掐死后复用即
    // 「socket hang up」——新连接立即痊愈；② fake-ip 模式下 dns.lookup 只
    // 回一个假 IP，第二层的多 A 轮换整层失效（candidates<=1 直接抛），
    // 同址重试是该场景唯一自救。~400ms 退避躲过节点切换/连接清理窗口
    let lastErr = firstErr;
    if (!opts.noRetry) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        return await single(null, retryTimeout);
      } catch (e2) {
        if (!stillFlaky(e2)) throw e2;   // 非线路类错误（如响应过大）不再自救
        lastErr = e2;
      }
    }

    // 第二层：多 A 记录轮换。多 A 记录轮询的站点某条线路死亡时，dns.lookup
    // 只拿到一条 → 请求整段黑超（实测 aowu.json 在网关进程稳定 15s 超时、
    // 同刻直连探测全部可达），换其余解析结果重试
    if (opts.noIpRotate || /^\d+\.\d+\.\d+\.\d+$/.test(host)) throw lastErr;
    let addrs = [];
    try { addrs = await dns.promises.lookup(host, { all: true }); } catch (e) { /* 维持原错 */ }
    const candidates = addrs.filter((a) => a && a.family === 4).slice(0, 2);
    if (candidates.length <= 1) throw lastErr;
    for (const a of candidates) {
      try {
        return await single((h, o, cb) => cb(null, a.address, a.family), retryTimeout);
      } catch (e2) {
        lastErr = e2;
        if (!stillFlaky(e2)) throw e2;   // 非线路类错误（如响应过大）不再轮换
      }
    }
    throw lastErr;
  });
}

/* ================================================================
 * Config ingest: plain JSON / commented JSON / base64-in-image
 * ================================================================ */
/**
 * String-aware JSON cleaner: strips BOM, line/block comments and trailing
 * commas ONLY outside string literals (real configs embed selectors/urls that
 * contain ',', '}', '//' inside values).
 */
function cleanJsonText(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  if (text.charCodeAt(0) === 0xFEFF) i = 1;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // copy the entire string literal verbatim
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '"') break;
        j++;
      }
      out += text.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      // line comment: skip to end of line
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === ',') {
      // lookahead past whitespace/comments: drop comma when a closer follows
      let k = i + 1;
      while (k < n) {
        const ch = text[k];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { k++; continue; }
        if (ch === '/' && text[k + 1] === '/') { while (k < n && text[k] !== '\n') k++; continue; }
        if (ch === '/' && text[k + 1] === '*') { const e2 = text.indexOf('*/', k + 2); k = e2 === -1 ? n : e2 + 2; continue; }
        break;
      }
      if (k < n && (text[k] === '}' || text[k] === ']')) {
        i++; // drop the comma
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

function tryJsonParse(text) {
  try { return JSON.parse(text); } catch (e) { return undefined; }
}

function decodeBase64WithOffset(run) {
  // Runs may merge with junk base64-charset bytes in front of the real payload
  // (e.g. ASCII inside the binary section). A JSON config base64-encodes to text
  // starting with "eyJ" ({") — probe every occurrence of that marker.
  // 成本封顶：每个探针都把 run 剩余整段解码（最坏 O(n²)），大垃圾响应体会
  // 把主进程卡住数秒。真实配置 KB 级——单次解码截 2MB、探针 64 次足够
  const MAX_PROBE_SLICE = 2 * 1024 * 1024;
  let idx = run.indexOf('eyJ');
  let probes = 0;
  while (idx !== -1 && idx <= run.length - 80 && probes < 64) {
    probes++;
    try {
      const full = Buffer.from(run.slice(idx, idx + MAX_PROBE_SLICE), 'base64').toString('utf8');
      if (full.trim().startsWith('{') && full.includes('"')) return full;
    } catch (e) { /* next marker */ }
    idx = run.indexOf('eyJ', idx + 1);
  }
  return null;
}

function extractBase64Config(buf) {
  // Config smuggled behind image bytes (饭太硬 style): find the longest base64
  // run that reaches (almost) the end of the body and decode it.
  const s = buf.toString('latin1');
  const re = /[A-Za-z0-9+/=]{80,}/g;
  const runs = [];
  let m;
  while ((m = re.exec(s)) !== null) runs.push({ text: m[0], at: m.index });
  if (!runs.length) return null;
  let best = runs[0];
  for (const r of runs) if (r.text.length > best.text.length) best = r;
  if (s.length - (best.at + best.text.length) > 64) return null;
  const tryDecode = (text) => {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8');
      if (decoded.includes('"') && decoded.trim().startsWith('{')) return decoded;
    } catch (e) { /* not base64 */ }
    return null;
  };
  // 单段优先：拼接段剥离中段分隔符会破坏 base64 对齐，产出"开头像 JSON
  // 但内容损坏"的配置（部分站点丢失），只作为单段失败后的最后手段，
  // 且必须能被完整 JSON 解析（cleanJsonText 抢救出的残片不算）
  const single = tryDecode(best.text) || decodeBase64WithOffset(best.text);
  if (single && tryJsonParse(single) !== undefined) return single;
  if (runs.length > 1) {
    const last = runs[runs.length - 1];
    if (last !== best && s.length - (last.at + last.text.length) <= 64) {
      const joined = s.slice(best.at, last.at + last.text.length).replace(/[^A-Za-z0-9+/=]/g, '');
      for (const cand of [joined, joined + '==='.slice(joined.length % 4)]) {
        const decoded = tryDecode(cand);
        if (decoded && tryJsonParse(decoded) !== undefined) return decoded;
      }
    }
  }
  return single;   // 交给上层 cleanJsonText 兜底（保持旧行为）
}

function decodeBodyText(buf) {
  let text = buf.toString('utf8');
  // GBK/GB2332 configs (some CN CDNs omit charset): utf8 mojibake -> retry with gbk
  if (/\uFFFD/.test(text.slice(0, 2000))) {
    try {
      const td = new TextDecoder('gbk');
      const alt = td.decode(buf);
      if (!/\uFFFD/.test(alt.slice(0, 2000))) return alt;
    } catch (e) { /* TextDecoder without gbk support */ }
  }
  return text;
}

/**
 * 肥猫系加密配置解密。
 * 格式：hex( "$#" + KEY + "#$" + AES-128-CBC(JSON, key=KEY.padEnd(16,'0'), iv=TAIL.padEnd(16,'0')) + TAIL )
 * 其中 TAIL 为明文盐（实测 13 字节），密文长度恰为 16 的倍数；无盐时回退 iv=key。
 * 返回解密后的 JSON 文本，失败返回 null。
 */
function decodeFeimaoConfig(buf) {
  try {
    if (buf.length < 48 || buf[0] !== 0x24 || buf[1] !== 0x23) return null;   // "$#"
    const endMarker = buf.indexOf(Buffer.from('#$'), 2);
    if (endMarker < 0 || endMarker > 64) return null;
    const keyStr = buf.slice(2, endMarker).toString('latin1');
    if (!keyStr.length) return null;
    const bodyStart = endMarker + 2;
    if (buf.length - bodyStart < 32) return null;

    const keyBytes = keyStr.length <= 16 ? 16 : 32;
    const key = Buffer.from(keyStr.padEnd(keyBytes, '0'), 'utf8');

    // 尾部明文盐长度 = 剩余字节 % 16（密文本身按 16 对齐）；无盐时 rem=0
    const rem = (buf.length - bodyStart) % 16;
    const variants = [];
    if (rem > 0) {
      const tail = buf.slice(buf.length - rem).toString('latin1');
      variants.push({ cipher: buf.slice(bodyStart, buf.length - rem), iv: Buffer.from(tail.padEnd(16, '0'), 'utf8') });
    }
    variants.push({ cipher: buf.slice(bodyStart), iv: Buffer.from(keyStr.padEnd(16, '0'), 'utf8') });
    variants.push({ cipher: buf.slice(bodyStart), iv: Buffer.alloc(16) });

    for (const v of variants) {
      if (v.cipher.length < 16 || v.cipher.length % 16 !== 0) continue;
      try {
        const d = crypto.createDecipheriv(`aes-${keyBytes * 8}-cbc`, key, v.iv);
        const out = Buffer.concat([d.update(v.cipher), d.final()]).toString('utf8').replace(/\u0000+$/, '');
        if (out.trim().startsWith('{') && out.includes('"')) return out;
      } catch (e) { /* 尝试下一变体 */ }
    }
    return null;
  } catch (e) { return null; }
}

function parseConfigBuffer(buf, contentType) {
  const warnings = [];
  const asText = decodeBodyText(buf).replace(/^\uFEFF/, '');
  const ct = String(contentType || '').toLowerCase();

  // 1. plain JSON (possibly with comments / trailing commas)
  let obj = tryJsonParse(asText) || tryJsonParse(cleanJsonText(asText));
  if (obj === undefined) {
    // 2. whole body is base64
    const trimmed = asText.trim();
    if (/^[A-Za-z0-9+/=\s]{32,}$/.test(trimmed)) {
      try {
        const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8');
        obj = tryJsonParse(decoded) || tryJsonParse(cleanJsonText(decoded));
        if (obj !== undefined) warnings.push('源内容为 base64 编码，已自动解码');
      } catch (e) { /* fall through */ }
    }
  }
  if (obj === undefined && /^2423[0-9a-f]+$/i.test(asText.trim())) {
    // 2.5 肥猫系加密配置（hex "$#KEY#$" + AES-CBC + 尾盐）
    const decoded = decodeFeimaoConfig(Buffer.from(asText.trim(), 'hex'));
    if (decoded) {
      obj = tryJsonParse(decoded) || tryJsonParse(cleanJsonText(decoded));
      if (obj !== undefined) warnings.push('源内容为加密配置，已自动解密');
    }
  }
  if (obj === undefined && (ct.startsWith('image') || buf.length > 0)) {
    // 3. image (or any binary) with base64 config appended
    const extracted = extractBase64Config(buf);
    if (extracted) {
      obj = tryJsonParse(extracted) || tryJsonParse(cleanJsonText(extracted));
      if (obj !== undefined) warnings.push('源内容为“图片+base64”格式，已自动提取配置');
    }
  }
  if (obj === undefined) {
    // 4. leading junk before first '{'
    const first = asText.indexOf('{');
    const last = asText.lastIndexOf('}');
    if (first >= 0 && last > first) {
      const sliced = asText.slice(first, last + 1);
      obj = tryJsonParse(sliced) || tryJsonParse(cleanJsonText(sliced));
      if (obj !== undefined) warnings.push('源内容前部含杂质，已自动截取 JSON 部分');
    }
  }
  if (obj === undefined || typeof obj !== 'object' || obj === null) {
    const looksImage = ct.startsWith('image') || (buf.length > 2 && (
      (buf[0] === 0xff && buf[1] === 0xd8) || (buf[0] === 0x89 && buf[1] === 0x50)
    ));
    const looksHtml = /<(!doctype|html|head|body|script)[\s>]/i.test(asText.slice(0, 2000));
    throw new Error(looksImage
      ? '源站返回的是图片而非配置（未从中提取到有效数据），该源可能需要特定客户端访问'
      : looksHtml
        ? '源站返回的是网页而非配置（可能为发布页/已失效），请尝试填写具体的接口 .json 地址'
        : '源内容不是有效的 TVBox JSON 配置');
  }
  return { config: obj, warnings };
}

/** Fetch a config URL and normalize it (follows {urls:[...]} subscription wrappers, depth-capped). */
const TVBOX_CLIENT_UA = 'okhttp/4.12.0';

/** 从发布页/接口列表文本中提取候选配置链接（王二小/波萝类"接口列表"页） */
function extractConfigCandidates(text) {
  const out = [];
  const re = /https?:\/\/[^\s"'<>()\[\]{}\\]+?\.json(?:\?[^\s"'<>]*)?/gi;
  for (const m of String(text || '').matchAll(re)) {
    const u = m[0].replace(/[),.;]+$/, '');
    if (!out.includes(u)) out.push(u);
  }
  return out.slice(0, 3);
}

/** 单次抓取 + 解析（不含回退链） */
async function fetchConfigOnce(srcUrl, reqOpts) {
  const first = await httpRequest(srcUrl, reqOpts);
  if (first.statusCode >= 400) {
    throw new Error(`源站返回 HTTP ${first.statusCode}`);
  }
  const out = parseConfigBuffer(first.body, first.headers['content-type']);
  if (out && typeof out === 'object') out.text = decodeBodyText(first.body);   // 供发布页兜底复用（免重复下载）
  return out;
}

async function fetchTVBoxConfig(srcUrl, depth = 0, visited = new Set()) {
  // punycode the host for header-safe values (Chinese IDN domains)
  let referer = '';
  try { referer = new URL(srcUrl).href; } catch (e) { /* keep empty */ }

  // UA 回退链：① 浏览器 UA + Referer → ② TVBox 客户端 UA（okhttp）。
  // 众多发布页（摸鱼儿/王二小/影视仓）只对 okhttp UA 吐 JSON 配置，
  // 对浏览器 UA 返回官网网页/接口列表页。
  const attempts = [
    referer ? { headers: { Referer: referer } } : {},
    { headers: { 'User-Agent': TVBOX_CLIENT_UA } }
  ];
  let config = null, warnings = [], lastErr = null;
  const textByOpt = [];   // 各 UA 尝试已取得的响应文本——发布页兜底直接复用（同 URL 最多被下载 4 次的浪费消除）
  for (let ai = 0; ai < attempts.length; ai++) {
    try {
      const r = await fetchConfigOnce(srcUrl, attempts[ai]);
      textByOpt[ai] = r.text;
      config = r.config;
      warnings = r.warnings || [];
      lastErr = null;
      break;
    } catch (e) { lastErr = e; }
  }

  // 发布页兜底：响应是网页/接口列表时，从文本提取 .json 配置链接再抓（仅顶层执行一次）
  if (!config && depth === 0) {
    for (let ai = 0; ai < attempts.length; ai++) {
      let text = textByOpt[ai];
      if (text == null) {
        try {
          const r = await httpRequest(srcUrl, attempts[ai]);
          if (r.statusCode >= 400) continue;
          text = decodeBodyText(r.body);
        } catch (e) { continue; }
      }
      const cands = extractConfigCandidates(text);
      for (const cu of cands) {
        if (visited.has(cu) || cu === srcUrl) continue;
        visited.add(cu);
        try {
          const sub = await fetchTVBoxConfig(cu, depth + 1, visited);
          if (sub.config && ((sub.config.sites || []).length || (sub.config.lives || []).length)) {
            return { config: sub.config, warnings: [...warnings, `已从发布页提取配置：${cu}`, ...sub.warnings] };
          }
        } catch (e) { /* 尝试下一个候选 */ }
      }
    }
  }

  if (!config) throw lastErr || new Error('源内容不是有效的 TVBox JSON 配置');

  if (Array.isArray(config.urls) && config.urls.length) {
    if (depth >= 2) {
      warnings.push('聚合订阅嵌套过深，已忽略深层子配置');
      return { config, warnings };
    }
    // Multi-config subscription: merge sites/lives/parses from each sub URL
    const merged = { sites: [], lives: [], parses: [], ...config };
    delete merged.urls;
    const subs = config.urls.slice(0, 6);
    const results = await Promise.allSettled(subs.map((u) => {
      const subUrl = typeof u === 'string' ? u : u.url;
      if (!subUrl || visited.has(subUrl)) return Promise.resolve(null);
      visited.add(subUrl);
      return fetchTVBoxConfig(subUrl, depth + 1, visited);
    }));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        merged.sites.push(...(r.value.config.sites || []));
        merged.lives.push(...(r.value.config.lives || []));
        merged.parses.push(...(r.value.config.parses || []));
      } else if (r.status === 'rejected') {
        warnings.push(`子配置加载失败: ${r.reason && r.reason.message}`);
      }
    }
    warnings.push(`聚合订阅：已合并 ${subs.length} 个子配置`);
    return { config: merged, warnings };
  }
  return { config, warnings };
}

/* ================================================================
 * Engine resolution & annotation
 * ================================================================ */
// jar classes served by the native PanSoo (九七盘搜) adapter — rich netdisk data
const CSP_PANSOO = new Set(['S_zps', 'MiSou', 'PanSearch', 'YpanSo']);

const CSP_ALIAS = {
  douban: 'douban', DOUBAN: 'douban', Douban: 'douban',
  wogg: 'muou', WoGG: 'muou', WOGG: 'muou', Wogg: 'muou',
  huya: 'huya', Huya: 'huya',
  // 盘搜/网盘聚合类 jar（饭太硬 私有四盘、肥猫 本地代理盘搜）→ 内置网盘聚合搜索
  BpanSo: 'jutou',
  XiPan: 'jutou',
  // 饭太硬 28 锁定站的内容等价映射（同名优先：文采/热播/易听；类别对齐：秒播/多线/动漫/听书/体育）
  DouDou: 'douban', YGP: 'douban', Music: 'musicaikg', Seedhub: 'huajuan',
  T4: 'pianku', NewCz: 'libvio', Hmys: 'hanxiaoquan', Bttwoo: 'bobo',
  Nmyswv: 'wexYueYue', Jpys: 'wencai', AppTT: 'rebo', Fy: 'appv7dashixiong',
  App99: 'rebo', AppSx: 'wexYueYue', Auete: 'libvio', SixV: 'jutou',
  AiDj: 'duanjuxingya', Dm84: 'pianku', Kanqiu: 'huya', LiveGz: 'douyu',
  Alllive: 'douyu', Tingshu275: 'bookaishijie', KkSs: 'huajuan', UuSs: 'jutou',
  douyu: 'douyu', Douyu: 'douyu',
  bilibili: 'bilibili', Bilibili: 'bilibili', Bili: 'bilibili', bili: 'bilibili',
  duoduo: 'muou', DuoDuo: 'muou',
  huban: 'muou', Huban: 'muou',
  muou: 'muou', MuOu: 'muou'
};

function stripGuard(cls) {
  const m = /^(.+?)Guard$/i.exec(cls);
  return m ? m[1] : cls;
}

function resolveMaybeRelative(u, base) {
  try {
    return new URL(u, base).href;
  } catch (e) {
    return u;
  }
}

function resolveDrpySpecFromSite(site, baseUrl) {
  const api = typeof site.api === 'string' ? site.api.trim() : '';
  const ext = site.ext;
  const extStr = typeof ext === 'string' ? ext.trim()
    : (ext && typeof ext === 'object' && typeof ext.ext === 'string' ? ext.ext.trim()
      : (ext && typeof ext === 'object' && typeof ext.url === 'string' ? ext.url.trim() : ''));
  if (/^js:/i.test(api)) {
    return { kind: 'inline', code: api.slice(3), baseUrl };
  }
  const isJsFile = (x) => !!x && /\.js(\?|#|$)/i.test(x) && (/^https?:\/\//i.test(x) || x.startsWith('./') || x.startsWith('/'));
  // drpy convention: api names the ENGINE file (drpy2.min.js) while ext names the
  // actual spider source — prefer ext when both are .js urls.
  const candidates = isJsFile(extStr) ? [extStr, api] : [api, extStr].filter(isJsFile);
  const jsUrlCandidate = candidates[0];
  if (jsUrlCandidate) {
    return { kind: 'url', url: resolveMaybeRelative(jsUrlCandidate, baseUrl), baseUrl: resolveMaybeRelative(jsUrlCandidate, baseUrl) };
  }
  if (/^https?:\/\//i.test(api) && Number(site.type) === 3) {
    // type 3 with a bare http api: treat as spider js url (drpy convention)
    return { kind: 'url', url: api, baseUrl: api };
  }
  if (/^js:/i.test(extStr)) {
    return { kind: 'inline', code: extStr.slice(3), baseUrl };
  }
  return null;
}

async function probeBackend() {
  const now = Date.now();
  // 正缓存 60s / 负缓存仅 1.5s：引擎冷启动需 3~11s，若失败也缓存 60s，
  // 启动头几秒点一次内置站点会导致全站"不可用"整整一分钟（引擎早已就绪）
  const ttl = backendOkCache.ok ? 60000 : 1500;
  if (now - backendOkCache.at < ttl) return backendOkCache.ok;
  try {
    const r = await httpRequest(backendUrl.replace(/\/$/, '') + '/health', { timeout: 3000, allowLoopback: true });
    backendOkCache = { at: now, ok: r.statusCode === 200 };
  } catch (e) {
    backendOkCache = { at: now, ok: false };
  }
  return backendOkCache.ok;
}

function resolveSiteEngine(site, baseUrl) {
  const api = typeof site.api === 'string' ? site.api.trim() : '';
  const type = Number(site.type);

  const unsupported = (reason) => ({ engine: 'unsupported', ok: false, reason });

  if (type === 4 && api) return { engine: 'live', ok: true };
  if ((type === 0 || type === 1 || (type === 3 && /^csp_/i.test(api) === false && /^https?:\/\//i.test(api) === false))) {
    if (/^https?:\/\//i.test(api)) return { engine: 'cms', ok: true };
  }
  if (type === 3 || /^csp_/i.test(api)) {
    const drpySpec = type === 3 ? resolveDrpySpecFromSite(site, baseUrl) : null;
    if (drpySpec) return { engine: 'drpy', ok: true, drpy: drpySpec };
    if (/^csp_/i.test(api)) {
      const cls0 = api.slice(4);
      const cls = stripGuard(cls0);
      // 换皮重打包常见类名后缀（嗷呜 aowu 订阅的 *Amns 等）：后缀会让
      // 内置等价映射（AppYs/PANSOO/CSP_ALIAS）整体落空，全部掉进 jar
      // 运行时（加固包在桌面端必炸）。剥后缀后再各查一遍
      const stripped = cls.replace(/(?:amnsv2|amns)$/i, '');
      if (/^AppYsV2$/i.test(cls) || /^AppYsV2$/i.test(stripped)) return { engine: 'appys', ok: true, version: 2 };
      if (/^AppYsV3$/i.test(cls) || /^AppYsV3$/i.test(stripped)) return { engine: 'appys', ok: true, version: 3 };
      if (CSP_PANSOO.has(cls) || CSP_PANSOO.has(cls0) || CSP_PANSOO.has(stripped)) return { engine: 'pansoo', ok: true };
      const alias = CSP_ALIAS[cls] || CSP_ALIAS[cls0] || CSP_ALIAS[stripped];
      if (alias) return { engine: 'backend', ok: true, alias };
      // local JS-equivalent from the vendored corpus (zero-install substitution)
      const corpusMatch = matchCorpusSite(site.name || '');
      if (corpusMatch) {
        return { engine: 'drpy', ok: true, drpy: { kind: 'corpus', file: corpusMatch.file, baseUrl: '' }, corpus: true };
      }
      return unsupported(`站点使用安卓 jar 爬虫（${api}），Web 端不支持`);
    }
    return unsupported('无法识别的站点接口格式');
  }
  if ((type === 0 || type === 1) && !/^https?:\/\//i.test(api)) {
    return unsupported('采集站点缺少有效的 api 地址');
  }
  return unsupported(`站点类型 type=${site.type ?? '?'} 暂不支持`);
}

/* ================================================================
 * Lives parsing (m3u / txt(#genre#) / json gathers)
 * ================================================================ */
function parseM3UChannels(text, groupName) {
  const out = [];
  const lines = text.split(/\r?\n/);
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const nameM = line.split(',').slice(1).join(',').trim();
      const logo = (line.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
      const group = (line.match(/group-title="([^"]*)"/) || [])[1] || groupName || '';
      pending = { name: nameM || '未命名频道', logo, group };
    } else if (line.startsWith('#')) {
      continue;
    } else if (pending) {
      out.push({ name: pending.name, logo: pending.logo, group: pending.group || groupName || '直播', url: line });
      pending = null;
    } else {
      out.push({ name: line.split('/').pop().slice(0, 40) || '频道', logo: '', group: groupName || '直播', url: line });
    }
  }
  return out;
}

function parseTxtChannels(text, groupName) {
  const out = [];
  let group = groupName || '直播';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.includes('#genre#')) {
      group = line.split(',')[0].trim() || group;
      continue;
    }
    const comma = line.indexOf(',');
    if (comma > 0) {
      out.push({ name: line.slice(0, comma).trim(), logo: '', group, url: line.slice(comma + 1).trim() });
    }
  }
  return out;
}

function parseJsonLives(obj, fallbackName) {
  const groups = [];
  const pushChannels = (groupName, channels) => {
    const list = [];
    for (const ch of channels || []) {
      if (!ch) continue;
      const url = Array.isArray(ch.urls) ? ch.urls.find((u) => /^https?:/i.test(String(u))) : ch.url;
      if (url) list.push({ name: ch.name || '频道', logo: '', group: groupName, url: String(url) });
    }
    if (list.length) groups.push({ name: groupName, channels: list });
  };
  if (Array.isArray(obj.lives)) {
    for (const g of obj.lives) {
      const gname = g.group || g.name || fallbackName || '直播';
      if (Array.isArray(g.channels)) pushChannels(gname, g.channels);
    }
  } else if (Array.isArray(obj.channels)) {
    pushChannels(obj.group || fallbackName || '直播', obj.channels);
  } else if (Array.isArray(obj)) {
    pushChannels(fallbackName || '直播', obj);
  }
  return groups;
}

function groupChannelsByTitle(channels, fallbackName) {
  // honor m3u group-title when the list carries meaningful groups
  const titles = [];
  for (const ch of channels) {
    const t = ch.group || fallbackName;
    if (!titles.includes(t)) titles.push(t);
  }
  if (titles.length <= 1) return [{ name: titles[0] || fallbackName, channels }];
  return titles.map((t) => ({ name: t, channels: channels.filter((c) => (c.group || fallbackName) === t) }));
}

async function collectLiveGroups(entries) {
  const liveWarnings = [];
  const results = await Promise.allSettled((entries || []).slice(0, 20).map(async (live) => {
    if (!live || !live.url) return null;
    const headers = {};
    if (live.ua) headers['User-Agent'] = String(live.ua);
    const r = await httpRequest(String(live.url), { headers, timeout: 12000 });
    const text = r.body.toString('utf8');
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    const name = live.name || '直播';
    if (trimmed.startsWith('#EXTM3U')) {
      const channels = parseM3UChannels(trimmed, name);
      if (!channels.length) return null;
      return groupChannelsByTitle(channels, name);
    }
    if (trimmed.includes('#genre#')) {
      return parseTxtChannels(trimmed, name).length
        ? Object.values(parseTxtChannels(trimmed, name).reduce((acc, ch) => {
          (acc[ch.group] = acc[ch.group] || []).push(ch);
          return acc;
        }, {})).map((chs, i) => ({ name: chs[0].group || `分组${i + 1}`, channels: chs }))
        : null;
    }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const groups = parseJsonLives(JSON.parse(trimmed), name);
        if (groups.length) return groups;
      } catch (e) { /* fall through */ }
    }
    // bare url-per-line
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
    if (lines.length > 3) {
      return [{ name, channels: lines.slice(0, 300).map((u) => ({ name: '频道' + (lines.indexOf(u) + 1), logo: '', group: name, url: u })) }];
    }
    return null;
  }));

  const groups = [];
  let total = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'rejected') {
      liveWarnings.push(`直播源「${(entries[i] && entries[i].name) || i}」加载失败: ${(r.reason && r.reason.message) || r.reason}`);
      continue;
    }
    if (!r.value) {
      liveWarnings.push(`直播源「${(entries[i] && entries[i].name) || i}」内容为空或格式不支持`);
      continue;
    }
    for (const g of r.value) {
      if (groups.length >= LIVES_MAX_GROUPS || total >= LIVES_MAX_CHANNELS) break;
      const cap = Math.min(g.channels.length, LIVES_MAX_CHANNELS - total);
      groups.push({ name: g.name, channels: g.channels.slice(0, cap) });
      total += cap;
    }
  }
  return { groups, liveWarnings };
}

/* ================================================================
 * Source registry
 * ================================================================ */
const sources = new Map(); // srcUrl -> state
const sourceInflight = new Map(); // srcUrl -> Promise<state>
const SOURCE_KEEP = 5;

function killStateWorkers(state) {
  if (!state || !state.drpyWorkers) return;
  for (const rec of state.drpyWorkers.values()) {
    try { rec.worker.terminate(); } catch (e) {}
  }
  state.drpyWorkers.clear();
}

/* ---- 常驻资源回收 ----
 * drpy worker 每站一个线程且预载 crypto-js：280 个 corpus 站全量点过就是
 * 280 个常驻线程。空闲超 10 分钟的 worker 定期回收（下次调用会自动重建）。
 * dispatchExtSpider 结果缓存只增不删：500 条上限 + TTL 清扫。 */
const DRPY_WORKER_IDLE_MS = 10 * 60e3;
function janitorSweep() {
  const now = Date.now();
  for (const st of sources.values()) {
    if (!st || !st.drpyWorkers) continue;
    for (const [key, rec] of st.drpyWorkers) {
      if (rec.pending && rec.pending.size > 0) { rec.lastUsed = now; continue; }
      if (rec.lastUsed && now - rec.lastUsed > DRPY_WORKER_IDLE_MS) {
        st.drpyWorkers.delete(key);
        try { rec.worker.terminate(); } catch (e) {}
      }
    }
  }
  const c = dispatchExtSpider._cache;
  if (c && c.size) {
    for (const [k, v] of c) if (now - v.at > 120000) c.delete(k);
    if (c.size > 500) {
      const ks = [...c.entries()].sort((a, b) => a[1].at - b[1].at);
      for (let i = 0; i < ks.length - 400; i++) c.delete(ks[i][0]);
    }
  }
}
if (typeof setInterval === 'function') {
  const t = setInterval(janitorSweep, 5 * 60e3);
  if (t.unref) t.unref();
}

function buildState(srcUrl, config, warnings) {
  const baseUrl = (() => {
    try { return new URL('.', srcUrl).href; } catch (e) { return srcUrl; }
  })();
  const sites = Array.isArray(config.sites) ? config.sites.filter((s) => s && typeof s === 'object') : [];

  // dedupe keys (wild configs repeat keys); keep the original key for the Dex bridge
  const seen = new Set();
  for (const s of sites) {
    if (!s.key) s.key = String(s.name || Math.random().toString(36).slice(2, 8));
    s._origKey = String(s.key);
    let k = String(s.key);
    let i = 2;
    while (seen.has(k)) k = `${s.key}_${i++}`;
    s.key = k;
    seen.add(k);
  }

  const livesEntries = Array.isArray(config.lives) ? config.lives : [];
  const state = {
    url: srcUrl,
    baseUrl,
    config,
    sites,
    byKey: new Map(),
    livesPromise: null,
    livesGroups: null,
    drpyWorkers: new Map(), // siteKey -> worker record
    appysCache: new Map(),  // siteKey -> resolved bases
    createdAt: Date.now()
  };

  if (livesEntries.length) {
    sites.unshift({
      key: '__lives__',
      name: '📺 直播',
      type: 4,
      api: '_lives',
      searchable: 1,
      _ext: true, _engine: 'live', _ok: true, _virtualLives: true
    });
  }

  let playable = 0;
  let unsupportedCount = 0;
  for (const s of sites) {
    s._extSrc = srcUrl; // bind each site to its owning config (frontend routing)
    if (s._virtualLives) { playable++; state.byKey.set(s.key, s); continue; }
    const r = resolveSiteEngine(s, baseUrl);
    s._ext = true;
    s._engine = r.engine;
    s._ok = !!r.ok;
    s._reason = r.reason || '';
    if (r.alias) s._alias = r.alias;
    if (r.corpus) s._corpus = true;
    if (r.drpy) s._drpy = r.drpy;
    if (r.version) s._appysVersion = r.version;
    if (s._ok) playable++; else unsupportedCount++;
    state.byKey.set(String(s.key), s);
  }

  state.stats = { total: sites.length, playable, unsupported: unsupportedCount, hasLives: livesEntries.length > 0 };
  state.warnings = warnings;
  return state;
}

async function getSource(srcUrl, force = false) {
  if (srcUrl === CORPUS_URL) {
    // built-in vendored corpus: rebuild cheaply, never hit the network
    let st = sources.get(srcUrl);
    if (!st || force) {
      st = buildCorpusSourceState();
      sources.set(srcUrl, st);
    }
    return st;
  }
  let st = sources.get(srcUrl);
  if (!force && st && Date.now() - st.createdAt < CONFIG_CACHE_MS) return st;

  // coalesce concurrent fetches (e.g. aggregate search hitting N sites at once
  // right after TTL expiry) so the config is downloaded and parsed exactly once
  let pending = sourceInflight.get(srcUrl);
  if (!pending) {
    pending = (async () => {
      const { config, warnings } = await fetchTVBoxConfig(srcUrl);
      const fresh = buildState(srcUrl, config, warnings);
      const prev = sources.get(srcUrl);
      if (prev && prev !== fresh) killStateWorkers(prev); // don't leak the old state's workers
      sources.set(srcUrl, fresh);
      if (sources.size > SOURCE_KEEP) {
        const oldest = [...sources.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
        if (oldest && oldest[0] !== srcUrl) {
          killStateWorkers(oldest[1]);
          sources.delete(oldest[0]);
        }
      }
      return fresh;
    })().finally(() => {
      sourceInflight.delete(srcUrl);
    });
    sourceInflight.set(srcUrl, pending);
  }
  return pending;
}

function getLives(state) {
  if (!state.livesPromise) {
    state.livesPromise = collectLiveGroups(state.config.lives).then(({ groups, liveWarnings }) => {
      state.livesGroups = groups;
      if (liveWarnings && liveWarnings.length) {
        state.warnings = (state.warnings || []).concat(liveWarnings);
      }
      if (!groups.length) {
        // remove the virtual site again if nothing playable; keep stats honest
        state.sites = state.sites.filter((s) => !s._virtualLives);
        state.byKey.delete('__lives__');
        if (state.stats) {
          state.stats.total = Math.max(0, state.stats.total - 1);
          state.stats.playable = Math.max(0, state.stats.playable - 1);
          state.stats.hasLives = false;
        }
      }
      return groups;
    }).catch((e) => {
      state.livesGroups = [];
      state.sites = state.sites.filter((s) => !s._virtualLives);
      state.byKey.delete('__lives__');
      if (state.stats) {
        state.stats.total = Math.max(0, state.stats.total - 1);
        state.stats.playable = Math.max(0, state.stats.playable - 1);
        state.stats.hasLives = false;
      }
      return [];
    });
  }
  return state.livesPromise;
}

/* ================================================================
 * CMS engine (MacCMS10 provide/vod, JSON + XML)
 * ================================================================ */
function cmsBase(api) {
  let base = String(api).trim();
  base = base.replace(/\?(ac|at)=[^&]*.*$/i, '');
  if (!/\/$/.test(base)) base += '/';
  return base;
}

function cmsRequestUrl(base, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return base + '?' + qs;
}

function xmlToCmsResult(body) {
  const root = parseHtml(body.toString('utf8'));
  const classes = [];
  const list = [];
  const visit = (node) => {
    if (node.tag === 'ty' && node.attrs.id !== undefined) {
      classes.push({ type_id: node.attrs.id, type_name: nodeText(node).trim() });
    }
    if (node.tag === 'video') {
      const get = (tag) => {
        for (const c of node.children) if (c.tag === tag) return nodeText(c).trim();
        return '';
      };
      const getAll = (tag) => node.children.filter((c) => c.tag === tag).map((c) => nodeText(c).trim()).filter(Boolean);
      const videoId = get('id') || get('video_id') || get('last');
      const name = get('name');
      if (videoId && name) {
        const dts = getAll('dt');
        const dds = getAll('dd');
        list.push({
          vod_id: videoId,
          vod_name: name,
          vod_pic: get('pic'),
          vod_remarks: get('note'),
          vod_play_from: dts.length ? dts.join('$$$') : get('dt'),
          vod_play_url: dds.length ? dds.join('$$$') : get('dd')
        });
      }
    }
    for (const c of node.children) visit(c);
  };
  visit(root);
  return { class: classes, list };
}

async function cmsJsonOrXml(base, params, site) {
  const url = cmsRequestUrl(base, { at: 'json', ...params });
  const r = await httpRequest(url, { headers: (site && site.headers) || {} });
  if (r.statusCode >= 400) throw new Error(`源站 HTTP ${r.statusCode}`);
  const text = r.body.toString('utf8').trim();
  if (text.startsWith('<')) {
    return xmlToCmsResult(r.body);
  }
  const obj = tryJsonParse(text);
  if (!obj) throw new Error('采集接口返回非 JSON/XML 内容');
  return obj;
}

async function cmsEngineCall(site, action, payload) {
  const base = cmsBase(site._extCmsBase || site.api);
  const pg = Number(payload.pg) || 1;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    let data = await cmsJsonOrXml(base, { ac: 'list' }, site).catch(() => null);
    if (!data || !(data.class || []).length) {
      data = await cmsJsonOrXml(base, { ac: 'list', pg }, site).catch(() => ({ class: [], list: [] }));
    }
    let list = data.list || [];
    if (!list.length) {
      const detail = await cmsJsonOrXml(base, { ac: 'detail', pg }, site).catch(() => null);
      if (detail && detail.list) list = detail.list;
    }
    return { class: data.class || [], list: list.slice(0, 60) };
  }
  if (action === 'category') {
    const params = { ac: 'videolist', t: payload.tid, pg };
    if (payload.extend && typeof payload.extend === 'object') {
      for (const [k, v] of Object.entries(payload.extend)) {
        if (v !== '' && v != null) params[k] = v;
      }
    }
    let data = await cmsJsonOrXml(base, params, site).catch(() => null);
    if (!data || !(data.list || []).length) {
      data = await cmsJsonOrXml(base, { ac: 'detail', t: payload.tid, pg, ...(payload.extend || {}) }, site).catch(() => ({ list: [] }));
    }
    const out = { list: data.list || [] };
    if (data.pagecount) out.pagecount = Number(data.pagecount);
    else if (data.total !== undefined && data.limit) out.pagecount = Math.ceil(Number(data.total) / Number(data.limit));
    return out;
  }
  if (action === 'detail') {
    const id = String(payload.id || '').split('?')[0];
    const data = await cmsJsonOrXml(base, { ac: 'detail', ids: id }, site);
    if (!(data.list || []).length) {
      const alt = await cmsJsonOrXml(base, { ac: 'videolist', ids: id }, site).catch(() => ({ list: [] }));
      return { list: alt.list || [] };
    }
    return { list: data.list };
  }
  if (action === 'search') {
    const data = await cmsJsonOrXml(base, { ac: 'videolist', wd: payload.wd, pg }, site)
      .catch(() => cmsJsonOrXml(base, { ac: 'detail', wd: payload.wd, pg }, site));
    return { list: data.list || [] };
  }
  if (action === 'play') {
    const id = String(payload.id || '');
    if (/^https?:\/\//i.test(id)) return { url: id, header: site.headers || {} };
    throw new Error('该影片需要网页解析播放，Web 端暂不支持此资源');
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * AppYsV2/V3 engine (generic app-collection APIs)
 * ================================================================ */
async function appysResolveBases(state, site) {
  const cached = state.appysCache.get(site.key);
  if (cached) return cached;
  const ext = site.ext;
  let bases = [];
  const resolveSingle = (u) => ({ name: site.name || u, api: u });
  try {
    if (typeof ext === 'string' && /^https?:\/\//i.test(ext)) {
      const r = await httpRequest(ext, { timeout: 10000 });
      const text = r.body.toString('utf8').trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        const obj = tryJsonParse(text);
        if (obj && Array.isArray(obj.sites)) {
          bases = obj.sites.slice(0, 12).map((s) => ({ name: s.name || s.api, api: s.api })).filter((s) => s.api);
        } else if (obj && typeof obj.url === 'string') {
          bases = [resolveSingle(obj.url)];
        } else if (obj && (obj.class || obj.list)) {
          bases = [resolveSingle(ext)];
        }
      } else {
        bases = [resolveSingle(ext)];
      }
    } else if (ext && typeof ext === 'object') {
      if (Array.isArray(ext.sites)) {
        bases = ext.sites.slice(0, 12).map((s) => ({ name: s.name || s.api, api: s.api })).filter((s) => s.api);
      } else if (typeof ext.url === 'string') {
        bases = [resolveSingle(ext.url)];
      } else if (typeof ext.ext === 'string' && /^https?:\/\//i.test(ext.ext)) {
        return appysResolveBases(state, { ...site, ext: ext.ext });
      }
    } else if (typeof ext === 'string' && ext) {
      bases = [resolveSingle(ext)];
    }
  } catch (e) {
    throw new Error('加载 AppYs 配置失败: ' + e.message);
  }
  if (!bases.length) throw new Error('AppYs 配置未包含可用接口');
  state.appysCache.set(site.key, bases);
  return bases;
}

async function appysEngineCall(state, site, action, payload) {
  const bases = await appysResolveBases(state, site);
  const primary = bases[0];
  const pg = Number(payload.pg) || 1;

  if (action === 'init') return { ok: true };
  if (action === 'home' || (action === 'category' && !bases.length)) {
    const data = await cmsEngineCall({ api: primary.api, headers: site.headers }, 'home', payload);
    if (!(data.class || []).length && typeof site.ext === 'object' && typeof site.ext.cates === 'string') {
      data.class = site.ext.cates.split('&').map((n, i) => ({ type_id: i + 1, type_name: n }));
    }
    return data;
  }
  if (action === 'category') {
    return cmsEngineCall({ api: primary.api, headers: site.headers }, 'category', payload);
  }
  if (action === 'detail') {
    const raw = String(payload.id || '');
    const sep = raw.indexOf(':');
    const idx = sep > 0 ? parseInt(raw.slice(0, sep), 10) : 0;
    const vodId = sep > 0 ? raw.slice(sep + 1) : raw;
    const base = bases[Math.min(idx, bases.length - 1)];
    const data = await cmsEngineCall({ api: base.api, headers: site.headers }, 'detail', { id: vodId });
    return data;
  }
  if (action === 'search') {
    const wd = String(payload.wd || '');
    const jobs = bases.slice(0, 12).map((b, i) =>
      cmsEngineCall({ api: b.api, headers: site.headers, name: b.name }, 'search', { wd, pg })
        .then((r) => (r.list || []).map((v) => ({ ...v, vod_id: `${i}:${v.vod_id}` })))
        .catch(() => [])
    );
    const lists = await Promise.all(jobs);
    return { list: lists.flat().slice(0, 200) };
  }
  if (action === 'play') {
    return cmsEngineCall({ api: primary.api, headers: site.headers }, 'play', payload);
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * drpy engine (worker sandbox with sync cross-thread fetch)
 * ================================================================ */
let drpyActive = 0;
const drpyQueue = [];

function acquireDrpySlot(fastFail) {
  return new Promise((resolve, reject) => {
    // searches never queue: stale sandbox calls from an abandoned previous
    // search would make every queued search lose the frontend's 6.5s race
    if (fastFail && (drpyActive >= DRPY_MAX_ACTIVE || drpyQueue.length > 0)) {
      return reject(new Error('爬虫引擎忙，本轮跳过该站点'));
    }
    // backpressure: a flood of concurrent searches must not jam the queue for
    // minutes — fail fast instead of queueing behind dozens of sandbox calls
    if (drpyQueue.length >= DRPY_MAX_ACTIVE * 4) {
      return reject(new Error('爬虫引擎繁忙，请稍后重试或缩小搜索范围'));
    }
    if (drpyActive < DRPY_MAX_ACTIVE) {
      drpyActive++;
      return resolve();
    }
    drpyQueue.push(resolve);
  });
}

function releaseDrpySlot() {
  drpyActive--;
  const next = drpyQueue.shift();
  if (next) {
    drpyActive++;
    next();
  }
}

function wireWorkerFetch(worker) {
  worker.on('message', async (msg) => {
    if (!msg || msg.type !== 'fetch') return;
    try {
      const opts = { method: msg.opts.method, headers: msg.opts.headers, timeout: msg.opts.timeout || 15000 };
      if (msg.opts.body != null) opts.body = msg.opts.body;
      const r = await httpRequest(msg.url, opts);
      const i32 = new Int32Array(msg.sab);
      const bytes = r.body.subarray(0, 4 * 1024 * 1024);   // body 本就是 Buffer：utf8 往返纯属双倍内存/CPU（且会损坏二进制响应）
      const len = Math.min(bytes.length, 4 * 1024 * 1024);
      new Uint8Array(msg.sab, 16, len).set(bytes.subarray(0, len));
      Atomics.store(i32, 1, len);
      Atomics.store(i32, 0, 1); // ok
      Atomics.notify(i32, 0);
    } catch (e) {
      const i32 = new Int32Array(msg.sab);
      const bytes = Buffer.from(String((e && e.message) || e).slice(0, 500), 'utf8');
      new Uint8Array(msg.sab, 16, bytes.length).set(bytes);
      Atomics.store(i32, 1, bytes.length);
      Atomics.store(i32, 0, 2); // error
      Atomics.notify(i32, 0);
    }
  });
}

function getDrpyWorker(state, site) {
  const key = String(site.key);
  let rec = state.drpyWorkers.get(key);
  if (rec) { rec.lastUsed = Date.now(); return rec; }

  // lib 已 asarUnpack 到 app.asar.unpacked（worker 线程加载真实文件路径）
  const workerFile = path.join(__dirname, 'ext-drpy-worker.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  const worker = new Worker(workerFile);
  wireWorkerFetch(worker);
  rec = { worker, ready: null, fns: new Set(), calls: 0, since: Date.now(), lastUsed: Date.now(), pending: new Map() };
  // fail all in-flight calls immediately if the worker dies (timeout from another
  // call, state replacement, crash) instead of stalling for the 35s timer。
  // 必须同步释放信号量槽位：clearTimeout 会摧毁唯一会调 releaseSlotOnce 的
  // 定时器，不补 release 会让 drpyActive 永久虚高——配置刷新/状态淘汰时
  // 在途调用一泄露，6 次后整个 drpy 引擎被「爬虫引擎忙」+ 永久挂起的队列
  // 砖死，只能重启应用
  worker.on('exit', () => {
    for (const [id, p] of rec.pending) {
      clearTimeout(p.timer);
      if (p.release) p.release();
      p.reject(new Error('蜘蛛执行环境已终止（worker 退出），请重试'));
    }
    rec.pending.clear();
    state.drpyWorkers.delete(key);
  });
  worker.on('error', (err) => {
    for (const [id, p] of rec.pending) {
      clearTimeout(p.timer);
      if (p.release) p.release();
      p.reject(new Error('蜘蛛执行环境异常: ' + (err && err.message)));
    }
    rec.pending.clear();
    state.drpyWorkers.delete(key);
  });
  state.drpyWorkers.set(key, rec);

  rec.ready = (async () => {
    // resolve spider source code
    const spec = site._drpy || {};
    let code;
    let baseUrl = spec.baseUrl || state.baseUrl;
    if (spec.kind === 'corpus') {
      code = fs.readFileSync(spec.file, 'utf8');
    } else if (spec.kind === 'url') {
      const r = await httpRequest(spec.url, { timeout: 15000 });
      if (r.statusCode >= 400) throw new Error(`下载蜘蛛源失败 HTTP ${r.statusCode}`);
      code = r.body.toString('utf8');
      baseUrl = spec.baseUrl || spec.url;
    } else {
      code = spec.code || '';
    }
    if (!code.trim()) throw new Error('蜘蛛源为空');

    const readyPromise = new Promise((resolve, reject) => {
      const onMsg = (msg) => {
        if (msg && msg.type === 'ready') {
          rec.fns = new Set(Object.keys(msg.fns || {}));
          cleanup();
          resolve();
        } else if (msg && msg.type === 'evalError') {
          cleanup();
          reject(new Error(msg.error));
        }
      };
      const cleanup = () => {
        worker.removeListener('message', onMsg);
        clearTimeout(timer);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('蜘蛛初始化超时'));
      }, 25000);
      worker.on('message', onMsg);
    });

    worker.postMessage({ type: 'eval', code, baseUrl, libCryptoJs: spec.kind === 'corpus' ? getCorpusCryptoJs() : '' });
    await readyPromise;
    return rec;
  })().catch((e) => {
    state.drpyWorkers.delete(key);
    try { worker.terminate(); } catch (err) {}
    throw e;
  });

  return rec;
}

function drpyCall(state, site, fnResolver, args, callTimeout) {
  return new Promise(async (resolve, reject) => { // eslint-disable-line no-async-promise-executor
    let rec;
    try {
      rec = getDrpyWorker(state, site);
      await rec.ready;
    } catch (e) {
      releaseDrpySlot();
      return reject(e);
    }
    const fn = fnResolver(rec.fns);
    const worker = rec.worker;
    const callId = ++rec.calls;
    // exactly one release per acquire: the success path used to leave the
    // timeout timer armed, which later double-released the slot and killed
    // a perfectly healthy worker ("蜘蛛执行超时" long after the call finished)
    let slotReleased = false;
    const releaseSlotOnce = () => {
      if (!slotReleased) { slotReleased = true; releaseDrpySlot(); }
    };
    const onMsg = (msg) => {
      if (msg && msg.type === 'result' && msg.callId === callId) {
        clearTimeout(timer);
        cleanup();
        rec.pending.delete(callId);
        releaseSlotOnce();
        if (msg.ok) {
          let value = msg.value;
          if (typeof value === 'string') {
            const parsed = tryJsonParse(value);
            if (parsed !== undefined) value = parsed;
          }
          resolve(value && typeof value === 'object' ? value : { list: [] });
        } else {
          reject(new Error(msg.error || '蜘蛛执行失败'));
        }
      }
    };
    const cleanup = () => {
      worker.removeListener('message', onMsg);
    };
    const timer = setTimeout(() => {
      cleanup();
      rec.pending.delete(callId);
      releaseSlotOnce();
      // sandbox wedged: kill it, next call rebuilds — but only if this record is
      // still the CURRENT one (a newer worker may have replaced it meanwhile)
      if (state.drpyWorkers.get(String(site.key)) === rec) {
        state.drpyWorkers.delete(String(site.key));
        try { worker.terminate(); } catch (e) {}
      }
      reject(new Error('蜘蛛执行超时（35s），已重置该站点'));
    }, callTimeout || DRPY_CALL_TIMEOUT);

    rec.pending.set(callId, { reject, timer, release: releaseSlotOnce });
    worker.on('message', onMsg);
    worker.postMessage({ type: 'call', fn, args, callId, timeout: DRPY_CALL_TIMEOUT - 5000 });
  });
}

async function drpyEngineCall(state, site, action, payload) {
  const isSearch = action === 'search';
  const argsFor = {
    init: [site.ext && typeof site.ext === 'object' ? site.ext : (typeof site.ext === 'string' && site.ext ? site.ext : {})],
    home: [true],
    category: [String(payload.tid || ''), Number(payload.pg) || 1, true, payload.extend || {}],
    detail: [String(payload.id || '')],
    play: [String(payload.flag || ''), String(payload.id || ''), ''],
    search: [String(payload.wd || ''), false, Number(payload.pg) || 1]
  };

  await acquireDrpySlot(isSearch);
  // fn fallback (drpy names vs quickjs main()-style names) resolved inside drpyCall
  // once the worker reports which functions the source actually defines.
  const altMap = {
    home: 'homeContent', category: 'categoryContent',
    detail: 'detailContent', play: 'playerContent', search: 'searchContent'
  };
  const searchBound = isSearch ? 12000 : DRPY_CALL_TIMEOUT;
  const out = await drpyCall(state, site, (fns) => {
    if (fns && fns.has(action)) return action;
    const alt = altMap[action];
    if (alt && fns && fns.has(alt)) return alt;
    return action;
  }, argsFor[action] || [], searchBound);
  if (out && typeof out === 'object') {
    if (out.header === undefined && out.headers !== undefined) out.header = out.headers;
  }
  return out || { list: [] };
}

/* ================================================================
 * Backend alias proxy (csp_* -> built-in nodejs spiders)
 * ================================================================ */
async function backendProxyCall(site, action, payload) {
  // upstreams rate-limit back-to-back SEARCHES on the same spider (a search
  // right after a previous search gets hung until their ~15s timeout). Only
  // searches are throttled — detail/play calls (browsing, episode switching)
  // must stay instant.
  if (action === 'search') {
    const SPIDER_MIN_GAP = 8000;
    const last = backendProxyCall._last || (backendProxyCall._last = new Map());
    const k = site._alias + ':' + action;
    const wait = SPIDER_MIN_GAP - (Date.now() - (last.get(k) || 0));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    last.set(k, Date.now());
  }
  // 引擎未就绪时先等待（最多 ~12s）而不是立即报错——冷启动 3~11s 内
  // 点击内置站点应表现为"稍等即出内容"
  let ok = await probeBackend();
  if (!ok) {
    for (let i = 0; i < 5 && !ok; i++) {
      await new Promise(r => setTimeout(r, 2500));
      ok = await probeBackend();
    }
  }
  if (!ok) throw new Error('本地引擎尚未就绪（正在启动，稍候重试）');
  const body = JSON.stringify(payload || {});
  const r = await httpRequest(`${backendUrl.replace(/\/$/, '')}/spider/${site._alias}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    timeout: 25000,
    allowLoopback: true
  });
  const obj = tryJsonParse(r.body.toString('utf8'));
  if (obj === undefined) throw new Error(`内置爬虫返回异常 (HTTP ${r.statusCode})`);
  // 后端 5xx 时 body 形如 {error:'Internal Server Error', message:'115 Cookie 未配置…'}：
  // 抛出 message（真实原因）而非返回对象——否则播放器只显示泛化的 error 字段
  if (obj && obj.error) throw new Error(String(obj.message || obj.error));
  return obj;
}

/* ================================================================
 * Lives engine
 * ================================================================ */
function channelToVod(gi, ci, ch) {
  return {
    vod_id: `g${gi}-${ci}`,
    vod_name: ch.name,
    vod_pic: ch.logo || '',
    vod_remarks: '直播'
  };
}

async function livesEngineCall(state, site, action, payload) {
  let groups;
  if (site._virtualLives) {
    groups = await getLives(state);
  } else {
    // a type:4 site with its own url
    if (!state.siteLives) state.siteLives = new Map();
    let g = state.siteLives.get(site.key);
    if (!g) {
      const res = await collectLiveGroups([{ name: site.name || '直播', url: site.api, ua: (site.ext && site.ext.ua) || '' }]);
      g = res.groups;
      state.siteLives.set(site.key, g);
    }
    groups = g;
  }
  if (!groups.length) throw new Error('直播源不可用（列表为空或格式不支持）');

  const PAGE = 60;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    const cls = groups.map((g, i) => ({ type_id: `g${i}`, type_name: g.name }));
    const first = groups[0];
    return { class: cls, list: first.channels.slice(0, PAGE).map((ch, ci) => channelToVod(0, ci, ch)) };
  }
  if (action === 'category') {
    const gi0 = parseInt(String(payload.tid || '').replace(/^g/, ''), 10) || 0;
    const gi = Math.min(gi0, groups.length - 1);
    const group = groups[gi];
    const pg = Number(payload.pg) || 1;
    const start = (pg - 1) * PAGE;
    return { list: group.channels.slice(start, start + PAGE).map((ch, ci) => channelToVod(gi, start + ci, ch)), pagecount: Math.ceil(group.channels.length / PAGE) };
  }
  if (action === 'detail') {
    const m = /^g(\d+)-(\d+)$/.exec(String(payload.id || ''));
    if (!m) throw new Error('无效的频道 id');
    const gi = parseInt(m[1], 10);
    const ci = parseInt(m[2], 10);
    const group = groups[gi];
    const ch = group && group.channels[ci];
    if (!ch) throw new Error('频道不存在');
    return {
      list: [{
        vod_id: payload.id,
        vod_name: ch.name,
        vod_pic: ch.logo || '',
        vod_remarks: group.name,
        type_name: group.name,
        vod_play_from: '直播',
        vod_play_url: `${ch.name}$${ch.url}`
      }]
    };
  }
  if (action === 'play') {
    const url = String(payload.id || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('无效的直播地址');
    return { url, header: {} };
  }
  if (action === 'search') {
    const wd = String(payload.wd || '').toLowerCase();
    const out = [];
    for (let gi = 0; gi < groups.length && out.length < 100; gi++) {
      groups[gi].channels.forEach((ch, ci) => {
        if (out.length < 100 && ch.name.toLowerCase().includes(wd)) out.push(channelToVod(gi, ci, ch));
      });
    }
    return { list: out };
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * Dispatcher
 * ================================================================ */
const ACTIONS = new Set(['init', 'home', 'category', 'detail', 'play', 'search']);

async function dispatchExtSpider(srcUrl, key, action, payload, abortToken) {
  // short-lived result cache: episode switching and re-opening a recently
  // watched item skip the multi-second upstream resolution entirely。
  // search 不缓存（时效性强，重复搜索必须实时）；play/detail 保留短期缓存
  const CACHE_TTL = { play: 120000, detail: 60000 };
  let __cacheKey = null;
  if (CACHE_TTL[action]) {
    dispatchExtSpider._cache = dispatchExtSpider._cache || new Map();
    // 缓存键必须含 pg：搜索/分类按页翻页时缺 pg 会 60s 内返回第 1 页缓存
    const ck = srcUrl + '|' + key + '|' + action + '|' + JSON.stringify([payload && payload.id, payload && payload.wd, payload && payload.flag, payload && payload.pg, payload && payload.extend]);
    const hit = dispatchExtSpider._cache.get(ck);
    if (hit && Date.now() - hit.at < CACHE_TTL[action] && !(abortToken && abortToken.stopped)) return hit.val;
    __cacheKey = ck;
  }
  const exec = async () => {
    if (!ACTIONS.has(action)) return { error: '未知操作: ' + action };
    let state;
    try {
      state = await getSource(srcUrl);
    } catch (e) {
      return { error: '加载配置源失败: ' + ((e && e.message) || e) };
    }
    const site = state.byKey.get(String(key));
    if (!site) return { error: '站点不存在（配置源可能已更新），请重新加载源' };

    const __stash = (val) => {
      if (__cacheKey && val && !val.error) {
        // 详情无选集不缓存：站点偶发限流/反爬变体会产出 metadata-only 详情
        // （实测同片半小时内忽有忽无），缓存住会让 60s 内的重试拿到同一份
        // 坏结果，播放器直接判死「没有可用线路」
        if (action === 'detail') {
          const v0 = val && Array.isArray(val.list) && val.list[0];
          if (!v0 || !v0.vod_play_url) return val;
        }
        dispatchExtSpider._cache.set(__cacheKey, { at: Date.now(), val });
      }
      return val;
    };
    if (abortToken && abortToken.stopped) return { error: '客户端已取消' };
    try {
      switch (site._engine) {
        case 'cms': return __stash(await cmsEngineCall(site, action, payload || {}));
        case 'appys': return __stash(await appysEngineCall(state, site, action, payload || {}));
        case 'drpy': return __stash(await drpyEngineCall(state, site, action, payload || {}));
        case 'backend': return __stash(await backendProxyCall(site, action, payload || {}));
        case 'pansoo': return __stash(await pansooEngineCall(site, action, payload || {}));
        case 'live': return __stash(await livesEngineCall(state, site, action, payload || {}));
        default:
          return __stash({ error: site._reason || '该站点在 Web 端不可用' });
      }
    } catch (e) {
      return { error: (e && e.message) || String(e) };
    }
  };
  // 并发合并：同一 detail/play 的重复请求（双击/多窗口）共享同一个执行
  // ——否则每个都完整跑一遍多秒级的上游解析（PanSoo 的 push 解析在
  // 会话饥饿时单次可达 55s，重复请求等于翻倍）
  if (__cacheKey) {
    dispatchExtSpider._inflight = dispatchExtSpider._inflight || new Map();
    const inflight = dispatchExtSpider._inflight.get(__cacheKey);
    if (inflight) return inflight;
    const p = exec().finally(() => dispatchExtSpider._inflight.delete(__cacheKey));
    dispatchExtSpider._inflight.set(__cacheKey, p);
    return p;
  }
  return exec();
}

/* ================================================================
 * HTTP endpoint handlers (wired by gateway.js)
 * ================================================================ */
function writeJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function handleConfigEndpoint(req, res, srcUrl, force) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const state = await getSource(srcUrl, force === '1');
    // Kick off lives collection but don't let a slow live server block the
    // dropdown: cap the wait, collection continues in the background.
    await Promise.race([
      getLives(state),
      new Promise((r) => setTimeout(r, 6000))
    ]);
    return writeJson(res, 200, {
      config: {
        sites: state.sites,
        lives: state.config.lives || [],
        parses: state.config.parses || []
      },
      stats: state.stats,
      warnings: state.warnings || []
    });
  } catch (e) {
    return writeJson(res, 200, { error: (e && e.message) || String(e) });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        req.destroy();
        return reject(new Error('请求体过大'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleSpiderEndpoint(req, res, srcUrl, key, action) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 src 参数' });
  let payload = {};
  try {
    const text = await readBody(req);
    if (text) payload = tryJsonParse(text) || {};
  } catch (e) { /* empty body is fine */ }
  const abortToken = { stopped: false };
  // 用 res 的 close 判定客户端断开：req 的 'close' 在 body 读完的
  // nextTick 即触发（Node 24 语义），监听挂上时事件早已错过——旧写法
  // 是死代码，弃掉的搜索会一直占用 drpy 槽位并打满上游
  res.on('close', () => { if (!res.writableEnded) abortToken.stopped = true; });
  const out = await dispatchExtSpider(srcUrl, key, action, payload, abortToken);
  if (!res.destroyed && !res.writableEnded) writeJson(res, 200, out);
  else if (!res.writableEnded) { try { res.end(); } catch (e) {} }
}

/** Plain (unannotated) config for the Android Dex bridge — strips our internal
 *  fields, restores original keys, drops the web-only virtual lives site. */
function buildPlainConfig(state) {
  const sites = state.sites
    .filter((s) => !s._virtualLives)
    .map((s) => {
      const out = {};
      for (const [k, v] of Object.entries(s)) {
        if (k.startsWith('_')) continue;
        out[k] = k === 'key' ? (s._origKey || v) : v;
      }
      return out;
    });
  return { ...state.config, sites };
}

async function handleConfigRawEndpoint(req, res, srcUrl) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const state = await getSource(srcUrl);
    const plain = buildPlainConfig(state);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    return res.end(JSON.stringify(plain));
  } catch (e) {
    return writeJson(res, 500, { error: (e && e.message) || String(e) });
  }
}

/** 内置 JS 语料库信息（原 /api/ext/dex_bridge 的 GET 分支，桥移除后保留语料计数） */
function handleCorpusInfoEndpoint(req, res) {
  let corpusCount = 0;
  try { corpusCount = getCorpusRegistry().entries.length; } catch (e) {}
  return writeJson(res, 200, { corpusCount, corpusUrl: CORPUS_URL });
}

/** Merged m3u playlist of a source's lives, for external players (VLC etc). */
async function handleLivesM3uEndpoint(req, res, srcUrl) {
  if (!srcUrl) return writeJson(res, 400, { error: '缺少 url 参数' });
  try {
    const state = await getSource(srcUrl);
    const groups = await getLives(state);
    const lines = ['#EXTM3U'];
    for (const g of groups) {
      for (const ch of g.channels) {
        lines.push(`#EXTINF:-1 group-title="${g.name.replace(/"/g, '')}" tvg-logo="${ch.logo || ''}",${ch.name}`);
        lines.push(ch.url);
      }
    }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    return res.end(lines.join('\n'));
  } catch (e) {
    return writeJson(res, 500, { error: (e && e.message) || String(e) });
  }
}

module.exports = {
  init,
  httpRequest,
  fetchTVBoxConfig,
  parseConfigBuffer,
  cleanJsonText,
  dispatchExtSpider,
  handleConfigEndpoint,
  handleSpiderEndpoint,
  handleConfigRawEndpoint,
  handleCorpusInfoEndpoint,
  handleLivesM3uEndpoint,
  parseM3UChannels,
  parseTxtChannels,
  _internal: { buildState, resolveSiteEngine, getLives, collectLiveGroups, getSource, buildPlainConfig }
};
