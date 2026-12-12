/**
 * MKV 字幕「随播随提」（零依赖）
 *
 * MKV 把字幕块与音视频交错散布在整个文件里，且字幕轨没有索引：要拿全一条字幕轨
 * 原本只能把整个文件扫一遍（多窗口并发也是分钟级，12GB 以上直接放弃）。但播放时
 * 播放器本来就要把这些字节从头读到尾——在流经过网关时顺手把字幕块捡出来，零额外
 * 流量、不受文件大小限制，读到哪字幕就出到哪。
 *
 * 两部分：
 *   MkvTapParser       顺序字节流上的 MKV 结构解析器。可从任意偏移起步：先同步到
 *                      簇边界（Cluster id + 合法 size + 首子元素是 Timecode），之后
 *                      严格按元素长度行走，不再扫描字节
 *   createSubtitleTap  一个直链一份的收集器：播放器 / 本地解码链 / 暂停预取 各自的
 *                      字节流独立解析，按（轨号, 时间, 内容）去重后归并
 *
 * 时间戳取簇 Timecode（毫秒）+ 块内 int16 偏移；TimestampScale 按默认值（1ms）。
 * 优先使用块组的 BlockDuration，缺失时由上层根据相邻字幕推算。
 */
'use strict';

const { assBody } = require('./media/subtitle-utils');
const ID_BLOCK_DURATION = 0x9b;
const ID_SEGMENT = 0x18538067;
const ID_CLUSTER = 0x1f43b675;
const ID_TIMECODE = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;
const ID_BLOCK = 0xa1;
const SYNC = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
// 顶层元素：同步起步后每个簇读完，下一个只能是它们之一
const TOP_IDS = new Set([ID_SEGMENT, ID_CLUSTER, 0x1c53bb6b /*Cues*/, 0x1254c367 /*Tags*/,
  0x1043a770 /*Chapters*/, 0x1941a469 /*Attachments*/]);
// 簇内元素：出现白名单之外的 id 即判为错位（视频数据伪造不出合法长度的子孙链）
const CLUSTER_IDS = new Set([ID_TIMECODE, 0x58 /*SilentTracks*/, 0xa7 /*Position*/, 0xab /*PrevSize*/,
  ID_SIMPLEBLOCK, ID_BLOCKGROUP, 0xaf /*EncryptedBlock*/, 0xbf /*CRC-32*/]);
const MAX_SIZE = 2 ** 44;                  // 元素大小合理性上限（16TB）；移位运算按 32 位取模，不能写 1 << 44
const MAX_SUB_BLOCK = 2 * 1024 * 1024;     // 单个字幕块上限（超出按非字幕数据丢弃）
const MAX_TAP_BYTES = 64 * 1024 * 1024;    // 单个收集器保留的字幕数据总量
const MAX_EVENTS = 20000;
const MAX_PARSERS = 6;                     // 并行字节流上限（播放器 + 解码链 + 预取）
const PARSER_IDLE_MS = 60000;
const EMPTY = Buffer.alloc(0);

class MkvTapParser {
  /**
   * @param {Iterable<number>} tracks 要收集的轨号
   * @param {(track:number, ms:number, data:Buffer, end?:number) => void} onBlock
   */
  constructor(tracks, onBlock) {
    this.tracks = tracks instanceof Set ? tracks : new Set(tracks || []);
    this.onBlock = onBlock;
    this.synced = false;
    this.stack = [];          // 主元素帧 { id, size, remaining }：remaining = 尚未读到的子元素字节数
    this.leaf = null;         // 进行中的叶子元素
    this.carry = EMPTY;       // 跨块残缺的元素头 / 同步窗口
    this.clusterTime = null;
    this.bytes = 0;
    this.resyncs = 0;         // 同步后再次失同步的次数（顺序喂入合法流时应为 0）
  }

