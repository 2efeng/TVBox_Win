/**
 * TVBox Win — 内嵌网关与流媒体中继（零 npm 依赖）
 * 端口默认 8990（避开原 TVBox_Web 的 8999，可并存）
 *
 * 路由总览：
 *   /api/stream            流代理（Range / 302 跟随 / M3U8 重写 / audio_track 音轨二进制改写）
 *   /api/stream/prefetch/* 暂停预取控制（start/status/cap/stop：播放器暂停时网关代拉流入缓存，续播/拖动本地秒出）
 *   /api/media_tracks      MP4/MKV/HLS 音轨与字幕嗅探
 *   /api/subtitle/embed    MKV / MP4 内嵌文字字幕轨提取
 *   /api/subtitle/share    网盘分享内置字幕直读（枚举分享→转存→下载直链）
 *   /api/fetch_source      外部订阅/字幕文本抓取
 *   /api/ext/*             外部 TVBox 源引擎（CMS / AppYs / drpy-js / lives / dex 桥）
 *   /api/*                 其余剥离 /api 前缀反代后端引擎（9989）
 *   /website、/settings    设置中心页面（/website 兼容旧路径）
 *   /website/api/* 等后端前缀  原样反代后端
 *   其余                   renderer 静态文件
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { inspectMediaTracks, swapMp4AudioTrack, swapMkvAudioTrack } = require('../lib/media-inspector');
const { extractSubtitleTrack } = require('../lib/mkv-sub-extractor');
const shareSub = require('../lib/share-subtitle');
const onlineSub = require('../lib/online-subtitle');
const extEngine = require('../lib/ext-source-engine');
const bridge = require('./backend-bridge');
// 网关主进程的嗅探器/提取器直连出网与解析侧（后端走代理）不同出口——
// 夸克转码 CDN 直链绑定解析出口 IP，出口不一致一律 412。入口处激活
// proxy-preload（幂等），使嗅探/提取的 CDN 请求与解析同出口
const gatewayPreload = require('../lib/proxy-preload');
// 出网配置只在变化时激活一次：getProxyInfo 每次读盘（host-alias.json 等），
// setupOutbound 会整体重建 Agent——挂在嗅探/提取请求热路径上既浪费又有
// 旧 Agent socket 空转的副作用
let _gwOutboundKey = null;
function syncGatewayOutbound() {
  try {
    const info = bridge.getProxyInfo(DATA_ROOT);
    const key = `${info.proxy}|${info.alias}|${info.bypass}|${info.directHosts}`;
    if (key === _gwOutboundKey) return;
    _gwOutboundKey = key;
    console.log('[GW-OUT] proxy=' + (info.proxy||'无') + ' alias=' + (info.alias||'无').slice(0,40));
    gatewayPreload.setupOutbound(info);
  } catch (e) {}
}

const PORT = Number(process.env.TVBOX_WIN_PORT) || 8990;
const BACKEND_PORT = Number(process.env.TVBOX_WIN_BACKEND_PORT) || 9989;
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');

let server = null;

// 上游连接复用：HLS 一个视频几十段，每段省一次 TCP+TLS 握手（约 100-300ms/段）
const upstreamAgents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 })
};
const UPSTREAM_TIMEOUT = 15000;   // 上游挂起兜底：超时让播放器快速走 fail 换线

// 后端前缀（原样转发，不剥离）
const BACKEND_PREFIXES = [
  '/health',
  '/website/api/',
  '/siteCookie',
  '/danmu',
  '/danmusearch',
  '/imageProxy',
  '/proxy/',
  '/spider/'
];

// ===================== 流代理 =====================
// cacheKey：暂停预取缓存键（原始目标 URL）。上游 302 后递归调用必须透传，
// 否则重定向型直链（网盘 CDN 签名地址）预取写入与播放命中的键会对不上
function handleStreamProxy(req, res, targetUrl, customHeadersStr, redirectDepth = 0, cacheKey = null) {
  cacheKey = cacheKey || targetUrl;
  let headers = {};
  if (customHeadersStr) {
    try {
      const parsed = JSON.parse(customHeadersStr);
      for (const [k, v] of Object.entries(parsed)) headers[k.toLowerCase()] = v;
    } catch (e) { /* 忽略畸形 header */ }
  }
  if (req.headers.range) headers['range'] = req.headers.range;
  if (!headers['user-agent']) headers['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0';

  // ---- 暂停预取命中：Range 起点已囤进 directStreamCache → 本地 206 直出 ----
  // （后端推流路径不走这里——rawBackendStream 有自己的 pushStreamCache 命中）
  const rangeMatch = /^bytes=(\d+)-(\d*)/i.exec(String(req.headers.range || ''));
  const rangeStart = rangeMatch ? Number(rangeMatch[1]) : -1;
  if (rangeStart > 0 && !isBackendProxyStreamUrl(targetUrl)) {
    const hit = serveDirectCacheRange(res, cacheKey, rangeStart, rangeMatch[2] ? Number(rangeMatch[2]) + 1 : null);
    if (hit) return;
  }

  const parsedUrl = new URL(targetUrl);
  const clientLib = parsedUrl.protocol === 'https:' ? https : http;
  // 流代理调试日志：默认关闭——同步 appendFileSync 落在每请求热路径上
  // （HLS 一个视频几十段），且该文件无轮转曾无限增长（实测 860KB+）。
  // 需要诊断时设 TVBOX_STREAM_DEBUG=1 再开
  const DBG = process.env.TVBOX_STREAM_DEBUG === '1'
    ? (msg) => { try { fs.appendFileSync(path.join(DATA_ROOT, 'logs', 'stream-debug.log'), `[${new Date().toISOString()}] ${msg}\n`); } catch (e) {} }
    : () => {};
  const reqTag = 'st-' + Math.random().toString(36).slice(2, 8);
  // 后端推流地址（任意蜘蛛 /spider/<x>/proxy/，如 muou 网盘原画多线程代理）：
  // 响应头含中文文件名会被 Node HTTP 解析器拒收（实测 muou 站夸克原画
  // 100% 复现 Invalid header value char → 502 → 播放器跳极速线）。
  // 改走原始 socket 转发（头清洗 + 206 补 CL + 超时重试）。
  if (isBackendProxyStreamUrl(targetUrl)) {
    DBG(`${reqTag} start raw-backend-stream range=${req.headers.range || '-'} url=${targetUrl.slice(0, 90)}`);
    return rawBackendStream(res, {
      method: req.method,
      pathWithQuery: parsedUrl.pathname + parsedUrl.search,
      srcHeaders: { range: req.headers.range, 'user-agent': req.headers['user-agent'] },
      port: Number(parsedUrl.port) || BACKEND_PORT
    });
  }
  // 本地后端推流地址（夸克等网盘原画多线程代理）：Chrome 播放器会「首发-
  // 中止-跳尾取 moov」，前一会话收尾期间下一个请求可能排队——放宽超时并
  // 允许超时重试一次，避免 demuxer 拿不到 moov 报 data source error
  const isSelfBackendProxy = /^127\.0\.0\.1$/.test(parsedUrl.hostname) && /\/spider\/push\/proxy\//.test(parsedUrl.pathname);
  const upstreamTimeout = isSelfBackendProxy ? 45000 : UPSTREAM_TIMEOUT;
  DBG(`${reqTag} start range=${req.headers.range || '-'} self=${isSelfBackendProxy} to=${upstreamTimeout} url=${targetUrl.slice(0, 90)}`);

  const makeAttempt = () => clientLib.request(targetUrl, {
    method: 'GET',
    agent: upstreamAgents[parsedUrl.protocol.replace(':', '')],
    timeout: upstreamTimeout,
    headers: { ...headers, host: parsedUrl.host }
  }, (proxyRes) => {
    DBG(`${reqTag} response ${proxyRes.statusCode} ct=${proxyRes.headers['content-type'] || ''} cl=${proxyRes.headers['content-length'] || '-'} cr=${(proxyRes.headers['content-range'] || '-').slice(0, 40)}`);
    if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
      proxyRes.resume();   // 丢弃重定向响应体，释放 socket 可复用
      if (redirectDepth >= 5) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          res.end('Proxy Error: redirect loop');
        }
        return;
      }
      let redirectUrl;
      try {
        redirectUrl = new URL(proxyRes.headers.location, targetUrl).href;
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          res.end('Proxy Error: invalid redirect location');
        }
        return;
      }
      return handleStreamProxy(req, res, redirectUrl, customHeadersStr, redirectDepth + 1, cacheKey);
    }

    const contentType = proxyRes.headers['content-type'] || '';
    // 大小写不敏感：application/x-mpegURL、application/vnd.apple.mpegurl 等变体都要命中
    const isM3u8 = contentType.toLowerCase().includes('mpegurl') || parsedUrl.pathname.toLowerCase().endsWith('.m3u8');

    if (isM3u8) {
      const chunks = [];
      let size = 0;
      let overLimit = false;
      proxyRes.on('data', c => {
        if (overLimit) return;
        size += c.length;
        if (size > 2 * 1024 * 1024) {   // 病态响应保护：正常 playlist 都是 KB 级
          overLimit = true;
          chunks.length = 0;
          proxyRes.destroy();
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Proxy Error: m3u8 response exceeds 2MB limit');
          }
          return;
        }
        chunks.push(c);
      });
      proxyRes.on('end', () => {
        if (overLimit) return;
        const body = Buffer.concat(chunks).toString('utf-8');
        const baseUrl = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
        const rewritten = body.split('\n').map(line => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) {
            if (trimmed.startsWith('#') && (trimmed.includes('URI="') || trimmed.includes("URI='"))) {
              return trimmed.replace(/URI=["']([^"']+)["']/g, (m, uri) => {
                const absUri = new URL(uri, baseUrl).href;
                const proxied = `/api/stream?url=${encodeURIComponent(absUri)}&headers=${encodeURIComponent(customHeadersStr || '{}')}`;
                return `URI="${proxied}"`;
              });
            }
            return line;
          }
          const absSegmentUrl = new URL(trimmed, baseUrl).href;
          return `/api/stream?url=${encodeURIComponent(absSegmentUrl)}&headers=${encodeURIComponent(customHeadersStr || '{}')}`;
        }).join('\n');
        res.writeHead(proxyRes.statusCode, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache'
        });
        res.end(rewritten);
      });
      return;
    }

    let contentTypeHeader = proxyRes.headers['content-type'] || '';
    if (!contentTypeHeader || contentTypeHeader === 'application/octet-stream' || contentTypeHeader === 'binary/octet-stream') {
      if (parsedUrl.pathname.endsWith('.mp4') || targetUrl.includes('.mp4')) contentTypeHeader = 'video/mp4';
      else if (parsedUrl.pathname.endsWith('.mkv') || targetUrl.includes('.mkv')) contentTypeHeader = 'video/x-matroska';
    }

    const resHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
    };
    if (contentTypeHeader) resHeaders['Content-Type'] = contentTypeHeader;
    if (proxyRes.headers['content-length']) resHeaders['Content-Length'] = proxyRes.headers['content-length'];
    if (proxyRes.headers['content-range']) resHeaders['Content-Range'] = proxyRes.headers['content-range'];
    if (proxyRes.headers['accept-ranges']) resHeaders['Accept-Ranges'] = proxyRes.headers['accept-ranges'];
    // 206 必须带 Content-Length：上游 chunked 流没有时从 Content-Range 计算
    if (proxyRes.statusCode === 206 && resHeaders['Content-Range'] && !resHeaders['Content-Length']) {
      const m = resHeaders['Content-Range'].match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
      if (m) resHeaders['Content-Length'] = String(Number(m[2]) - Number(m[1]) + 1);
    }
    if (proxyRes.statusCode === 206 && !resHeaders['Content-Length'] && resHeaders['Content-Range']) {
      // 无法计算时退化为 200（Chrome 对无 CL 的 206 会中止）
      delete resHeaders['Content-Range'];
      proxyRes.statusCode = 200;
    }

    res.writeHead(proxyRes.statusCode, resHeaders);

    const reqUrlObj = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const hasAudioTrackParam = reqUrlObj.searchParams.has('audio_track');
    const targetAudioTrack = hasAudioTrackParam ? parseInt(reqUrlObj.searchParams.get('audio_track'), 10) : -1;
    const rangeHeader = req.headers.range || '';
    const isStartOfFile = !rangeHeader || rangeHeader.startsWith('bytes=0-');

    let isSmallProbe = false;
    if (rangeHeader && rangeHeader.startsWith('bytes=0-')) {
      const m = rangeHeader.match(/bytes=0-(\d+)/);
      if (m && parseInt(m[1], 10) < 131072) isSmallProbe = true;
    }

    if (!isSmallProbe && hasAudioTrackParam && targetAudioTrack >= 0 && isStartOfFile &&
        (contentTypeHeader === 'video/mp4' || contentTypeHeader === 'video/x-matroska' ||
         targetUrl.includes('.mp4') || targetUrl.includes('.mkv') || !isM3u8)) {
      let initialChunks = [];
      let totalBytes = 0;
      let intercepted = false;
      let passthrough = false;        // moov 在文件尾：放弃拦截，已缓冲块透传
      let targetScanBytes = 8 * 1024 * 1024;
      let detectedHeader = false;

      // 音轨改写绝不能向响应流抛异常：截断的 moov/Tracks 会让二进制解析
      // 抛 RangeError——不兜底则已缓冲的首部块丢失（流缺 ftyp/moov 无法
      // 解码）或 res.end 被跳过（响应挂死）。失败一律退回原始缓冲透传
      const trySwap = (fullBuf) => {
        try {
          const isEbml = fullBuf[0] === 0x1a && fullBuf[1] === 0x45 && fullBuf[2] === 0xdf && fullBuf[3] === 0xa3;
          const out = isEbml
            ? swapMkvAudioTrack(fullBuf, targetAudioTrack)
            : swapMp4AudioTrack(fullBuf, targetAudioTrack);
          return out && out.length ? out : fullBuf;
        } catch (e) {
          DBG(`${reqTag} audio swap failed, passthrough: ${e.message}`);
          return fullBuf;
        }
      };

      const flushBuffered = () => {
        // 顺序写回已缓冲块（分片 + 背压，避免单次大块 write 卡事件循环）
        let i = 0;
        const writeNext = () => {
          while (i < initialChunks.length) {
            if (res.destroyed || res.writableEnded) { initialChunks = null; return; }
            if (!res.write(initialChunks[i++])) { res.once('drain', writeNext); return; }
          }
          initialChunks = null;
        };
        writeNext();
      };

      proxyRes.on('data', (chunk) => {
        if (intercepted && passthrough) {
          if (!res.destroyed && !res.writableEnded) {
            if (!res.write(chunk)) {
              proxyRes.pause();
              res.once('drain', () => { if (!proxyRes.destroyed) proxyRes.resume(); });
            }
          }
          return;
        }
        if (intercepted) {
          if (!res.destroyed && !res.writableEnded) {
            if (!res.write(chunk)) {
              proxyRes.pause();
              res.once('drain', () => { if (!proxyRes.destroyed) proxyRes.resume(); });
            }
          }
          return;
        }

        initialChunks.push(chunk);
        totalBytes += chunk.length;
        if (!detectedHeader && totalBytes >= 64) {
          const probe = Buffer.concat(initialChunks);
          if (probe[0] === 0x1a && probe[1] === 0x45 && probe[2] === 0xdf && probe[3] === 0xa3) {
            detectedHeader = true;
            targetScanBytes = 256 * 1024;
          } else {
            const prefix = (probe.toString('hex', 0, 4) === '89504e47') ? 8 : 0;
            let p = prefix;
            while (p + 8 <= probe.length) {
              let sz = probe.readUInt32BE(p);
              const ty = probe.toString('latin1', p + 4, p + 8);
              if (sz === 1 && p + 16 <= probe.length) {
                sz = Number(probe.readBigUInt64BE(p + 8));
                if (sz < 16) break;
              }
              if (ty === 'moov') {
                detectedHeader = true;
                targetScanBytes = Math.min(p + sz + 64, 8 * 1024 * 1024);
                break;
              }
              // moov 在文件尾（ftyp→mdat 布局）：扫到 mdat 即放弃拦截转透传，
              // 不再白拉最多 8MB 才失败
              if (ty === 'mdat') {
                intercepted = true;
                passthrough = true;
                flushBuffered();
                return;
              }
              if (sz < 8 || p + sz > probe.length) break;
              p += sz;
            }
          }
        }
        if (totalBytes >= targetScanBytes) {
          intercepted = true;
          const fullBuf = Buffer.concat(initialChunks);
          initialChunks = null;
          const modified = trySwap(fullBuf);
          // 改写结果分片写回（256KB + 背压），多播放器并发内存峰值显著下降
          if (!res.destroyed && !res.writableEnded) {
            let off = 0;
            const writeSlice = () => {
              while (off < modified.length) {
                if (res.destroyed || res.writableEnded) return;
                const end = Math.min(off + 256 * 1024, modified.length);
                if (!res.write(modified.subarray(off, end))) {
                  off = end;
                  res.once('drain', writeSlice);
                  return;
                }
                off = end;
              }
            };
            writeSlice();
          }
        }
      });

      proxyRes.on('end', () => {
        if (!intercepted && initialChunks && initialChunks.length > 0) {
          const fullBuf = Buffer.concat(initialChunks);
          const modified = trySwap(fullBuf);
          if (!res.destroyed && !res.writableEnded) res.write(modified);
          initialChunks = null;
        }
        if (!res.destroyed && !res.writableEnded) res.end();
      });

      proxyRes.on('error', () => { if (!res.destroyed) res.destroy(); });
      return;
    }

    proxyRes.pipe(res);
  });

  let proxyReq = null;
  let timedOutRetries = 0;
  let retrying = false;   // 超时→destroy 会派生 socket error；重试期间 error 处理器不得写 502

  const bindProxyEvents = () => {
    proxyReq.on('error', (err) => {
      DBG(`${reqTag} upstream error${retrying ? ' (retrying, suppressed)' : ''}: ${err.message}`);
      if (retrying) return;   // 超时引发的挂断：重试已接管，不能提前 502
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        res.end(`Proxy Error: ${err.message}`);
      }
    });
    proxyReq.on('timeout', () => {
      DBG(`${reqTag} timeout (retry=${timedOutRetries})`);
      retrying = true;
      proxyReq.destroy();
      // 本地后端推流：前一会话收尾导致排队时重试通常即成功
      if (isSelfBackendProxy && !res.headersSent && timedOutRetries < 2) {
        timedOutRetries++;
        setTimeout(() => {
          if (res.headersSent || res.writableEnded || res.destroyed) { retrying = false; return; }
          proxyReq = makeAttempt();
          retrying = false;
          bindProxyEvents();
          proxyReq.end();
        }, 500);   // 半秒退避：给后端会话收尾时间
        return;
      }
      retrying = false;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        res.end('Proxy Error: upstream timeout');
      }
    });
  };
  proxyReq = makeAttempt();
  bindProxyEvents();

  const cleanup = () => { if (!proxyReq.destroyed) proxyReq.destroy(); DBG(`${reqTag} client-close`); };
  res.on('close', () => { if (!res.writableEnded) cleanup(); });
  req.on('error', cleanup);
  res.on('error', cleanup);

  proxyReq.end();
}

