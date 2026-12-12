'use strict';

const net = require('net');
const { BACKEND_PORT, runtime, CONT_DEBUG, contDbg } = require('./runtime');
const { subtitleTapFor } = require('./taps');
const { createAudioHeader, swapHeader } = require('./audio-header');
const { createChunkDecoder } = require('./chunk-decoder');
const {
  pushStreamCache, streamCacheEntry, finalizeRun, evictStreamEntryBudget, evictStreamCacheGlobal
} = require('./stream-cache');

const MiB = 1024 * 1024;
const PROBE_SIZE = 2 * MiB;
const SEQUENTIAL_SIZE = 4 * MiB;
const RANGE_REWRITE_MIN = 64 * MiB;
const MAX_HEAD = 64 * 1024;

// Chromium 会用开区间或超长闭区间探测媒体。限制单段大小，不改变小范围精确读。
// 先稳定读完两个相邻小段才放大；拖动、慢段、取消或断流都会退回探测档。
function planRange(header, entry) {
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(header || ''));
  if (!m) return { header, start: null, streaming: false };
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : null;
  if (!Number.isSafeInteger(start) || (end != null && (!Number.isSafeInteger(end) || start > end))) {
    return { header, start: null, streaming: false };
  }
  const streaming = end == null || end - start + 1 > RANGE_REWRITE_MIN;
  if (!streaming) return { header, start, end, streaming };
  const previous = entry?.sequence;
  const streak = previous && previous.next === start && Date.now() - previous.at < 5000 ? previous.streak : 0;
  const size = streak >= 2 ? SEQUENTIAL_SIZE : PROBE_SIZE;
  const bound = Math.min(start + size - 1, entry?.total ? entry.total - 1 : Infinity, end ?? Infinity);
  return { start, end: bound, streaming, streak, header: bound >= start ? 'bytes=' + start + '-' + bound : header };
}

function serveCached(res, entry, range, audioTrack) {
  if (!entry || range.start == null) return false;
  const { start, end, streaming } = range;
  const target = streaming ? start : Math.min(end, entry.total ? entry.total - 1 : Infinity);
  let run;
  for (const candidate of entry.runs) {
    const tail = candidate.start + candidate.filled;
    if (candidate.start > start || tail <= target) continue;
    if (!run || tail > run.start + run.filled) run = candidate;
  }
  if (!run) return false;
  const last = Math.min(end, run.start + run.filled - 1);
  if (last < start) return false;
  // 单字节长度探测或过短的缓存片段不适合作为播放器文件头。
  if (streaming && !start && last + 1 < Math.min(entry.total || Infinity, 256 * 1024)) return false;
  // 填充中的段不能复用旧快照，避免响应实际长度小于 Content-Length。
  const bytes = run.done ? run.buf : Buffer.concat(run.parts, run.filled);
  res.writeHead(206, {
    'Content-Type': entry.contentType || 'video/mp4',
    'Content-Range': 'bytes ' + start + '-' + last + '/' + (entry.total || '*'),
    'Content-Length': String(last - start + 1),
    'Accept-Ranges': 'bytes',
    'X-Tvbox-Cache': 'hit',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(swapHeader(bytes.subarray(start - run.start, last + 1 - run.start), audioTrack));
  entry.at = Date.now();
  return true;
}

// 部分后端返回非 ASCII 文件名，不能直接让 Node 的 HTTP 解析器处理。
// 在向客户端发出 206 之前校验区间、总长及长度，错误响应不进入视频缓存。
function parseHead(head, range) {
  const lines = head.split('\r\n');
  const code = Number(lines[0].split(' ')[1]);
  if (!Number.isInteger(code) || code < 200 || code > 599) throw Error('invalid response status');
  const headers = {};
  let chunked = false;
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    let value = line.slice(i + 1).trim();
    if (!/^[\w-]+$/.test(key) || ['connection', 'keep-alive', 'trailer'].includes(key)) continue;
    if (key === 'transfer-encoding') {
      chunked = /chunked/i.test(value);
      continue;
    }
    if (/[^\x20-\x7E]/.test(value)) {
      if (key !== 'content-disposition') continue;
      const match = value.match(/filename="?([^";]*)/i);
      if (!match) continue;
      value = "attachment; filename*=UTF-8''" + encodeURIComponent(Buffer.from(match[1], 'latin1').toString('utf8'));
    }
    headers[key] = value;
  }
  if (chunked) delete headers['content-length'];
  let length = headers['content-length'] != null ? Number(headers['content-length']) : null;
  if (length != null && (!Number.isSafeInteger(length) || length < 0)) throw Error('invalid length');
  let total = 0, start = 0;
  if (code === 206) {
    const cr = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headers['content-range'] || '');
    if (!cr) throw Error('missing Content-Range');
    start = Number(cr[1]);
    const end = Number(cr[2]);
    total = cr[3] === '*' ? 0 : Number(cr[3]);
    if (![start, end, total].every(Number.isSafeInteger) || end < start || (total && end >= total) ||
        (range.start != null && (start !== range.start || end > range.end)) ||
        (length != null && length !== end - start + 1)) throw Error('misaligned range');
    length = end - start + 1;
    headers['content-length'] = String(length);
  }
  return { code, headers, chunked, length, total, start };
}

