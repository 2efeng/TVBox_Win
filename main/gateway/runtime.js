// 网关只监听一个回环端口。绑定成功后才读取 port，所有回环 URL 走同一入口。
const fs = require('fs');
const path = require('path');
const { redact, createStreamStats } = require('../diagnostics');
const { BACKEND_URL, BACKEND_PORT } = require('../backend-bridge');

const PREFERRED_PORT = Number(process.env.TVBOX_WIN_PORT) || 8990;
const serverInfo = { port: PREFERRED_PORT };
const runtime = {
  dataRoot: '.', streamBytes: 0,
  streamStats: createStreamStats(stats => console.log('[Stream] ' + JSON.stringify(stats)))
};
const gatewayURL = () => 'http://127.0.0.1:' + serverInfo.port;

function streamURL(target, headers, continuous = false) {
  const route = continuous ? '/api/stream/continuous' : '/api/stream';
  return gatewayURL() + route + '?url=' + encodeURIComponent(target) + '&headers=' + encodeURIComponent(headers || '{}');
}

/** 判定：目标 URL 是否为后端推流地址（任意蜘蛛的 /spider/<x>/proxy/ 路径） */
function isBackendProxyStreamUrl(u) {
  try {
    const p = new URL(u);
    const isLoopback = p.hostname === '127.0.0.1' || p.hostname === 'localhost';
    const isBackendPort = Number(p.port) === BACKEND_PORT || Number(p.port) === serverInfo.port;
    return isLoopback && isBackendPort && /\/spider\/[^/]+\/proxy\//.test(p.pathname);
  } catch (e) { return false; }
}

const CONT_DEBUG = process.env.TVBOX_STREAM_DEBUG === '1';
function streamDebug(msg) {
  if (!CONT_DEBUG) return;
  try {
    const dir = path.join(runtime.dataRoot, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'stream-debug.log'), '[' + new Date().toISOString() + '] ' + redact(msg) + '\n');
  } catch {}
}
function contDbg(msg) { streamDebug('[cont] ' + msg); }

module.exports = {
  BACKEND_URL, BACKEND_PORT, PREFERRED_PORT, serverInfo, runtime,
  gatewayURL, streamURL, isBackendProxyStreamUrl, streamDebug, CONT_DEBUG, contDbg
};
