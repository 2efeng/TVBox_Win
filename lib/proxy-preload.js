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
function activate() {
  'use strict';
  const PROXY = String(process.env.TVBOX_OUTBOUND_PROXY || '').trim();
  const HAS_PROXY = !!PROXY && !/^(off|none|0)$/i.test(PROXY);

  const http = require('http');
  const https = require('https');
  const tls = require('tls');
  const net = require('net');
  const { URL } = require('url');

  // 域名别名重写：old=new 逗号列表。后端 bundle 里烧死的站点轮换域名
  //（如 123.666291.xyz）已死时透明改连活域名——连接目标与 TLS SNI 用
  // 新域名，HTTP Host 头保持原值（实测站点不校验 Host，照常 200）。
  // 与代理无关：无代理时也要生效，故在代理早退之前解析
  const HOST_ALIAS = {};
  for (const pair of String(process.env.TVBOX_HOST_ALIAS || '').split(',')) {
    const i = pair.indexOf('=');
    if (i > 0) {
      const o = pair.slice(0, i).trim().toLowerCase();
      const n = pair.slice(i + 1).trim().toLowerCase();
      if (o && n && o !== n) HOST_ALIAS[o] = n;
    }
  }
  const hasAlias = Object.keys(HOST_ALIAS).length > 0;

  if (!HAS_PROXY && !hasAlias) return;   // 代理与别名都未配置：完全空转
  if (!HAS_PROXY) console.error(`[proxy-preload] 域名别名已启用: ${Object.keys(HOST_ALIAS).join(',')} → ${Object.values(HOST_ALIAS).join(',')}`);

  let P_HOST = '', P_PORT = 0;
  if (HAS_PROXY) {
    let proxyUrl;
    try { proxyUrl = new URL(PROXY); } catch (e) {
      console.error(`[proxy-preload] 无效的代理地址: ${PROXY}，仅启用域名别名`);
      if (!hasAlias) return;
    }
    if (proxyUrl) { P_HOST = proxyUrl.hostname; P_PORT = Number(proxyUrl.port) || 80; }
  }
  const HAS_TUNNEL = !!P_HOST;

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
  if (HAS_TUNNEL) NO_PROXY.push(P_HOST.toLowerCase());

  function suffixMatch(h, list) {
    return list.some((n) => (n.startsWith('.') ? h.endsWith(n) : (h === n || h.endsWith('.' + n))));
  }

  // 流媒体 CDN 层：直连优先、失败走代理。实测全量过代理时大文件尾部
  // 随机读（moov 嗅探 3MB）经海外节点吞吐不足，嗅探 40s+ 仍拿不全；
  // 而直连阻断多发生在 API 段（drive-pc.quark.cn），CDN 段常是通的
  const DIRECT_FIRST = String(process.env.TVBOX_DIRECT_FIRST_HOSTS || '.drive.quark.cn,.baidupcs.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const directFirst = (h) => suffixMatch(String(h || '').toLowerCase(), DIRECT_FIRST);

  // 转码 CDN（video-play*.drive.quark.cn）：直链绑定解析出口 IP（Clash），
  // 必须代理优先——直连出口不一致时 CDN 一律 412（实测）
  const PROXY_FIRST = String(process.env.TVBOX_PROXY_FIRST_HOSTS || 'video-play*.drive.quark.cn')
    .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const proxyFirst = (h) => {
    const hs = String(h || '').toLowerCase();
    return PROXY_FIRST.some((n) => {
      if (n.includes('*')) {
        // 通配符 * 只匹配单个标签段
        const segs = n.split('.').map((seg) => (seg === '*' ? '[^.]+' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&')));
        return new RegExp('^' + segs.join('\\.') + '$').test(hs);
      }
      return hs === n || hs.endsWith('.' + n);
    });
  };

  // 建连/握手 15s 超时 + settled 防双回调：黑洞型故障（代理收下 CONNECT
  // 后上游只丢包不回 RST、TLS 握手无响应）不能无限挂起——后端请求方
  // 多数没有自己的超时，挂死只能靠上层 watchdog 收尸
  function withHandshakeTimeout(sock, onOk, onErr) {
    let settled = false;
    const tm = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(new Error('连接/握手超时')); } catch (e) {}
      onErr(new Error('连接/握手超时'));
    }, 15000);
    return {
      ok(s) { if (settled) return; settled = true; clearTimeout(tm); onOk(s); },
      err(e) { if (settled) return; settled = true; clearTimeout(tm); onErr(e); }
    };
  }

  function directSock(opts, isTls, cb) {
    if (isTls) {
      const t = tls.connect({ ...opts, ALPNProtocols: opts.ALPNProtocols || ['http/1.1'] });
      const g = withHandshakeTimeout(t, (s) => cb(null, s), cb);
      t.once('secureConnect', () => g.ok(t));
      t.once('error', (e) => g.err(e));
    } else {
      const s = net.connect(opts);
      const g = withHandshakeTimeout(s, (sock) => cb(null, sock), cb);
      s.once('connect', () => g.ok(s));
      s.once('error', (e) => g.err(e));
    }
  }

  function tunnelSock(host, port, isTls, cb) {
    tunnel(host, port, (err, sock) => {
      if (err) return cb(err);
      if (!isTls) return cb(null, sock);
      const t = tls.connect({ socket: sock, servername: host, ALPNProtocols: ['http/1.1'] });
      const g = withHandshakeTimeout(t, (s) => cb(null, s), cb);
      t.once('secureConnect', () => g.ok(t));
      t.once('error', (e) => g.err(e));
    });
  }

  // 真连旁路：这些域名（后缀）不走系统 DNS（被 Clash fake-ip 劫持后
  // 解析成 fake-ip），改用公共 DoH 解析真实 IP 直连。旧版还会同步维护
  // OS 静态路由（route add + UAC 提权，会弹窗）——已移除
  const DIRECT_BYPASS = String(process.env.TVBOX_DIRECT_BYPASS || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const directBypass = (h) => suffixMatch(String(h || '').toLowerCase(), DIRECT_BYPASS);

  const dnsCache = new Map();   // host -> { ip, at }
  function dohResolve(host) {
    const hit = dnsCache.get(host);
    if (hit && Date.now() - hit.at < 5 * 60e3) return Promise.resolve(hit.ip);
    return new Promise((resolve) => {
      const req = https.get({
        host: '223.5.5.5', path: `/resolve?name=${encodeURIComponent(host)}&type=A`,
        headers: { accept: 'application/dns-json' }, timeout: 4000
      }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; });
        res.on('end', () => {
          try {
            const a = (JSON.parse(d).Answer || []).filter((x) => x.type === 1);
            if (!a.length) return resolve(null);
            const ip = a[a.length - 1].data;
            dnsCache.set(host, { ip, at: Date.now() });
            resolve(ip);
          } catch (e) { resolve(null); }
        });
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
    });
  }

  // 分层连接：CDN 直连优先（代理兜底）；其余网盘 API 代理优先（直连兜底）。
  // 兜底只在建连阶段，应对代理/直连任一侧整段不可用的窗口。
  // 分层判定按原始域名（网盘逻辑不变），实际连接目标取别名；
  // 真连旁路域名：DoH 解析真实 IP、SNI 用域名，走 OS 静态路由直连
  function layeredConnect(opts, isTls, cb) {
    const host = String(opts.host || opts.hostname || '127.0.0.1');
    const port = opts.port || (isTls ? 443 : 80);
    const dst = HOST_ALIAS[host.toLowerCase()] || host;
    const dstOpts = dst !== host
      ? { ...opts, host: dst, hostname: dst, servername: isTls ? dst : opts.servername }
      : opts;
    if (directBypass(dst)) {
      dohResolve(dst).then((ip) => {
        if (!ip) return directSock(dstOpts, isTls, cb);   // DoH 失败回落原路径
        const byOpts = { ...dstOpts, host: ip, hostname: ip, servername: isTls ? dst : dstOpts.servername };
        directSock(byOpts, isTls, cb);
      });
      return;
    }
    if (!HAS_TUNNEL || bypass(host)) return directSock(dstOpts, isTls, cb);
    if (proxyFirst(host)) {
      tunnelSock(dst, port, isTls, (err, sock) => {
        if (!err) return cb(null, sock);
        directSock(dstOpts, isTls, (e2, s2) => (e2 ? cb(err) : cb(null, s2)));
      });
      return;
    }
    if (directFirst(host)) {
      directSock(dstOpts, isTls, (err, sock) => {
        if (!err) return cb(null, sock);
        tunnelSock(dst, port, isTls, (e2, s2) => (e2 ? cb(err) : cb(null, s2)));
      });
      return;
    }
    tunnelSock(dst, port, isTls, (err, sock) => {
      if (!err) return cb(null, sock);
      directSock(dstOpts, isTls, (e2, s2) => (e2 ? cb(err) : cb(null, s2)));
    });
  }

  // 建连/握手层瞬断重试：Clash TUN/代理环境下直连 TLS 握手被节点重置、
  // CONNECT 隧道被掐（快失败，毫秒级）是高发故障，换一条全新连接重试一次
  // 常能痊愈。此时请求字节尚未写出，重试对上层完全透明——后端 bundle 的
  // HTTP 客户端自身没有重试能力，只能在 socket 层自救。只重试快失败类
  // 错误；超时类不重试（分层兜底已等过两路，再重试会把黑洞等待翻倍）
  function flakyConnectErr(err) {
    if (!err) return false;
    if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EPROTO'].includes(err.code)) return true;
    return /socket hang up|disconnected before secure/i.test(String(err.message || ''));
  }
  function layeredConnectRetry(opts, isTls, cb) {
    layeredConnect(opts, isTls, (err, sock) => {
      if (!err || !flakyConnectErr(err)) return cb(err, sock);
      layeredConnect(opts, isTls, (err2, sock2) => cb(err2, sock2));
    });
  }

  // 注意：两个 Agent 必须分别继承 http.Agent / https.Agent——Node 的
  // ClientRequest 会校验 agent 与协议匹配，混用直接抛 ERR_INVALID_PROTOCOL
  // （实测 http: URL 配 https.Agent 子类：「Protocol "http:" not supported」）
  class PlainTunnelAgent extends http.Agent {
    createConnection(opts, cb) { layeredConnectRetry(opts, false, cb); }
  }

  class TlsTunnelAgent extends https.Agent {
    createConnection(opts, cb) { layeredConnectRetry(opts, true, cb); }
  }

  http.globalAgent = new PlainTunnelAgent({ keepAlive: true });
  https.globalAgent = new TlsTunnelAgent({ keepAlive: true });

  // 关键补充：分片下载器等用的是 new Agent({keepAlive}) 自定义实例，
  // 不走 globalAgent——必须补丁原型方法才能覆盖（实例极少覆写
  // createConnection；本文件的两个隧道类自带实现，不受影响）
  http.Agent.prototype.createConnection = function (opts, cb) { layeredConnectRetry(opts, false, cb); };
  https.Agent.prototype.createConnection = function (opts, cb) { layeredConnectRetry(opts, true, cb); };

  if (HAS_TUNNEL) console.error(`[proxy-preload] 出网代理已启用: ${PROXY} (NO_PROXY: ${NO_PROXY.join(',')})${hasAlias ? ' + 域名别名' : ''}`);

  // 注：旧版曾在后端进程里定时维护「真连旁路」OS 静态路由（route add，
  // 失败时弹 UAC 提权 + PowerShell 窗口）。因用户可见的 cmd/PowerShell
  // 弹窗不可接受，v1.5.43 起整体移除——旁路域名仍走 DoH 解析真实 IP
  // 直连（上方 layeredConnect 的 directBypass 分支），但不再改系统路由。

}

// setup：把配置写回 env 后重新激活（幂等——重复调用仅覆盖同名 agent/原型）。
// 后端子进程走 --require 自动按 env 激活；网关主进程在代理解析完成后由
// server.js 调用，使嗅探器/提取器的直连出网与解析侧同出口（夸克转码 CDN
// 直链绑定解析出口 IP，出口不一致一律 412）
function setupOutbound(cfg) {
  cfg = cfg || {};
  if (cfg.proxy !== undefined) process.env.TVBOX_OUTBOUND_PROXY = cfg.proxy || '';
  if (cfg.alias !== undefined) process.env.TVBOX_HOST_ALIAS = cfg.alias || '';
  if (cfg.bypass !== undefined) process.env.TVBOX_DIRECT_BYPASS = cfg.bypass || '';
  if (cfg.directHosts !== undefined) process.env.TVBOX_DIRECT_HOSTS = cfg.directHosts || '';
  activate();
}
globalThis.__tvboxOutboundSetup = setupOutbound;
if (typeof module !== 'undefined' && module.exports) module.exports = { setupOutbound };
if (process.env.TVBOX_PRELOAD_AUTOSTART !== '0') setupOutbound({});
