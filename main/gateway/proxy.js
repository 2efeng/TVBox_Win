const http = require('http');
const https = require('https');
const { Transform } = require('stream');
const { audioSelection, createAudioHeader } = require('./audio-header');
const { rawBackendStream } = require('./backend-stream');
const { serveDirectCacheRange } = require('./stream-cache');
const { subtitleTapFor } = require('./taps');
const { isBackendProxyStreamUrl, BACKEND_PORT, streamDebug, runtime } = require('./runtime');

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
  const audioTrack = audioSelection(req);
  const reqTag = 'st-' + Math.random().toString(36).slice(2, 8);
  // 后端推流地址（任意蜘蛛 /spider/<x>/proxy/，如 muou 网盘原画多线程代理）：
  // 响应头含中文文件名会被 Node HTTP 解析器拒收（实测 muou 站夸克原画
  // 100% 复现 Invalid header value char → 502 → 播放器跳极速线）。
  // 改走原始 socket 转发（头清洗 + 206 补 CL + 超时重试）。
  if (isBackendProxyStreamUrl(targetUrl)) {
    streamDebug(`${reqTag} start raw-backend-stream range=${req.headers.range || '-'} host=${parsedUrl.hostname}`);
    return rawBackendStream(res, {
      method: req.method,
      pathWithQuery: parsedUrl.pathname + parsedUrl.search,
      srcHeaders: { range: req.headers.range, 'user-agent': req.headers['user-agent'] },
      port: BACKEND_PORT,   // 目标可能已经是网关回环地址，避免再进一次代理
      tag: reqTag,
      srcUrl: targetUrl, audioTrack,
      playback: new URL(req.url, 'http://localhost').searchParams.get('playback')
    });
  }
  // 本地后端推流地址（夸克等网盘原画多线程代理）：Chrome 播放器会「首发-
  // 中止-跳尾取 moov」，前一会话收尾期间下一个请求可能排队——放宽超时并
  // 允许超时重试一次，避免 demuxer 拿不到 moov 报 data source error
  const isSelfBackendProxy = /^127\.0\.0\.1$/.test(parsedUrl.hostname) && /\/spider\/push\/proxy\//.test(parsedUrl.pathname);
  const upstreamTimeout = isSelfBackendProxy ? 45000 : UPSTREAM_TIMEOUT;
  streamDebug(`${reqTag} start range=${req.headers.range || '-'} self=${isSelfBackendProxy} to=${upstreamTimeout} host=${parsedUrl.hostname}`);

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

    const media = proxyRes.statusCode === 200 || proxyRes.statusCode === 206;
    const crStart = /bytes\s+(\d+)-/i.exec(proxyRes.headers['content-range'] || '');
    let offset = proxyRes.statusCode === 206 ? (crStart ? Number(crStart[1]) : Math.max(0, rangeStart)) : 0;
    const header = media && !offset ? createAudioHeader(audioTrack) : null;
    proxyRes.on('data', chunk => {
      runtime.streamBytes += chunk.length;
      if (media) subtitleTapFor(cacheKey)?.feed(offset, chunk);
      offset += chunk.length;
    });
    proxyRes.on('error', () => { if (!res.destroyed) res.destroy(); });
    res.writeHead(proxyRes.statusCode, resHeaders);
    if (header) {
      // 使用同一条 pipe 链保序并传递背压，避免首部还在排队时后续数据先发。
      const selected = new Transform({
        transform(chunk, _encoding, cb) { cb(null, header.write(chunk)); },
        flush(cb) { cb(null, header.finish()); }
      });
      selected.on('error', () => res.destroy());
      proxyRes.pipe(selected).pipe(res);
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
