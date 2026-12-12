const http = require('http');
const { streamURL, CONT_DEBUG, contDbg } = require('./runtime');

// ===================== 连续流（本地音频解码的 ffmpeg 输入） =====================
// rawBackendStream 把开式 Range 改写成 2MB 有界响应（防推流会话 wedge），Chromium
// 对短 206 会自动续要下一段；ffmpeg 则把「未到文件尾就 EOF」当 I/O 错误直接退出
// （Stream ends prematurely → Error demuxing input）——本地音频解码因此无声。
// 本路由把一串有界自请求（/api/stream：与正常播放同路径，每段完整结束、从不
// 中止）拼成一条连续的可寻址响应，对 ffmpeg 而言就是一个完整文件。
// 供数节奏：首段完成前不并发（探测型短读——读完头部/索引就跳走——不多拉），
// 之后在途 + 排队段数低于 CONT_AHEAD 就提前发下一段，隐藏每段建连/首字节延迟；
// 下游背压时暂停读上游，内存有界
const CONT_CHUNK = 4 * 1024 * 1024;        // 每段自请求字节数
const CONT_CHUNK_SMALL = 512 * 1024;       // 链首 2MB 内用小段
const CONT_PROBE_ZONE = 2 * 1024 * 1024;
const CONT_AHEAD = 3;                      // 在途 + 排队的段数上限
const CONT_MAX_RETRY = 3;                  // 断流重试轮数上限
const CONT_STALL_MS = 30000;               // 已到响应头的段零字节停摆阈值（与推流看门狗一致）
const contStreamAgent = new http.Agent({ keepAlive: true, maxSockets: CONT_AHEAD + 1 });

