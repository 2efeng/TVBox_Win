/**
 * TVBox Win — 后端引擎桥
 * 以纯 Node 子进程承载原 index.js 后端 bundle（CatVodSpiderios，零 npm 依赖），
 * 崩溃自动重启（指数退避 + 快速连续崩溃熔断）；stdout/stderr 管道到
 * logs/backend.log（5MB 轮转，保留 1 份历史；打包后无控制台也能看引擎日志）。
 */
const childProcess = require('child_process');
const http = require('http');
const net = require('net');
const tls = require('tls');
const path = require('path');
const fs = require('fs');

const BACKEND_PORT = Number(process.env.TVBOX_WIN_BACKEND_PORT) || 9989;
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;

const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

let proc = null;
let stopping = false;
let restartTimer = null;
let opts = { dataRoot: '.' };
let startCount = 0;
// 退避状态：2s 起、每次崩溃 ×2、上限 30s；稳定运行 60s 后归零。
// 连续快速崩溃 8 次进入熔断观察（30s 一次），避免每 2 秒永久 spawn 循环烧 CPU。
let backoffMs = 2000;
let rapidCrashes = 0;

function init(o) {
  opts = o || opts;
}

function backendScript() {
  // dev：backend/index.js；打包：main 位于 app.asar 内，而 backend 以
  // ELECTRON_RUN_AS_NODE 纯 Node 子进程运行——读不了 asar 虚拟路径，
  // electron-builder 已将 backend/** 解包到 app.asar.unpacked，换算真实路径
  return path.join(__dirname, '..', 'backend', 'index.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

let logStream = null;
let logRotateTimer = null;
function logFileOf(dataDir) { return path.join(dataDir, 'logs', 'backend.log'); }
function ensureLogStream(dataDir) {
  if (logStream) return logStream;
  try {
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    logStream = fs.createWriteStream(logFileOf(dataDir), { flags: 'a' });
  } catch (e) { logStream = null; }
  return logStream;
}
/** 5MB 轮转：copy 为 .1 后重建流并重接管当前子进程输出（仅进程存活期间有 pipe，开销可忽略） */
function startLogRotation(dataDir) {
  if (logRotateTimer) return;
  logRotateTimer = setInterval(() => {
    try {
      const f = logFileOf(dataDir);
      if (!fs.existsSync(f) || fs.statSync(f).size < LOG_ROTATE_BYTES) return;
      const hadProc = proc && !proc.killed;
      if (logStream) { try { logStream.end(); } catch (e) {} logStream = null; }
      try { fs.copyFileSync(f, f + '.1'); } catch (e) {}
      try { fs.unlinkSync(f); } catch (e) {}
      if (hadProc && proc && proc.stdout) {
        const ls = ensureLogStream(dataDir);
        if (ls) {
          try { proc.stdout.pipe(ls, { end: false }); proc.stderr.pipe(ls, { end: false }); } catch (e) {}
        }
      }
    } catch (e) {}
  }, 60e3);
  logRotateTimer.unref();
}

/**
 * 出网代理解析（async，每次 spawn 重探，结果仅本次使用）：
 *   1. 环境变量 TVBOX_OUTBOUND_PROXY（off/none/0 = 强制关闭）
 *   2. Windows 系统代理（ProxyEnable=1 时取 ProxyServer）
 *   3. 常见本机代理端口功能探测（对 drive.quark.cn:443 发 CONNECT，2xx 才认）
 * 部分 ISP/网络下网盘 API 直连 TLS 被掐断而本机代理是通的（实测
 * 2026-11-10 起 drive-pc.quark.cn 直连握手失败），后端 bundle 的 HTTP
 * 客户端不认 HTTP(S)_PROXY 环境变量，只能注入 proxy-preload 接管。
 */
function readSystemProxy() {
  return new Promise((resolve) => {
    childProcess.exec(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /v ProxyServer',
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
      (err, out) => {
        if (err) return resolve(null);
        try {
          const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
          const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/);
          if (enabled && m) {
            const addr = m[1].includes('=') ? m[1].split(';').map((s) => s.split('=')).find(([k]) => /^https?$/i.test(k || '')) : null;
            const hostPort = addr ? addr[1] : m[1];
            if (hostPort && /^\d+\.\d+\.\d+\.\d+:\d+$|^\[?[^\]]+\]?:\d+$/.test(hostPort)) return resolve(`http://${hostPort}`);
          }
        } catch (e) {}
        resolve(null);
      }
    );
  });
}

