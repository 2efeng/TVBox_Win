/**
 * MKV embedded text-subtitle extractor (zero-dependency).
 *
 * MKV interleaves subtitle frames with A/V throughout the whole file, so
 * extracting a subtitle track means streaming the file once and collecting
 * the SimpleBlock payloads of that track. Text codecs only — image subs
 * (PGS/VobSub) are refused with a clear message.
 *
 * Timecodes come from Cluster Timecode (absolute) + per-block int16 offset;
 * cue end = start of the next block on the same track (capped).
 */
const http = require('http');
const https = require('https');

const SIZE_CAP = 12 * 1024 * 1024 * 1024; // 拒绝超大文件（顺序流式扫描，实际由 DEADLINE 保护）
const DEADLINE_MS = 20 * 60 * 1000;        // whole extraction must finish in 20min（大文件 ~8MB/s 流速）
const cache = new Map();                   // key -> { text, format, at }

// ---- 并行窗口扫描（v1.5.61）----
// MKV 字幕块与音视频按时间交错散布全文件且无轨索引：字节总量不可省，但
// 单连接顺序读的墙钟时间可以压——按窗口并发 Range 拉流，各自从簇边界
// 同步解析、收集目标轨字幕块，按时间戳归并去重。实测 525MB ~6min → ~1min。
const PARALLEL_MIN_BYTES = 32 * 1024 * 1024;  // 小文件顺序扫描已足够快，不值得开多连接
const WINDOW_TARGET = 48 * 1024 * 1024;       // 每窗口目标大小（决定窗口数下限）
const WINDOW_MAX = 12;                        // 并发连接上限（避免与播放抢带宽失控）
const WINDOW_OVERLAP = 4 * 1024 * 1024;       // 窗口回看重叠（跨窗口边界的簇由两侧窗口覆盖）
const CLUSTER_SYNC_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
const CLUSTER_SIZE_CAP = 64 * 1024 * 1024;    // 簇大小的合理性上限（同步候选校验）

// 提取走查调试日志：TVBOX_MKV_DEBUG=1 时启用（诊断簇对齐/块收集问题用）
const DBG = process.env.TVBOX_MKV_DEBUG === '1'
  ? (msg) => { try { console.error('[MKVDBG] ' + msg); } catch (e) {} }
  : null;

function md5ish(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36) + '_' + s.length;
}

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

// ---- streaming reader ----
class StreamReader {
  constructor(url, headers) {
    this.url = url; this.headers = headers;
    this.buf = Buffer.alloc(0); this.eof = false;
    this.deadline = Date.now() + DEADLINE_MS;
    this.started = false;
  }
  async start() {
    if (this.started) return;
    this.started = true;
    const u = new URL(this.url);
    const lib = u.protocol === 'https:' ? https : http;
    this.res = await new Promise((resolve, reject) => {
      // socket 空闲超时必须有：上游停摆时 iter.next() 永不 settle，
      // fill() 的 deadline 检查再也不会执行，整条提取链路挂死漏 socket
      const req = lib.get(this.url, { headers: this.headers, timeout: 20000 }, resolve);
      req.on('timeout', () => { req.destroy(new Error('upstream stalled (20s no data)')); });
      req.on('error', reject);
    });
    if (this.res.statusCode >= 300) {
      this.res.resume();
      throw new Error('upstream HTTP ' + this.res.statusCode);
    }
    this.iter = this.res[Symbol.asyncIterator]();
  }
  async fill() {
    if (this.eof) return false;
    await this.start();
    if (Date.now() > this.deadline) throw new Error('extraction timeout (12min)');
    const { value, done } = await this.iter.next();
    if (done) { this.eof = true; return false; }
    this.readBytes = (this.readBytes || 0) + value.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    return true;
  }
  async need(n) {
    while (this.buf.length < n) { if (!(await this.fill())) return this.buf.length >= n; }
    return true;
  }
  take(n) { const out = this.buf.slice(0, n); this.buf = this.buf.slice(n); return out; }
  async skip(n) {
    while (n > 0) {
      if (this.buf.length) {
        const c = Math.min(n, this.buf.length);
        this.buf = this.buf.slice(c); n -= c;
      } else if (!(await this.fill())) return false;
    }
    return true;
  }
  destroy() { try { this.res && this.res.destroy(); } catch (e) {} }
}

// vint with length marker (element ids AND sizes)
function readVintMarker(buf, pos) {
  const b = buf[pos];
  let len = 0, mask = 0x80;
  while (mask && !(b & mask)) { len++; mask >>= 1; }
  if (!mask) return { len: 0 };
  len += 1;
  if (pos + len > buf.length) return { len: 0 };
  let value = b & (mask - 1);
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i];
  return { len, value };
}

const ID_SEGMENT = Buffer.from([0x18, 0x53, 0x80, 0x67]);
const ID_TRACKS = Buffer.from([0x16, 0x54, 0xae, 0x6b]);

/**
 * Peek+consume the next element header at the reader's position.
 * Returns { id: Buffer, size: Number (0 = unknown), headerLen } WITHOUT
 * touching the payload, or null at clean EOF. Throws on hopelessly short data.
 */
async function nextElement(reader) {
  // 12 bytes covers any id(≤4)+size(≤8) combination
  while (reader.buf.length < 12 && !(reader.eof)) { if (!(await reader.fill())) break; }
  if (reader.buf.length < 2) return null;
  let idv = readVintMarker(reader.buf, 0);
  if (!idv.len) return null;
  // wait for the full size field
  const needForSize = idv.len + 8;
  while (reader.buf.length < needForSize && !reader.eof) { if (!(await reader.fill())) break; }
  const szv = readVintMarker(reader.buf, idv.len);
  if (!szv.len) {
    // truncated header at the tail of the stream — consume id and stop
    reader.take(idv.len);
    return null;
  }
  const headerBuf = reader.buf.slice(0, idv.len + szv.len);
  const id = reader.take(idv.len + szv.len).slice(0, idv.len);
  return { id, size: szv.value, headerLen: idv.len + szv.len, headerBuf };
}

// 头部字节退回流缓冲（越界元素已预读的 header 必须归还，否则流错位）
function untakeHeader(reader, el) {
  if (el && el.headerBuf && el.headerBuf.length) {
    reader.buf = reader.buf.length ? Buffer.concat([el.headerBuf, reader.buf]) : Buffer.from(el.headerBuf);
  }
}

