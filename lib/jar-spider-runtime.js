/**
 * TVBox Win — 安卓 jar 爬虫桌面运行时
 *
 * 突破 TVBox JSON 订阅中 csp_* jar 站点的限制：不再需要模拟器/手机跑
 * Dex 桥，直接在本机 JVM 上运行爬虫 jar：
 *   1. 下载配置顶层 spider 字段指向的 jar（常伪装成图片，`;md5;hash` 后缀）
 *   2. dex2jar 转换 classes.dex → JVM 字节码（tools/dex2jar，1.1MB 子集）
 *   3. ASM 重算 StackMapTable 帧（dex2jar 产物缺帧，现代 JVM 校验必炸）
 *   4. 常驻 SpiderHost 子进程（HTTP: /spider/<Cls>/<action>）
 * 转换结果按 md5 缓存于 dataRoot/jar_cache/。
 * 前置条件：本机安装 Java 8+（java 在 PATH）。
 */
const { spawn, execFile } = require('child_process');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const D2J_MAIN = 'com.googlecode.dex2jar.tools.Dex2jarCmd';
const HOST_PORT = Number(process.env.TVBOX_JARHOST_PORT) || 9987;

let _opts = { dataRoot: '.' };
function init(o) { _opts = { ..._opts, ...o }; }

function toolsDir(...p) {
  // 打包后 lib 位于 app.asar 内，而 tools 由 java 子进程读取（读不了 asar 虚拟路径），
  // electron-builder 已将 tools/** 解包到 app.asar.unpacked——做同 backend 的路径换算
  return path.join(__dirname, '..', 'tools', ...p)
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}
function jarCacheDir(hash) { return path.join(_opts.dataRoot, 'jar_cache', hash); }

/** classpath 拼接（Windows 分号 / POSIX 冒号） */
function cp(items) { return items.join(path.delimiter); }
function d2jClasspath() {
  const dir = toolsDir('dex2jar', 'lib');
  return cp(fs.readdirSync(dir).filter(f => f.endsWith('.jar')).map(f => path.join(dir, f)));
}

// ---------- java 检测 ----------
let _javaPromise = null;
function javaAvailable() {
  if (_javaPromise) return _javaPromise;
  _javaPromise = new Promise((resolve) => {
    try {
      execFile('java', ['-version'], { timeout: 8000, windowsHide: true }, (err) => resolve(!err));
    } catch (e) { resolve(false); }
  });
  return _javaPromise;
}

function runJava(classpath, main, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn('java', ['-cp', classpath, main, ...args], { windowsHide: true });
    let err = '';
    let timer = setTimeout(() => { try { p.kill(); } catch (e) {} reject(new Error('java 执行超时')); }, timeoutMs);
    p.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error('java exit ' + code + ': ' + err.slice(-400)));
    });
  });
}

// ---------- 下载 ----------
function download(urlStr, maxBytes) {
  return new Promise((resolve, reject) => {
    const redirects = { n: 0 };
    const get = (u) => {
      if (redirects.n++ > 5) return reject(new Error('redirect loop'));
      const lib = u.startsWith('https:') ? https : http;
      const req = lib.get(u, { timeout: 30000, headers: { 'User-Agent': 'okhttp/4.12.0' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return get(new URL(res.headers.location, u).href);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        const chunks = [];
        let size = 0;
        res.on('data', c => { size += c.length; if (size > (maxBytes || 64 * 1024 * 1024)) { req.destroy(); return reject(new Error('jar 超过大小上限')); } chunks.push(c); });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('下载超时')); });
    };
    get(urlStr);
  });
}

// ---------- 转换（带缓存） ----------
const _converting = new Map();   // hash → Promise<fixedJarPath>
/** spiderSpec 原始形如 "https://…jpg;md5;abcdef"（TVBox 标准） */
function parseSpiderSpec(spec) {
  const parts = String(spec || '').split(';');
  return { url: parts[0].trim(), md5: (parts[1] === 'md5' && parts[2]) ? parts[2].trim() : '' };
}

function ensureConverted(spec) {
  // spec 已是 {url, md5}（buildState 解析）；兼容原始 "url;md5;hash" 字符串
  if (typeof spec === 'string') spec = parseSpiderSpec(spec);
  const { url, md5 } = spec;
  if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error('spider jar 地址无效'));
  const hash = md5 || crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
  const dir = jarCacheDir(hash);
  const fixed = path.join(dir, 'fixed.jar');
  if (fs.existsSync(fixed)) return Promise.resolve(fixed);
  if (_converting.has(hash)) return _converting.get(hash);

  const job = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const raw = path.join(dir, 'raw.jar');
    const buf = await download(url);
    if (md5 && crypto.createHash('md5').update(buf).digest('hex') !== md5.toLowerCase()) {
      // md5 不符仍继续尝试（上游可能懒更新校验值），但落盘名区分
      fs.writeFileSync(raw + '.md5mismatch', buf);
    } else {
      fs.writeFileSync(raw, buf);
    }
    const src = fs.existsSync(raw) ? raw : raw + '.md5mismatch';
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('spider jar 不是 ZIP 格式');
    const conv = path.join(dir, 'conv.jar');
    const d2jCp = d2jClasspath();
    await runJava(d2jCp, D2J_MAIN, ['-f', '-o', conv, src], 120000);
    // 帧修复（ASM 来自 dex2jar lib）
    const fixCp = cp([toolsDir('spiderhost', 'FrameFixer.jar'), d2jCp]);
    await runJava(fixCp, 'FrameFixer', [conv, fixed], 120000);
    return fixed;
  })().finally(() => _converting.delete(hash));
  _converting.set(hash, job);
  return job;
}