// ===================== 外部 URL 抓取 =====================
function handleFetchUrl(req, res, targetUrl, redirectDepth = 0) {
  try {
    const parsedUrl = new URL(targetUrl);
    const clientLib = parsedUrl.protocol === 'https:' ? https : http;
    const fetchReq = clientLib.get(targetUrl, {
      agent: upstreamAgents[parsedUrl.protocol.replace(':', '')],
      timeout: UPSTREAM_TIMEOUT,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      }
    }, (fetchRes) => {
      if ([301, 302, 303, 307, 308].includes(fetchRes.statusCode) && fetchRes.headers.location) {
        fetchRes.resume();   // 丢弃重定向响应体，释放 socket 可复用
        // 重定向上限：与流代理一致（防重定向环递归）
        if (redirectDepth >= 5) {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ error: 'Too many redirects' }));
          }
          return;
        }
        const redirectUrl = new URL(fetchRes.headers.location, targetUrl).href;
        return handleFetchUrl(req, res, redirectUrl, redirectDepth + 1);
      }
      res.writeHead(fetchRes.statusCode, {
        'Content-Type': fetchRes.headers['content-type'] || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS'
      });
      fetchRes.pipe(res);
    });
    fetchReq.on('error', (err) => {
      // 重定向递归后 res 已被内层接管：不能再 writeHead（ERR_HTTP_HEADERS_SENT）
      if (res.headersSent) { try { res.destroy(); } catch (e) {} return; }
      res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: 'Failed to fetch external URL', message: err.message }));
    });
    fetchReq.on('timeout', () => {
      fetchReq.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: 'Upstream timeout' }));
      }
    });
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'Invalid URL', message: err.message }));
  }
}

