/**
 * TVBox Win — 后端出网透明代理预载（--require 注入）
 *
 * 为什么：部分网络环境下网盘 API/CDN 直连 TLS 会被掐断（实测
 * drive.quark.cn "Client network socket disconnected before secure TLS
 * connection was established"），而本机代理客户端（Clash 系）是通的。
 * 后端 bundle 的 HTTP 客户端不认 HTTP(S)_PROXY 环境变量，只能在进程
 * 层面接管：替换 http/https 的 globalAgent 为 CONNECT 隧道 Agent，
 * axios 等走 globalAgent 的请求全部透明过代理。
 *
 * 环境变量：
 *   TVBOX_OUTBOUND_PROXY  代理地址（http://host:port），由 BackendBridge
 *                         探测/配置后注入；未设置则本脚本空转
 *   NO_PROXY              不走代理的主机（默认 localhost,127.0.0.1,::1
 *                         ——后端自身回环调用绝不能进代理）
 */
(function () {
  'use strict';
  const PROXY = String(process.env.TVBOX_OUTBOUND_PROXY || '').trim();
  if (!PROXY || /^(off|none|0)$/i.test(PROXY)) return;

  const http = require('http');
  const https = require('https');
  const tls = require('tls');
  const { URL } = require('url');

  let proxyUrl;
  try { proxyUrl = new URL(PROXY); } catch (e) {
    console.error(`[proxy-preload] 无效的代理地址: ${PROXY}`);
    return;
  }
  const P_HOST = proxyUrl.hostname;
  const P_PORT = Number(proxyUrl.port) || 80;

  const NO_PROXY = String(process.env.NO_PROXY || 'localhost,127.0.0.1,::1')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  function bypass(host) {
    const h = String(host || '').toLowerCase();
    if (!h) return true;
    if (NO_PROXY.some((n) => h === n || (n.startsWith('.') ? h.endsWith(n) : h.endsWith('.' + n)))) return true;
    // 只代理网盘域名：站点爬虫直连本来就是通的，全量过代理实测会把
    // 直连可达的站点（如 muou）拖进代理出口的 ECONNRESET
    const proxyHosts = String(process.env.TVBOX_PROXY_HOSTS || 'quark.cn,uc.cn,pan.baidu.com,baidupcs.com,alipan.com,aliyundrive.net,115.com')
      .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    return !proxyHosts.some((n) => h === n || h.endsWith('.' + n));
  }

  // 向代理发 CONNECT 建隧道，回调 (err, socket)
  function tunnel(host, port, cb) {
    const req = http.request({
      host: P_HOST, port: P_PORT, method: 'CONNECT',
      path: `${host}:${port}`, headers: { Host: `${host}:${port}` }, localAddress: undefined
    });
    req.setTimeout(10000, () => { req.destroy(new Error('proxy CONNECT 超时')); });
    req.once('connect', (res, socket) => {
      req.setTimeout(0);   // 隧道已建立：解除握手超时，避免定时器误杀长连接
      if (res.statusCode !== 200) {
        socket.destroy();
        cb(new Error(`proxy CONNECT ${res.statusCode}`));
        return;
      }
      socket.setKeepAlive(true);
      cb(null, socket);
    });
    req.once('error', cb);
    req.end();
  }

  // 代理自身地址强制直连，杜绝「连代理的请求又进代理」的递归
  NO_PROXY.push(P_HOST.toLowerCase());

  // 注意：两个 Agent 必须分别继承 http.Agent / https.Agent——Node 的
  // ClientRequest 会校验 agent 与协议匹配，混用直接抛 ERR_INVALID_PROTOCOL
  // （实测 http: URL 配 https.Agent 子类：「Protocol "http:" not supported」）
  class PlainTunnelAgent extends http.Agent {
    createConnection(opts, cb) {
      const host = opts.host || opts.hostname || '127.0.0.1';
      const port = opts.port || 80;
      if (bypass(host)) return super.createConnection(opts, cb);
      tunnel(host, port, (err, sock) => (err ? cb(err) : cb(null, sock)));
    }
  }

  class TlsTunnelAgent extends https.Agent {
    createConnection(opts, cb) {
      const host = opts.host || opts.hostname || '127.0.0.1';
      const port = opts.port || 443;
      if (bypass(host)) return super.createConnection(opts, cb);
      tunnel(host, port, (err, sock) => {
        if (err) return cb(err);
        const t = tls.connect({ socket: sock, servername: host, ALPNProtocols: ['http/1.1'] }, () => cb(null, t));
        t.once('error', (e) => cb(e));
      });
    }
  }

  http.globalAgent = new PlainTunnelAgent({ keepAlive: true });
  https.globalAgent = new TlsTunnelAgent({ keepAlive: true });
  console.error(`[proxy-preload] 出网代理已启用: ${PROXY} (NO_PROXY: ${NO_PROXY.join(',')})`);
})();
