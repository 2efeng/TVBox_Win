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
const originalRequest = Symbol('originalRequest');
function activate() {
  'use strict';
  const PROXY = String(process.env.TVBOX_OUTBOUND_PROXY || '').trim();
  const HAS_PROXY = !!PROXY && !/^(off|none|0)$/i.test(PROXY);

  const http = require('http');
  const https = require('https');
  const tls = require('tls');
  const net = require('net');
  const os = require('os');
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

  // 直连旁路名单解析：需在早退判断之前——无代理无别名的机器只要配置了
  // 旁路域名（内置玩偶系恒有），绑定物理网卡逃逸 TUN 的机制就必须激活
  const DIRECT_BYPASS = String(process.env.TVBOX_DIRECT_BYPASS || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

  if (!HAS_PROXY && !hasAlias && !DIRECT_BYPASS.length) return;   // 三者皆未配置：完全空转
  if (!HAS_PROXY) console.error(`[proxy-preload] 直连旁路已启用${hasAlias ? '（含域名别名）' : ''}: ${DIRECT_BYPASS.join(',')}`);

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
  // （DIRECT_BYPASS 已在上方早退判断前解析）
  const directBypass = (h) => suffixMatch(String(h || '').toLowerCase(), DIRECT_BYPASS);

  const dnsCache = new Map();   // host -> { ip, at }

  // 物理网卡 IPv4 探测：名字与 fake-ip 网段双重过滤 TUN/虚拟网卡。
  // 10s 备忘——每请求都枚举网卡纯浪费；绑定失效路径置 at=0 强制重探
  let _phyCache = { at: 0, ip: null };
  function physicalLocalIp() {
    if (Date.now() - _phyCache.at < 10000) return _phyCache.ip;
    let ip = null;
    try {
      for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
        if (/tun|tap|meta|clash|mihomo|wintun|loopback|vmware|virtualbox|hyper-v|vethernet|vpn|wireguard/i.test(name)) continue;
        for (const a of addrs || []) {
          if (a.family !== 'IPv4' || a.internal) continue;
          if (/^(198\.18\.|169\.254\.|127\.)/.test(a.address)) continue;
          ip = a.address;
          break;
        }
        if (ip) break;
      }
    } catch (e) { /* 维持 null */ }
    _phyCache = { at: Date.now(), ip };
    return ip;
  }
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
        // 物理网卡源地址绑定（应用侧逃逸 Clash TUN 的唯一干净通道）：
        // TUN auto-route 只是把默认路由抢到虚拟网卡，物理网卡自己的路由
        // 仍在——socket 绑定物理网卡 IP 后 Windows 按接口路由，包直接从
        // 物理网卡出去、不进 TUN，出口即家宽。过滤非家宽出口的站点
        //（玩偶系实测 502/hang up）从此不依赖 Clash 规则即可用。实测绑定
        // 后到 1.1.1.1 的连通性与节点路径分裂（家宽本就到不了 1.1.1.1），
        // 证明确已绕开；TUN 关闭时绑定物理 IP 与默认行为等价，无副作用
        const phy = physicalLocalIp();
        if (!phy) return directSock(byOpts, isTls, cb);
        const bound = { ...byOpts, localAddress: phy };
        directSock(bound, isTls, (err, sock) => {
          if (!err) return cb(null, sock);
          // 源地址失效（换 Wi-Fi/网卡瞬变）→ 强制重探 + 放弃绑定回落
          if (['EADDRNOTAVAIL', 'ENETUNREACH', 'EACCES'].includes(err.code)) {
            _phyCache.at = 0;
            return directSock(byOpts, isTls, cb);
          }
          cb(err, sock);   // 其余交上层 layeredConnectRetry（重探后仍优先绑定）
        });
      });
      return;
    }
    if (!HAS_TUNNEL || bypass(host)) return directSmart(dstOpts, isTls, cb);
    if (proxyFirst(host)) {
      tunnelSock(dst, port, isTls, (err, sock) => {
        if (!err) return cb(null, sock);
        directSock(dstOpts, isTls, (e2, s2) => (e2 ? cb(err) : cb(null, s2)));
      });
      return;
    }
    if (directFirst(host)) {
      directSmart(dstOpts, isTls, (err, sock) => {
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
  // 普通直连的建连级绑定兜底：裸直连快失败（被 TUN 送进节点后遭过滤是
  // 高发形态）→ 换「绑定物理网卡」重试一次，出口变家宽。全站点自动生效，
  // 无需任何名单；绑定地址失效则重探并维持原错误
  function directSmart(opts, isTls, cb) {
    directSock(opts, isTls, (err, sock) => {
      if (!err || !flakyConnectErr(err)) return cb(err, sock);
      const phy = physicalLocalIp();
      if (!phy) return cb(err, sock);
      directSock({ ...opts, localAddress: phy }, isTls, (e2, s2) => {
        if (!e2) return cb(null, s2);
        if (['EADDRNOTAVAIL', 'ENETUNREACH', 'EACCES'].includes(e2.code)) {
          _phyCache.at = 0;
          return cb(err, sock);   // 绑定不可用：维持首次原错
        }
        cb(e2, s2);
      });
    });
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

  // ── HTTP 请求级透明绑定重试（免配置、全站点、换机自适应）──────────
  // 建连层兜底只覆盖「连接建立失败」；过滤站点的实际故障形态是「TCP 握手
  // 成功、读到请求即静默关闭」——socket hang up 发生在请求级，建连层永远
  // 看不到（createConnection 早已成功回调）。这里透明包装 http/https.request：
  // 响应头未到时遭遇快失败（RST/hang up/拒连），自动换「绑定物理网卡源地址」
  // 的全新连接原样重发一次——出口变家宽，过滤站点即愈。
  // 物理网卡运行时探测（换电脑自动跟随，零固定配置）；成功路径仅多一层
  // emit 转发；响应已到/主动 abort/流式或超大请求体/loopback/已指定源地址
  // → 不重试，行为与从前一致。网关主进程（引擎/drpy/流代理）与后端子进程
  // （axios）同享此补丁
  function patchRequestRetry(mod) {
    // 切换出网配置时替换包装，不能把重试器叠在上一层重试器上。
    const origRequest = mod.request[originalRequest] || mod.request;
    const flakyErr = (e) => e && (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EPROTO'].includes(e.code)
      || /socket hang up|disconnected before secure/i.test(String(e.message || '')));
    mod.request = function (...args) {
      let url = null;
      let options = {};
      const first = args[0];
      if (first && (typeof first === 'string' || first instanceof URL)) {
        url = first;
        if (args.length > 1 && args[1] && typeof args[1] === 'object') options = args[1];
      } else if (first && typeof first === 'object') {
        options = first;
      }
      const req = origRequest.apply(this, args);
      // 使用 URL 重载时 options.host 通常为空，实际目标在 ClientRequest 上。
      if (/^(?:127\.[\d.]+|localhost|0\.0\.0\.0|\[?::1\]?)(?::\d+)?$/i.test(req.host || '')) return req;
      try { wrapRetry(req, url, options); } catch (e) { /* 包装失败维持原语义 */ }
      return req;
    };

    mod.request[originalRequest] = origRequest;

    function wrapRetry(req, url, options) {
      let retried = false, gotResponse = false, userAborted = false, noRetry = false, endSent = false;
      let writes = [], writeBytes = 0;
      let active = req;
      const origEmit = req.emit.bind(req);
      const origWrite = req.write.bind(req);
      const origEnd = req.end.bind(req);
      const origDestroy = req.destroy.bind(req);
      const origAbort = req.abort ? req.abort.bind(req) : null;

      // 记录副本只用于重发。首次 write/end 必须原样收到参数，不能移走正文。
      // 不回放回调，以免调用方把一次写入当作完成两次。
      function record([data, encoding]) {
        if (retried || noRetry || data == null || typeof data === 'function') return;
        const enc = typeof encoding === 'string' ? encoding : undefined;
        writeBytes += Buffer.byteLength(data, enc);
        if (writeBytes > 8 * 1024 * 1024) {
          writes = [];
          noRetry = true;
          return;
        }
        writes.push([data, enc]);
      }

      req.emit = function(ev, ...args) {
        const [a] = args;
        if (ev === 'error' && !retried && !gotResponse && !userAborted && !noRetry && flakyErr(a)
          && !options.localAddress   // 调用方自己指定了源地址：尊重，不插手
          && !/^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/i.test(String(options.host || options.hostname || ''))
          && !(options.body && typeof options.body.pipe === 'function')
          && physicalLocalIp()) {
          retried = true;
          attempt(physicalLocalIp(), 1);
          return true;   // 吞掉首次错误：调用方只见重试结果
        }
        if (ev === 'response') { gotResponse = true; writes = []; }
        return origEmit(ev, ...args);
      };

      // 绑定重试：新连接重放已缓冲的请求体；后续事件全部转发到原请求对象，
      // 调用方（axios/引擎）无感知。绑定源地址失效（换网卡瞬变）→ 重探后
      // 回退不绑定再试一次。writes 持久保留——多级重试各自完整重放
      function attempt(bindIp, depth) {
        const opts = { ...options };
        if (bindIp) opts.localAddress = bindIp;
        let nreq;
        try {
          nreq = url != null ? origRequest.call(mod, url, opts) : origRequest.call(mod, opts);
        } catch (e) { origEmit('error', e); return; }
        active = nreq;
        nreq.emit = function(ev, ...args) {
          const [a2] = args;
          if (ev === 'error' && bindIp && depth < 2 && a2 && ['EADDRNOTAVAIL', 'ENETUNREACH', 'EACCES'].includes(a2.code)) {
            _phyCache.at = 0;
            return attempt(null, depth + 1);
          }
          if (ev === 'response') { gotResponse = true; writes = []; }
          return origEmit(ev, ...args);
        };
        for (const wargs of writes) nreq.write(...wargs);
        if (endSent) nreq.end();
      }

      // write/end 转发到「当前活跃请求」；active 仍为原对象时走绑定的原方法
      //（否则自递归），重试后 active 换成新请求实现无缝接管
      req.write = function (...a) { record(a); return (active === req ? origWrite : active.write).apply(active, a); };
      req.end = function (...a) {
        record(a);
        endSent = true;
        return (active === req ? origEnd : active.end).apply(active, a);
      };
      // 超时/取消类显式销毁要命中「当前活跃连接」（重试在途时即新连接）；
      // 无参 destroy 视为内部清理，只作用于原请求
      req.destroy = function (...a) {
        userAborted = true;
        if (retried && active !== req && a[0] != null) { try { return active.destroy(...a); } catch (e) {} }
        return origDestroy(...a);
      };
      if (origAbort) req.abort = function (...a) {
        userAborted = true;
        if (retried && active !== req) { try { return active.abort(...a); } catch (e) {} }
        return origAbort(...a);
      };
    }
  }
  patchRequestRetry(http);
  patchRequestRetry(https);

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