// ===================== 响应缓存（内容秒开） =====================
// 缓存引擎的 home/category/detail/search 与 /api/config 响应到磁盘。
// 引擎冷启动（远程配置就绪前）未就绪时，立即返回上次缓存的数据（stale 直出），
// 用户界面秒开无感等待；引擎就绪后自动回到实时数据（fresh）。
let DATA_ROOT = '.';

// ---------- ffmpeg 本地音频解码组件 ----------
// EAC3/DTS/AC3 浏览器解不了：ffmpeg 把音轨转 PCM 裸流，Web Audio 播放。
// 获取顺序：系统 PATH → <dataRoot>/tools/ffmpeg.exe → npmmirror 镜像自动下载
let ffmpegPathPromise = null;   // 共享进行中/已完成的解析，防并发请求重复下载
function ensureFfmpeg() {
  if (ffmpegPathPromise) return ffmpegPathPromise;
  const local = path.join(DATA_ROOT, 'tools', 'ffmpeg.exe');
  const tryDownload = () => new Promise((resolve) => {
    try { fs.mkdirSync(path.dirname(local), { recursive: true }); } catch (e) {}
    const tmp = local + '.download';
    console.log('[AudioPCM] 正在下载 ffmpeg（约 81MB，npmmirror 镜像）…');
    // 镜像 302 到 CDN：跟随最多 5 跳
    const getWithRedirect = (url, hops, cb) => {
      if (hops <= 0) return cb(new Error('too many redirects'));
      const mod = url.startsWith('https') ? https : http;
      const rq = mod.get(url, { timeout: 120000 }, (r) => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location) {
          r.resume();
          return getWithRedirect(new URL(r.headers.location, url).href, hops - 1, cb);
        }
        cb(null, r);
      });
      rq.on('timeout', () => { rq.destroy(); cb(new Error('timeout')); });
      rq.on('error', (e) => cb(e));
    };
    getWithRedirect('https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0/ffmpeg-win32-x64', 5, (err, r) => {
      if (err || !r || r.statusCode !== 200) {
        try { if (r) r.resume(); } catch (e2) {}
        console.log('[AudioPCM] 下载失败: ' + (err ? err.message : 'HTTP ' + (r && r.statusCode)));
        return resolve(null);
      }
      const out = fs.createWriteStream(tmp);
      r.pipe(out);
      out.on('finish', () => out.close(() => {
        try { fs.renameSync(tmp, local); } catch (e) { try { fs.copyFileSync(tmp, local); fs.unlinkSync(tmp); } catch (e2) {} }
        // execFile 不经 shell：路径含空格也安全（exec 拼接会碎、误判损坏并删掉刚下载的文件）
        childProcess.execFile(local, ['-version'], { timeout: 15000, windowsHide: true }, (err2) => {
          if (err2) { try { fs.unlinkSync(local); } catch (e) {} return resolve(null); }
          console.log('[AudioPCM] ffmpeg 就绪: ' + local);
          resolve(local);
        });
      }));
      r.on('error', () => { try { out.close(); fs.unlinkSync(tmp); } catch (e) {} resolve(null); });
    });
  });
  ffmpegPathPromise = new Promise((resolve) => {
    childProcess.exec('where ffmpeg', { timeout: 5000, windowsHide: true }, (err, out) => {
      if (!err && /ffmpeg.exe/i.test(out || '')) {
        const p = String(out || '').split(/\r?\n/)[0].trim();
        console.log('[AudioPCM] ffmpeg(系统): ' + p);
        return resolve(p);
      }
      if (fs.existsSync(local)) return resolve(local);
      tryDownload().then(resolve);
    });
  });
  return ffmpegPathPromise;
}
const RESP_CACHE_MAX_BYTES = 2 * 1024 * 1024;

function respCacheDir() { return path.join(DATA_ROOT, 'resp_cache'); }

function cacheKey(method, urlPathWithQuery, body) {
  return crypto.createHash('sha1')
    .update(`${method} ${urlPathWithQuery}\n${body || ''}`)
    .digest('hex');
}

function readRespCache(key) {
  try {
    // 新格式：<key>.bin（原始字节）+ <key>.meta.json（时间/类型）。
    // 只急读极小的 meta；.bin（可达 2MB）惰性加载——正常路径（后端健康）
    // 下 buf 根本不会被用到，原来每次请求都同步双读纯浪费
    const dir = respCacheDir();
    const meta = JSON.parse(fs.readFileSync(path.join(dir, key + '.meta.json'), 'utf8'));
    if (!meta) return null;
    return { t: meta.t, ct: meta.ct, buf: null, _bin: path.join(dir, key + '.bin') };
  } catch (e) {
    try {
      // 旧格式（base64 JSON）兼容读取，命中后自然被新写覆盖
      const o = JSON.parse(fs.readFileSync(path.join(respCacheDir(), key + '.json'), 'utf8'));
      if (!o || !o.b64) return null;
      return { t: o.t, ct: o.ct, buf: Buffer.from(o.b64, 'base64') };
    } catch (e2) { return null; }
  }
}
// 惰性取 .bin：仅在 stale 兜底分支真正需要时读取
function respCacheBuf(cached) {
  if (!cached) return null;
  if (cached.buf || !cached._bin) return cached.buf;
  try { cached.buf = fs.readFileSync(cached._bin); } catch (e) { return null; }
  return cached.buf;
}

function writeRespCache(key, ct, buf) {
  try {
    if (!buf || buf.length === 0 || buf.length > RESP_CACHE_MAX_BYTES) return;
    fs.mkdirSync(respCacheDir(), { recursive: true });
    // 异步落盘：缓存写不在请求关键路径上，失败静默（本就有读兜底）
    const metaFile = path.join(respCacheDir(), key + '.meta.json');
    const binFile = path.join(respCacheDir(), key + '.bin');
    const oldJson = path.join(respCacheDir(), key + '.json');
    fs.promises.writeFile(binFile, buf).then(() =>
      fs.promises.writeFile(metaFile, JSON.stringify({ t: Date.now(), ct }))
    ).then(() => {
      fs.promises.unlink(oldJson).catch(() => {});   // 清掉可能的旧格式文件
    }).catch(() => {});
  } catch (e) { /* 缓存失败不影响主流程 */ }
}

async function pruneRespCache() {
  // 全异步：缓存目录可达 3000 条 × 2 文件，同步版在启动/每小时清扫时是
  // 数千次同步 syscall（主进程可见卡顿，且恰好压在播放流量上）
  try {
    const dir = respCacheDir();
    let entries;
    try { entries = await fs.promises.readdir(dir); } catch (e) { return; }
    const all = entries.filter(f => f.endsWith('.json') || f.endsWith('.bin'));
    const cutoff = Date.now() - 7 * 86400e3;
    for (const f of all) {
      try {
        const p = path.join(dir, f);
        const st = await fs.promises.stat(p);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(p);
      } catch (e) {}
    }
    // 同名孤儿清理：.bin 与 .meta.json 必须成对
    const bins = new Set(all.filter(f => f.endsWith('.bin')));
    const metas = all.filter(f => f.endsWith('.meta.json'));
    for (const j of metas) {
      const k = j.replace(/\.meta\.json$/, '');
      if (!bins.has(k + '.bin')) { try { await fs.promises.unlink(path.join(dir, j)); } catch (e) {} }
      bins.delete(k + '.bin');
    }
    for (const orphan of bins) { try { await fs.promises.unlink(path.join(dir, orphan)); } catch (e) {} }
    if (metas.length > 3000) {
      const withM = [];
      for (const f of metas) {
        try { const st = await fs.promises.stat(path.join(dir, f)); withM.push({ f, m: st.mtimeMs }); } catch (e) { withM.push({ f, m: 0 }); }
      }
      withM.sort((a, b) => a.m - b.m);
      for (let i = 0; i < withM.length - 3000; i++) {
        const base = withM[i].f.replace(/\.meta\.json$/, '');
        try { await fs.promises.unlink(path.join(dir, base + '.meta.json')); } catch (e) {}
        try { await fs.promises.unlink(path.join(dir, base + '.bin')); } catch (e) {}
      }
    }
  } catch (e) {}
}

function isCacheableBackendPath(pathname) {
  if (pathname === '/api/config') return true;
  // search 不进磁盘缓存：搜索结果时效性强，且引擎故障时会端出陈旧结果
  // （home/category/detail 保留秒开缓存与 stale 兜底）
  return /^\/(?:api\/)?spider\/[^/]+(?:\/\d+)?\/(home|category|detail)$/.test(pathname);
}

