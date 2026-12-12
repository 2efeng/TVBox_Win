const http = require('http');
const https = require('https');
const { Transform } = require('stream');
const { swapMp4AudioTrack, swapMkvAudioTrack } = require('../../lib/media-inspector');
const { rawBackendStream } = require('./backend-stream');
const { serveDirectCacheRange } = require('./stream-cache');
const { subtitleTapFor } = require('./taps');
const { isBackendProxyStreamUrl, BACKEND_PORT, gatewayURL, streamDebug, runtime } = require('./runtime');

// 上游连接复用：HLS 一个视频几十段，每段省一次 TCP+TLS 握手（约 100-300ms/段）
const upstreamAgents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 })
};
const UPSTREAM_TIMEOUT = 15000;   // 上游挂起兜底：超时让播放器快速走 fail 换线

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
  const reqTag = 'st-' + Math.random().toString(36).slice(2, 8);
  // 后端推流地址（任意蜘蛛 /spider/<x>/proxy/，如 muou 网盘原画多线程代理）：
  // 响应头含中文文件名会被 Node HTTP 解析器拒收（实测 muou 站夸克原画
  // 100% 复现 Invalid header value char → 502 → 播放器跳极速线）。
  // 改走原始 socket 转发（头清洗 + 206 补 CL + 超时重试）。
  if (isBackendProxyStreamUrl(targetUrl)) {
    streamDebug(`${reqTag} start raw-backend-stream range=${req.headers.range || '-'} url=${targetUrl.slice(0, 90)}`);
    return rawBackendStream(res, {
      method: req.method,
      pathWithQuery: parsedUrl.pathname + parsedUrl.search,
      srcHeaders: { range: req.headers.range, 'user-agent': req.headers['user-agent'] },
      port: Number(parsedUrl.port) || BACKEND_PORT,
      tag: reqTag,
      srcUrl: targetUrl
    });
  }
  // 本地后端推流地址（夸克等网盘原画多线程代理）：Chrome 播放器会「首发-
  // 中止-跳尾取 moov」，前一会话收尾期间下一个请求可能排队——放宽超时并
  // 允许超时重试一次，避免 demuxer 拿不到 moov 报 data source error
  const isSelfBackendProxy = /^127\.0\.0\.1$/.test(parsedUrl.hostname) && /\/spider\/push\/proxy\//.test(parsedUrl.pathname);
  const upstreamTimeout = isSelfBackendProxy ? 45000 : UPSTREAM_TIMEOUT;
  streamDebug(`${reqTag} start range=${req.headers.range || '-'} self=${isSelfBackendProxy} to=${upstreamTimeout} url=${targetUrl.slice(0, 90)}`);

  const makeAttempt = () => clientLib.request(targetUrl, {
    method: 'GET',
    agent: upstreamAgents[parsedUrl.protocol.replace(':', '')],
    timeout: upstreamTimeout,
    headers: { ...headers, host: parsedUrl.host }
  }, (proxyRes) => {
    streamDebug(`${reqTag} response ${proxyRes.statusCode} ct=${proxyRes.headers['content-type'] || ''} cl=${proxyRes.headers['content-length'] || '-'} cr=${(proxyRes.headers['content-range'] || '-').slice(0, 40)}`);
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
              return trimmed.replace(/URI=["']([^"']+)["']/g, (_match, uri) => {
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

    proxyRes.on('data', b => { runtime.streamBytes += b.length; });
    res.writeHead(proxyRes.statusCode, resHeaders);

    const reqUrlObj = new URL(req.url, gatewayURL());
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
          streamDebug(`${reqTag} audio swap failed, passthrough: ${e.message}`);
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

    // 内嵌字幕收集器（CDN 直链等通用路径）：透传的同时按文件偏移喂入
    const subTap = subtitleTapFor(targetUrl);
    if (subTap) {
      const crStart = /bytes\s+(\d+)-/i.exec(proxyRes.headers['content-range'] || '');
      let off = proxyRes.statusCode === 206 ? (crStart ? Number(crStart[1]) : Math.max(0, rangeStart)) : 0;
      const tapper = new Transform({
        transform(c, _encoding, cb) { subTap.feed(off, c); off += c.length; cb(null, c); }
      });
      // 上游半途出错：两头一起掐断，别让下游挂着等一个永远不会来的结尾
      proxyRes.on('error', () => { try { tapper.destroy(); } catch (e) {} if (!res.destroyed) res.destroy(); });
      proxyRes.pipe(tapper).pipe(res);
      return;
    }
    proxyRes.pipe(res);
  });

  let proxyReq = null;
  let timedOutRetries = 0;
  let retrying = false;   // 超时→destroy 会派生 socket error；重试期间 error 处理器不得写 502

  const bindProxyEvents = () => {
    proxyReq.on('error', (err) => {
      streamDebug(`${reqTag} upstream error${retrying ? ' (retrying, suppressed)' : ''}: ${err.message}`);
      if (retrying) return;   // 超时引发的挂断：重试已接管，不能提前 502
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        res.end(`Proxy Error: ${err.message}`);
      }
    });
    proxyReq.on('timeout', () => {
      streamDebug(`${reqTag} timeout (retry=${timedOutRetries})`);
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

  const cleanup = () => { if (!proxyReq.destroyed) proxyReq.destroy(); streamDebug(`${reqTag} client-close`); };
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

module.exports = { handleStreamProxy, handleFetchUrl };
