/**
 * TVBox Win — 内嵌网关与流媒体中继（零 npm 依赖）
 * 端口默认 8990（避开原 TVBox_Web 的 8999，可并存）
 *
 * 路由总览：
 *   /api/stream            流代理（Range / 302 跟随 / M3U8 重写 / audio_track 音轨二进制改写）
 *   /api/media_tracks      MP4/MKV/HLS 音轨与字幕嗅探
 *   /api/subtitle/embed    MKV 内嵌字幕轨提取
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
const { inspectMediaTracks, swapMp4AudioTrack, swapMkvAudioTrack } = require('../lib/media-inspector');
const { extractSubtitleTrack } = require('../lib/mkv-sub-extractor');
const extEngine = require('../lib/ext-source-engine');

const PORT = Number(process.env.TVBOX_WIN_PORT) || 8990;
const BACKEND_PORT = Number(process.env.TVBOX_WIN_BACKEND_PORT) || 9989;
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');

let server = null;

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
function handleStreamProxy(req, res, targetUrl, customHeadersStr, redirectDepth = 0) {
  let headers = {};
  if (customHeadersStr) {
    try {
      const parsed = JSON.parse(customHeadersStr);
      for (const [k, v] of Object.entries(parsed)) headers[k.toLowerCase()] = v;
    } catch (e) { /* 忽略畸形 header */ }
  }
  if (req.headers.range) headers['range'] = req.headers.range;
  if (!headers['user-agent']) headers['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0';

  const parsedUrl = new URL(targetUrl);
  const clientLib = parsedUrl.protocol === 'https:' ? https : http;

  const proxyReq = clientLib.request(targetUrl, {
    method: 'GET',
    headers: { ...headers, host: parsedUrl.host }
  }, (proxyRes) => {
    if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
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
      return handleStreamProxy(req, res, redirectUrl, customHeadersStr, redirectDepth + 1);
    }

    const contentType = proxyRes.headers['content-type'] || '';
    // 大小写不敏感：application/x-mpegURL、application/vnd.apple.mpegurl 等变体都要命中
    const isM3u8 = contentType.toLowerCase().includes('mpegurl') || parsedUrl.pathname.toLowerCase().endsWith('.m3u8');

    if (isM3u8) {
      const chunks = [];
      proxyRes.on('data', c => chunks.push(c));
      proxyRes.on('end', () => {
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
      let targetScanBytes = 8 * 1024 * 1024;
      let detectedHeader = false;

      proxyRes.on('data', (chunk) => {
        if (!intercepted) {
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
                  targetScanBytes = Math.min(p + sz + 64, 16 * 1024 * 1024);
                  break;
                }
                if (sz < 8 || p + sz > probe.length) break;
                p += sz;
              }
            }
          }
          if (totalBytes >= targetScanBytes) {
            intercepted = true;
            const fullBuf = Buffer.concat(initialChunks);
            let modified;
            if (fullBuf[0] === 0x1a && fullBuf[1] === 0x45 && fullBuf[2] === 0xdf && fullBuf[3] === 0xa3) {
              modified = swapMkvAudioTrack(fullBuf, targetAudioTrack);
            } else {
              modified = swapMp4AudioTrack(fullBuf, targetAudioTrack);
            }
            initialChunks = null;
            if (!res.destroyed && !res.writableEnded) {
              const ok = res.write(modified);
              if (!ok) {
                proxyRes.pause();
                res.once('drain', () => { if (!proxyRes.destroyed) proxyRes.resume(); });
              }
            }
          }
        } else if (!res.destroyed && !res.writableEnded) {
          const ok = res.write(chunk);
          if (!ok) {
            proxyRes.pause();
            res.once('drain', () => { if (!proxyRes.destroyed) proxyRes.resume(); });
          }
        }
      });

      proxyRes.on('end', () => {
        if (!intercepted && initialChunks && initialChunks.length > 0) {
          const fullBuf = Buffer.concat(initialChunks);
          let modified;
          if (fullBuf[0] === 0x1a && fullBuf[1] === 0x45 && fullBuf[2] === 0xdf && fullBuf[3] === 0xa3) {
            modified = swapMkvAudioTrack(fullBuf, targetAudioTrack);
          } else {
            modified = swapMp4AudioTrack(fullBuf, targetAudioTrack);
          }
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

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end(`Proxy Error: ${err.message}`);
    }
  });

  const cleanup = () => { if (!proxyReq.destroyed) proxyReq.destroy(); };
  res.on('close', () => { if (!res.writableEnded) cleanup(); });
  req.on('error', cleanup);
  res.on('error', cleanup);

  proxyReq.end();
}