/** 带缓存的后端转发：成功时落盘缓存；引擎不可达时 stale 直出 */
function cachedForward(req, res, backendPath) {
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const isPost = req.method === 'POST';
  const proceed = (body) => {
    const key = cacheKey(req.method, backendPath + qs, body);
    const cached = readRespCache(key);
    const target = `${BACKEND_URL}${backendPath}${qs}`;
    const upReq = http.request(target, {
      method: req.method,
      headers: { ...req.headers }
    }, (upRes) => {
      const chunks = [];
      let size = 0;
      upRes.on('data', c => { size += c.length; if (size <= RESP_CACHE_MAX_BYTES) chunks.push(c); });
      upRes.on('end', () => {
        const buf = Buffer.concat(chunks);
        // 2xx 成功 → 落盘缓存；5xx 且有缓存 → stale 兜底（引擎偶发 500 不打断浏览）
        if (upRes.statusCode === 200) {
          writeRespCache(key, upRes.headers['content-type'] || 'application/json; charset=utf-8', buf);
          res.writeHead(200, {
            'Content-Type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'X-Cache': 'fresh'
          });
          res.end(buf);
        } else if (upRes.statusCode >= 500 && cached) {
          const stale = respCacheBuf(cached);
          if (!stale) return;
          res.writeHead(200, {
            'Content-Type': cached.ct || 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'X-Cache': 'stale-5xx'
          });
          res.end(stale);
        } else {
          res.writeHead(upRes.statusCode || 200, {
            'Content-Type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'X-Cache': 'fresh'
          });
          res.end(buf);
        }
      });
      upRes.on('error', () => { try { res.destroy(); } catch (e) {} });
    });
    upReq.on('error', () => {
      // 引擎未就绪/不可达：stale 直出（界面秒开的关键路径）——此时才惰性读 .bin
      const stale = respCacheBuf(cached);
      if (stale) {
        res.writeHead(200, {
          'Content-Type': cached.ct || 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'X-Cache': 'stale'
        });
        res.end(stale);
      } else if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ error: 'Backend unreachable', message: '引擎启动中，且暂无本地缓存' }));
      }
    });
    if (isPost && body) upReq.write(body);
    upReq.end();
  };
  if (isPost) {
    let body = '', size = 0;
    req.on('data', c => { size += c.length; if (size < 65536) body += c.toString('utf8'); });
    req.on('end', () => proceed(body));
    req.on('error', () => {});
  } else {
    proceed('');
  }
}

// ===================== 后端反代 =====================
function forwardToBackend(req, res, targetPath) {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  const destPath = targetPath || reqUrl.pathname;
  const backendTarget = `${BACKEND_URL}${destPath}${reqUrl.search}`;

  const proxyReq = http.request(backendTarget, {
    method: req.method,
    // 保留原始 Host：后端会用它生成 imageProxy 等绝对地址，
    // 保证局域网设备拿到的 URL 指向网关端口而非内部 9989
    headers: { ...req.headers }
  }, (proxyRes) => {
    const resHeaders = {
      ...proxyRes.headers,
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS, PUT, DELETE',
      'access-control-allow-headers': '*'
    };
    res.writeHead(proxyRes.statusCode, resHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ error: 'Backend unreachable', message: err.message }));
    }
  });

  res.on('close', () => {
    if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
  });
  res.on('error', () => { try { if (!proxyReq.destroyed) proxyReq.destroy(); } catch (e) {} });

  if (req.method === 'GET' || req.method === 'HEAD') proxyReq.end();
  else req.pipe(proxyReq);
}

/* ===================== 后端推流的原始 socket 转发 =====================
 * 后端的多线程推流响应会带 Content-Disposition 等含非 ASCII 字符的头
 * （中文文件名），Node HTTP 客户端解析器直接拒绝（Invalid header value
 * char）→ 表现为 502「Backend unreachable」。此路由绕过 Node 解析器：
 * 裸 socket 收发 + 头清洗（文件名头重编码为 filename*，其余非法头丢弃），
 * chunked 响应自行解码后交由本端 HTTP 服务重新分帧。
 */
/* ===================== 后端推流的原始 socket 转发（通用版） =====================
 * 后端各蜘蛛（push/muou/…）的推流响应会带 Content-Disposition 等含非 ASCII 字符
 * 的头（中文文件名），Node HTTP 客户端解析器直接拒绝（Invalid header value
 * char）→ 表现为 502。此函数绕过 Node 解析器：裸 socket 收发 + 头清洗
 * （文件名头重编码为 filename*，其余非法头丢弃）+ chunked 解码重新分帧 +
 * 206 自动补 Content-Length + 响应头超时重试（后端多线程会话偶发 wedge）。
 * 两个入口共用：
 *   - 网关路由 /spider/<name>/proxy/（直连访问后端推流）
 *   - handleStreamProxy 的目标 URL 指向后端推流地址时（如 /api/stream 包装
 *     http://127.0.0.1:9989/spider/muou/proxy/quark/...）
 */

// ===================== 流字节缓存公共设施 =====================
// pushStreamCache（后端推流，rawBackendStream 写）与 directStreamCache（网关
// 直连，暂停预取任务写）共用同一 entry 形状：
//   { total, contentType, runs: [{start, parts, filled, bound, done, buf}], bytes, budget, at }
// 淘汰策略（内存有界的关键）：
//   - 每 URL 预算 budget：超限从最旧（start 最小 = 播放位置后方）的已完成
//     run 开始淘汰；填充中 run（detached 后台捕获 / 预取在写）保留
//   - 全局预算：两缓存总量超限时按 LRU（at 最旧）整体淘汰 entry
// 预取任务启动/精调上限时把目标 entry 的 budget 提到预取上限（512MB 硬顶），
// 暂停期间囤的字节在续播/拖动时全部本地 206 命中（零上游）
const pushStreamCache = new Map();
const directStreamCache = new Map();
const STREAM_CACHE_ENTRY_BUDGET = 48 * 1024 * 1024;       // 默认每 URL ~48MB（≈5Mbps 1.5 分钟回看秒出）
const STREAM_CACHE_ENTRY_BUDGET_MAX = 512 * 1024 * 1024;  // 预取扩容硬顶（防码率误估爆内存）
const STREAM_CACHE_GLOBAL_BUDGET = 640 * 1024 * 1024;     // 全局预算（两缓存合计）
const STREAM_CACHE_MAX_ENTRIES = 8;                        // 每 Map 的 entry 数上限（LRU）

function streamCacheEntry(map, key) {
  let entry = map.get(key);
  if (!entry) {
    entry = { total: 0, contentType: '', runs: [], bytes: 0, budget: STREAM_CACHE_ENTRY_BUDGET, at: Date.now() };
    map.set(key, entry);
    while (map.size > STREAM_CACHE_MAX_ENTRIES) {
      let oldestKey = null, oldestAt = Infinity;
      for (const [k, v] of map) if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
      if (oldestKey == null) break;
      map.delete(oldestKey);
    }
  }
  entry.at = Date.now();
  const now = Date.now();
  for (const m of [pushStreamCache, directStreamCache]) {
    for (const [k, v] of m) if (now - v.at > 30 * 60e3) m.delete(k);
  }
  return entry;
}

function evictStreamEntryBudget(entry) {
  while (entry.bytes > entry.budget) {
    let idx = -1;
    for (let i = entry.runs.length - 1; i >= 0; i--) {
      if (entry.runs[i].done) { idx = i; break; }   // runs[0] 最新；从尾找最旧已完成
    }
    if (idx < 0) break;   // 全在填充中：容忍超预算（全局 LRU 兜底）
    entry.bytes -= entry.runs[idx].filled;
    entry.runs.splice(idx, 1);
  }
}

function evictStreamCacheGlobal() {
  let total = 0;
  for (const v of pushStreamCache.values()) total += v.bytes;
  for (const v of directStreamCache.values()) total += v.bytes;
  while (total > STREAM_CACHE_GLOBAL_BUDGET) {
    let oldest = null;
    for (const m of [pushStreamCache, directStreamCache]) {
      for (const [k, v] of m) if (!oldest || v.at < oldest.at) oldest = { map: m, key: k, bytes: v.bytes, at: v.at };
    }
    if (!oldest) break;
    total -= oldest.bytes;
    oldest.map.delete(oldest.key);
  }
}

// 直连流预取缓存命中：Range 起点已被预取覆盖 → 本地 206 直出（零上游接触）。
// 沿连续 run 链合并交付（预取按段落的 run 串成整段，开式请求一次给足，
// 播放器不必每 4MB 一请求）。只服务 start>0 的请求——0 起始留给音轨改写/
// 嗅探路径（首部字节可能被改写，缓存里是原始字节，不能混用）
function serveDirectCacheRange(res, key, start, endEx) {
  const entry = directStreamCache.get(key);
  if (!entry || !entry.runs.length) return false;
  const first = entry.runs.find(r => r.start <= start && start < r.start + r.filled);
  if (!first) return false;
  let availEnd = first.start + first.filled;
  for (let merged = true; merged;) {
    merged = false;
    for (const rr of entry.runs) {
      if (rr.start <= availEnd && rr.start + rr.filled > availEnd) { availEnd = rr.start + rr.filled; merged = true; }
    }
  }
  const deliverEnd = endEx != null ? Math.min(endEx, availEnd) : availEnd;
  if (deliverEnd <= start) return false;
  // 按链拼装交付字节（惰性物化各 run 的 buf）
  const chunks = [];
  let pos = start;
  while (pos < deliverEnd) {
    const rr = entry.runs.find(r => r.start <= pos && pos < r.start + r.filled);
    if (!rr) break;
    if (!rr.buf) rr.buf = Buffer.concat(rr.parts);
    const to = Math.min(rr.start + rr.filled, deliverEnd);
    chunks.push(rr.buf.subarray(pos - rr.start, to - rr.start));
    pos = to;
  }
  if (pos <= start) return false;
  res.writeHead(206, {
    'Content-Type': entry.contentType || 'video/mp4',
    'Content-Range': `bytes ${start}-${pos - 1}/${entry.total || '*'}`,
    'Content-Length': String(pos - start),
    'Accept-Ranges': 'bytes',
    'X-Tvbox-Cache': 'hit',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
  });
  res.end(Buffer.concat(chunks));
  entry.at = Date.now();
  return true;
}