// 段（seg）：{ start, end, parts, bytes, sent, done, failed, lastByteAt, pres, creq }。
// 按入队顺序交付：只有队首段边收边发（sent 可 >0），其余段囤到轮到自己
function contSeg(start, end) {
  return { start, end, parts: [], bytes: 0, sent: 0, done: false, failed: false, retries: 0, lastByteAt: 0, pres: null, creq: null };
}
function contDropSeg(seg) {
  try { seg.creq?.destroy(); } catch (e) {}
  try { seg.pres?.destroy(); } catch (e) {}
}
// 应交付的最后一字节（含）
function contLimitEnd(c) {
  const byClient = c.cliEnd != null ? c.cliEnd : Infinity;
  return c.total ? Math.min(byClient, c.total - 1) : byClient;
}
// 收尾：交付完成，或上游失败——头已发则截断收尾（下游报 EOF 错误退出，渲染层续拉）
function contEnd(c, why) {
  if (c.finished) return;
  c.finished = true;
  if (CONT_DEBUG) contDbg(`end why=${why || 'complete'} headSent=${c.headSent} nextStart=${c.nextStart} total=${c.total} active=${c.active.map((s) => `${s.start}-${s.end}(sent ${s.sent}, got ${s.bytes}${s.failed ? ',failed' : ''}${s.done ? ',done' : ''})`).join(' ')}`);
  clearInterval(c.watchdog);
  for (const s of c.active) contDropSeg(s);
  c.active.length = 0;
  if (c.headSent) {
    if (why) c.res.destroy();
    else if (!c.res.writableEnded) c.res.end();
    return;
  }
  if (why) {
    c.res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return c.res.end('Proxy Error: ' + why);
  }
  c.res.writeHead(416, { 'Content-Type': 'text/plain', 'Content-Range': `bytes */${c.total || '*'}`, 'Access-Control-Allow-Origin': '*' });
  c.res.end();
}
// 按序把队首段囤的数据写给下游，队首段发完即出队。
// 后到的段常比队首段先囤好数据（命中缓存零延迟 / 各段到达先后不一），所以每次
// 段状态变化（到达/失败/补发/drain）都必须走到这里，不能只靠后续 data 事件带动
function contFlush(c) {
  if (!c.headSent || c.backpressured || c.finished) return;
  for (;;) {
    const head = c.active[0];
    if (head && head.done && !head.parts.length) { c.active.shift(); continue; }
    if (!head || !head.parts.length) break;
    const part = head.parts.shift();
    head.sent += part.length;
    if (!c.res.write(part)) {
      // 下游读得慢：停止写，drain 后续写。不暂停在途的上游响应——暂停超过 keep-alive
      // 超时会被网关自己掐断（实测拖动后偶发断声 6s）；在途段照常收完囤在内存里
      c.backpressured = true;
      return;
    }
  }
  if (c.active.length) return;
  // 囤积的段已全部写出。在途段此时可能都已收完（全是缓存命中时几段瞬间到齐，而
  // 下游还在背压）——drain 之后不再有段事件来带动补发，必须在这里接上，否则整条
  // 流永久停摆（实测快进起播约半数概率无声）
  if (c.nextStart > contLimitEnd(c)) return contEnd(c, '');
  contFill(c);
}
// 补发下一段，使在途 + 排队段数达到上限。下游背压期间不补发：在途段收完即囤在
// 内存里，不补发才有界（≤ CONT_AHEAD 段）
function contFill(c) {
  if (c.finished || c.clientGone || c.passthrough || c.backpressured) return;
  const maxActive = c.total && c.warmed ? CONT_AHEAD : 1;
  while (c.active.length < maxActive && c.nextStart <= contLimitEnd(c)) {
    const size = c.nextStart - c.cliStart < CONT_PROBE_ZONE ? CONT_CHUNK_SMALL : CONT_CHUNK;
    const end = Math.min(c.nextStart + size, contLimitEnd(c) + 1) - 1;
    const seg = contSeg(c.nextStart, end);
    c.nextStart = end + 1;
    c.active.push(seg);
    contIssue(c, seg);
  }
}
function contPump(c) {
  contFill(c);
  contFlush(c);
}
function contIssue(c, seg) {
  seg.failed = false;
  seg.lastByteAt = 0;
  const request = seg.creq = http.get(c.loopUrl, { headers: { range: `bytes=${seg.start}-${seg.end}` }, agent: contStreamAgent }, (pres) => {
    if (request !== seg.creq) return pres.destroy();
    seg.pres = pres;
    if (c.finished || c.clientGone) { pres.destroy(); return; }
    if (CONT_DEBUG) contDbg(`[${c.id}] resp head ${seg.start}-${seg.end} status=${pres.statusCode}`);
    contSegHead(c, seg, pres);
  });
  request.on('error', (e) => {
    if (request !== seg.creq) return;
    if (CONT_DEBUG) contDbg(`[${c.id}] req err ${seg.start}-${seg.end} ${e.message}`);
    contSegFail(c, seg, 'loopback ' + e.message);
  });
}
// 首段响应头 → 回客户端响应头：声明整段剩余长度，下游看到的是一条完整文件流
function contSendHead(c, pres, code, cr) {
  const base = {
    'Content-Type': pres.headers['content-type'] || 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
  };
  if (code === 200) {
    // 上游无视 Range：直通全量，不拼接
    c.passthrough = true;
    if (pres.headers['content-length']) base['Content-Length'] = pres.headers['content-length'];
    c.res.writeHead(200, base);
  } else if (c.total) {
    const endOff = contLimitEnd(c);
    if (c.cliStart > endOff) return false;   // 客户端起点越界
    c.res.writeHead(c.isRange ? 206 : 200, {
      ...base,
      ...(c.isRange ? { 'Content-Range': `bytes ${c.cliStart}-${endOff}/${c.total}` } : {}),
      'Content-Length': String(endOff - c.cliStart + 1),
      'Accept-Ranges': 'bytes'
    });
  } else {
    // 总长未知：沿用上游 Content-Range（无总长的流本就无法寻址），读到短响应为止
    if (c.isRange && cr) base['Content-Range'] = cr;
    c.res.writeHead(c.isRange ? 206 : 200, base);
  }
  c.headSent = true;
  return true;
}
// 段响应头：校验对齐、得知总长，首段据此回客户端响应头
function contSegHead(c, seg, pres) {
  const code = pres.statusCode;
  const cr = pres.headers['content-range'] || '';
  const cm = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr);
  // 上游无视 Range：起始段直通全量；带偏移的段对不上（下游按偏移读会错位）
  if (code === 200 && (seg.start > 0 || c.headSent)) return contSegFail(c, seg, 'no range support');
  if (code !== 200 && code !== 206) return contSegFail(c, seg, 'upstream ' + code);
  if (code === 206 && (!cm || Number(cm[1]) !== seg.start || Number(cm[2]) < seg.start ||
      (cm[3] !== '*' && (Number(cm[2]) >= Number(cm[3]) || (c.total && c.total !== Number(cm[3])))))) {
    return contSegFail(c, seg, 'range misalign');
  }
  if (cm && /^\d+$/.test(cm[3])) c.total = Number(cm[3]);
  if (code === 200) seg.end = Infinity;
  if (!c.headSent) {
    if (c.total && c.cliStart > contLimitEnd(c)) {
      // 客户端起点越界
      c.finished = true;
      clearInterval(c.watchdog);
      contDropSeg(seg);
      c.res.writeHead(416, { 'Content-Type': 'text/plain', 'Content-Range': `bytes */${c.total}`, 'Access-Control-Allow-Origin': '*' });
      return c.res.end();
    }
    if (!contSendHead(c, pres, code, cr)) return;
  }
  seg.lastByteAt = Date.now();
  contPump(c);   // 得知总长 → 放开并发段
  pres.on('data', (d) => {
    if (seg.pres !== pres || seg.done || seg.failed || c.finished || c.clientGone) return;
    seg.lastByteAt = Date.now();
    const room = seg.end - seg.start + 1 - seg.bytes;
    if (room <= 0) return;                     // 上游无视闭区间多给的尾巴：丢弃
    const take = d.length > room ? d.subarray(0, room) : d;
    seg.parts.push(take);
    seg.bytes += take.length;
    contFlush(c);
  });
  pres.on('end', () => { if (seg.pres === pres) contSegEnd(c, seg); });
  // 半途断开：响应没读完就关了（上游闪断 / 被网关掐断）
  pres.on('close', () => {
    if (seg.pres === pres && !pres.complete) { if (CONT_DEBUG) contDbg(`[${c.id}] close incomplete ${seg.start}-${seg.end} got=${seg.bytes}`); contSegFail(c, seg, 'aborted'); }
  });
  pres.on('error', (e) => {
    if (seg.pres !== pres) return;
    if (CONT_DEBUG) contDbg(`[${c.id}] stream err ${seg.start}-${seg.end} ${e.message} got=${seg.bytes}`);
    contSegFail(c, seg, 'stream error');
  });
}
// 段完整到达
function contSegEnd(c, seg) {
  if (seg.done || seg.failed || c.finished || c.clientGone) return;
  if (c.passthrough) return contEnd(c, '');
  // 零字节却正常收尾：上游没给数据——按失败重发（否则空转）
  if (!seg.bytes) return contSegFail(c, seg, 'empty segment');
  seg.done = true;
  c.warmed = true;
  const short = seg.bytes < seg.end - seg.start + 1;
  if (CONT_DEBUG) contDbg(`seg end ${seg.start}-${seg.end} got=${seg.bytes}${short ? ' SHORT' : ''} total=${c.total}`);
  if (short && c.total && seg.start + seg.bytes < c.total) {
    // 短响应（命中缓存时只给已囤的那一段）：断点续发剩余部分，紧跟本段入队保持顺序
    const rest = contSeg(seg.start + seg.bytes, seg.end);
    c.active.splice(c.active.indexOf(seg) + 1, 0, rest);
    contIssue(c, rest);
  } else if (short) {
    c.total = seg.start + seg.bytes;   // 读到文件尾：未知总长的流至此得知总长
  }
  contFlush(c);
  contPump(c);
}
// 段失败（上游错误 / 半途断开 / 停摆）：未交付部分重发，连续失败超限则整条收尾
function contSegFail(c, seg, why) {
  if (seg.done || seg.failed || c.finished || c.clientGone) return;
  seg.failed = true;
  contDropSeg(seg);
  if (CONT_DEBUG) contDbg(`seg fail ${seg.start}-${seg.end} sent=${seg.sent} got=${seg.bytes} why=${why} passthrough=${c.passthrough}`);
  if (c.passthrough) return contEnd(c, why);
  // 每段独立计数。快速 503 之间间隔往往小于 2 秒，按时间去重会导致重试永不封顶。
  if (++seg.retries > CONT_MAX_RETRY) return contEnd(c, why);
  // 队首段可能已部分交付：从已交付处续发；其余段整段重发。sent 必须随本次
  // 尝试清零——按累计值算续发起点会越过段尾，该段被误判为已完成（数据出空洞）
  const from = seg.start + seg.sent;
  seg.parts = []; seg.bytes = 0; seg.sent = 0; seg.pres = null; seg.creq = null;
  if (from > seg.end) { seg.done = true; contFlush(c); contPump(c); return; }
  seg.start = from;
  setTimeout(() => { if (!c.finished && !c.clientGone) contIssue(c, seg); }, 500 * seg.retries);
}

