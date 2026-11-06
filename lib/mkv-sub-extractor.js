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

const SIZE_CAP = 2.5 * 1024 * 1024 * 1024; // refuse files over 2.5GB
const DEADLINE_MS = 12 * 60 * 1000;        // whole extraction must finish in 12min
const cache = new Map();                   // key -> { text, format, at }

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
      const req = lib.get(this.url, { headers: this.headers }, resolve);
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
  const id = reader.take(idv.len + szv.len).slice(0, idv.len);
  return { id, size: szv.value, headerLen: idv.len + szv.len };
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

async function extractSubtitleTrack(url, headers, wantedTrackNum) {
  const key = md5ish(url) + '#' + wantedTrackNum;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600 * 1000) return hit;
  // 淘汰最旧（原为满 200 条全清——一条新字幕会打掉全部已缓存字幕）
  if (cache.size >= 200) {
    let oldest = null;
    for (const [k, v] of cache) if (!oldest || v.at < oldest[1].at) oldest = [k, v];
    if (oldest) cache.delete(oldest[0]);
  }

  // 1) head: container sanity + Tracks table + total size
  const head = await fetchRange(url, headers, 0, 1024 * 1024, 30000);
  if (!head.buf.length || head.buf[0] !== 0x1a || head.buf[1] !== 0x45) {
    throw new Error('仅支持 MKV 内嵌字幕（该文件不是 MKV）');
  }
  const totalSize = head.headers['content-range']
    ? Number(String(head.headers['content-range']).split('/')[1])
    : Number(head.headers['content-length'] || 0);
  if (totalSize > SIZE_CAP) {
    throw new Error(`文件 ${(totalSize / 1073741824).toFixed(1)}GB 超过提取上限 2.5GB`);
  }
  const tracks = parseTracksFromBuffer(head.buf);
  const subTracks = tracks.filter(t => t.type === 17);
  if (!subTracks.length) throw new Error('未找到内嵌字幕轨');
  const target = wantedTrackNum != null
    ? subTracks.find(t => t.trackNum === wantedTrackNum)
    : subTracks[0];
  if (!target) throw new Error(`轨道 ${wantedTrackNum} 不是字幕轨`);
  if (!/^S_TEXT\/(UTF8|ASS|WEBVTT)$/i.test(target.codec || '')) {
    throw new Error(`该字幕轨为 ${target.codec || '图形字幕'}，仅支持文字字幕（SRT/ASS/WebVTT）`);
  }
  const isAss = /ASS$/i.test(target.codec);

  // 2) full sequential stream: walk Segment → Cluster → blocks
  const reader = new StreamReader(url, headers);
  const blocks = [];
  const consumeBlock = (payload, clusterBaseMs) => {
    try {
      const tv = readVintMarker(payload, 0);
      if (!tv.len || tv.len > 4) return;
      const trackNum = tv.value;
      if (trackNum !== target.trackNum) return;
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
    while (segRemaining > 0 || segRemaining === 0) {
      const el = await nextElement(reader);
      if (!el) break;
      const elTotal = el.headerLen + (el.size > 0 ? el.size : 0);
      if (segRemaining > 0 && elTotal > segRemaining) break; // corrupt sizing
      if (el.size === 0 && el.id[0] !== 0x1f) break;         // unknown size only sane for Cluster
      if (el.id[0] === 0x1f) {
        // Cluster: walk children inline
        let clusterBase = 0;
        let remaining = el.size; // may be 0 (unknown) → until next Cluster id or EOF
        while (remaining > 0 || remaining === 0) {
          const cel = await nextElement(reader);
          if (!cel) break;
          const celTotal = cel.headerLen + (cel.size > 0 ? cel.size : 0);
          if (remaining > 0 && celTotal > remaining) break;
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
              if (gelTotal > gRemaining) break;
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
      if (segRemaining > 0) segRemaining -= elTotal;
      else if (segEl.size === 0) { /* unknown segment size: loop until EOF */ }
      if (segRemaining === 0) break;
      // guard: if the next bytes look like a new top-level EBML/Segment, stop
      if (segEl.size === 0 && reader.buf.length >= 4 &&
          reader.buf[0] === 0x1a && reader.buf[1] === 0x45) break;
    }
  } finally {
    reader.destroy();
  }

  blocks.sort((a, b) => a.ms - b.ms);
  const clean = blocks.filter((b, i) => i === 0 || b.ms !== blocks[i - 1].ms);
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

module.exports = { extractSubtitleTrack };