const net = require('net');
function rawBackendStream(res, opts) {
  const { method = 'GET', pathWithQuery, srcHeaders = {}, port = BACKEND_PORT } = opts;
  let sock = null;
  let phase = 'head';
  let buf = Buffer.alloc(0);
  let status = 200;
  let outHeaders = [];
  let chunked = false;
  let chunkRemain = 0;
  let trailer = false;
  let headerTimer = null;
  let retried = false;
  // 响应体停摆检测：推流会话 wedge 时会「头到了、体再无字节」（实测起播后
  // seek 永久黑屏 0:00，原实现此阶段无任何超时）。连续 30s 零字节且非
  // 背压暂停 → 掐断上下游，转成媒体层错误让播放器走自动重试/换线恢复
  let lastBodyData = 0;
  let bodyBackpressured = false;
  let bodyTimer = null;
  // ---------- 推流字节缓存 ----------
  // Chromium 的媒体探测模式必然产生「被中止的开式请求」（读到 256KB~1MB
  // 足量后掐断再按需取段），而推流会话被中止后会卡死响应槽位（实测其后
  // 请求饥饿 30s~永久 → 黑屏 0:00）。对策：
  //   1. 开式请求统一改写为有界请求（bytes=X-Y，Y=X+2MB）——有界请求
  //      完整结束、从不中止（实测 5/5 即时成功）
  //   2. 播放器读足量后中止有界响应时，网关「脱离客户端」继续把该请求
  //      拉完写入缓存（不掐后端槽位）
  //   3. 与缓存重叠的后续区间直接本地 206 服务（后端零接触，瞬时返回）
  const crm0 = /^bytes=(\d+)-(\d*)/i.exec(String(srcHeaders.range || ''));
  const reqStart = crm0 ? Number(crm0[1]) : null;
  const reqEnd = crm0 && crm0[2] ? Number(crm0[2]) : null;
  let entry = pushStreamCache.get(pathWithQuery);
  if (reqStart != null && entry) {
    const run = entry.runs.find(r => r.start <= reqStart && reqStart < r.start + r.filled);
    if (run) {
      const availEnd = run.start + run.filled;
      const deliverEnd = reqEnd != null ? Math.min(reqEnd + 1, availEnd) : availEnd;
      const fullCovered = reqEnd == null || reqEnd + 1 <= availEnd;
      if (fullCovered && deliverEnd > reqStart) {
        if (!run.buf) run.buf = Buffer.concat(run.parts);
        res.writeHead(206, {
          'Content-Type': entry.contentType || 'video/mp4',
          'Content-Range': `bytes ${reqStart}-${deliverEnd - 1}/${entry.total || '*'}`,
          'Content-Length': String(deliverEnd - reqStart),
          'Accept-Ranges': 'bytes',
          'X-Tvbox-Cache': 'hit',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(run.buf.subarray(reqStart - run.start, deliverEnd - run.start));
        entry.at = Date.now();
        return;
      }
    }
  }
  // 未命中缓存：走后端，并注册捕获 run（本次响应体 → 缓存，供后续区间复用）。
  // 预取扩容过的 entry（budget 被拉高）按其预算保留，默认 48MB（原 2 run × 2MB
  // 收得太紧：暂停预取需连续囤数 MB～数百 MB，链式 run 会被 2 上限互相挤掉）
  let run = null;
  if (reqStart != null) {
    entry = streamCacheEntry(pushStreamCache, pathWithQuery);
    const boundEnd = reqEnd != null ? reqEnd + 1 : reqStart + PUSH_BOUNDED_CHUNK;
    run = { start: reqStart, parts: [], filled: 0, bound: boundEnd - reqStart, done: false, buf: null };
    entry.runs.unshift(run);
    evictStreamEntryBudget(entry);
    evictStreamCacheGlobal();
  }
  let detached = false;   // 客户端已中止：后台继续拉完入缓存，不再写 res

  const attempt = () => {
    sock = net.connect(port, '127.0.0.1');
    // 响应头超时：后端多线程会话在前一会话收尾期间可能排队 45s+
    headerTimer = setTimeout(() => {
      if (phase !== 'head') return;
      try { sock.destroy(); } catch (e) {}
    }, 45000);

    sock.on('error', () => {
      clearTimeout(headerTimer);
      if (phase === 'head' && !retried && !res.headersSent) {
        retried = true;
        setTimeout(attempt, 500);
        return;
      }
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('proxy error'); }
      cleanup();
    });

    sock.on('connect', () => {
      // 开式（bytes=X-）→ 有界（bytes=X-Y）改写：见 PUSH_BOUNDED_CHUNK 注释
      let range = srcHeaders.range;
      const om = /^bytes=(\d+)-$/i.exec(String(range || ''));
      if (om) {
        const start = Number(om[1]);
        const end = entry.total ? Math.min(start + PUSH_BOUNDED_CHUNK, entry.total) - 1 : start + PUSH_BOUNDED_CHUNK - 1;
        if (end >= start) range = `bytes=${start}-${end}`;
      }
      const lines = [`${method} ${pathWithQuery} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Connection: close'];
      for (const [k, v] of Object.entries(srcHeaders)) {
        if (k === 'range') continue;   // Range 用上方改写后的值
        if (['connection', 'host', 'content-length', 'accept-encoding'].includes(k)) continue;
        if (v == null) continue;
        lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      if (range) lines.push(`Range: ${range}`);
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });

    sock.on('data', onData);
    sock.on('end', () => {
      // 后端响应自然结束（有界请求完成/连接关闭）：缓存收尾 + 客户端收尾
      if (run && !run.done) { run.done = true; run.buf = Buffer.concat(run.parts); }
      if (!detached && !res.writableEnded) { try { res.end(); } catch (e) {} }
      cleanup();
    });
  };

  const cleanup = () => {
    clearTimeout(headerTimer);
    clearInterval(bodyTimer);
    try { sock && sock.destroy(); } catch (e) {}
  };
  res.on('close', () => {
    // 客户端中止（读到足量后的必然行为）：若 run 仍在捕获中 → 脱离客户端
    // 后台拉完入缓存（不掐后端槽位——那正是会话卡死的根源）；否则照旧清理
    if (phase === 'body' && run && !run.done && run.filled < run.bound) { detached = true; return; }
    cleanup();
  });
  res.on('error', () => {
    if (phase === 'body' && run && !run.done && run.filled < run.bound) { detached = true; return; }
    cleanup();
  });
  res.on('drain', () => {
    bodyBackpressured = false;
    lastBodyData = Date.now();
    if (sock && !sock.destroyed && !detached) sock.resume();
  });

  const capture = (decoded) => {
    if (!run || run.filled >= run.bound) return;
    const take = Math.min(decoded.length, run.bound - run.filled);
    run.parts.push(decoded.subarray(0, take));
    run.filled += take;
    entry.bytes += take;
    if (run.filled >= run.bound) { run.done = true; run.buf = Buffer.concat(run.parts); }
  };
  const writeBody = (decoded) => {
    capture(decoded);
    if (detached) return;
    if (!res.write(decoded)) { sock.pause(); bodyBackpressured = true; }
  };

  const emitRaw = (data) => {
    if (chunkRemain === -1) { writeBody(data); return; }
    // chunked 解码
    let pos = 0;
    while (pos < data.length) {
      if (chunkRemain > 0) {
        const take = Math.min(chunkRemain, data.length - pos);
        writeBody(data.subarray(pos, pos + take));
        chunkRemain -= take;
        pos += take;
      } else if (!trailer) {
        const nl = data.indexOf('\r\n', pos);
        if (nl < 0) return;
        const sizeStr = data.subarray(pos, nl).toString('latin1').split(';')[0].trim();
        const size = parseInt(sizeStr, 16);
        if (!Number.isFinite(size)) { trailer = true; pos = data.length; break; }
        if (size === 0) {
          trailer = true;
          if (run && !run.done) { run.done = true; run.buf = Buffer.concat(run.parts); }
          if (!detached && !res.writableEnded) { try { res.end(); } catch (e) {} }
          cleanup();
          return;
        }
        chunkRemain = size;
        pos = nl + 2;
      } else { pos = data.length; }
    }
  };

  const onData = (d) => {
    if (phase === 'body') { lastBodyData = Date.now(); return emitRaw(d); }
    clearTimeout(headerTimer);
    buf = Buffer.concat([buf, d]);
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) return;
    const head = buf.slice(0, idx).toString('latin1');
    const lines = head.split('\r\n');
    status = parseInt((lines[0] || '').split(' ')[1], 10) || 200;
    for (let i = 1; i < lines.length; i++) {
      const ci = lines[i].indexOf(':');
      if (ci <= 0) continue;
      const name = lines[i].slice(0, ci).trim();
      let val = lines[i].slice(ci + 1).trim();
      if (/^(connection|keep-alive)$/i.test(name)) continue;
      if (/^transfer-encoding$/i.test(name)) {
        if (/chunked/i.test(val)) chunked = true;
        continue;
      }
      // 头清洗：非 ASCII（如中文文件名）——文件名头重编码，其余丢弃
      if (/[^\x20-\x7E]/.test(val) || /[\x00-\x08\x0a-\x1f\x7f]/.test(val)) {
        if (/^content-disposition$/i.test(name)) {
          const m = val.match(/filename="?([^";]*)"?:?/i);
          if (m) val = `attachment; filename*=UTF-8''${encodeURIComponent(Buffer.from(m[1], 'latin1').toString('utf8'))}`;
          else continue;
        } else continue;
      }
      if (/^content-type$/i.test(name) && entry) entry.contentType = val;
      outHeaders.push([name, val]);
      // 记录文件总长（供后续开式请求的有界化裁剪与缓存 206）
      const crm = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(val);
      if (/^content-range$/i.test(name) && crm && entry) entry.total = Number(crm[1]);
    }
    phase = 'body';
    chunkRemain = chunked ? 0 : -1;
    // 响应体停摆看门狗：30s 零字节且非背压（背压=播放器暂停/读满，属正常）
    // → 掐断上下游，让媒体层报错、播放器走自动重试/换线（原实现体阶段
    // 无任何超时，会话 wedge 时永久黑屏 0:00）。detached 模式只掐后端，
    // 缓存保留已捕获部分
    lastBodyData = Date.now();
    clearInterval(bodyTimer);
    bodyTimer = setInterval(() => {
      if (phase !== 'body' || bodyBackpressured) return;
      if (Date.now() - lastBodyData > 30000) {
        if (run && !run.done) { run.done = true; run.buf = Buffer.concat(run.parts); }
        if (detached) { try { sock && sock.destroy(); } catch (e) {} cleanup(); return; }
        try { sock && sock.destroy(); } catch (e) {}
        try { res.destroy(); } catch (e) {}
        cleanup();
      }
    }, 5000);
    if (bodyTimer.unref) bodyTimer.unref();
    // 206 必须带 Content-Length（Chromium 媒体栈要求；fastify chunked 流不带时
    // 从 Content-Range 计算补齐）
    if (status === 206) {
      const crHeader = outHeaders.find(h => /^content-range$/i.test(h[0]));
      const hasCL = outHeaders.some(h => /^content-length$/i.test(h[0]));
      const m = crHeader && crHeader[1].match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
      if (m && !hasCL) outHeaders.push(['Content-Length', String(Number(m[2]) - Number(m[1]) + 1)]);
    }
    res.writeHead(status, outHeaders);
    const rest = buf.slice(idx + 4);
    if (rest.length) emitRaw(rest);
  };

  attempt();
}

// pushStreamCache / directStreamCache 及其预算淘汰见「流字节缓存公共设施」

/** 判定：目标 URL 是否为后端推流地址（任意蜘蛛的 /spider/<x>/proxy/ 路径） */
function isBackendProxyStreamUrl(u) {
  try {
    const p = new URL(u);
    const isLoopback = p.hostname === '127.0.0.1' || p.hostname === 'localhost';
    const isBackendPort = Number(p.port) === BACKEND_PORT || Number(p.port) === PORT;
    return isLoopback && isBackendPort && /\/spider\/[^/]+\/proxy\//.test(p.pathname);
  } catch (e) { return false; }
}

// 开式（bytes=X-）请求改写为有界请求的分段大小（= 每个缓存 run 的捕获
// 上限）。实测：有界请求完整结束、从不中止（5/5 即时成功）；开式请求被
// 播放器读到足量后中止时，推流会话会往已死 socket 持续写、缓冲塞满后
// 永久阻塞响应槽位——其后所有请求饥饿 30s~永久（黑屏 0:00 根因）。
// 配合 pushStreamCache：中止的有界请求脱离客户端拉完入缓存，重叠区间
// 后续直接本地服务。播放器对短 206 会自动发起下一段请求，行为透明
const PUSH_BOUNDED_CHUNK = 2 * 1024 * 1024;

// ===================== 暂停预取（直连/网盘原画暂停期后台拉流） =====================
// Chromium 原生媒体引擎暂停后主动停止拉流（省带宽策略），直连文件（网盘
// 原画 mp4 等）暂停期间缓冲不再增长，续播/前跳还要临时开上游会话而卡顿。
// 播放器暂停时调 /api/stream/prefetch/start，网关按段「自请求」/api/stream
// ——与正常播放完全同路径：后端推流字节由 rawBackendStream 自动落入
// pushStreamCache，网关直连由本任务落入 directStreamCache。续播/拖动进入
// 已预取区间直接本地 206 秒出（两者都有命中服务）。
// 只挂一个活动任务；播放/换集/seek 由播放器调 stop / 重开。
const PREFETCH_CHUNK = 4 * 1024 * 1024;                     // 每段预取量（闭区间请求）
const PREFETCH_CAP_DEFAULT = 64 * 1024 * 1024;              // 起始上限（播放器拿到总长后按码率精调）
const PREFETCH_CAP_MAX = STREAM_CACHE_ENTRY_BUDGET_MAX - 32 * 1024 * 1024;
let prefetchJob = null;
const loopbackAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });

function prefetchStopInternal() {
  if (!prefetchJob) return;
  prefetchJob.stopped = true;
  try { if (prefetchJob.req) prefetchJob.req.destroy(); } catch (e) {}
  prefetchJob = null;
}

function prefetchCacheKey(url) {
  // 后端推流：与 rawBackendStream 的缓存键（pathWithQuery）对齐；直连：原始 URL
  try {
    if (isBackendProxyStreamUrl(url)) {
      const u = new URL(url);
      return u.pathname + u.search;
    }
  } catch (e) {}
  return url;
}

// 预取扩容：把目标 entry 的预算提到预取上限（播放/预取任一方写的缓存都受益）
function prefetchRaiseBudget(url, capBytes) {
  const key = prefetchCacheKey(url);
  const entry = pushStreamCache.get(key) || directStreamCache.get(key);
  if (entry) {
    entry.budget = Math.max(entry.budget, Math.min(capBytes + PREFETCH_CHUNK * 2, STREAM_CACHE_ENTRY_BUDGET_MAX));
  }
}

// 总长未知时探一次 bytes=0-0（纯头请求，近乎零成本）拿 Content-Range 总长。
// 后端推流路径播放期间已记录 entry.total，通常无需探
function prefetchProbeTotal(url, headersStr, cb) {
  let done = false;
  const finish = (total) => { if (!done) { done = true; cb(total); } };
  const proxyUrl = `http://127.0.0.1:${PORT}/api/stream?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(headersStr)}`;
  const preq = http.get(proxyUrl, { headers: { range: 'bytes=0-0' }, agent: loopbackAgent, timeout: 15000 }, (pres) => {
    // 非 206（典型：上游不支持 Range 回 200 全量）→ 掐断（否则全文件白拉过回环）
    if (pres.statusCode !== 206) { try { pres.destroy(); } catch (e) {} return finish(0); }
    const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(pres.headers['content-range'] || '');
    pres.resume();
    finish(m ? Number(m[1]) : 0);
  });
  preq.on('error', () => finish(0));
  preq.on('timeout', () => { try { preq.destroy(); } catch (e) {} finish(0); });
}

function prefetchStep() {
  const job = prefetchJob;
  if (!job || job.stopped || !job.active || job.busy) return;
  if (job.total && job.next >= job.total) { job.active = false; return; }   // 到文件尾
  if (job.received >= job.cap) { job.active = false; return; }              // 到预取上限
  const start = job.next;
  const end = job.total ? Math.min(start + PREFETCH_CHUNK, job.total) - 1 : start + PREFETCH_CHUNK - 1;
  job.busy = true;   // 单步在途标记：cap 放开等入口不可重入（否则并发步骤双计 received）
  const isBackend = isBackendProxyStreamUrl(job.url);
  const cacheKey = prefetchCacheKey(job.url);
  const proxyUrl = `http://127.0.0.1:${PORT}/api/stream?url=${encodeURIComponent(job.url)}&headers=${encodeURIComponent(job.headersStr)}`;
  const run = { start, parts: [], filled: 0, bound: end - start + 1, done: false, buf: null };
  // 后端推流 rawBackendStream 已自行捕获入 pushStreamCache，本任务只记账不重复落
  let storeLocal = !isBackend;
  let got = 0;
  let progressed = false;
  let finished = false;

  const req = http.get(proxyUrl, { headers: { range: `bytes=${start}-${end}` }, agent: loopbackAgent, timeout: 30000 }, (pres) => {
    if (job.stopped || prefetchJob !== job) { try { pres.destroy(); } catch (e) {} return; }
    if (pres.statusCode >= 400) {
      // 令牌过期 / 上游故障：停任务（不重试轰炸，下次暂停由播放器重新拉起）
      pres.resume();
      job.active = false;
      job.error = `upstream ${pres.statusCode}`;
      return;
    }
    if (pres.statusCode === 200 && start > 0) {
      // 中段区间回 200 = 上游不支持 Range（无法按字节预取，播放器本身也
      // 无法 seek）——停任务，避免每段都整文件重拉的空转
      try { pres.destroy(); } catch (e) {}
      job.active = false;
      job.error = 'no range support';
      return;
    }
    const cm = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(pres.headers['content-range'] || '');
    if (cm) {
      if (Number(cm[1]) !== start) {
        pres.resume();
        job.active = false;
        job.error = 'range misalign';
        return;
      }
      if (cm[3] !== '*') job.total = Number(cm[3]);
    }
    if (pres.headers['x-tvbox-cache']) storeLocal = false;   // 本地缓存已直出：勿重复落
    if (pres.headers['content-type']) job.contentType = pres.headers['content-type'];

    pres.on('data', (c) => {
      progressed = true;
      got += c.length;
      if (storeLocal && run.filled < run.bound) {
        const take = Math.min(c.length, run.bound - run.filled);
        run.parts.push(c.subarray(0, take));
        run.filled += take;
      }
      if (got >= run.bound) { try { pres.destroy(); } catch (e) {} }   // 上游无视闭区间时掐断
    });
    pres.on('close', onDone);
    pres.on('error', onDone);
  });

  function onDone() {
    if (finished) return;
    finished = true;
    job.busy = false;
    try { req.destroy(); } catch (e) {}
    if (job.stopped || prefetchJob !== job) return;
    const delivered = Math.min(got, run.bound);
    if (!progressed) {
      // 零字节：上游停摆/会话 wedge——停任务避免空转
      job.active = false;
      job.error = 'no data';
      return;
    }
    if (storeLocal && run.filled > 0) {
      const entry = streamCacheEntry(directStreamCache, cacheKey);
      if (job.contentType) entry.contentType = job.contentType;
      if (job.total) entry.total = job.total;
      // 首次落地时 entry 还是默认预算：先抬到预取上限再淘汰，否则预取超
      // 48MB 时会挤掉最靠近播放位置的头部 run（续播第一段的命中恰好丢掉）
      prefetchRaiseBudget(job.url, job.cap);
      run.done = true;
      run.buf = Buffer.concat(run.parts);
      entry.runs.unshift(run);
      entry.bytes += run.filled;
      evictStreamEntryBudget(entry);
      evictStreamCacheGlobal();
    }
    job.next = start + delivered;
    job.received += delivered;
    if (job.total && job.next >= job.total) job.active = false;   // 文件尾
    else prefetchStep();
  }
  req.on('error', onDone);
  req.on('timeout', () => { try { req.destroy(); } catch (e) {} });
  job.req = req;
}

/** 网关直连路由入口（保留原函数名） */
function rawForwardToBackend(req, res) {
  rawBackendStream(res, { method: req.method, pathWithQuery: req.url, srcHeaders: req.headers });
}

// ===================== 静态文件 =====================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2'
};

/** 路径必须真正落在 renderer 目录内（startsWith 会放过 rendererX 这类同前缀兄弟目录） */
function insideRenderer(p) {
  const rel = path.relative(RENDERER_DIR, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 静态文件直出。js/css/html 用 no-cache（版本升级后立即可见）但补上 ETag 协商：
 * 内容未变时新窗口只走一次 ~200B 的 304 往返，不再整包重拉——此前每个播放器
 * 新窗口都要从本地服务全量重下 hls.min.js(624KB)+player.js 模块图+CSS（~770KB），
 * 服务事件循环正忙（站点加载/推流）时这就是「点卡片后播放器半天弹不出内容」的主因
 */
function serveStatic(req, res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('File not found');
    }
    const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const ext = path.extname(filePath).toLowerCase();
    const cacheCtl = ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=86400';
    if (req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { 'Cache-Control': cacheCtl, ETag: etag });
      return res.end();
    }
    fs.readFile(filePath, (err2, content) => {
      if (err2) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('File not found');
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': cacheCtl,
        ETag: etag
      });
      res.end(content);
    });
  });
}