function rawBackendStream(res, opts) {
  const { method = 'GET', pathWithQuery, srcHeaders = {}, port = BACKEND_PORT, tag = 'bs',
    srcUrl = '', audioTrack = null, playback, stats = runtime.streamStats, headTimeoutMs = 45000, retryDelayMs = 500 } = opts;
  let entry = pushStreamCache.get(pathWithQuery);
  const range = planRange(srcHeaders.range, entry);
  if (method === 'GET' && serveCached(res, entry, range, audioTrack)) {
    stats.record(playback, 'cacheHit');
    return;
  }
  let audioHeader;
  const startedAt = Date.now();
  let socket, headTimer, retryTimer, bodyTimer, response, run, decodeChunked;
  let done = false, detached = false, paused = false, retried = false;
  let received = 0, lastData = 0, resumed = false;

  function finish(reason = '') {
    if (done) return;
    clearTimeout(headTimer);
    clearTimeout(retryTimer);
    clearInterval(bodyTimer);
    const short = method !== 'HEAD' && response?.length != null && received !== response.length;
    // 206 中途断开：同一响应内仅补一次缺口，已送出的前缀不能重发。
    // 客户端取消、畸形响应、无范围支持的 200 都不能这样补。
    if (short && run && !resumed && received > 0 && !detached && !res.destroyed && !res.writableEnded &&
        ['', 'proxy error', 'proxy closed', 'incomplete chunk'].includes(reason)) {
      resumed = true;
      const previous = socket;
      socket = null;
      previous?.destroy();
      retryTimer = setTimeout(attempt, Math.min(200, retryDelayMs));
      return;
    }
    done = true;
    socket?.destroy();
    let outcome = resumed ? 'recovered' : 'completed';
    if (reason === 'client closed') outcome = response ? 'clientClosed' : 'cancelBeforeHead';
    else if (reason === 'header timeout') outcome = 'headerTimeout';
    else if (reason === 'body timeout') outcome = 'bodyTimeout';
    else if (reason === 'invalid stream response' || reason === 'oversized response head') outcome = 'invalid';
    else if (short) outcome = 'shortRead';
    else if (reason || response?.code >= 400) outcome = 'upstreamError';
    else if (detached) outcome = 'detachedComplete';
    stats.record(playback, outcome, received, short ? response.length : 0);
    if (CONT_DEBUG) contDbg('[' + tag + '] ' + (reason || (short ? 'short' : 'end')) + ' bytes=' + received + ' detached=' + detached);
    if (run) {
      if (run.filled && !short && !reason) {
        finalizeRun(run);
        if (range.streaming && !detached && !resumed && Date.now() - startedAt < 2000) {
          entry.sequence = { next: range.start + received, at: Date.now(), streak: range.streak + 1 };
        }
      } else {
        const i = entry.runs.indexOf(run);
        if (i >= 0) {
          entry.bytes -= run.filled;
          entry.runs.splice(i, 1);
        }
      }
      evictStreamEntryBudget(entry);
    }
    if (detached || res.destroyed || res.writableEnded) return;
    if (reason || short) {
      if (res.headersSent) return res.destroy();
      res.writeHead(reason === 'header timeout' ? 504 : 502, { 'Content-Type': 'text/plain' });
      return res.end(reason || 'short response');
    }
    res.end(audioHeader?.finish() || undefined);
  }

  function detach() {
    if (done || detached) return;
    // 仅收尾已经核实且有界的媒体段。忽略 Range 的 200 全量响应不能后台读完整部片。
    if (!socket || !run || run.done || run.bound > SEQUENTIAL_SIZE) return finish('client closed');
    detached = true;
    paused = false;
    lastData = Date.now();
    socket.resume();
  }
  res.on('close', detach);
  res.on('error', detach);
  res.on('drain', () => {
    if (done || detached) return;
    paused = false;
    lastData = Date.now();
    socket?.resume();
  });

  function writeBody(data) {
    if (done || !data.length) return;
    if (response.length != null && received + data.length > response.length) throw Error('excess response body');
    const offset = response.start + received;
    received += data.length;
    runtime.streamBytes += data.length;
    if (run) {
      run.parts.push(data);
      run.filled += data.length;
      entry.bytes += data.length;
      if (entry.bytes > entry.budget) evictStreamEntryBudget(entry);
      evictStreamCacheGlobal();
    }
    if (response.code === 200 || response.code === 206) subtitleTapFor(srcUrl)?.feed(offset, data);
    if (detached) return;
    const output = audioHeader ? audioHeader.write(data) : data;
    if (output && !res.write(output)) {
      socket.pause();
      paused = true;
    }
  }

  function receiveHead(head, requested) {
    const parsed = parseHead(head, requested);
    const { code, headers, chunked, length, total } = parsed;
    if (response) {
      // 补流必须精确对应剩余区间。文件大小或版本发生变化时，不能拼接不同文件。
      if (code !== 206 || total !== response.total || length !== response.length - received ||
          ['etag', 'last-modified'].some(k => response.headers[k] && response.headers[k] !== headers[k])) {
        throw Error('invalid resumed range');
      }
      response.chunked = chunked;
    } else {
      response = parsed;
      res.writeHead(code, headers);
    }
    if (CONT_DEBUG) contDbg('[' + tag + '] ' + code + ' length=' + length + ' chunked=' + chunked);
    if (!resumed && method === 'GET' && code === 206 && range.start != null && length > 0) {
      if (total && entry?.total && total !== entry.total) pushStreamCache.delete(pathWithQuery);
      entry = streamCacheEntry(pushStreamCache, pathWithQuery);
      if (total) entry.total = total;
      if (headers['content-type']) entry.contentType = headers['content-type'];
      if (range.streaming) entry.sequence = null;
      run = { start: range.start, parts: [], filled: 0, bound: length, done: false, buf: null };
      entry.runs.unshift(run);
    }
    if (!resumed && (code === 200 || code === 206) && !response.start) audioHeader = createAudioHeader(audioTrack);
    decodeChunked = chunked ? createChunkDecoder(writeBody, () => finish()) : null;
    if (method === 'HEAD' || code === 204 || code === 304 || length === 0) return finish();
    lastData = Date.now();
    bodyTimer = setInterval(() => {
      if (!paused && Date.now() - lastData > 30000) finish('body timeout');
    }, 5000);
    bodyTimer.unref();
  }

  function attempt() {
    if (done) return;
    let head = Buffer.alloc(0);
    const requested = resumed ? { start: response.start + received, end: response.start + response.length - 1 } : range;
    if (resumed) requested.header = 'bytes=' + requested.start + '-' + requested.end;
    const active = socket = net.connect(port, '127.0.0.1');
    function interrupted(reason) {
      if (done || socket !== active) return;
      clearTimeout(headTimer);
      active.destroy();
      if (!response && !retried && !res.destroyed) {
        retried = true;
        socket = null;
        retryTimer = setTimeout(attempt, retryDelayMs);
      } else finish(reason);
    }
    // 只有收到完整响应头才撤销定时器。只收到半个头也必须重试或回复 504。
    headTimer = setTimeout(() => interrupted('header timeout'), headTimeoutMs);
    active.once('error', () => interrupted('proxy error'));
    active.once('close', () => interrupted('proxy closed'));
    active.once('end', () => {
      if (done || active !== socket) return;
      if (head) return interrupted('empty response');
      finish(response.chunked && (response.length == null || received !== response.length) ? 'incomplete chunk' : '');
    });
    active.once('connect', () => {
      if (done || active !== socket) return;
      const lines = [method + ' ' + pathWithQuery + ' HTTP/1.1', 'Host: 127.0.0.1:' + port, 'Connection: close'];
      for (const [key, value] of Object.entries(srcHeaders)) {
        if (value == null || ['range', 'connection', 'host', 'content-length', 'accept-encoding'].includes(key)) continue;
        lines.push(key + ': ' + (Array.isArray(value) ? value.join(', ') : value));
      }
      if (requested.header) lines.push('Range: ' + requested.header);
      active.write(lines.join('\r\n') + '\r\n\r\n');
      if (CONT_DEBUG) contDbg('[' + tag + '] send ' + (requested.header || '-'));
    });
    active.on('data', data => {
      if (done || active !== socket) return;
      try {
        if (head) {
          head = Buffer.concat([head, data]);
          const idx = head.indexOf('\r\n\r\n');
          if (idx > MAX_HEAD || (idx < 0 && head.length > MAX_HEAD)) return finish('oversized response head');
          if (idx < 0) return;
          clearTimeout(headTimer);
          receiveHead(head.toString('latin1', 0, idx), requested);
          data = head.subarray(idx + 4);
          head = null;
        }
        if (done || active !== socket || !data.length) return;
        lastData = Date.now();
        if (decodeChunked) decodeChunked(data);
        else writeBody(data);
        if (!done && active === socket && response.length != null && received === response.length && !response.chunked) finish();
      } catch (err) {
        finish('invalid stream response');
      }
    });
  }
  attempt();
}

module.exports = { rawBackendStream };