/** 范围流读取器：与 StreamReader 同一套 fill/need/take/skip 协议，但请求指定字节区间（并行窗口用） */
class RangeStreamReader {
  constructor(url, headers, startPos, endPos) {
    this.url = url; this.headers = headers;
    this.startPos = startPos; this.endPos = endPos;   // inclusive（勿用 this.start——会覆盖 start() 方法）
    this.buf = Buffer.alloc(0); this.eof = false;
    this.deadline = Date.now() + DEADLINE_MS;
  }
  async start() {
    const u = new URL(this.url);
    const lib = u.protocol === 'https:' ? https : http;
    this.res = await new Promise((resolve, reject) => {
      const req = lib.get(this.url, {
        headers: { ...this.headers, Range: `bytes=${this.startPos}-${this.endPos}` },
        timeout: 20000
      }, resolve);
      req.on('timeout', () => { req.destroy(new Error('upstream stalled (20s no data)')); });
      req.on('error', reject);
    });
    if (this.res.statusCode >= 300) {
      this.res.resume();
      throw new Error('upstream HTTP ' + this.res.statusCode);
    }
    this.iter = this.res[Symbol.asyncIterator]();
  }
  async fill() {
    if (this.eof) return false;
    if (!this.res) await this.start();
    if (Date.now() > this.deadline) throw new Error('extraction timeout');
    const { value, done } = await this.iter.next();
    if (done) { this.eof = true; return false; }
    this.readBytes = (this.readBytes || 0) + value.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    return true;
  }
  async need(n) {
    while (this.buf.length < n) { if (!(await this.fill())) return this.buf.length >= n; }
    return true;
  }
  take(n) { const out = this.buf.slice(0, n); this.buf = this.buf.slice(n); return out; }
  async skip(n) {
    while (n > 0) {
      if (this.buf.length) {
        const c = Math.min(n, this.buf.length);
        this.buf = this.buf.slice(c); n -= c;
      } else if (!(await this.fill())) return false;
    }
    return true;
  }
  destroy() { try { this.res && this.res.destroy(); } catch (e) {} }
}

/** 目标轨字幕块收集器（顺序/并行两条路共用） */
function makeBlockConsumer(trackNum, blocks) {
  return (payload, clusterBaseMs) => {
    try {
      const tv = readVintMarker(payload, 0);
      if (!tv.len || tv.len > 4) return;
      const tn = tv.value;
      if (tn !== trackNum) return;
      const p = tv.len;
      if (p + 3 > payload.length) return;
      const relMs = payload.readInt16BE(p);
      const flags = payload[p + 2];
      if ((flags >> 1) & 0x06) return; // laced — subtitle blocks never are
      const text = payload.slice(p + 3).toString('utf8');
      if (!text.trim()) return;
      blocks.push({ ms: clusterBaseMs + relMs, text });
    } catch (e) {}
  };
}

/**
 * 窗口起点对齐：窗口起点可能落在任意元素中部，EBML 无法从中途解析——
 * 扫描寻找第一个簇起始（Cluster id + 合法 size vint）。跨块切断的 id 由
 * 尾部 3 字节保留逻辑覆盖。
 */
async function syncToCluster(reader) {
  for (;;) {
    if (!(await reader.need(16)) && reader.buf.length < 4) return false;
    let idx = -1;
    while ((idx = reader.buf.indexOf(CLUSTER_SYNC_ID, idx + 1)) !== -1) {
      const idv = readVintMarker(reader.buf, idx);
      const szv = readVintMarker(reader.buf, idx + idv.len);
      if (!szv.len) continue;   // size vint 残缺：误命中或数据未到齐，看下一个候选
      if (szv.value === 0 || szv.value <= CLUSTER_SIZE_CAP) {
        if (idx > 0) reader.take(idx);   // 丢弃簇头之前字节，从此簇开始解析
        return true;
      }
    }
    // 当前缓冲无有效簇头：只留尾 3 字节（防 id 跨块切断），继续拉流
    const keep = Math.min(3, reader.buf.length);
    const consumed = reader.buf.length - keep;
    if (consumed > 0) reader.take(consumed);
    if (reader.eof) return false;
    if (!(await reader.fill())) return false;
  }
}

/** 单窗口扫描：同步到簇边界后顺序走 EBML，收集目标轨字幕块直到窗口 EOF。
 * hooks.onBlocks(blocks)：每解析出 ~24 条就推一批（渐进挂载，不必等全文件扫完）；
 * hooks.onProgress(readBytes)：窗口已读字节数（并行聚合出整体进度）。 */