// ===================== HTTP 服务 =====================
/** 本机请求判定：Origin 缺省（同源/Electron file://）或指向回环地址。
    用于保护代理抓取与后端管理接口，防止用户浏览器里的任意网页借网关探测外网/内网。 */
function isLocalRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  } catch (e) { return false; }
}

function createHandler() {
  return (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE',
        'Access-Control-Allow-Headers': '*'
      });
      return res.end();
    }

    let pathname = '/';
    let searchParams = new URLSearchParams();
    try {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      try {
        pathname = decodeURIComponent(u.pathname);
      } catch (e) {
        pathname = u.pathname; // 含非法 % 序列时保留原始编码路径
      }
      searchParams = u.searchParams;
    } catch (e) { /* 保底走原始路径 */ }
    if (!pathname) pathname = '/';

    // ---- 暂停预取控制（播放器暂停时让网关代替播放器向前拉流，见 prefetchJob）----
    const JSONH = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' };
    if (pathname === '/api/stream/prefetch/start') {
      let body = '';
      req.on('data', c => { if (body.length < 65536) body += c.toString('utf8'); });
      req.on('end', () => {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch (e) {}
        const url = String(p.url || '');
        try {
          const u = new URL(url);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
        } catch (e) {
          res.writeHead(400, JSONH);
          return res.end(JSON.stringify({ error: 'bad url' }));
        }
        let headersStr = typeof p.headers === 'string' ? p.headers : JSON.stringify(p.headers || {});
        try { JSON.parse(headersStr); } catch (e) { headersStr = '{}'; }
        prefetchStopInternal();
        const cap = Math.max(16 * 1024 * 1024, Math.min(Number(p.capBytes) || PREFETCH_CAP_DEFAULT, PREFETCH_CAP_MAX));
        const job = { url, headersStr, next: 0, received: 0, total: 0, cap, contentType: '', active: true, stopped: false, req: null, error: '' };
        prefetchJob = job;
        const proceed = (total) => {
          if (prefetchJob !== job) return;   // 期间被新 start 取代
          job.total = total || 0;
          let from = Number(p.fromByte);
          if (!(from > 0)) {
            const ratio = Number(p.fromRatio);
            if (!job.total || !(ratio > 0 && ratio < 1.001)) {
              prefetchJob = null;
              res.writeHead(200, JSONH);
              return res.end(JSON.stringify({ ok: false, error: 'no total' }));
            }
            from = Math.floor(Math.min(ratio, 1) * job.total);
          }
          job.next = Math.max(0, Math.floor(from));
          prefetchRaiseBudget(url, cap);
          prefetchStep();
          res.writeHead(200, JSONH);
          res.end(JSON.stringify({ ok: true, total: job.total, cap: job.cap, from: job.next }));
        };
        if (Number(p.fromByte) > 0) return proceed(0);
        const known = (pushStreamCache.get(prefetchCacheKey(url)) || {}).total ||
                      (directStreamCache.get(prefetchCacheKey(url)) || {}).total || 0;
        if (known) proceed(known);
        else prefetchProbeTotal(url, headersStr, proceed);
      });
      return;
    }
    if (pathname === '/api/stream/prefetch/status') {
      const j = prefetchJob;
      res.writeHead(200, JSONH);
      res.end(JSON.stringify(j ? {
        active: !!j.active, received: j.received, end: j.next, total: j.total,
        cap: j.cap, error: j.error || ''
      } : { active: false, received: 0, end: 0, total: 0, cap: 0, error: '' }));
      return;
    }
    if (pathname === '/api/stream/prefetch/cap') {
      let body = '';
      req.on('data', c => { if (body.length < 65536) body += c.toString('utf8'); });
      req.on('end', () => {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch (e) {}
        const j = prefetchJob;
        if (j && Number(p.capBytes) > 0) {
          j.cap = Math.max(16 * 1024 * 1024, Math.min(Number(p.capBytes), PREFETCH_CAP_MAX));
          prefetchRaiseBudget(j.url, j.cap);
          // 已达旧上限而停的任务：上限放开且有剩余空间时复活继续
          if (j.received < j.cap && (!j.total || j.next < j.total)) { j.active = true; prefetchStep(); }
        }
        res.writeHead(200, JSONH);
        res.end(JSON.stringify({ ok: true, cap: j ? j.cap : 0 }));
      });
      return;
    }
    if (pathname === '/api/stream/prefetch/stop') {
      prefetchStopInternal();
      res.writeHead(200, JSONH);
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // ---- 流代理 ----
    if (pathname === '/api/stream') {
      const target = searchParams.get('url');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('Missing url parameter');
      }
      try {
        const check = new URL(target);
        if (check.protocol !== 'http:' && check.protocol !== 'https:') throw new Error('bad protocol');
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('Invalid url parameter');
      }
      return handleStreamProxy(req, res, target, searchParams.get('headers'));
    }

    if (pathname === '/api/media_tracks') {
      syncGatewayOutbound();
      const target = searchParams.get('url');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Missing url parameter' }));
      }
      let headers = {};
      const hStr = searchParams.get('headers');
      if (hStr) { try { headers = JSON.parse(hStr); } catch (e) {} }
      const viaStream = 'http://127.0.0.1:' + PORT + '/api/stream?url=' + encodeURIComponent(target) + '&headers=' + encodeURIComponent(JSON.stringify(headers));
      inspectMediaTracks(viaStream, headers).then(meta => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(meta));
      }).catch(err => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, audioTracks: [], subtitleTracks: [], error: err.message }));
      });
      return;
    }

    if (pathname === '/api/subtitle/embed') {
      syncGatewayOutbound();
      const target = searchParams.get('url');
      const track = searchParams.get('track');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Missing url parameter' }));
      }
      try {
        const check = new URL(target);
        if (check.protocol !== 'http:' && check.protocol !== 'https:') throw new Error('bad protocol');
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Invalid url parameter' }));
      }
      let headers = {};
      const hStr = searchParams.get('headers');
      if (hStr) { try { headers = JSON.parse(hStr); } catch (e) {} }
      const viaStream2 = 'http://127.0.0.1:' + PORT + '/api/stream?url=' + encodeURIComponent(target) + '&headers=' + encodeURIComponent(JSON.stringify(headers));
      // NDJSON 流式输出：blocks（渐进挂载）/ progress / done / error 逐行推送——
      // 多 GB MKV 提取分钟级，渲染层拿到首批 blocks 即挂字幕，不必等全文件扫完
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'X-Accel-Buffering': 'no'
      });
      let closed = false;
      res.on('close', () => { closed = true; });
      const sendLine = (obj) => {
        if (closed || res.writableEnded) return;
        try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {}
      };
      extractSubtitleTrack(viaStream2, headers, track != null && track !== '' ? Number(track) : null, {
        onBlocks: (blocks) => { if (blocks && blocks.length) sendLine({ type: 'blocks', blocks }); },
        onProgress: (done, total) => { sendLine({ type: 'progress', done, total }); },
      }).then(out => {
        sendLine({ type: 'done', name: out.name, codec: out.codec, format: out.format, cues: out.cues, text: out.text });
        res.end();
      }).catch(err => {
        sendLine({ type: 'error', error: err.message || String(err) });
        res.end();
      });
      return;
    }

    if (pathname === '/api/subtitle/online') {
      // 在线字幕源兜底：subtitlecat 搜索→集匹配→英文 srt→逐句机翻中文（NDJSON 流式，同 embed 契约）
      syncGatewayOutbound();
      onlineSub.resolveOnlineSubtitle({
        title: searchParams.get('title') || '',
        ep: searchParams.get('ep') || ''
      }, (blocks) => {
        if (blocks && blocks.length && !res.writableEnded) { try { res.write(JSON.stringify({ type: 'blocks', blocks }) + '\n'); } catch (e) {} }
      }, (done) => {
        try { res.write(JSON.stringify({ type: 'done', name: done.name, cues: done.cues }) + '\n'); } catch (e) {}
        res.end();
      }).catch(err => {
        try { res.write(JSON.stringify({ type: 'error', error: err.message || String(err) }) + '\n'); } catch (e) {}
        res.end();
      });
      return;
    }

    if (pathname === '/api/subtitle/share') {
      // 网盘分享内置字幕直读：分享枚举→找同名字幕→转存→下载直链（详见 lib/share-subtitle.js）
      syncGatewayOutbound();
      shareSub.resolveShareSubtitle({
        provider: searchParams.get('provider') || 'quark',
        shareId: searchParams.get('shareId') || '',
        stoken: searchParams.get('stoken') || '',
        fid: searchParams.get('fid') || '',
        subFid: searchParams.get('subFid') || '',
        subToken: searchParams.get('subToken') || '',
        videoName: searchParams.get('name') || ''
      }).then(out => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(out));
      }).catch(err => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ subs: [], error: err.message || String(err) }));
      });
      return;
    }

    if (pathname === '/api/audio_pcm') {
      syncGatewayOutbound();
      // 本地音频解码：ffmpeg 把不可解码音轨（EAC3/DTS/AC3）转成 PCM 裸流，
      // 渲染层用 Web Audio 与 <video> 同步播放（视频轨仍走原画）
      const target = searchParams.get('url');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Missing url parameter' }));
      }
      const ss = Math.max(0, Number(searchParams.get('ss') || 0) || 0);
      ensureFfmpeg().then((ff) => {
        if (!ff) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
          return res.end(JSON.stringify({ error: 'ffmpeg 不可用' }));
        }
        // ffmpeg 直连网关的 /api/stream（本地回环，Range 可寻址 → -ss 输入端快进）
        const inner = `http://127.0.0.1:${PORT}/api/stream?url=${encodeURIComponent(target)}&headers=${encodeURIComponent(searchParams.get('headers') || '{}')}`;
        const args = [
          '-hide_banner', '-loglevel', 'error',
          '-re',   // 实时读取：PCM 按播放速度产出（~190KB/s），不与视频流抢会话带宽
          ...(ss > 0 ? ['-ss', String(ss)] : []),
          '-i', inner,
          '-map', '0:a:0', '-ac', '2', '-ar', '48000',
          '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'
        ];
        const child = childProcess.spawn(ff, args, { windowsHide: true });
        child.stderr.on('data', (c) => { try { console.log(`[AudioPCM] ffmpeg: ${String(c).trim().slice(0, 200)}`); } catch (e) {} });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        child.stdout.on('data', (c) => { if (!res.destroyed && !res.write(c)) { child.stdout.pause(); res.once('drain', () => child.stdout.resume()); } });
        child.stdout.on('end', () => { if (!res.destroyed) res.end(); });
        child.on('error', (e) => { try { res.end(); } catch (e2) {} });
        child.on('exit', () => { if (!res.destroyed && !res.writableEnded) res.end(); });
        res.on('close', () => { try { child.kill(); } catch (e) {} });
      });
      return;
    }

    if (pathname === '/api/fetch_source') {
      const target = searchParams.get('url');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Missing url parameter' }));
      }
      // 任意 URL 代理属高敏能力：仅本机来源可用
      if (!isLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Forbidden' }));
      }
      return handleFetchUrl(req, res, target);
    }

    // ---- 外部源引擎 ----
    if (pathname === '/api/ext/config') {
      return extEngine.handleConfigEndpoint(req, res, searchParams.get('url'), searchParams.get('refresh'));
    }
    if (pathname === '/api/ext/config_raw') {
      return extEngine.handleConfigRawEndpoint(req, res, searchParams.get('url'));
    }
    if (pathname === '/api/ext/corpus_info') {
      return extEngine.handleCorpusInfoEndpoint(req, res);
    }
    if (pathname === '/api/ext/lives.m3u') {
      return extEngine.handleLivesM3uEndpoint(req, res, searchParams.get('url'));
    }
    if (pathname.startsWith('/api/ext/spider/')) {
      const rest = pathname.slice('/api/ext/spider/'.length);
      const slash = rest.lastIndexOf('/');
      if (slash <= 0) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: '路径格式应为 /api/ext/spider/<key>/<action>' }));
      }
      let siteKey = rest.slice(0, slash);
      const action = rest.slice(slash + 1);
      try { siteKey = decodeURIComponent(siteKey); } catch (e) {}
      return extEngine.handleSpiderEndpoint(req, res, searchParams.get('src'), siteKey, action);
    }

    // ---- 内容秒开：可缓存的引擎请求走缓存转发（引擎未就绪时 stale 直出） ----
    if (isCacheableBackendPath(pathname)) {
      const backendPath = pathname.startsWith('/api/') ? pathname.replace(/^\/api/, '') : pathname;
      return cachedForward(req, res, backendPath);
    }

    // ---- 其余 /api/* 反代后端（剥离 /api）----
    if (pathname.startsWith('/api/')) {
      return forwardToBackend(req, res, pathname.replace(/^\/api/, ''));
    }

    // ---- 后端前缀原样转发 ----
    if (BACKEND_PREFIXES.some(p => pathname.startsWith(p))) {
      // /website/api/* 是后端管理面（含全库导出等敏感接口）：仅本机来源可用
      if (pathname.startsWith('/website/api/') && !isLocalRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Forbidden' }));
      }
      // 后端推流路由走原始 socket 转发（响应头含中文文件名，Node 解析器会拒收）
      if (pathname.startsWith('/spider/push/proxy/')) {
        return rawForwardToBackend(req, res);
      }
      return forwardToBackend(req, res, pathname);
    }

    // ---- 设置中心页面 ----
    if (pathname === '/website' || pathname === '/website/' || pathname === '/website/index.html' ||
        pathname === '/settings' || pathname === '/settings.html') {
      return serveStatic(req, res, path.join(RENDERER_DIR, 'settings.html'));
    }

    // ---- 页面路由 ----
    if (pathname === '/' || pathname === '/index.html') {
      return serveStatic(req, res, path.join(RENDERER_DIR, 'index.html'));
    }
    if (pathname === '/player' || pathname === '/player.html') {
      return serveStatic(req, res, path.join(RENDERER_DIR, 'player.html'));
    }
    // 根级其他 .html（如 /selftest.html 自检页）：存在于 renderer 即直出
    if (pathname.endsWith('.html')) {
      const safe = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
      const f = path.join(RENDERER_DIR, safe);
      if (insideRenderer(f) && fs.existsSync(f)) return serveStatic(req, res, f);
    }

    // ---- renderer 静态资源 ----
    if (pathname.startsWith('/assets/') || pathname.startsWith('/css/') || pathname.startsWith('/js/')) {
      const safe = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
      const filePath = path.join(RENDERER_DIR, safe);
      if (insideRenderer(filePath)) return serveStatic(req, res, filePath);
    }

    // ---- Favicon 便捷路由 ----
    if (pathname === '/favicon.ico') {
      return serveStatic(req, res, path.join(RENDERER_DIR, 'assets', 'favicon.ico'));
    }

    // ---- SPA 回退：未知路径回主界面 ----
    if (req.method === 'GET' && !pathname.includes('.')) {
      return serveStatic(req, res, path.join(RENDERER_DIR, 'index.html'));
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  };
}