// ===================== 外部 URL 抓取 =====================
function handleFetchUrl(req, res, targetUrl) {
  try {
    const parsedUrl = new URL(targetUrl);
    const clientLib = parsedUrl.protocol === 'https:' ? https : http;
    const fetchReq = clientLib.get(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      }
    }, (fetchRes) => {
      if ([301, 302, 303, 307, 308].includes(fetchRes.statusCode) && fetchRes.headers.location) {
        const redirectUrl = new URL(fetchRes.headers.location, targetUrl).href;
        return handleFetchUrl(req, res, redirectUrl);
      }
      res.writeHead(fetchRes.statusCode, {
        'Content-Type': fetchRes.headers['content-type'] || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS'
      });
      fetchRes.pipe(res);
    });
    fetchReq.on('error', (err) => {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: 'Failed to fetch external URL', message: err.message }));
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
const RESP_CACHE_MAX_BYTES = 2 * 1024 * 1024;

function respCacheDir() { return path.join(DATA_ROOT, 'resp_cache'); }

function cacheKey(method, urlPathWithQuery, body) {
  return crypto.createHash('sha1')
    .update(`${method} ${urlPathWithQuery}\n${body || ''}`)
    .digest('hex');
}

function readRespCache(key) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(respCacheDir(), key + '.json'), 'utf8'));
    if (!o || !o.b64) return null;
    return { t: o.t, ct: o.ct, buf: Buffer.from(o.b64, 'base64') };
  } catch (e) { return null; }
}

function writeRespCache(key, ct, buf) {
  try {
    if (!buf || buf.length === 0 || buf.length > RESP_CACHE_MAX_BYTES) return;
    fs.mkdirSync(respCacheDir(), { recursive: true });
    fs.writeFileSync(path.join(respCacheDir(), key + '.json'),
      JSON.stringify({ t: Date.now(), ct, b64: buf.toString('base64') }));
  } catch (e) { /* 缓存失败不影响主流程 */ }
}

function pruneRespCache() {
  try {
    const dir = respCacheDir();
    if (!fs.existsSync(dir)) return;
    const cutoff = Date.now() - 7 * 86400e3;
    let files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    for (const f of files) {
      try {
        const p = path.join(dir, f);
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (e) {}
    }
    files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    if (files.length > 3000) {
      const sorted = files.map(f => {
        try { return { f, m: fs.statSync(path.join(dir, f)).mtimeMs }; } catch (e) { return { f, m: 0 }; }
      }).sort((a, b) => a.m - b.m);
      for (let i = 0; i < sorted.length - 3000; i++) {
        try { fs.unlinkSync(path.join(dir, sorted[i].f)); } catch (e) {}
      }
    }
  } catch (e) {}
}

function isCacheableBackendPath(pathname) {
  if (pathname === '/api/config') return true;
  return /^\/(?:api\/)?spider\/[^/]+(?:\/\d+)?\/(home|category|detail|search)$/.test(pathname);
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
          res.writeHead(200, {
            'Content-Type': cached.ct || 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'X-Cache': 'stale-5xx'
          });
          res.end(cached.buf);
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
      // 引擎未就绪/不可达：stale 直出（界面秒开的关键路径）
      if (cached) {
        res.writeHead(200, {
          'Content-Type': cached.ct || 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'X-Cache': 'stale'
        });
        res.end(cached.buf);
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

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('File not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*'
    };
    if (['.html', '.js', '.css'].includes(ext)) headers['Cache-Control'] = 'no-cache';
    else headers['Cache-Control'] = 'public, max-age=86400';
    res.writeHead(200, headers);
    res.end(content);
  });
}