async function parseWindow(url, headers, trackNum, winStart, winEnd, hooks = {}) {
  const reader = new RangeStreamReader(url, headers, winStart, winEnd);
  const blocks = [];
  let flushed = 0, lastFlushAt = Date.now();
  const consume = makeBlockConsumer(trackNum, blocks);
  // 进度按时间节流（≥400ms 一报）：大片无字幕区间也能持续推进进度条
  let lastProgAt = 0;
  const reportProgress = () => {
    if (!hooks.onProgress || reader.readBytes == null) return;
    const now = Date.now();
    if (now - lastProgAt < 400) return;
    lastProgAt = now;
    hooks.onProgress(reader.readBytes);
  };
  const pushBlock = (payload, base) => {
    consume(payload, base);
    // 批数（≥24 条）或时间（≥1200ms）双条件推批：稀疏字幕不因凑不满一批而迟到
    if (hooks.onBlocks && (blocks.length - flushed >= 24 || (blocks.length > flushed && Date.now() - lastFlushAt >= 1200))) {
      hooks.onBlocks(blocks.slice(flushed));
      flushed = blocks.length;
      lastFlushAt = Date.now();
    }
  };
  let found = false;
  try {
    if (!await syncToCluster(reader)) { if (hooks.onProgress && reader.readBytes != null) hooks.onProgress(reader.readBytes); return { found: false, blocks }; }
    found = true;
    for (;;) {
      reportProgress();
      const el = await nextElement(reader);
      if (!el) break;
      if (el.id[0] === 0x1f) {
        // Cluster: walk children inline
        let clusterBase = 0;
        let remaining = el.size; // may be 0 (unknown) → until next Cluster id or EOF
        for (;;) {
          const cel = await nextElement(reader);
          if (!cel) break;
          // unknown-size cluster：下一个簇头即终点（header 已预读，必须退回）
          if (remaining === 0 && cel.id[0] === 0x1f) { untakeHeader(reader, cel); break; }
          const celTotal = cel.headerLen + (cel.size > 0 ? cel.size : 0);
          if (remaining > 0 && celTotal > remaining) { untakeHeader(reader, cel); break; }
          if (cel.id[0] === 0xe7 && cel.size > 0 && cel.size <= 8) { // Timecode
            if (!(await reader.need(cel.size))) break;
            const tc = reader.take(cel.size);
            clusterBase = tc.readUIntBE(0, tc.length);
          } else if ((cel.id[0] === 0xa3) && cel.size > 0 && cel.size <= 8 * 1024 * 1024) { // SimpleBlock
            if (!(await reader.need(cel.size))) break;
            pushBlock(reader.take(cel.size), clusterBase);
          } else if (cel.id[0] === 0xa0 && cel.size > 0) { // BlockGroup
            let gRemaining = cel.size;
            while (gRemaining > 0) {
              const gel = await nextElement(reader);
              if (!gel) break;
              const gelTotal = gel.headerLen + (gel.size > 0 ? gel.size : 0);
              if (gelTotal > gRemaining) { untakeHeader(reader, gel); break; }
              if (gel.id[0] === 0xa1 && gel.size > 0 && gel.size <= 8 * 1024 * 1024) { // Block
                if (!(await reader.need(gel.size))) break;
                pushBlock(reader.take(gel.size), clusterBase);
              } else if (gel.size === 0) {
                break;
              } else {
                await reader.skip(gel.size);
              }
              gRemaining -= gelTotal;
            }
            if (gRemaining > 0) await reader.skip(gRemaining); // trailing garbage guard
          } else if (cel.size === 0) {
            break; // unknown-size child — bail out of cluster
          } else {
            await reader.skip(cel.size);
          }
          if (remaining > 0) remaining -= celTotal;
        }
        if (remaining > 0) await reader.skip(remaining);
      } else if (el.size === 0) {
        break;
      } else {
        await reader.skip(el.size);
      }
    }
  } finally {
    // 尾批 + 终点进度（窗口扫完时 readBytes 即窗口总长）
    if (hooks.onBlocks && blocks.length > flushed) hooks.onBlocks(blocks.slice(flushed));
    if (hooks.onProgress && reader.readBytes != null) hooks.onProgress(reader.readBytes);
    reader.destroy();
  }
  return { found, blocks };
}

/** 并行窗口扫描入口：返回字幕块数组；所有窗口都找不到簇结构时返回 null（回退顺序扫描） */
async function scanParallelWindows(url, headers, trackNum, totalSize, opts = {}) {
  const n = opts.windows || Math.max(2, Math.min(WINDOW_MAX, Math.ceil(totalSize / WINDOW_TARGET)));
  const winSize = totalSize / n;
  const winProgress = [];
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const start = i > 0 ? Math.max(0, Math.floor(winSize * i) - WINDOW_OVERLAP) : 0;
    const end = Math.min(totalSize, Math.floor(winSize * (i + 1))) - 1;
    winProgress[i] = 0;
    jobs.push(parseWindow(url, headers, trackNum, start, end, {
      onBlocks: opts.onBlocks,
      onProgress: opts.onProgress ? (rb) => {
        winProgress[i] = rb;
        const done = winProgress.reduce((a, b) => a + b, 0);
        opts.onProgress(done, end - start + 1);
      } : null,
    }));
  }
  const results = await Promise.all(jobs);
  const foundCount = results.filter(r => r.found).length;
  const blocks = results.flatMap(r => r.blocks);
  if (!foundCount) return null;
  return blocks;
}

function parseTracksFromBuffer(buf) {
  const tracks = [];
  let pos = 0;
  while (pos < buf.length - 4) {
    const idv = readVintMarker(buf, pos);
    if (!idv.len) break;
    const id = buf.slice(pos, pos + idv.len);
    pos += idv.len;
    const szv = readVintMarker(buf, pos);
    if (!szv.len) break;
    pos += szv.len;
    const dataEnd = szv.value > 0 ? Math.min(buf.length, pos + szv.value) : buf.length;
    if (id.equals(ID_SEGMENT)) {
      let spos = pos;
      while (spos < dataEnd - 4) {
        const sidv = readVintMarker(buf, spos);
        if (!sidv.len) break;
        const sid = buf.slice(spos, spos + sidv.len);
        spos += sidv.len;
        const ssz = readVintMarker(buf, spos);
        if (!ssz.len) break;
        spos += ssz.len;
        const sEnd = ssz.value > 0 ? Math.min(buf.length, spos + ssz.value) : dataEnd;
        if (sid.equals(ID_TRACKS)) {
          let tpos = spos;
          while (tpos < sEnd - 4) {
            const tidv = readVintMarker(buf, tpos);
            if (!tidv.len) break;
            const tid = buf.slice(tpos, tpos + tidv.len);
            tpos += tidv.len;
            const tsz = readVintMarker(buf, tpos);
            if (!tsz.len) break;
            tpos += tsz.len;
            const tEnd = tsz.value > 0 ? Math.min(buf.length, tpos + tsz.value) : sEnd;
            if (tid[0] === 0xae) {
              let epos = tpos, type = 0, num = 0, codec = '', name = '';
              while (epos < tEnd - 2) {
                const eidv = readVintMarker(buf, epos);
                if (!eidv.len) break;
                const eid = buf.slice(epos, epos + eidv.len);
                epos += eidv.len;
                const esz = readVintMarker(buf, epos);
                if (!esz.len) break;
                epos += esz.len;
                const eEnd = esz.value > 0 ? Math.min(buf.length, epos + esz.value) : tEnd;
                const val = buf.slice(epos, eEnd);
                if (eid[0] === 0x83) type = val[0];
                else if (eid[0] === 0xd7) num = val.readUIntBE(0, Math.min(val.length, 4));
                else if (eid.length === 1 && eid[0] === 0x86) codec = val.toString('ascii');
                else if (eid[0] === 0x53 && eid[1] === 0x6e) name = val.toString('utf8');
                epos = eEnd;
              }
              tracks.push({ trackNum: num, type, codec, name });
            }
            tpos = tEnd;
          }
          break;
        }
        spos = sEnd;
      }
      break;
    }
    pos = dataEnd;
  }
  return tracks;
}

function fmtSrtTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000), mm = ms % 1000;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(mm).padStart(3, '0')}`;
}
function fmtAssTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000), cs = Math.floor((ms % 1000) / 10);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

async function extractSubtitleTrack(url, headers, wantedTrackNum, opts = {}) {
  const key = md5ish(url) + '#' + wantedTrackNum;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600 * 1000) return hit;
  // 淘汰最旧（原为满 200 条全清——一条新字幕会打掉全部已缓存字幕）
  if (cache.size >= 200) {
    let oldest = null;
    for (const [k, v] of cache) if (!oldest || v.at < oldest[1].at) oldest = [k, v];
    if (oldest) cache.delete(oldest[0]);
  }

  // 容器分派：MP4（ftyp）走 MP4 文字轨提取；MKV 走原有流式提取
  const head = await fetchRange(url, headers, 0, 1024 * 1024, 30000);
  if (head.buf.length >= 12 && head.buf.slice(4, 8).toString('latin1') === 'ftyp') {
    const out = await extractMp4SubtitleTrack(url, headers, wantedTrackNum, head, opts);
    cache.set(key, { ...out, at: Date.now() });
    return out;
  }
  if (!head.buf.length || head.buf[0] !== 0x1a || head.buf[1] !== 0x45) {
    throw new Error('仅支持 MKV / MP4 内嵌文字字幕（该文件不是 MKV 或 MP4）');
  }
  const totalSize = head.headers['content-range']
    ? Number(String(head.headers['content-range']).split('/')[1])
    : Number(head.headers['content-length'] || 0);
  if (totalSize > SIZE_CAP) {
    throw new Error(`文件 ${(totalSize / 1073741824).toFixed(1)}GB 超过提取上限 12GB（顺序扫描过大会挤占带宽过久）`);
  }
  const tracks = parseTracksFromBuffer(head.buf);
  const subTracks = tracks.filter(t => t.type === 17);
  if (!subTracks.length) throw new Error('未找到内嵌字幕轨');
  const target = wantedTrackNum != null
    ? subTracks.find(t => t.trackNum === wantedTrackNum)
    : subTracks[0];
  if (!target) throw new Error(`轨道 ${wantedTrackNum} 不是字幕轨`);
  if (!/^S_TEXT\/(UTF8|ASS|WEBVTT)$/i.test(target.codec || '')) {
    const isGraphic = /PGS|VOBSUB/i.test(target.codec || '');
    throw new Error(
      isGraphic
        ? `该字幕轨是 ${target.codec} 图形字幕（位图），无法转成文本——请使用外挂字幕：网盘分享目录里的同名 .srt/.ass 起播时会自动挂载，或手动打开本地字幕`
        : `该字幕轨为 ${target.codec || '未知编码'}，仅支持文字字幕（SRT/ASS/WebVTT）`
    );
  }
  const isAss = /ASS$/i.test(target.codec);

  // 2) 收集目标轨字幕块：并行窗口扫描（大文件墙钟提速）→ 失败回退单连接顺序扫描
  let blocks = null;
  if (DBG) DBG('extract trackNum=' + target.trackNum + ' totalSize=' + totalSize);
  if (totalSize && (totalSize >= PARALLEL_MIN_BYTES || opts.forceParallel)) {
    try {
      blocks = await scanParallelWindows(url, headers, target.trackNum, totalSize, opts);
    } catch (e) {
      if (DBG) DBG('PAR fallback: ' + (e && e.message));
      blocks = null;   // 并行路任何异常（断流/超时）都退回顺序扫描，兜底不丢
    }
  }
  if (blocks == null) blocks = await scanSequential(url, headers, target.trackNum, { ...opts, totalSize });

  blocks.sort((a, b) => a.ms - b.ms);
  // 重叠窗口会在边界区产出重复块：按 (时间, 文本) 双键去重（仅 ms 键会误杀同刻不同文本的合法相邻行）
  const clean = blocks.filter((b, i) => i === 0 || b.ms !== blocks[i - 1].ms || b.text !== blocks[i - 1].text);
  if (!clean.length) throw new Error('字幕轨为空或解析失败（可能为图形字幕）');

  let text;
  if (isAss) {
    text = '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
      clean.map((b, i) => {
        const end = i + 1 < clean.length ? clean[i + 1].ms : b.ms + 4000;
        const dur = Math.min(Math.max(500, end - b.ms), 10000);
        return `Dialogue: 0,${fmtAssTime(b.ms)},${fmtAssTime(b.ms + dur)},Default,,0,0,0,,${b.text.replace(/\r/g, '')}`;
      }).join('\n');
  } else {
    text = clean.map((b, i) => {
      const end = i + 1 < clean.length ? clean[i + 1].ms : b.ms + 4000;
      const dur = Math.min(Math.max(500, end - b.ms), 10000);
      return `${i + 1}\n${fmtSrtTime(b.ms)} --> ${fmtSrtTime(b.ms + dur)}\n${b.text.replace(/\r/g, '')}`;
    }).join('\n\n');
  }

  const out = { text, format: isAss ? 'ass' : 'srt', name: target.name, codec: target.codec, cues: clean.length };
  cache.set(key, { ...out, at: Date.now() });
  return out;
}

/**
 * 单连接顺序扫描（兜底路径）：从文件头走 Segment → Cluster → blocks。
 * 并行窗口扫描失败（结构怪异/找不到任何簇边界）时回退到这里。
 */
async function scanSequential(url, headers, trackNum, opts = {}) {
  const reader = new StreamReader(url, headers);
  const blocks = [];
  let flushed = 0, lastFlushAt = Date.now(), lastProgAt = 0;
  const rawConsume = makeBlockConsumer(trackNum, blocks);
  const consumeBlock = (payload, base) => {
    rawConsume(payload, base);
    // 批数或时间双条件推批：稀疏字幕不因凑不满一批而迟到
    if (opts.onBlocks && (blocks.length - flushed >= 24 || (blocks.length > flushed && Date.now() - lastFlushAt >= 1200))) {
      opts.onBlocks(blocks.slice(flushed));
      flushed = blocks.length;
      lastFlushAt = Date.now();
    }
    // consumeBlock 会对所有轨的块调用（轨过滤在 rawConsume 内部）：进度按时间节流
    if (opts.onProgress && reader.readBytes != null) {
      const now = Date.now();
      if (now - lastProgAt >= 400) { lastProgAt = now; opts.onProgress(reader.readBytes, opts.totalSize || 0); }
    }
  }

  try {
    // top level: skip EBML header, find Segment
    let segEl = null;
    while (true) {
      const el = await nextElement(reader);
      if (!el) break;
      if (el.id.equals(ID_SEGMENT)) { segEl = el; break; }
      if (el.size === 0) break;
      await reader.skip(el.size);
    }
    if (!segEl) throw new Error('未找到 Segment（文件结构异常）');

    let segRemaining = segEl.size; // 0 = unknown → till EOF
    if (DBG) DBG('SEQ start segment size=' + segEl.size);
    while (segRemaining > 0 || segRemaining === 0) {
      const el = await nextElement(reader);
      if (!el) { if (DBG) DBG('SEQ top EOF blocks=' + blocks.length); break; }
      const elTotal = el.headerLen + (el.size > 0 ? el.size : 0);
      if (segRemaining > 0 && elTotal > segRemaining) { untakeHeader(reader, el); break; } // corrupt sizing
      if (el.size === 0 && el.id[0] !== 0x1f) break;         // unknown size only sane for Cluster
      if (el.id[0] === 0x1f) {
        // Cluster: walk children inline
        let clusterBase = 0;
        let remaining = el.size; // may be 0 (unknown) → until next Cluster id or EOF
        let dbgN = 0;
        if (DBG) DBG('SEQ CL size=' + el.size + ' pos-ish');
        while (remaining > 0 || remaining === 0) {
          const cel = await nextElement(reader);
          if (!cel) { if (DBG) DBG('SEQ CL child EOF rem=' + remaining); break; }
          // 已知大小簇的子元素恰好加满时，下一个簇头即顶层边界——不 break 会把
          // 后续所有簇当「子元素」整簇 skip 掉，只剩第一个簇里的字幕
          // （cel 的 header 已被 nextElement 消费，必须退回，否则下一簇从体中解析）
          if (remaining === 0 && cel.id[0] === 0x1f) { if (DBG) DBG('SEQ CL exit exact'); untakeHeader(reader, cel); break; }
          const celTotal = cel.headerLen + (cel.size > 0 ? cel.size : 0);
          if (remaining > 0 && celTotal > remaining) { if (DBG) DBG('SEQ CL exit overrun id=' + cel.id.toString('hex') + ' rem=' + remaining); untakeHeader(reader, cel); break; }
          if (DBG && (dbgN++ < 4 || cel.id[0] === 0xa0 || cel.id[0] === 0xa3)) DBG('SEQ child id=' + cel.id.toString('hex') + ' size=' + cel.size + ' rem=' + remaining);
          if (cel.id[0] === 0xe7 && cel.size > 0 && cel.size <= 8) { // Timecode
            if (!(await reader.need(cel.size))) break;
            const tc = reader.take(cel.size);
            clusterBase = tc.readUIntBE(0, tc.length);
          } else if ((cel.id[0] === 0xa3) && cel.size > 0 && cel.size <= 8 * 1024 * 1024) { // SimpleBlock
            if (!(await reader.need(cel.size))) break;
            consumeBlock(reader.take(cel.size), clusterBase);
          } else if (cel.id[0] === 0xa0 && cel.size > 0) { // BlockGroup
            let gRemaining = cel.size;
            while (gRemaining > 0) {
              const gel = await nextElement(reader);
              if (!gel) break;
              const gelTotal = gel.headerLen + (gel.size > 0 ? gel.size : 0);
              if (gelTotal > gRemaining) { untakeHeader(reader, gel); break; }
              if (gel.id[0] === 0xa1 && gel.size > 0 && gel.size <= 8 * 1024 * 1024) { // Block
                if (!(await reader.need(gel.size))) break;
                consumeBlock(reader.take(gel.size), clusterBase);
              } else if (gel.size === 0) {
                break;
              } else {
                await reader.skip(gel.size);
              }
              gRemaining -= gelTotal;
            }
            if (gRemaining > 0) await reader.skip(gRemaining); // trailing garbage guard
          } else if (cel.size === 0) {
            break; // unknown-size child — bail out of cluster
          } else {
            await reader.skip(cel.size);
          }
          if (remaining > 0) remaining -= celTotal;
        }
        if (remaining > 0) await reader.skip(remaining);
      } else if (el.size === 0) {
        break;
      } else {
        await reader.skip(el.size);
      }
      if (segRemaining > 0) {
        segRemaining -= elTotal;
        if (segRemaining === 0) break;
      }
      // segEl.size===0（未知大小，ffmpeg 类 muxer 常见）：循环到 EOF——
      // 此前写成 `if (segRemaining===0) break` 会把未知大小误判为扫完，
      // 第一个 Cluster 走完就断（字幕全部丢只剩第一条）
      // guard: if the next bytes look like a new top-level EBML/Segment, stop
      if (segEl.size === 0 && reader.buf.length >= 4 &&
          reader.buf[0] === 0x1a && reader.buf[1] === 0x45) break;
    }
  } finally {
    if (opts.onBlocks && blocks.length > flushed) opts.onBlocks(blocks.slice(flushed));
    reader.destroy();
  }
  return blocks;
}

/* ================================================================
 * MP4 内嵌文字字幕提取（tx3g / stpp→VTT）
 * MP4 把字幕样本存在 stbl 样本表里（stts/stsz/stsc/stco|co64），
 * 与 A/V 交错在 mdat。策略：解析 moov 拿到样本偏移表，
 * 按偏移分批 Range 拉取（每批 ≤512KB），解码 tx3g 文本，
 * 输出 WebVTT（Chromium video 原生可挂）。
 * ================================================================ */

/** 遍历 buffer 里的直接子 box（跳过 container 头） */
function* mp4Boxes(buf, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const btype = buf.slice(p + 4, p + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = Number(buf.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) {
      // 截断时保留「声明尺寸」而非窗口剩余长度——mp4FindMoov 依据它做
      // 精确补拉；实测夸克转码 moov 2.6MB 超 1MB 头窗口时，被改写成
      // 窗口长度后补拉仍只有 1MB，字幕 trak（在 moov 尾部）永远读不到
      const declared = (size >= hdr && Number.isSafeInteger(size)) ? size : end - p;
      yield { btype, off: p, size: declared, hdr, truncated: true };
      return;
    }
    yield { btype, off: p, size, hdr };
    p += size;
  }
}

/** 在 buf 中找第一个路径为 path（如 ['moov','trak','mdia']）的 container 子 box 内容范围 */
function mp4Find(buf, start, end, path) {
  let cur = [start, end];
  for (let i = 0; i < path.length; i++) {
    const want = path[i];
    let found = null;
    for (const b of mp4Boxes(buf, cur[0], cur[1])) {
      if (b.btype === want) { found = [b.off + b.hdr, b.off + b.size]; break; }
    }
    if (!found) return null;
    cur = found;
  }
  return cur;
}

function mp4FmtTime(ms) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000);
  const s = Math.floor(ms % 60000 / 1000), t = ms % 1000;
  const pad = (n, w) => String(n).padStart(w, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(t, 3)}`;
}