  /** 喂入一段字节：必须紧接上一次喂入的位置（同一字节流的连续片段） */
  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.bytes += chunk.length;
    let data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    this.carry = EMPTY;
    let i = 0;
    for (;;) {
      if (i >= data.length) break;
      if (!this.synced) {
        const r = this._sync(data, i);
        if (r.wait != null) { this.carry = Buffer.from(data.subarray(r.wait)); return; }
        i = r.next;
        continue;
      }
      if (this.leaf) {
        i = this._consumeLeaf(data, i);
        if (this.leaf) return;   // 载荷未到齐：已收部分留在 leaf 里，等下一块
        continue;
      }
      const h = this._peekHeader(data, i);
      if (!h) { this.carry = Buffer.from(data.subarray(i)); return; }
      if (h.bad) { this._resync(); continue; }
      const parent = this.stack.length ? this.stack[this.stack.length - 1].id : null;
      if (parent == null && !TOP_IDS.has(h.id)) { this._resync(); continue; }
      if (parent === ID_CLUSTER && !CLUSTER_IDS.has(h.id)) { this._resync(); continue; }
      i += h.hlen;
      // 只有簇与块组需要下钻，其余元素（含 Cues/Tags 等主元素）整段按长度跳过
      if (h.id === ID_CLUSTER || h.id === ID_BLOCKGROUP) {
        if (h.unknown) { this._resync(); continue; }
        this._take(h.hlen);   // 容器自身的头部长度记在父帧上（先记再入栈：入栈后栈顶就是它自己）
        this.stack.push({ id: h.id, size: h.size, remaining: h.size });
        continue;
      }
      if (h.unknown) { this._resync(); continue; }
      this._take(h.hlen);
      this.leaf = { id: h.id, size: h.size, got: 0, parts: [], head: EMPTY, kind: 'skip', track: 0, rel: 0 };
      if ((h.id === ID_TIMECODE || h.id === ID_BLOCK_DURATION) && h.size >= 1 && h.size <= 8) this.leaf.kind = 'collect';
      else if (h.id === ID_SIMPLEBLOCK || h.id === ID_BLOCK) this.leaf.kind = 'block';
      if (h.size === 0) this._finishLeaf();
    }
  }

  /** 从 data[i] 起找簇头并校验；返回 { next } 或 { wait }（wait = 下次应续读的偏移） */
  _sync(data, i) {
    for (;;) {
      const p = data.indexOf(SYNC, i);
      if (p < 0) return { wait: Math.max(i, data.length - 3) };   // 留尾部 3 字节：id 可能跨块切断
      // 校验最多用到簇头后 8（size）+ 6（CRC-32）+ 2（Timecode 头）字节
      if (p + 20 > data.length) return { wait: p };
      const s0 = data[p + 4];
      let slen = 1, sm = 0x80;
      while (sm && !(s0 & sm)) { slen++; sm >>= 1; }
      let ok = slen <= 8;
      let size = 0;
      if (ok) {
        let allOnes = (s0 & (sm - 1)) === (sm - 1);
        size = s0 & (sm - 1);
        for (let k = 1; k < slen; k++) { size = size * 256 + data[p + 4 + k]; if (data[p + 4 + k] !== 0xff) allOnes = false; }
        ok = !allOnes && size > 0 && size <= MAX_SIZE;
      }
      let q = p + 4 + slen;
      if (ok) {
        // 可选的 CRC-32（规范要求若有则必须是首元素，ffmpeg 会写），之后才是 Timecode
        if (data[q] === 0xbf && data[q + 1] === 0x84) q += 6;
        // Timecode：单字节 size vint，长度 1~8
        const t0 = data[q + 1];
        ok = data[q] === ID_TIMECODE && (t0 & 0x80) !== 0 && (t0 & 0x7f) >= 1 && (t0 & 0x7f) <= 8;
      }
      if (ok) {
        this.synced = true;
        this.stack = [{ id: ID_CLUSTER, size, remaining: size }];
        return { next: p + 4 + slen };
      }
      i = p + 1;
    }
  }

  /** 读 data[i] 起的元素头；数据不足返回 null，非法返回 { bad: true } */
  _peekHeader(data, i) {
    const b0 = data[i];
    let ilen = 1, im = 0x80;
    while (im && !(b0 & im)) { ilen++; im >>= 1; }
    if (ilen > 4) return { bad: true };
    if (i + ilen >= data.length) return null;
    let id = 0;
    for (let k = 0; k < ilen; k++) id = id * 256 + data[i + k];
    const s0 = data[i + ilen];
    let slen = 1, sm = 0x80;
    while (sm && !(s0 & sm)) { slen++; sm >>= 1; }
    if (slen > 8) return { bad: true };
    if (i + ilen + slen > data.length) return null;
    let size = s0 & (sm - 1);
    let unknown = (s0 & (sm - 1)) === (sm - 1);
    for (let k = 1; k < slen; k++) { size = size * 256 + data[i + ilen + k]; if (data[i + ilen + k] !== 0xff) unknown = false; }
    if (size > MAX_SIZE) unknown = true;
    return { id, size, unknown, hlen: ilen + slen };
  }

  _resync() {
    if (this.synced) this.resyncs++;
    this.synced = false;
    this.stack = [];
    this.leaf = null;
  }

  /** 父帧扣除 n 字节子元素占用；帧读满即弹出，其整体大小记到上一帧 */
  _take(n) {
    for (;;) {
      const top = this.stack[this.stack.length - 1];
      if (!top) return;
      top.remaining -= n;
      if (top.remaining > 0) return;
      if (top.remaining < 0) { this._resync(); return; }
      this.stack.pop();
      if (top.block) {
        const { track, ms, data } = top.block;
        this.onBlock(track, ms, data, top.duration > 0 ? ms + top.duration : undefined);
      }
      n = top.size;
    }
  }

  /** 消费叶子元素载荷；返回新的读指针。数据用尽时叶子仍在（this.leaf 非空） */
  _consumeLeaf(data, i) {
    const leaf = this.leaf;
    for (;;) {
      const avail = data.length - i;
      if (avail <= 0) return i;
      if (leaf.kind === 'block') {
        const take = Math.min(avail, leaf.size - leaf.got, 8 - leaf.head.length);
        leaf.head = leaf.head.length ? Buffer.concat([leaf.head, data.subarray(i, i + take)]) : Buffer.from(data.subarray(i, i + take));
        i += take;
        leaf.got += take;
        // 块头：轨号 vint（首位是长度标记，不计入数值）+ int16 时间偏移 + flags；凑齐后再决定收还是跳
        const b0 = leaf.head[0];
        let tl = 1, tm = 0x80;
        while (tm && !(b0 & tm)) { tl++; tm >>= 1; }
        if (tl > 4) { this._finishLeaf(); return i; }
        if (leaf.head.length < tl + 3) {
          if (leaf.got >= leaf.size) this._finishLeaf();
          return i;
        }
        let track = b0 & (tm - 1);
        for (let k = 1; k < tl; k++) track = track * 256 + leaf.head[k];
        leaf.track = track;
        leaf.rel = leaf.head.readInt16BE(tl);
        const frameLen = leaf.size - (tl + 3);
        leaf.kind = (this.tracks.has(track) && !(leaf.head[tl + 2] & 0x06) && frameLen > 0 && frameLen <= MAX_SUB_BLOCK)
          ? 'collect' : 'skip';
        if (leaf.kind === 'collect' && leaf.head.length > tl + 3) leaf.parts.push(leaf.head.subarray(tl + 3));   // 预读的块头里已含帧数据开头
        if (leaf.got >= leaf.size) { this._finishLeaf(); return i; }
        continue;
      }
      const n = Math.min(avail, leaf.size - leaf.got);
      if (leaf.kind === 'collect') leaf.parts.push(Buffer.from(data.subarray(i, i + n)));
      i += n;
      leaf.got += n;
      if (leaf.got >= leaf.size) { this._finishLeaf(); return i; }
      return i;
    }
  }

  _finishLeaf() {
    const leaf = this.leaf;
    this.leaf = null;
    // Block 与 BlockDuration 在同一组内顺序不限。等整组读完再交付。
    if (leaf.kind === 'collect') {
      const parent = this.stack.at(-1);
      const buf = leaf.parts.length === 1 ? leaf.parts[0] : Buffer.concat(leaf.parts);
      if (leaf.id === ID_TIMECODE || leaf.id === ID_BLOCK_DURATION) {
        let value = 0;
        for (const byte of buf) value = value * 256 + byte;
        if (leaf.id === ID_TIMECODE) this.clusterTime = value;
        else if (parent?.id === ID_BLOCKGROUP && Number.isSafeInteger(value)) parent.duration = value;
      } else if (this.clusterTime != null && buf.length) {
        const ms = this.clusterTime + leaf.rel;
        if (parent?.id === ID_BLOCKGROUP) parent.block = { track: leaf.track, ms, data: buf };
        else this.onBlock(leaf.track, ms, buf);
      }
    }
    this._take(leaf.size);
  }
}

