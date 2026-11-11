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
  const HAS_PROXY = !!PROXY && !/^(off|none|0)$/i.test(PROXY);

  const http = require('http');
  const https = require('https');
  const tls = require('tls');
  const net = require('net');
  const childProcess = require('child_process');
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
  // 进 TUN 从节点出境，被站点按 IP 拒），改用公共 DoH 解析真实 IP 直连
  // ——配合 OS 静态路由（route add 目标IP mask 255.255.255.255 物理网关）
  // 从家宽出口直达。实测 muou 服务器只服务家宽 IP，节点/机房 IP 被晾死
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

  async function dohResolveAll(host) {
    const ip = await dohResolve(host);
    return ip ? [ip] : [];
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

  // 注意：两个 Agent 必须分别继承 http.Agent / https.Agent——Node 的
  // ClientRequest 会校验 agent 与协议匹配，混用直接抛 ERR_INVALID_PROTOCOL
  // （实测 http: URL 配 https.Agent 子类：「Protocol "http:" not supported」）
  class PlainTunnelAgent extends http.Agent {
    createConnection(opts, cb) { layeredConnect(opts, false, cb); }
  }

  class TlsTunnelAgent extends https.Agent {
    createConnection(opts, cb) { layeredConnect(opts, true, cb); }
  }

  http.globalAgent = new PlainTunnelAgent({ keepAlive: true });
  https.globalAgent = new TlsTunnelAgent({ keepAlive: true });

  // 关键补充：分片下载器等用的是 new Agent({keepAlive}) 自定义实例，
  // 不走 globalAgent——必须补丁原型方法才能覆盖（实例极少覆写
  // createConnection；本文件的两个隧道类自带实现，不受影响）
  http.Agent.prototype.createConnection = function (opts, cb) { layeredConnect(opts, false, cb); };
  https.Agent.prototype.createConnection = function (opts, cb) { layeredConnect(opts, true, cb); };

  if (HAS_TUNNEL) console.error(`[proxy-preload] 出网代理已启用: ${PROXY} (NO_PROXY: ${NO_PROXY.join(',')})${hasAlias ? ' + 域名别名' : ''}`);

  // ---------- 真连旁路路由自动维护（跨机器，运行在后端进程） ----------
  // 站点按出口 IP 过滤：被 Clash TUN 接管的机器默认路径从节点出境被拒。
  // 此处运行在后端子进程——主进程(GUI)实测 https.get 会无回调挂死、
  // DNS(UDP/TCP:53)全被 TUN 劫持成 fake-ip，只有本进程的 DoH 可靠。
  //
  // 路由变更通过「一次性注册的计划任务」执行：Windows 改路由表必须
  // 管理员，进程无法绕过；注册 RunLevel Highest 的计划任务后，非提权
  // 进程 schtasks /Run 即可静默执行。装机首次弹一次 UAC 注册任务，
  // 之后换 WiFi/换网全部静默自愈，不再有任何弹窗。
  // 计划任务跑 dataDir/bypass-route.ps1，参数读 dataDir/bypass-routes.json
  const TASK_NAME = 'TVBoxWinBypassRoute';
  const PS1_BODY = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$dir = Split-Path -Parent $MyInvocation.MyCommand.Path",
    "$cfg = Get-Content (Join-Path $dir 'bypass-routes.json') -Raw | ConvertFrom-Json",
    'foreach ($ip in $cfg.remove) { route delete $ip | Out-Null }',
    'foreach ($r in $cfg.add) { route delete $r.ip | Out-Null; route -p add $r.ip mask 255.255.255.255 $r.gw metric 1 | Out-Null }'
  ].join('\r\n');

  function psEncoded(script) {
    return Buffer.from(script, 'utf16le').toString('base64');
  }

  function taskExists() {
    return shell(`schtasks /query /tn ${TASK_NAME}`, 8000)
      .then((r) => r.err === null && !/找不到|cannot find|ERROR/i.test(r.out));
  }

  function runTask() {
    return shell(`schtasks /run /tn ${TASK_NAME}`, 30000);
  }

  /** 一次性 UAC：注册计划任务并立即跑一次。ps1/参数由 Node 侧先写好，
   *  这里只做注册；结果写到 bypass-task-result.txt 便于诊断 */
  function setupTaskViaUAC() {
    const dir = process.cwd();
    const res = `${dir}\\bypass-task-result.txt`;
    const ps1 = `${dir}\\bypass-route.ps1`.replace(/'/g, "''");
    const script = [
      'try {',
      `  $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "' + '${ps1}' + '"')`,
      '  $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest',
      '  $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2)',
      // -ErrorAction Stop：Register 的失败默认是非终止错误，try/catch
      // 捕获不到（实测注册失败仍写出 TASK-OK 的假成功）
      `  Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $a -Principal $p -Settings $s -Force -ErrorAction Stop | Out-Null`,
      `  Start-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction Stop`,
      `  'TASK-OK' | Set-Content -Path '${res.replace(/'/g, "''")}' -Encoding ASCII`,
      '} catch {',
      // -Encoding Default：异常消息多为本地化文本，ASCII 会写成 ?????
      `  ($_ | Out-String) | Set-Content -Path '${res.replace(/'/g, "''")}' -Encoding Default`,
      '}'
    ].join('\n');
    return shell(`powershell -NoProfile -EncodedCommand ${psEncoded(script)}`, 150000);
  }

  /** 静默应用路由：写参数 JSON → 计划任务跑 → 校验 */
  async function applyRoutesSilent(addIps, removeIps, gw) {
    const fsMod = require('fs');
    const pathMod = require('path');
    const dir = process.cwd();
    try {
      // ps1 内容与内置版本不一致时刷新（升级后脚本变更）
      let cur = '';
      try { cur = fsMod.readFileSync(pathMod.join(dir, 'bypass-route.ps1'), 'utf8'); } catch (e) {}
      if (cur !== PS1_BODY) fsMod.writeFileSync(pathMod.join(dir, 'bypass-route.ps1'), PS1_BODY, 'ascii');
      fsMod.writeFileSync(pathMod.join(dir, 'bypass-routes.json'),
        JSON.stringify({ remove: removeIps, add: addIps.map((ip) => ({ ip, gw })) }), 'utf8');
      try { fsMod.unlinkSync(pathMod.join(dir, 'bypass-task-result.txt')); } catch (e) {}
    } catch (e) { return false; }
    if (await taskExists()) {
      await runTask();
    } else {
      console.error('[proxy-preload] 旁路: 首次设置（弹一次 UAC 注册维护任务，之后不再弹）');
      await setupTaskViaUAC();
      try {
        const r = fsMod.readFileSync(pathMod.join(dir, 'bypass-task-result.txt'), 'utf8').trim();
        if (r && r !== 'TASK-OK') console.error(`[proxy-preload] 旁路: 任务注册失败（${r}），回退为每次弹窗模式`);
      } catch (e) {}
    }
    // 等任务执行完（最多 15s）。以路由表为准：目标 IP 的全部 /32 路由
    // 都必须指向当前网关——残留一条指向别的网关的（低 metric 压制）都算失败
    const routeOkFor = async (ip) => {
      const ri = await shell(`route print ${ip}`, 6000);
      const re = new RegExp('(' + ip.replace(/\./g, '\\.') + '\\s+255\\.255\\.255\\.255\\s+)(\\d+\\.\\d+\\.\\d+\\.\\d+)', 'g');
      let saw = false, m;
      while ((m = re.exec(ri.out))) {
        saw = true;
        if (m[2] !== gw) return false;
      }
      return saw;
    };
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1800));
      let allOk = true;
      for (const ip of addIps) { if (!(await routeOkFor(ip))) { allOk = false; break; } }
      if (allOk) return true;
    }
    return false;
  }

  if (hasAlias || DIRECT_BYPASS.length) {
    Promise.resolve().then(() => ensureBypassRoutes()).catch((e) => {
      console.error(`[proxy-preload] 旁路路由维护异常: ${e && e.message}`);
    });
    // 会话中途换 WiFi/网关：每 5 分钟复查自愈（探测秒级，代价可忽略）
    setInterval(() => {
      ensureBypassRoutes().catch(() => {});
    }, 5 * 60e3).unref();
  }

  function bypassProbe(ip, sni, timeoutMs = 3000) {
    return new Promise((resolve) => {
      let settled = false;
      let s;
      const done = (ok) => { if (settled) return; settled = true; try { s.destroy(); } catch (e) {} resolve(ok); };
      s = tls.connect({ host: ip, port: 443, servername: sni, rejectUnauthorized: false }, () => done(true));
      s.setTimeout(timeoutMs, () => done(false));
      s.once('error', () => done(false));
    });
  }

  function shell(cmd, timeoutMs) {
    return new Promise((resolve) => {
      childProcess.exec(cmd, { encoding: 'utf8', timeout: timeoutMs || 60000, windowsHide: true }, (err, out) => resolve({ err, out: out || '' }));
    });
  }

  async function ensureBypassRoutes() {
    // 具体主机：别名目标 + 桥接传来的样例（TVBOX_DIRECT_HOSTS）
    const hosts = [...new Set([
      ...Object.values(HOST_ALIAS),
      ...String(process.env.TVBOX_DIRECT_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean)
    ])];
    if (!hosts.length) return;
    const ipOf = new Map();
    await Promise.all(hosts.map(async (h) => { for (const ip of await dohResolveAll(h)) ipOf.set(ip, h); }));
    if (!ipOf.size) return;
    const entries = [...ipOf.entries()];
    const reach = await Promise.all(entries.map(([ip, h]) => bypassProbe(ip, h)));
    const blocked = entries.filter((_, i) => !reach[i]).map(([ip]) => ip);
    if (!blocked.length) return;                       // 普通电脑/无 TUN：零打扰
    // 物理网关：默认路由里跳过 TUN 特征（198.18./169.254. 网关）
    const rp = await shell('route print -4 0.0.0.0', 6000);
    let gw = null;
    for (const line of rp.out.split(/\r?\n/)) {
      if (!/^\s*0\.0\.0\.0\s+0\.0\.0\.0/.test(line)) continue;
      const g = line.trim().split(/\s+/)[2];
      if (!g || !/^\d+\.\d+\.\d+\.\d+$/.test(g)) continue;
      if (/^198\.18\./.test(g) || /^169\.254\./.test(g)) continue;
      gw = g; break;
    }
    if (!gw) { console.error('[proxy-preload] 旁路: 未找到物理网关，跳过'); return; }
    // 收集需要变更的 IP：无路由的加；指向旧网关的删旧+加新。
    // 全部通过计划任务一次性静默应用（首次注册任务弹一次 UAC）
    const addIps = [], removeIps = [];
    for (const ip of blocked) {
      const ri = await shell(`route print ${ip}`, 6000);
      const m = ri.out.match(new RegExp(ip.replace(/\./g, '\\.') + '\\s+255\\.255\\.255\\.255\\s+(\\d+\\.\\d+\\.\\d+\\.\\d+)'));
      if (m && m[1] === gw) continue;                  // 路由已指向当前网关
      if (m) removeIps.push(ip);                       // 旧网关残留：任务里删
      addIps.push(ip);
    }
    if (!addIps.length) return;
    let ok = await applyRoutesSilent(addIps, removeIps, gw);
    if (!ok) {
      // 兜底：任务模式失败时退回弹窗模式。必须先删旧路由再新增——
      // 残留的低 metric 旧路由会压制新路由（实测换网后仅 add 被 1 metric
      // 旧路由遮蔽仍超时）。一个 IP 一弹，删旧+加新在同一次提权里
      console.error('[proxy-preload] 旁路: 任务模式未生效，回退弹窗模式');
      for (const ip of addIps) {
        const del = removeIps.includes(ip) ? `route delete ${ip}; ` : '';
        const inner = `${del}route -p add ${ip} mask 255.255.255.255 ${gw} metric 1`;
        const enc = Buffer.from(inner, 'utf16le').toString('base64');
        await shell(`powershell -NoProfile -Command "Start-Process powershell -ArgumentList '-NoProfile','-EncodedCommand','${enc}' -Verb RunAs -Wait"`, 120000);
      }
      const chk = await shell('route print', 8000);
      ok = addIps.every((ip) => {
        const re = new RegExp('(' + ip.replace(/\./g, '\\.') + '\\s+255\\.255\\.255\\.255\\s+)(\\d+\\.\\d+\\.\\d+\\.\\d+)', 'g');
        let saw = false, m;
        while ((m = re.exec(chk.out))) { saw = true; if (m[2] !== gw) return false; }
        return saw;
      });
    }
    console.error(`[proxy-preload] 旁路路由 ${addIps.join(',')} → ${gw}: ${ok ? 'OK' : '失败'}`);
  }
})();