function handleContinuousStream(req, res, targetUrl, headersStr) {
  const rm = /^bytes=(\d+)-(\d*)/i.exec(String(req.headers.range || ''));
  const cliStart = rm ? Number(rm[1]) : 0;
  const c = {
    res,
    loopUrl: streamURL(targetUrl, headersStr),
    isRange: !!rm,
    cliStart,
    cliEnd: rm && rm[2] ? Number(rm[2]) : null,   // 闭区间终点（开式为 null）
    total: 0,                 // 文件总长：首段响应头得知
    nextStart: cliStart,      // 尚未发出的下一段起点
    id: Math.random().toString(36).slice(2, 6),
    warmed: false,            // 已有段完整到达：可并发多发
    backpressured: false,
    headSent: false,
    finished: false,          // 交付完成 / 上游失败终止
    clientGone: false,
    passthrough: false,       // 上游无视 Range（200 全量）：直通不拼接
    active: [],               // 按交付顺序排列的在途/排队段
    watchdog: null
  };
  // 客户端中止（ffmpeg 被 seek/暂停/饥饿让路掐掉）：销毁在途自请求——rawBackendStream
  // 对未读完的有界请求「脱离客户端拉完入缓存」，后端会话同样从不被中止
  const teardown = () => {
    if (c.finished || c.clientGone) return;
    c.clientGone = true;
    if (CONT_DEBUG) contDbg(`[${c.id}] client gone (delivered up to ${c.active.length ? c.active[0].start + c.active[0].sent : c.nextStart})`);
    clearInterval(c.watchdog);
    for (const s of c.active) contDropSeg(s);
    c.active.length = 0;
  };
  res.on('drain', () => {
    c.backpressured = false;
    contFlush(c);
  });
  res.on('close', () => { if (!c.finished) teardown(); });
  res.on('error', teardown);
  req.on('error', teardown);
  // 已到响应头的段零字节停摆 → 按失败重发。内层看门狗只覆盖它自己的 socket：
  // 上游半途 RST 时内层只清理不收尾（下游响应悬挂），这里必须自己兜底
  c.watchdog = setInterval(() => {
    if (c.finished || c.clientGone || c.backpressured || c.passthrough) return;
    const now = Date.now();
    for (const s of c.active) {
      if (!s.done && !s.failed && s.lastByteAt && now - s.lastByteAt > CONT_STALL_MS) contSegFail(c, s, 'stalled');
    }
  }, 1000);
  if (c.watchdog.unref) c.watchdog.unref();
  contPump(c);
}

module.exports = { handleContinuousStream };