// 内容散列（去重键用：字幕块几十 KB，FNV-1a 足够）
function fnv(buf) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i++) { h ^= buf[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

/**
 * 字幕收集器。tracks: [{ id: 轨号, codec: 'PGS' | 'SRT' | ... }]
 * feed(offset, chunk)：chunk[0] 是文件第 offset 个字节。多路字节流各自独立解析。
 */
function createSubtitleTap(url, tracks) {
  const tap = {
    url, tracks: new Map(), events: [], seq: 0, bytes: 0, keys: new Set(),
    parsers: [], lastFeed: Date.now(), createdAt: Date.now(),
    focus: null,   // 选定要显示的轨号：之后只收这一条轨（原盘 remux 常带十余条 PGS 轨，全留会在长片中途撞上上限）
  };
  for (const t of tracks || []) {
    if (t && t.id != null && Number.isFinite(Number(t.id))) tap.tracks.set(Number(t.id), { codec: String(t.codec || '') });
  }
  const trackSet = new Set(tap.tracks.keys());
  const onBlock = (track, ms, data, end) => {
    if (tap.focus != null && track !== tap.focus) return;
    if (/ASS$/i.test(tap.tracks.get(track)?.codec || '')) {
      data = Buffer.from(assBody(data.toString('utf8'), true));
      if (!data.length) return;
    }
    const key = track + ':' + ms + ':' + data.length + ':' + fnv(data);
    if (tap.keys.has(key)) return;
    tap.keys.add(key);
    tap.events.push({ seq: ++tap.seq, track, ms, end, data, key });
    tap.bytes += data.length;
    while (tap.bytes > MAX_TAP_BYTES || tap.events.length > MAX_EVENTS) {
      const old = tap.events.shift();
      tap.bytes -= old.data.length;
      tap.keys.delete(old.key);
    }
  };
  tap.feed = (offset, chunk) => {
    if (!chunk || !chunk.length) return;
    const now = Date.now();
    tap.lastFeed = now;
    const end = offset + chunk.length;
    let continued = false;
    for (let k = tap.parsers.length - 1; k >= 0; k--) {
      const p = tap.parsers[k];
      if (now - p.at > PARSER_IDLE_MS) { tap.parsers.splice(k, 1); continue; }
      if (p.cursor < offset || p.cursor > end) continue;
      if (p.cursor === offset) continued = true;
      p.parser.push(p.cursor === end ? EMPTY : chunk.subarray(p.cursor - offset));
      p.cursor = end;
      p.at = now;
    };
    if (continued) return;
    // 没有字节流恰好接到这个位置：新起一路（拖动 / 另一个消费者从别处读起）
    if (tap.parsers.length >= MAX_PARSERS) {
      let oldest = 0;
      for (let k = 1; k < tap.parsers.length; k++) if (tap.parsers[k].at < tap.parsers[oldest].at) oldest = k;
      tap.parsers.splice(oldest, 1);
    }
    const p = { cursor: end, at: now, parser: new MkvTapParser(trackSet, onBlock) };
    p.parser.push(chunk);
    tap.parsers.push(p);
  };
  /** 取 seq 大于 after 的事件（可按轨过滤），受条数/字节上限约束；next = 本次取到的 seq */
  tap.snapshot = (after, track, maxEvents, maxBytes) => {
    let lo = 0, hi = tap.events.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tap.events[mid].seq <= after) lo = mid + 1; else hi = mid; }
    const out = [];
    let bytes = 0, next = after;
    const evCap = maxEvents || 200, byteCap = maxBytes || 4 * 1024 * 1024;
    for (let k = lo; k < tap.events.length; k++) {
      const e = tap.events[k];
      if (track != null && e.track !== track) continue;
      if (out.length >= evCap || (out.length && bytes + e.data.length > byteCap)) break;
      out.push(e);
      bytes += e.data.length;
      next = e.seq;
    }
    return { events: out, next, latest: tap.seq, total: tap.events.length };
  };
  return tap;
}

module.exports = { MkvTapParser, createSubtitleTap, MAX_SUB_BLOCK };
