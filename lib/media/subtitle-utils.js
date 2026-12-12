'use strict';
const http = require('http');
const https = require('https');

// ---- minimal range GET (raw http module; keepalives not needed) ----
function fetchRange(url, headers, start, end, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(url, {
      headers: { ...headers, Range: `bytes=${start}-${end}` },
      timeout: timeoutMs || 30000,
    }, (res) => {
      if (res.statusCode >= 300) { res.resume(); return done(reject, new Error('upstream HTTP ' + res.statusCode)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done(resolve, { buf: Buffer.concat(chunks), status: res.statusCode, headers: res.headers }));
      res.on('error', (e) => done(reject, e));
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    req.on('error', (e) => done(reject, e));
  });
}

// MKV 导出 SRT/ASS，MP4 导出 VTT。统一时间分解，保留各格式的小数精度。
function formatTime(value, format) {
  const ms = Math.max(0, Math.round(value));
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const hours = Math.floor(ms / 3600000);
  const stamp = [format === 'vtt' ? pad(hours) : hours, pad(Math.floor(ms / 60000) % 60), pad(Math.floor(ms / 1000) % 60)].join(':');
  if (format === 'ass') return stamp + '.' + pad(Math.floor(ms % 1000 / 10));
  return stamp + (format === 'srt' ? ',' : '.') + pad(ms % 1000, 3);
}
module.exports = { fetchRange, formatTime };