function testProxyViaConnect(proxyUrl, testHost, testPort, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(proxyUrl); } catch (e) { return resolve(false); }
    const req = http.request({
      host: u.hostname, port: Number(u.port) || 80, method: 'CONNECT',
      path: `${testHost}:${testPort}`, headers: { Host: `${testHost}:${testPort}` }
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
    req.once('connect', (res) => { req.destroy(); resolve(res.statusCode === 200); });
    req.once('error', () => resolve(false));
    req.end();
  });
}

/** 直连 TLS 握手可达性——必须真握手：本故障模式恰是 TCP 通、TLS 握手被重置 */
function testDirectTls(host, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; try { sock.destroy(); } catch (e) {} resolve(ok); };
    const sock = tls.connect({ host, port: 443, servername: host }, () => done(true));
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('error', () => done(false));
  });
}

const PROXY_PROBE_PORTS = ['7897', '7890', '7899', '10809', '7891'];
// 探测结果 5 分钟缓存：崩溃重启循环里每次重探最坏 ~14.5s（reg 3s +
// 6 端口各 3s），叠在退避上会拉长「本地服务未响应」窗口
let _proxyCache = { at: 0, val: undefined };
async function resolveOutboundProxy() {
  if (_proxyCache.val !== undefined && Date.now() - _proxyCache.at < 5 * 60e3) return _proxyCache.val;
  let result = null;
  const envSet = String(process.env.TVBOX_OUTBOUND_PROXY || '').trim();
  if (/^(off|none|0)$/i.test(envSet)) {
    result = null;
  } else if (envSet) {
    result = envSet;
  } else {
    // 代理优先：网盘直连阻断是间歇性的（实测同一天内通断反复），只在
    // spawn 时探测一次直连会撞上「探测时通、播放时断」。只要本机有可用
    // 代理就一直走它（Clash 规则模式对网盘要么走可用节点要么其直连，
    // 两种都优于裸直连）；没有可用代理才裸直连。
    const testHost = 'drive-pc.quark.cn';
    const candidates = [];
    const sys = await readSystemProxy();
    if (sys) candidates.push(sys);
    for (const p of PROXY_PROBE_PORTS) candidates.push(`http://127.0.0.1:${p}`);
    for (const c of candidates) {
      if (await testProxyViaConnect(c, testHost, 443)) {
        console.log(`[BackendBridge] 出网代理: ${c}（网盘域名走此代理）`);
        result = c;
        break;
      }
    }
    if (!result && await testDirectTls(testHost)) console.log('[BackendBridge] 无可用本机代理，网盘域名直连');
  }
  _proxyCache = { at: Date.now(), val: result };
  return result;
}

let resolvedProxy;   // undefined=未解析 null=不用代理 string=代理地址
function preloadScript() {
  return path.join(__dirname, '..', 'lib', 'proxy-preload.js')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

// 站点域名别名：后端 bundle 烧死的轮换域名失效时透明改连活域名。
// 内置已知失效项；<dataRoot>/host-alias.json（{"旧域名":"新域名"}）可
// 增改——站点再换域名时改数据文件即可，无需重新打包
const BUILTIN_HOST_ALIAS = {
  // 玩偶哥哥(muou)轮换域名：供应商远程配置（墨迹图床假JPG）当前值——
  // 服务器 198.44.181.178 按 IP 过滤非家宽出口，需路由可直达时才可用
  '123.666291.xyz': '333.333291.xyz'
};
// 真连旁路域名后缀：不走系统 DNS（Clash fake-ip → TUN 节点出境被站点
// 按 IP 拒），由预载 DoH 解析真实 IP 直连（配合 OS 静态路由走物理网卡）。
// 注意轮换交替更换二级域：123.666291 / 333.333291 / 666.666291 分属
// 666291.xyz 与 333291.xyz 两个注册域，都要列上
const BUILTIN_DIRECT_BYPASS = ['333291.xyz', '666291.xyz', 'muoua.top'];
function readHostAlias(dataDir) {
  const merged = { ...BUILTIN_HOST_ALIAS };
  try {
    const f = path.join(dataDir, 'host-alias.json');
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const [k, v] of Object.entries(j || {})) {
        if (typeof k === 'string' && typeof v === 'string') merged[k.trim().toLowerCase()] = v.trim().toLowerCase();
      }
    }
  } catch (e) {}
  return Object.entries(merged).map(([o, n]) => `${o}=${n}`).join(',');
}
function readDirectBypass(dataDir) {
  const list = [...BUILTIN_DIRECT_BYPASS];
  try {
    const f = path.join(dataDir, 'direct-bypass.json');
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(j)) for (const v of j) if (typeof v === 'string' && v.trim()) list.push(v.trim().toLowerCase());
    }
  } catch (e) {}
  return [...new Set(list)].join(',');
}

