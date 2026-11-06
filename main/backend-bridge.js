/**
 * TVBox Win — 后端引擎桥
 * 以纯 Node 子进程承载原 index.js 后端 bundle（CatVodSpiderios，零 npm 依赖），
 * 崩溃自动重启（指数退避 + 快速连续崩溃熔断）；stdout/stderr 管道到
 * logs/backend.log（5MB 轮转，保留 1 份历史；打包后无控制台也能看引擎日志）。
 */
const childProcess = require('child_process');
const http = require('http');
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

function spawnBackend() {
  if (stopping) return;
  startCount++;
  const dataDir = opts.dataRoot;
  try { fs.mkdirSync(path.join(dataDir, 'vod_cache'), { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true }); } catch (e) {}

  const spawnedAt = Date.now();
  // ELECTRON_RUN_AS_NODE=1：打包后 process.execPath 是 electron.exe，
  // 加此变量使其以纯 Node 模式运行后端脚本（dev/prod 行为一致）
  proc = childProcess.spawn(process.execPath, [backendScript()], {
    cwd: dataDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(BACKEND_PORT),
      HOST: '127.0.0.1',
      NODE_PATH: dataDir
    }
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