/** 解析一条字幕 trak 的样本表。返回 {codec, timescale, samples:[{off,size,ms}]} */
function parseMp4SubTrak(moov, moovStart, trakRange, trackId) {
  // tkhd: track id（version 0 偏移 12+4，version 1 偏移 20+8）
  let found = null;
  for (const trak of mp4Boxes(moov, trakRange[0], trakRange[1])) {
    if (trak.btype !== 'trak') continue;
    const tkhdR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['tkhd']);
    if (!tkhdR) continue;
    const ver = moov[tkhdR[0]];
    const tid = ver === 1 ? moov.readUInt32BE(tkhdR[0] + 20) : moov.readUInt32BE(tkhdR[0] + 12);
    if (trackId != null && tid !== trackId) continue;
    // hdlr 类型
    const hdlrR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['mdia', 'hdlr']);
    if (!hdlrR) continue;
    const hdlrType = moov.slice(hdlrR[0] + 8, hdlrR[0] + 12).toString('latin1');
    if (hdlrType !== 'sbtl' && hdlrType !== 'text' && hdlrType !== 'subt') continue;
    // mdhd 时基
    const mdhdR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['mdia', 'mdhd']);
    if (!mdhdR) continue;
    const mv = moov[mdhdR[0]];
    // mdhd v1 布局：ver/flags(4)+creation(8)+modification(8) → timescale @20，
    // duration @24（64 位）。此前 v1 误用偏移 24（读到 duration 高位=0），
    // 兜底 1000 与转码器实际 timescale=1000000 不符 → 字幕时间轴放大
    // 1000 倍（首条 16:41 实为 1 分钟），前段永远无字幕可显示
    const timescale = moov.readUInt32BE(mdhdR[0] + (mv === 1 ? 20 : 12));
    // stbl
    const stblR = mp4Find(moov, trak.off + trak.hdr, trak.off + trak.size, ['mdia', 'minf', 'stbl']);
    if (!stblR) continue;
    const info = parseMp4Stbl(moov, stblR, moovStart);
    if (!info) continue;
    info.timescale = timescale || 1000;
    info.trackId = tid;
    info.handler = hdlrType;
    found = info;
    break;
  }
  return found;
}