function spawnBackend() {
  if (stopping) return;
  startCount++;
  const dataDir = opts.dataRoot;
  try { fs.mkdirSync(path.join(dataDir, 'vod_cache'), { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true }); } catch (e) {}

  // 真连旁路路由维护与后端启动并行（UAC 等待不阻塞；旁路站点的首次
  // 请求可能在路由就绪前失败，重试即通）
  ensureDirectBypassRoutes(readDirectBypass(dataDir)).catch(() => {});
  resolveOutboundProxy().then((proxy) => { resolvedProxy = proxy; doSpawn(); })
    .catch(() => { resolvedProxy = null; doSpawn(); });
}

// ---------- 真连旁路路由自动维护（跨机器可用） ----------
// 站点按出口 IP 过滤：被 Clash TUN 接管的机器上默认路径从节点出境被拒。
// 每次启动：DoH 解析旁路域名的真实 IP → 探测直连可达性 →
//   可达（普通电脑/无 TUN）：什么都不做，零打扰
//   不可达（TUN 劫持）：自动找物理网关，route add /32（必要时弹一次
//   UAC）把这些 IP 钉到物理网卡。路由已存在/网关未变时不重复弹窗
const dnsRouteCache = new Map();   // host -> { ips, at }
function dohLookup(host) {
  const hit = dnsRouteCache.get(host);
  if (hit && Date.now() - hit.at < 5 * 60e3) return Promise.resolve(hit.ips);
  return new Promise((resolve) => {
    const req = https.get({
      host: '223.5.5.5', path: `/resolve?name=${encodeURIComponent(host)}&type=A`,
      headers: { accept: 'application/dns-json' }, timeout: 4000
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try {
          const ips = ((JSON.parse(d).Answer) || []).filter((x) => x.type === 1).map((x) => x.data);
          dnsRouteCache.set(host, { ips, at: Date.now() });
          resolve(ips);
        } catch (e) { resolve([]); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.on('error', () => resolve([]));
  });
}

function tcpProbe(ip, port, timeoutMs = 3000, sniHost) {
  // 必须做真 TLS 握手：目标站点「收 TCP、晾 TLS」按 IP 过滤——纯 TCP 探测
  // 经代理节点会误判可达（实测节点路径 TCP 通、TLS 被服务器晾死）。
  // SNI 用域名而非 IP（IP 做 SNI 可能被正常服务器拒，导致每次启动误判）
  return new Promise((resolve) => {
    let settled = false;
    let s;
    const done = (ok) => { if (settled) return; settled = true; try { s.destroy(); } catch (e) {} resolve(ok); };
    s = tls.connect({ host: ip, port, servername: sniHost || ip, rejectUnauthorized: false }, () => done(true));
    s.setTimeout(timeoutMs, () => done(false));
    s.once('error', () => done(false));
  });
}

/** 找物理网关（排除 TUN/虚拟网卡）：返回 {gw, iface} 或 null */
function findPhysicalGateway() {
  return new Promise((resolve) => {
    childProcess.exec('route print -4 0.0.0.0', { encoding: 'utf8', timeout: 5000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      try {
        const lines = out.split(/\r?\n/);
        let inDefault = false;
        for (const line of lines) {
          if (/^\s*0\.0\.0\.0\s+0\.0\.0\.0/.test(line)) {
            const parts = line.trim().split(/\s+/);
            const gw = parts[2], iface = parts[3];
            if (!gw || !/^\d+\.\d+\.\d+\.\d+$/.test(gw)) continue;
            // TUN 特征：fake-ip 网段网关、或网关/接口名含代理关键字
            if (/^198\.18\./.test(gw) || /^169\.254\./.test(gw)) continue;
            const ctx = line + ' ' + (lines[lines.indexOf(line) + 1] || '');
            return resolve({ gw, iface: iface || '' });
          }
        }
      } catch (e) {}
      resolve(null);
    });
  });
}

function routeInfo(ip) {
  // 返回该 /32 路由当前指向的网关，无路由返回 null
  return new Promise((resolve) => {
    childProcess.exec(`route print ${ip}`, { encoding: 'utf8', timeout: 5000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      const m = out.match(new RegExp(ip.replace(/\./g, '\\.') + '\\s+255\\.255\\.255\\.255\\s+(\\d+\\.\\d+\\.\\d+\\.\\d+)'));
      resolve(m ? m[1] : null);
    });
  });
}

function addRouteElevated(ip, gw) {
  return new Promise((resolve) => {
    // 先试直接加（当前进程可能有权限）；失败再 UAC
    childProcess.exec(`route add ${ip} mask 255.255.255.255 ${gw} metric 1`, { timeout: 5000, windowsHide: true }, (err) => {
      if (!err) return resolve(true);
      console.log(`[BackendBridge] 真连旁路需提权加路由 ${ip} → ${gw}（弹一次 UAC）`);
      childProcess.exec(
        `powershell -NoProfile -Command "Start-Process route -ArgumentList '-p','add','${ip}','mask','255.255.255.255','${gw}','metric','1' -Verb RunAs -Wait"`,
        { timeout: 60000, windowsHide: true },
        async () => {
          await new Promise((r) => setTimeout(r, 1000));
          resolve((await routeInfo(ip)) === gw);
        }
      );
    });
  });
}

async function ensureDirectBypassRoutes(bypassCsv) {
  const suffixes = String(bypassCsv || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!suffixes.length) return;
  // 旁路表是域名后缀，DoH 需要具体主机名：别名目标 + 已知轮换样例
  const hosts = [];
  for (const pair of readHostAlias(opts.dataRoot).split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) hosts.push(pair.slice(eq + 1));
  }
  for (const h of ['333.333291.xyz', '666.666291.xyz', 'www.muoua.top']) {
    if (suffixes.some((sfx) => h === sfx || h.endsWith('.' + sfx))) hosts.push(h);
  }
  const ips = new Map();   // ip -> sni 域名
  await Promise.all([...new Set(hosts)].map(async (h) => { for (const ip of await dohLookup(h)) ips.set(ip, h); }));
  if (!ips.size) return;
  // 并行真握手探测：全部可达（普通电脑/无 TUN）零打扰，直接返回
  const entries = [...ips.entries()];
  const reach = await Promise.all(entries.map(([ip, h]) => tcpProbe(ip, 443, 3000, h)));
  const blocked = entries.filter((_, i) => !reach[i]).map(([ip]) => ip);
  if (!blocked.length) return;
  const gwInfo = await findPhysicalGateway();
  if (!gwInfo) { console.log('[BackendBridge] 未找到物理网关，真连旁路路由未加'); return; }
  for (const ip of blocked) {
    // 换网后旧路由指向失效网关：删除重加（route change 需同权限，直接 delete+add）
    const cur = await routeInfo(ip);
    if (cur === gwInfo.gw) continue;             // 路由已指向当前网关（刚加过/仍有效路径之外的情形）
    if (cur) {
      await new Promise((r) => childProcess.exec(`route delete ${ip}`, { timeout: 5000, windowsHide: true }, () => r()));
      try { childProcess.exec(`powershell -NoProfile -Command "Start-Process route -ArgumentList 'delete','${ip}' -Verb RunAs -Wait"`, { timeout: 60000, windowsHide: true }, () => {}); } catch (e) {}
    }
    const ok = await addRouteElevated(ip, gwInfo.gw);
    console.log(`[BackendBridge] 真连旁路路由 ${ip} → ${gwInfo.gw}: ${ok ? 'OK' : '失败'}`);
  }
}

function doSpawn() {
  if (stopping) return;   // 代理解析期间应用正在退出：不再拉起
  const dataDir = opts.dataRoot;
  const spawnedAt = Date.now();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(BACKEND_PORT),
    HOST: '127.0.0.1',
    NODE_PATH: dataDir
  };
  const hostAlias = readHostAlias(dataDir);
  if (hostAlias) env.TVBOX_HOST_ALIAS = hostAlias;
  const directBypass = readDirectBypass(dataDir);
  if (directBypass) env.TVBOX_DIRECT_BYPASS = directBypass;
  if (resolvedProxy) {
    env.TVBOX_OUTBOUND_PROXY = resolvedProxy;
    env.NO_PROXY = `${env.NO_PROXY ? env.NO_PROXY + ',' : ''}localhost,127.0.0.1,::1`;
  }
  // ELECTRON_RUN_AS_NODE=1：打包后 process.execPath 是 electron.exe，
  // 加此变量使其以纯 Node 模式运行后端脚本（dev/prod 行为一致）。
  // --require 作为进程参数而非 NODE_OPTIONS 传递：NODE_OPTIONS 的解析器
  // 会吃掉路径里的反斜杠（实测 E:\Tools\... → E:Tools...，预载加载失败
  // 后端崩溃循环），spawn 的 argv 不经解析、含空格路径也安全
  // 域名别名/真连旁路/代理相互独立：有任一项就要注入预载
  const needPreload = !!resolvedProxy || !!hostAlias || !!directBypass;
  const args = needPreload ? ['--require', preloadScript(), backendScript()] : [backendScript()];
  proc = childProcess.spawn(process.execPath, args, {
    cwd: dataDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env
  });

  console.log(`[BackendBridge] backend spawned (#${startCount}) port=${BACKEND_PORT}`);

  // 引擎 stdout/stderr → logs/backend.log（5MB 轮转）
  const ls = ensureLogStream(dataDir);
  if (ls) {
    try { proc.stdout.pipe(ls, { end: false }); proc.stderr.pipe(ls, { end: false }); } catch (e) {}
  }
  startLogRotation(dataDir);

  proc.on('exit', (code) => {
    console.log(`[BackendBridge] backend exited code=${code} lived=${Math.round((Date.now() - spawnedAt) / 1000)}s restartIn=${backoffMs}ms`);
    proc = null;
    if (stopping) return;

    // 稳定运行 60s 后退避归零；快速连续崩溃则指数递增
    if (Date.now() - spawnedAt > 60e3) {
      backoffMs = 2000;
      rapidCrashes = 0;
    } else {
      rapidCrashes++;
      backoffMs = Math.min(backoffMs * 2, 30e3);
    }
    let delay = backoffMs;
    if (rapidCrashes >= 8) {
      // 熔断观察期：大概率是端口被残留进程占用或环境异常，降频到 30s 重试
      delay = 30e3;
      if (rapidCrashes === 8) console.error(`[BackendBridge] 连续快速崩溃 ${rapidCrashes} 次，进入 30s 熔断观察（可运行「停止.bat」清理残留进程）`);
    }
    restartTimer = setTimeout(spawnBackend, delay);
  });
  proc.on('error', (err) => {
    console.error('[BackendBridge] spawn error:', err.message);
  });
}

function start() {
  stopping = false;
  spawnBackend();
}

function stop() {
  stopping = true;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (proc) {
    try { proc.kill(); } catch (e) {}
    proc = null;
  }
}

function healthCheck(timeout = 1200) {
  return new Promise((resolve) => {
    const req = http.get(`${BACKEND_URL}/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeout, () => { req.destroy(); resolve(false); });
  });
}

async function waitReady(maxMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (await healthCheck(1000)) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

module.exports = { init, start, stop, healthCheck, waitReady, BACKEND_URL, BACKEND_PORT };
