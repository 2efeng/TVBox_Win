const net = require('net');
const { BACKEND_PORT, runtime, CONT_DEBUG, contDbg } = require('./runtime');
const { subtitleTapFor } = require('./taps');
const {
  pushStreamCache, streamCacheEntry, finalizeRun, evictStreamEntryBudget, evictStreamCacheGlobal
} = require('./stream-cache');

// 开式（bytes=X-）请求改写为有界请求的分段大小（= 每个缓存 run 的捕获
// 上限）。实测：有界请求完整结束、从不中止（5/5 即时成功）；开式请求被
// 播放器读到足量后中止时，推流会话会往已死 socket 持续写、缓冲塞满后
// 永久阻塞响应槽位——其后所有请求饥饿 30s~永久（黑屏 0:00 根因）。
// 配合 pushStreamCache：中止的有界请求脱离客户端拉完入缓存，重叠区间
// 后续直接本地服务。播放器对短 206 会自动发起下一段请求，行为透明
const PUSH_BOUNDED_CHUNK = 2 * 1024 * 1024;
// 闭区间请求按开式处理的长度阈值。Chromium 对已知总长的大文件发的是
// 「bytes=N-(N+2GiB-1)」（32 位长度上限）闭区间，并非开式——只认开式时它整段
// 漏网：请求原样发给后端，后端真推 2GiB；播放器读到探测量即中止，本函数按
// 「脱离客户端拉完入缓存」把剩余部分后台拉完，一条最多 2GiB、全速拉数分钟
//（实测百度原画两条并发各 ~170s、网关内存冲到 8.5GB），同一直链上本地音频
// 解码的小段请求被挤到秒级延迟、反复断流直到停用（用户侧表现：画面因缓存
// 命中照常流畅、声音全程无声）。阈值取 64MiB：连续流/预取的 4MiB 段、嗅探与
// 字幕提取的精确小区间（最大 ~20MiB）都不受影响
const RANGE_REWRITE_MIN = 64 * 1024 * 1024;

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
function rawBackendStream(res, opts) {
  const { method = 'GET', pathWithQuery, srcHeaders = {}, port = BACKEND_PORT, tag = 'bs', srcUrl = '' } = opts;
  // 内嵌字幕收集器：本体每段解码后的字节按文件绝对偏移喂入
  const subTap = subtitleTapFor(srcUrl);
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
  let declaredLen = null;      // 响应头声明的体长度（判定「没给满就断」）
  let bodyBytes = 0;           // 实际写给下游的体字节数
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
  let reqEnd = crm0 && crm0[2] ? Number(crm0[2]) : null;
  // 超长闭区间按开式处理：rangeHdr 是改写后的语义（发往后端与缓存命中判定都用它）
  let rangeHdr = srcHeaders.range;
  if (reqStart != null && reqEnd != null && reqEnd - reqStart + 1 > RANGE_REWRITE_MIN) {
    reqEnd = null;
    rangeHdr = `bytes=${reqStart}-`;
  }
  let bodyOff = reqStart != null ? reqStart : 0;   // 本体首字节在文件里的偏移（字幕收集器用）
  let entry = pushStreamCache.get(pathWithQuery);
  if (reqStart != null && entry) {
    const run = entry.runs.find(r => r.start <= reqStart && reqStart < r.start + r.filled);
    if (run) {
      const availEnd = run.start + run.filled;
      const deliverEnd = reqEnd != null ? Math.min(reqEnd + 1, availEnd) : availEnd;
      // 流式请求（开式/超长闭区间改写后）部分覆盖也照常给：206 带实际覆盖区间，
      // 播放器/连续流按区间续要下一段。精确闭区间仍要求整段覆盖——嗅探/字幕提取
      // 按声明长度解析字节，给短了会破坏字节级假设
      if ((reqEnd == null || reqEnd + 1 <= availEnd) && deliverEnd > reqStart) {
        // 填充中的 run 每次现拼：run.buf 是首次命中时的快照，不会随后续数据增长。
        // 拿旧快照按新进度切片，响应会比 Content-Length 短——下游按断流处理
        //（实测声明 524288 只到 458466；播放器的请求同样中招）
        const buf = run.done && run.buf && run.buf.length === run.filled ? run.buf : Buffer.concat(run.parts);
        res.writeHead(206, {
          'Content-Type': entry.contentType || 'video/mp4',
          'Content-Range': `bytes ${reqStart}-${deliverEnd - 1}/${entry.total || '*'}`,
          'Content-Length': String(deliverEnd - reqStart),
          'Accept-Ranges': 'bytes',
          'X-Tvbox-Cache': 'hit',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(buf.subarray(reqStart - run.start, deliverEnd - run.start));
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
      finishBody(true);
    });

    sock.on('connect', () => {
      // 开式（bytes=X-，含超长闭区间改写）→ 有界（bytes=X-Y）：见 PUSH_BOUNDED_CHUNK / RANGE_REWRITE_MIN 注释
      let range = rangeHdr;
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
      if (CONT_DEBUG) contDbg(`[${tag}] send ${range || '-'}`);
    });

    sock.on('data', onData);
    sock.on('end', () => finishBody(false));
  };

  // 后端响应结束（有界请求完成 / 连接关闭 / 闪断）：缓存收尾 + 客户端收尾。
  // 响应体没给满就断时（上游半截关闭、socket 闪断），响应头的 Content-Length 已发
  // 给下游——此时 res.end() 或只清理不收尾，下游要挂到 keep-alive 超时 / 自身
  // 停摆看门狗才发现（实测 5~30s）；直接掐断，下游立刻按失败重试
  const finishBody = (aborted) => {
    if (CONT_DEBUG) contDbg(`[${tag}] finish aborted=${aborted} bodyBytes=${bodyBytes} declared=${declaredLen} detached=${detached} filled=${run ? run.filled : -1}`);
    if (run && !run.done) { finalizeRun(run); }
    if (!detached && !res.writableEnded) {
      const short = res.headersSent && declaredLen != null && bodyBytes < declaredLen;
      if (aborted || short) { try { res.destroy(); } catch (e) {} }
      else { try { res.end(); } catch (e) {} }
    }
    cleanup();
  };

  const cleanup = () => {
    clearTimeout(headerTimer);
    clearInterval(bodyTimer);
    try { sock?.destroy(); } catch (e) {}
  };
  // 客户端在响应体中途离开：若 run 仍在捕获中 → 脱离客户端后台拉完入缓存（不掐
  // 后端槽位——那正是会话卡死的根源）；否则照旧清理。
  // 客户端常是在「停止读取 → 缓冲写满（背压）」之后才走的，此刻后端 socket 停在
  // pause 上，而 drain 永远不会再触发——不恢复的话这条后台拉取永久停摆：后端会话
  // 被白白占住、缓存永远填不满（实测 0-2097151 的拉取停在 1048368 再无下文）
  const detach = (why) => {
    if (phase === 'body' && run && !run.done && run.filled < run.bound) {
      detached = true;
      bodyBackpressured = false;
      lastBodyData = Date.now();
      if (sock && !sock.destroyed) sock.resume();
      if (CONT_DEBUG) contDbg(`[${tag}] client ${why} → detached filled=${run.filled}/${run.bound}`);
      return;
    }
    cleanup();
  };
  res.on('close', () => detach('gone'));
  res.on('error', () => detach('error'));
  res.on('drain', () => {
    bodyBackpressured = false;
    lastBodyData = Date.now();
    if (sock && !sock.destroyed && !detached) { sock.resume(); if (CONT_DEBUG) contDbg(`[${tag}] resume@${bodyBytes}`); }
  });

  const capture = (decoded) => {
    if (!run || run.filled >= run.bound) return;
    const take = Math.min(decoded.length, run.bound - run.filled);
    run.parts.push(decoded.subarray(0, take));
    run.filled += take;
    entry.bytes += take;
    if (entry.bytes > entry.budget) evictStreamEntryBudget(entry);
    evictStreamCacheGlobal();
    if (run.filled >= run.bound) { finalizeRun(run); }
  };
  const writeBody = (decoded) => {
    runtime.streamBytes += decoded.length;
    capture(decoded);
    if (subTap) { subTap.feed(bodyOff, decoded); bodyOff += decoded.length; }
    if (detached) return;
    bodyBytes += decoded.length;
    if (!res.write(decoded)) { sock.pause(); bodyBackpressured = true; if (CONT_DEBUG) contDbg(`[${tag}] backpressure@${bodyBytes}`); }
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
        if (size === 0) { trailer = true; return finishBody(false); }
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
      if (/^content-length$/i.test(name)) declaredLen = Number(val);
      // 记录文件总长（供后续开式请求的有界化裁剪与缓存 206）
      const crm = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(val);
      if (/^content-range$/i.test(name) && crm && entry) entry.total = Number(crm[1]);
    }
    phase = 'body';
    if (CONT_DEBUG) contDbg(`[${tag}] head ${status} declared=${declaredLen} chunked=${chunked}`);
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
        if (run && !run.done) { finalizeRun(run); }
        if (detached) { try { sock?.destroy(); } catch (e) {} cleanup(); return; }
        try { sock?.destroy(); } catch (e) {}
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
      if (m && !hasCL) {
        const len = String(Number(m[2]) - Number(m[1]) + 1);
        outHeaders.push(['Content-Length', len]);
        declaredLen = Number(len);
      }
    }
    res.writeHead(status, outHeaders);
    const rest = buf.slice(idx + 4);
    if (rest.length) emitRaw(rest);
  };

  attempt();
}

module.exports = { rawBackendStream };