// ---------- 宿主进程 ----------
const _host = { proc: null, port: 0, jar: '', ready: null, restarts: 0 };

function hostHealth(port, timeout = 1500) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function stopHost() {
  if (_host.proc) { try { _host.proc.kill(); } catch (e) {} }
  _host.proc = null; _host.port = 0; _host.jar = ''; _host.ready = null;
}

async function ensureHost(fixedJar) {
  if (_host.proc && _host.jar === fixedJar && _host.port && await hostHealth(_host.port)) {
    return _host.port;
  }
  stopHost();
  if (_host.restarts > 20) throw new Error('jar 宿主重启次数过多，已停止自动拉起');
  let port = HOST_PORT;
  for (let i = 0; i < 5; i++) {
    if (!(await hostHealth(port))) break;   // 端口空闲
    port++;
  }
  const proc = spawn('java', [
    '-cp', toolsDir('spiderhost', 'SpiderHost.jar') + path.delimiter + path.join(toolsDir('spiderhost', 'lib'), '*'),
    'SpiderHost', '--port', String(port), '--jar', fixedJar
  ], { cwd: toolsDir('spiderhost'), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  _host.proc = proc;
  _host.jar = fixedJar;
  _host.port = port;
  _host.restarts++;
  proc.on('exit', () => { _host.proc = null; _host.ready = null; });
  // 就绪等待
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (await hostHealth(port)) {
      _host.restarts = 0;
      return port;
    }
    if (proc.exitCode != null) break;
  }
  throw new Error('jar 宿主启动失败（需要本机安装 Java 运行时）');
}

// ---------- 调用 ----------
const _inited = new Map();   // cls|extHash → true

function httpPostJson(port, urlPath, obj, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(obj);
    const req = http.request(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(text)); } catch (e) { resolve({ error: '宿主返回非 JSON: ' + text.slice(0, 120) }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('jar 爬虫调用超时')); });
    req.end(body);
  });
}

/**
 * 调用 jar 爬虫。state._jarSpec 来自配置顶层 spider 字段。
 * 返回 TVBox 结构（{list/class/...}）或 {error}
 */
async function jarSpiderCall(state, site, action, payload) {
  if (!(await javaAvailable())) {
    return { error: '该站点需要 Java 运行时（java.com 免费下载安装后重启应用即可）' };
  }
  const spec = state.jarSpec;   // buildState 已解析为 {url, md5}
  if (!spec || !spec.url || !/^https?:\/\//i.test(spec.url)) return { error: '该配置未提供有效的 spider jar' };
  const cls = site._jarCls;
  const ext = site._jarExt || '';
  let fixed;
  try {
    fixed = await ensureConverted(spec);
  } catch (e) {
    return { error: 'jar 准备失败: ' + (e.message || e) };
  }
  let port;
  try {
    port = await ensureHost(fixed);
  } catch (e) {
    return { error: e.message || String(e) };
  }
  // init 一次（ext 变化时重新 init）
  const initKey = cls + '|' + crypto.createHash('sha1').update(ext).digest('hex').slice(0, 12);
  if (!_inited.has(initKey)) {
    const r = await httpPostJson(port, `/spider/${cls}/init`, { ext }, 45000);
    if (r && r.error) return r;
    _inited.set(initKey, true);
  }
  let path2 = `/spider/${cls}/${action}`;
  let body = payload || {};
  if (action === 'home') body = { filter: true };
  if (action === 'category') body = { tid: String(payload.tid || ''), pg: String(payload.pg || 1), filter: true, extend: payload.extend || {} };
  if (action === 'detail') body = { ids: [String(payload.id || '')] };
  if (action === 'search') body = { key: String(payload.wd || ''), quick: false };
  if (action === 'play') body = { flag: String(payload.flag || ''), id: String(payload.id || ''), vipFlags: [] };
  const out = await httpPostJson(port, path2, body, action === 'play' ? 90000 : 60000);
  // 蜘蛛代理流改写：jar 返回 http://127.0.0.1:-1/proxy?do=xxx（TVBox 由宿主代发）
  if (out && action === 'play') {
    const fix = (u) => (typeof u === 'string'
      ? u.replace(/^http:\/\/127\.0\.0\.1:-?\d+\/proxy\b/, `http://127.0.0.1:${port}/proxy`)
      : u);
    if (typeof out.url === 'string') out.url = fix(out.url);
    else if (Array.isArray(out.url) && out.url.length) out.url[out.url.length - 1] = fix(out.url[out.url.length - 1]);
  }
  return out;
}

function stop() { stopHost(); }

module.exports = { init, jarSpiderCall, javaAvailable, parseSpiderSpec, stop };