// ===================== 启停 =====================
function startServer(opts = {}) {
  DATA_ROOT = (opts && opts.dataRoot) || DATA_ROOT;
  extEngine.init({ backendUrl: BACKEND_URL, dataRoot: DATA_ROOT, gatewayUrl: `http://127.0.0.1:${PORT}` });
  shareSub.init({ backendUrl: BACKEND_URL });   // 分享字幕直读：从后端凭据库取盘 Cookie
  pruneRespCache().catch(() => {});   // 异步清扫：不再阻塞端口绑定前的主进程
  // 常驻场景下缓存目录持续增长：每小时清一次（unref 不阻止退出）
  setInterval(() => pruneRespCache().catch(() => {}), 3600e3).unref();
  return bindWithRetry(PORT, 10);
}

// 递归端口绑定：每个 server 实例都先挂 error 再 listen。
// 修复两连坑：① 重试分支新建的 server 未挂 error 监听，二次占用即未捕获异常崩主进程；
// ② 端口链走完仍未绑定成功时必须 reject，让 main.js 弹窗提示而不是永久无窗挂死。
function bindWithRetry(port, attempts) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(createHandler());
    srv.once('error', (err) => {
      try { srv.close(); } catch (e) {}
      if (err.code === 'EADDRINUSE' && attempts > 0) {
        const next = port + 1;
        console.warn(`[Server] 端口 ${port} 被占用，尝试 ${next} ...`);
        bindWithRetry(next, attempts - 1).then(resolve, reject);
      } else {
        reject(new Error(`端口 ${port} 绑定失败（${err.message}）。可运行程序目录下的「停止.bat」清理残留进程，或设置环境变量 TVBOX_WIN_PORT 指定其他端口。`));
      }
    });
    // 仅绑定本机回环：服务只供当前应用使用，不开放局域网访问（也免去防火墙弹窗）
    srv.listen(port, '127.0.0.1', () => {
      server = srv;
      serverInfo.port = port;
      console.log('======================================================');
      console.log(`🚀 TVBox Win 网关已启动: http://127.0.0.1:${port}（仅本机）`);
      console.log(`⚙️  后端引擎: ${BACKEND_URL}`);
      console.log('======================================================');
      resolve(port);
    });
  });
}

function stopServer() {
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
  }
}

const serverInfo = { port: PORT };

function getServerInfo() {
  return serverInfo;
}

module.exports = { startServer, stopServer, getServerInfo, PORT, BACKEND_URL };