// ===================== HTTP 服务 =====================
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
      const target = searchParams.get('url');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Missing url parameter' }));
      }
      let headers = {};
      const hStr = searchParams.get('headers');
      if (hStr) { try { headers = JSON.parse(hStr); } catch (e) {} }
      inspectMediaTracks(target, headers).then(meta => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(meta));
      }).catch(err => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, audioTracks: [], subtitleTracks: [], error: err.message }));
      });
      return;
    }

    if (pathname === '/api/subtitle/embed') {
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
      extractSubtitleTrack(target, headers, track != null && track !== '' ? Number(track) : null)
        .then(out => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify(out));
        })
        .catch(err => {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: err.message || String(err) }));
        });
      return;
    }

    if (pathname === '/api/fetch_source') {
      const target = searchParams.get('url');
      if (!target) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ error: 'Missing url parameter' }));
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
    if (pathname === '/api/ext/dex_bridge') {
      return extEngine.handleDexBridgeEndpoint(req, res);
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
      return forwardToBackend(req, res, pathname);
    }

    // ---- 设置中心页面 ----
    if (pathname === '/website' || pathname === '/website/' || pathname === '/website/index.html' ||
        pathname === '/settings' || pathname === '/settings.html') {
      return serveStatic(res, path.join(RENDERER_DIR, 'settings.html'));
    }

    // ---- 页面路由 ----
    if (pathname === '/' || pathname === '/index.html') {
      return serveStatic(res, path.join(RENDERER_DIR, 'index.html'));
    }
    if (pathname === '/player' || pathname === '/player.html') {
      return serveStatic(res, path.join(RENDERER_DIR, 'player.html'));
    }

    // ---- renderer 静态资源 ----
    if (pathname.startsWith('/assets/') || pathname.startsWith('/css/') || pathname.startsWith('/js/')) {
      const safe = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
      const filePath = path.join(RENDERER_DIR, safe);
      if (filePath.startsWith(RENDERER_DIR)) return serveStatic(res, filePath);
    }

    // ---- Favicon 便捷路由 ----
    if (pathname === '/favicon.ico') {
      return serveStatic(res, path.join(RENDERER_DIR, 'assets', 'favicon.ico'));
    }

    // ---- SPA 回退：未知路径回主界面 ----
    if (req.method === 'GET' && !pathname.includes('.')) {
      return serveStatic(res, path.join(RENDERER_DIR, 'index.html'));
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  };
}

// ===================== 启停 =====================
function startServer(opts = {}) {
  DATA_ROOT = (opts && opts.dataRoot) || DATA_ROOT;
  extEngine.init({ backendUrl: BACKEND_URL });
  server = http.createServer(createHandler());
  serverInfo.port = PORT;
  pruneRespCache();

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      // 自动换下一个端口（最多 +10），独立运行时避免残留进程占用导致无法启动
      if (serverInfo.port - PORT < 10) {
        const next = serverInfo.port + 1;
        console.warn(`[Server] 端口 ${serverInfo.port} 被占用，尝试 ${next} ...`);
        serverInfo.port = next;
        try { server.close(); } catch (e) {}
        server = http.createServer(createHandler());
        bindServer(server);
      } else {
        console.error(`\n❌ [TVBox Win] 端口 ${PORT}~${PORT + 10} 均被占用，请先结束残留进程（停止.bat）。\n`);
      }
    } else {
      console.error('[Server] error:', err.message);
    }
  });

  return new Promise((resolve) => {
    serverInfo._resolve = resolve;
    bindServer(server);
  });
}

function bindServer(srv) {
  // 仅绑定本机回环：服务只供当前应用使用，不开放局域网访问（也免去防火墙弹窗）
  srv.listen(serverInfo.port, '127.0.0.1', () => {
    console.log('======================================================');
    console.log(`🚀 TVBox Win 网关已启动: http://127.0.0.1:${serverInfo.port}（仅本机）`);
    console.log(`⚙️  后端引擎: ${BACKEND_URL}`);
    console.log('======================================================');
    if (serverInfo._resolve) { const r = serverInfo._resolve; serverInfo._resolve = null; r(serverInfo.port); }
  });
}

function stopServer() {
  if (server) {
    try { server.close(); } catch (e) {}
    server = null;
  }
}

const serverInfo = { port: PORT, _resolve: null };

function getServerInfo() {
  return serverInfo;
}

module.exports = { startServer, stopServer, getServerInfo, PORT, BACKEND_URL };
