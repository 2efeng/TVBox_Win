/**
 * TVBox Win — 后端引擎桥
 * 以纯 Node 子进程承载原 index.js 后端 bundle（CatVodSpiderios，零 npm 依赖），
 * 崩溃自动重启；stdout/stderr 管道到 logs/backend.log（打包后无控制台也能看引擎日志）。
 */
const childProcess = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const BACKEND_PORT = Number(process.env.TVBOX_WIN_BACKEND_PORT) || 9989;
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;

let proc = null;
let stopping = false;
let restartTimer = null;
let opts = { dataRoot: '.' };
let startCount = 0;

function init(o) {
  opts = o || opts;
}

function backendScript() {
  // 打包后（asar 内）也可加载；dev 下为 backend/index.js
  return path.join(__dirname, '..', 'backend', 'index.js');
}

let logStream = null;
function ensureLogStream(dataDir) {
  if (logStream) return logStream;
  try {
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    logStream = fs.createWriteStream(path.join(dataDir, 'logs', 'backend.log'), { flags: 'a' });
  } catch (e) { logStream = null; }
  return logStream;
}

function spawnBackend() {
  if (stopping) return;
  startCount++;
  const dataDir = opts.dataRoot;
  try { fs.mkdirSync(path.join(dataDir, 'vod_cache'), { recursive: true }); } catch (e) {}
  try { fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true }); } catch (e) {}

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

  // 引擎 stdout/stderr → logs/backend.log
  const ls = ensureLogStream(dataDir);
  if (ls) {
    try { proc.stdout.pipe(ls, { end: false }); proc.stderr.pipe(ls, { end: false }); } catch (e) {}
  }

  proc.on('exit', (code) => {
    console.log(`[BackendBridge] backend exited code=${code}`);
    proc = null;
    if (!stopping) {
      restartTimer = setTimeout(spawnBackend, 2000);
    }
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