/** 解析 stbl 样本表 → 绝对文件偏移 + 毫秒时间戳 */
function parseMp4Stbl(moov, stblR, moovStart) {
  const S = stblR[0], E = stblR[1];
  let stsd = null, stts = null, stsz = null, stsc = null, stco = null, co64 = null;
  for (const b of mp4Boxes(moov, S, E)) {
    if (b.btype === 'stsd') stsd = b;
    else if (b.btype === 'stts') stts = b;
    else if (b.btype === 'stsz') stsz = b;
    else if (b.btype === 'stsc') stsc = b;
    else if (b.btype === 'stco') stco = b;
    else if (b.btype === 'co64') co64 = b;
  }
  if (!stsd || !stts || !stsz || !stsc || (!stco && !co64)) return null;

  // stsd 首条目四字符码
  const stsdPayload = stsd.off + stsd.hdr + 4;   // version/flags + entry_count
  const firstEntry = stsdPayload + 4;
  if (firstEntry + 8 > stsd.off + stsd.size) return null;
  const codec = moov.slice(firstEntry + 4, firstEntry + 8).toString('latin1');
  if (!['tx3g', 'stpp', 'wvtt', 'text'].includes(codec)) {
    // 记下被拒的编码（mp4s=vobsub 图形字幕等），供上层给出准确原因
    parseMp4Stbl.lastRejectedCodec = codec;
    return null;
  }

  // 计数字段一律钳制：损坏/敌意 moov 声明 0xFFFFFFFF 条目会按声明值
  // 展开数组/循环（主进程内数 GB 分配或 40 亿次空转），封顶到缓冲区
  // 实际可容纳的条目数与硬上限
  const MAX_ENTRIES = 4_000_000;
  const bufEntries = (payload, entrySize) => Math.max(0, Math.floor((moov.length - payload) / entrySize));

  // stts: (count,delta) 对
  const sttsPayload = stts.off + stts.hdr + 4;
  const sttsCount = Math.min(moov.readUInt32BE(sttsPayload), bufEntries(sttsPayload + 4, 8), MAX_ENTRIES);
  const times = [];
  let ms = 0, sampleIdx = 0;
  for (let i = 0; i < sttsCount; i++) {
    const cnt = moov.readUInt32BE(sttsPayload + 4 + i * 8);
    const delta = moov.readUInt32BE(sttsPayload + 8 + i * 8);
    const take = Math.min(cnt, MAX_ENTRIES - times.length);
    for (let j = 0; j < take; j++) times.push({ idx: sampleIdx++, delta });
    if (times.length >= MAX_ENTRIES) break;
  }

  // stsz: 逐样本大小
  const stszPayload = stsz.off + stsz.hdr + 4;
  const uniform = moov.readUInt32BE(stszPayload);
  const nSamples = Math.min(moov.readUInt32BE(stszPayload + 4),
    uniform ? MAX_ENTRIES : bufEntries(stszPayload + 8, 4), MAX_ENTRIES);
  const sizes = new Array(nSamples);
  for (let i = 0; i < nSamples; i++) {
    sizes[i] = uniform || moov.readUInt32BE(stszPayload + 8 + i * 4);
  }

  // stsc: sample→chunk 映射
  const stscPayload = stsc.off + stsc.hdr + 4;
  const stscCount = Math.min(moov.readUInt32BE(stscPayload), bufEntries(stscPayload + 4, 12));
  const runs = [];
  for (let i = 0; i < stscCount; i++) {
    runs.push({
      firstChunk: moov.readUInt32BE(stscPayload + 4 + i * 12),
      perChunk: moov.readUInt32BE(stscPayload + 8 + i * 12),
      desc: moov.readUInt32BE(stscPayload + 12 + i * 12),
    });
  }

  // stco / co64: chunk 绝对偏移（含 moov 前的字节数——buffer 内偏移 + moovStart 即文件偏移）
  const is64 = !!co64 && !stco;
  const coBox = stco || co64;
  const coPayload = coBox.off + coBox.hdr + 4;
  const chunkCount = Math.min(moov.readUInt32BE(coPayload), bufEntries(coPayload + 4, is64 ? 8 : 4));
  const chunkOffs = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    chunkOffs[i] = is64
      ? Number(moov.readBigUInt64BE(coPayload + 4 + i * 8))
      : moov.readUInt32BE(coPayload + 4 + i * 4);
  }

  // 组装 sample 绝对偏移（文件坐标）
  const samples = [];
  let chunk = 0, inChunk = 0, chunkPos = 0, run = 0;
  for (let i = 0; i < nSamples && i < times.length; i++) {
    while (run + 1 < runs.length && chunk + 1 >= runs[run + 1].firstChunk) run++;
    const per = runs[run].perChunk;
    if (inChunk >= per) {
      chunk++; inChunk = 0;
      while (run + 1 < runs.length && chunk + 1 >= runs[run + 1].firstChunk) run++;
      chunkPos = 0;
    }
    if (chunk >= chunkCount) break;
    const base = chunkOffs[chunk] + chunkPos;
    samples.push({ off: base, size: sizes[i], ms: 0, ticks: times[i].delta, tsTicks: 0 });
    chunkPos += sizes[i];
    inChunk++;
  }
  // 时间戳（tick → 相对 trak 的 ms 由 timescale 换算；delta 是该样本时长）
  let acc = 0;
  for (const s of samples) { s.ms = acc; acc += s.ticks; }
  return { codec, samples, is64 };
}

/** 解码单条 tx3g 样本 → 纯文本 */
function decodeTx3g(buf) {
  const out = [];
  let p = 0;
  while (p + 2 <= buf.length) {
    const len = buf.readUInt16BE(p);
    p += 2;
    if (p + len > buf.length) break;
    let text = buf.slice(p, p + len).toString('utf8').replace(/\r?\n/g, ' ').trim();
    // tx3g 内嵌样式码有时混进文本——剔除 C0 控制符外的常见 0x1B 转义
    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
    if (text) out.push(text);
    p += len;
  }
  return out.join('\n');
}

/** 解码 stpp（TTML/XML）样本 → 纯文本 */
function decodeStpp(buf) {
  const xml = buf.toString('utf8');
  const texts = [...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map(m => m[1]);
  const t = (texts.length ? texts : [xml]).join(' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
  return t;
}

/** MP4 字幕轨提取主入口 */
async function extractMp4SubtitleTrack(url, headers, wantedTrackId, headFetch, opts = {}) {
  // moov 定位三段式：① 头部完整（faststart 小 moov）② 头部截断（faststart
  // 大 moov——4K 多轨文件的 moov 常超 1MB，按声明尺寸精确补拉）③ 尾部
  // （网盘原盘常见，mdat 前后找，校验首子盒防媒体数据假阳性）
  let moovBuf = null, moovFileStart = 0;
  const head = headFetch.buf;
  const m = mp4FindMoov(head);
  if (m && m.complete) {
    moovBuf = m.buf;
    moovFileStart = m.off;
  } else if (m && !m.complete && m.size <= 64 * 1024 * 1024) {
    // 头部找到 moov 盒头但整个盒超出 head 窗口：按尺寸精确拉取
    moovFileStart = m.off;
    const r = await fetchRange(url, headers, moovFileStart, moovFileStart + m.size - 1, 60000);
    if (r.buf.length < m.size) throw new Error('moov 拉取不完整（上游中断）');
    moovBuf = r.buf.slice(0, m.size);
  } else {
    const totalSize = headFetch.headers['content-range']
      ? Number(String(headFetch.headers['content-range']).split('/')[1])
      : Number(headFetch.headers['content-length'] || 0);
    if (!totalSize) throw new Error('无法确定文件大小（提取 MP4 字幕需要 Range 支持）');
    // moov 在尾部：拉最后 16MB，从前往后找第一个结构合法的 'moov' 盒
    const tailStart = Math.max(0, totalSize - 16 * 1024 * 1024);
    const tail = await fetchRange(url, headers, tailStart, totalSize - 1, 60000);
    if (tail.buf.length < 64) throw new Error('尾部数据异常（链接可能已过期或并发受限），请重新播放后再试');
    const cand = mp4FindMoov(tail.buf);
    if (!cand) throw new Error('未找到 moov（该 MP4 无内嵌字幕或结构不标准）');
    // mp4FindMoov 返回的是「tail.buf 内」的相对偏移（两条路径都是）——
    // 必须加 tailStart 才是文件绝对偏移；旧实现直接当绝对值用，负的
    // moovOffInTail 使 slice 钳制成空缓冲，>32MB 非 faststart 文件必失败
    const moovFileAbs = tailStart + cand.off;
    if (cand.off + cand.size <= tail.buf.length) {
      // moov 完整落在 tail 窗口内：直接从缓冲切出
      moovBuf = tail.buf.slice(cand.off, cand.off + cand.size);
      moovFileStart = moovFileAbs;
    } else {
      // moov 跨出 tail 窗口起点：按绝对偏移精确拉取
      const r = await fetchRange(url, headers, moovFileAbs, moovFileAbs + cand.size - 1, 60000);
      if (r.buf.length < cand.size) throw new Error('moov 拉取不完整（上游中断）');
      moovBuf = r.buf.slice(0, cand.size);
      moovFileStart = moovFileAbs;
    }
  }

  // 找目标字幕 trak
  const moovR = [0, moovBuf.length];
  const moovBox = mp4Find(moovBuf, 0, moovBuf.length, ['moov']);  // buf 本身就是 moov 内容
  const scope = moovBox || moovR;
  let trak = null;
  if (wantedTrackId != null) {
    trak = parseMp4SubTrak(moovBuf, moovFileStart, [scope[0], scope[1]], wantedTrackId);
  }
  if (!trak) trak = parseMp4SubTrak(moovBuf, moovFileStart, [scope[0], scope[1]], null);
  if (!trak) {
    const rej = parseMp4Stbl.lastRejectedCodec;
    if (rej === 'mp4s' || rej === 'subp') {
      throw new Error('该字幕轨是图形字幕（vobsub），暂不支持提取；可换原盘线路（如 夸克原画）或使用本地/URL 字幕');
    }
    throw new Error('该文件没有可提取的内嵌文字字幕（转码线路如 夸克极速/百度高清 会在转码时剥离原盘字幕）。请切换到原盘线路（夸克原画 等）再点提取，或使用本地/URL 字幕');
  }

  // 分批拉样本（按偏移排序，连续段合并 ≤512KB）
  const samples = trak.samples.filter(s => s.size > 0).sort((a, b) => a.off - b.off);
  if (!samples.length) throw new Error('该字幕轨没有样本');
  const BATCH = 512 * 1024, GAP = 256 * 1024;
  const groups = [];
  for (const s of samples) {
    const g = groups[groups.length - 1];
    if (g && s.off - (g.end) <= GAP && (s.off + s.size - g.start) <= BATCH) {
      g.end = s.off + s.size;
      g.items.push(s);
    } else {
      groups.push({ start: s.off, end: s.off + s.size, items: [s] });
    }
  }
  // 组内样本绝对偏移 → 相对组 buffer 偏移；decode → VTT cues
  const cues = [];
  const tScale = trak.timescale || 1000;
  // 并行拉取（并发 16）：tx3g 样本散布全文件（每 2~4s 一条 → 上千个小 Range），
  // 瓶颈是每请求在推流队列的排队延迟而非带宽——并发拉满把墙钟压到 ~1/4；
  // 各组独立 Range 互不依赖，结果按组序解码保持时间轴顺序
  const CONC = Math.min(16, Math.max(4, groups.length));
  const results = new Array(groups.length);
  let next = 0;
  async function worker() {
    while (next < groups.length) {
      const gi = next++;
      const g = groups[gi];
      // 组拉取自动重试一次：CDN 偶发限流/断流不应让整次提取报废
      let r = null;
      for (let att = 0; att < 2 && !r; att++) {
        if (att) await new Promise((rr) => setTimeout(rr, 800));
        try { r = await fetchRange(url, headers, g.start, g.end - 1, 45000); }
        catch (e) { if (att === 1) throw e; }
      }
      // 个别服务器不支持 Range（返回 200 全量）：按绝对偏移从全量里切
      let body = r.buf;
      if (r.status === 200 && g.start > 0 && body.length >= g.end) body = body.slice(g.start, g.end);
      results[gi] = { g, buf: body };
      // 渐进挂载：组到手即解码即推（块带 ms，乱序到达由渲染层按时间排序）
      if (opts.onBlocks) {
        const part = [];
        for (const s of g.items) {
          const rel = s.off - g.start;
          const sb = body.slice(rel, rel + s.size);
          const text = trak.codec === 'tx3g' || trak.codec === 'text' ? decodeTx3g(sb) : decodeStpp(sb);
          if (text) part.push({ ms: s.ms * 1000 / tScale, text });
        }
        if (part.length) opts.onBlocks(part);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, groups.length) }, worker));
  for (const res of results) {
    if (!res) continue;
    const { g, buf: gBuf } = res;
    for (const s of g.items) {
      const rel = s.off - g.start;
      const buf = gBuf.slice(rel, rel + s.size);
      const text = trak.codec === 'tx3g' || trak.codec === 'text' ? decodeTx3g(buf) : decodeStpp(buf);
      if (text) cues.push({ ms: s.ms * 1000 / tScale, text });
    }
  }
  if (!cues.length) throw new Error('字幕样本解码为空');
  // 时间轴单位：parseMp4Stbl 里 ms 已是 tick 累计 → 换算毫秒
  let vtt = 'WEBVTT\n\n';
  for (let i = 0; i < cues.length; i++) {
    const start = cues[i].ms;
    const end = i + 1 < cues.length ? cues[i + 1].ms : start + 4000;
    vtt += `${mp4FmtTime(start)} --> ${mp4FmtTime(Math.min(end, start + 12000))}\n${cues[i].text}\n\n`;
  }
  return { text: vtt, format: 'vtt', name: `MP4 内嵌 ${trak.codec} 字幕（${cues.length} 条）`, cues: cues.length };
}

/** 在 buffer 里找 moov 盒（从前往后，校验首子盒防媒体数据假阳性）。
 * 返回 { off: 文件绝对偏移(盒起点), size, hdr, buf(盒内容,仅完整时), complete }。
 * 头部窗口：盒头在窗口内即算找到（截断由调用方精确补拉）；
 * 尾部窗口：盒必须完整落在窗口内才算（截断无法可信校验）。 */
function mp4FindMoov(buf, allowTruncated = true) {
  // 先按顶层 box 结构走（头部窗口的常规路径）
  for (const b of mp4Boxes(buf, 0, buf.length)) {
    if (b.btype === 'moov') {
      const complete = !b.truncated && b.off + b.size <= buf.length;
      if (complete) return { off: b.off, size: b.size, hdr: b.hdr, buf: buf.slice(b.off + b.hdr, b.off + b.size), complete: true };
      if (allowTruncated) return { off: b.off, size: b.size, hdr: b.hdr, buf: null, complete: false };
      return null;
    }
    if (b.truncated) break;
  }
  // 结构化失败 → 字节扫描兜底（尾部窗口可能从盒中间开始）：
  // 从前往后找 'moov' 魔数，要求前面 4 字节是合法尺寸且首子盒是 mvhd/trak
  const MOOV = Buffer.from('moov');
  let idx = 0;
  while ((idx = buf.indexOf(MOOV, idx)) !== -1) {
    if (idx >= 4) {
      const boxOff = idx - 4;
      const size = buf.readUInt32BE(boxOff);
      if (size >= 8 && size <= 64 * 1024 * 1024 && boxOff + size <= buf.length) {
        const childType = buf.slice(idx + 8, idx + 12).toString('latin1');
        if (childType === 'mvhd' || childType === 'trak') {
          return { off: boxOff, size, hdr: 8, buf: buf.slice(boxOff + 8, boxOff + size), complete: true };
        }
      }
    }
    idx += 1;
  }
  return null;
}

module.exports = { extractSubtitleTrack };
