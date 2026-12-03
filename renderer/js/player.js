/**
 * TVBox Win — 播放器逻辑
 * 移植原 player.html 全部能力：容灾阶梯 / 音轨切换 / 多源字幕 / 断点续播 / 快捷键
 * 新增：弹幕引擎（自动匹配 + 手动换源）+ 截图 / 旋转
 */
import { $, $$, el, toast, fmtTime, djb2, attachImgFade } from './ui.js';
import { safeFetchJson, parseLines, decodePanShare, decodePanInfo, buildProxyUrl, isHlsUrl } from './spider.js';
import * as store from './store.js';
import { initAppearanceSync } from './appearance.js';
import { I } from './icons.js';
import { DanmuEngine } from './danmu.js';

// ===================== 载荷解析 =====================
function readPayload() {
  try {
    const hash = location.hash.slice(1);
    const kMatch = hash.match(/[?&]?k=([^&]+)/);
    const pMatch = hash.match(/[?&]p=([^&]+)/);
    if (pMatch) {
      const json = decodeURIComponent(escape(atob(decodeURIComponent(pMatch[1]))));
      return JSON.parse(json);
    }
    if (kMatch) {
      const raw = localStorage.getItem(`tvbox_popup_payload_${kMatch[1]}`);
      if (raw) return JSON.parse(raw);
    }
  } catch (e) {}
  return null;
}

const payload = readPayload();
const payloadValid = payload && payload.playUrl && (payload.ep || payload.mode === 'detail');
if (!payloadValid) {
  fatal('播放上下文缺失或已过期，请从主界面重新发起播放。');
}

if (window.__bootGuard !== false) {
  // 脚本错误兜底：避免卡死在"正在解析"
  window.addEventListener('error', (e) => {
    if (!window.__bootDone) {
      const fb = $('#fatalBox');
      if (fb && fb.classList.contains('hidden')) {
        fatal('播放器初始化异常：' + (e.message || 'unknown'));
      }
    }
  });
}

// ===================== 全局状态 =====================
const video = $('#video');
const stage = $('#stage');
const danmuLayer = $('#danmuLayer');
const danmu = new DanmuEngine(video, danmuLayer);

const S = {
  lines: payload && payload.lines || [],
  lineIndex: payload && payload.lineIndex || 0,
  epIndex: payload && payload.epIndex || 0,
  siteKey: payload && payload.siteKey || '',
  siteName: payload && payload.siteName || '',
  vodId: payload && (payload.vodId || (payload.vod && payload.vod.vod_id)) || '',
  vod: payload && payload.vod || {},
  startSeek: payload && payload.startSeek || 0,
  resumeNote: null,           // 待起播后展示的续播提示（doSelect 时作废）
  gen: 0,
  lastAutoRetryGen: -1,
  autoRetryUsed: false,
  linesTried: new Set(),
  audioBadLines: new Set(),   // 因音轨不可解码（无声）被自动放弃过的线路名（下标在详情刷新后会错位）
  audioAutoOff: false,        // 用户手动切回被放弃线路（要原画画质）：本片停用自动换线
  audioSwitchTried: new Set(),// 已确认不可用（音轨仍不可解/连续起播失败）的转码线名
  audioSwitchCtx: null,       // 自动换线前现场 {lineIndex,epIndex,pos}：目标线路失败时回退
  audioSwitchCooldown: new Map(), // 瞬时失败（解析超时等）的转码线名→冷却到期时间戳
  audioSwitchFailCount: 0,    // 本集连续起播失败次数（≥2 才停用自动换线）
  lastPlayResp: null,         // 最近一次解析接口的响应（fail() 时随诊断日志落盘）
  curProxyBase: '',
  curHeader: {},
  canplayed: false,
  audioTracks: [],
  audioIdx: -1,
  embeddedSubs: [],
  rot: 0,
  rate: 1,
  watchdog: 0,
  lastDetailRefresh: 0,
  histTimer: 0,
  danmuLoadedFor: ''
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
// localStorage 可能损坏（半截写入等）：模块求值期抛错会让整个 player.js 后续
// 初始化全部不执行，播放器死在黑屏——必须兜底
const danmuCfg = Object.assign(
  { on: store.getSettings().danmuDefaultOn !== false, opacity: 1, speed: 1, scale: 1 },
  (() => { try { return JSON.parse(localStorage.getItem('tvboxw_danmu') || '{}'); } catch (e) { return {}; } })());

function saveDanmuCfg() { localStorage.setItem('tvboxw_danmu', JSON.stringify(danmuCfg)); }

// ===================== UI 基础 =====================
function setLoadText(t) { $('#loadingText').textContent = t; }
function showLoad(show, text) {
  $('#loadingBox').classList.toggle('hidden', !show);
  if (text) setLoadText(text);
}
function fatal(msg) {
  showLoad(false);
  $('#startOverlay').classList.add('hidden');
  $('#endedOverlay').classList.add('hidden');
  $('#fatalText').textContent = msg;
  $('#fatalBox').classList.remove('hidden');
}
$('#btnFatalClose').addEventListener('click', () => window.close());
// 致命错误的两个出口：一键重试（清线路尝试记录，保留进度从头轮询线路）
// 与复制诊断（站点/线路/集数 + 错误原文，可直接发给维护者排查）
$('#btnFatalRetry').addEventListener('click', () => {
  $('#fatalBox').classList.add('hidden');
  S.linesTried.clear();
  S.autoRetryUsed = false;
  S.audioSwitchTried.clear();
  S.audioAutoOff = false;
  selectEp(S.lineIndex, S.epIndex, video.currentTime || S.startSeek || 0, false);
});
$('#btnFatalCopy').addEventListener('click', async () => {
  const ep = currentEp(), line = currentLine();
  const info = `TVBox Win 播放失败诊断
错误：${$('#fatalText').textContent}
站点：${S.siteName || S.siteKey || ''}  线路：${(line && line.name) || ''}  集：${(ep && ep.name) || ''}
时间：${new Date().toLocaleString()}
（详细直链与引擎响应见日志目录 play-debug.log）`;
  try { await navigator.clipboard.writeText(info); toast('诊断信息已复制', 'ok'); }
  catch (e) { toast('复制失败，请手动选择文本', 'err'); }
});
$('#btnClose').addEventListener('click', () => window.close());

// ===================== 播放诊断日志 =====================
// 播放失败/起播成功 → 主进程 logs/play-debug.log（含站点/线路/集数/解析
// 接口/直链/引擎响应摘录）。此前「未返回可播放地址」这类失败只弹在界面
// 上，日志无从排查是哪个直链坏了。IPC fire-and-forget，静默失败
function logDiag(entry) {
  try {
    if (window.tvboxNative && window.tvboxNative.logDiagnostic) {
      window.tvboxNative.logDiagnostic(entry).catch(() => {});
    }
  } catch (e) {}
}
function playDiagContext() {
  const line = currentLine(), ep = currentEp();
  return {
    site: S.siteKey || '', siteName: S.siteName || '',
    vod: (S.vod && S.vod.vod_name) || '',
    line: (line && line.name) || '', lineIndex: S.lineIndex,
    ep: (ep && ep.name) || '', epId: (ep && ep.id) || '', epIndex: S.epIndex,
    playUrl: payload.playUrl || '', proxy: S.curProxyBase || '', direct: currentRawUrl() || ''
  };
}

let osdTimer = 0;
function showOsd(text) {
  const osd = $('#osd');
  osd.textContent = text;
  osd.classList.remove('hidden');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd.classList.add('hidden'), 1400);
}

// 舞台正中提示（续播等强场景）：toast 锚在窗口底部（压在控制条上，
// 被感知为「不居中」），这类提示改在舞台双轴居中展示
let centerNoteTimer = 0;
function showCenterNote(text, ms = 2800) {
  let box = $('#centerNote');
  if (!box) {
    box = el('div', { id: 'centerNote' });
    $('#stage').appendChild(box);
  }
  box.textContent = text;
  box.classList.add('show');
  clearTimeout(centerNoteTimer);
  centerNoteTimer = setTimeout(() => box.classList.remove('show'), ms);
}

function updateTitle() {
  const ep = S.lines[S.lineIndex] && S.lines[S.lineIndex].eps[S.epIndex];
  const name = (S.vod && S.vod.vod_name) || '播放器';
  $('#tbTitle').textContent = ep ? `${name} · ${ep.name}` : name;
  document.title = ep ? `${name} · ${ep.name}` : name;
}

// ===================== 服务探活 =====================
async function serviceReachable() {
  try {
    await fetch('/api/config', { method: 'HEAD', signal: AbortSignal.timeout(3000) });
    return true;   // 任何 HTTP 响应都算活着
  } catch (e) { return false; }
}

// ===================== 选集与播放（容灾阶梯） =====================
function currentLine() { return S.lines[S.lineIndex]; }
function currentEp() { const l = currentLine(); return l && l.eps[S.epIndex]; }

function selectEp(li, ei, startSeek, isUserAction = true) {
  if (!S.lines[li] || !S.lines[li].eps[ei]) { toast('线路/集数不存在', 'err'); return; }
  if (isUserAction) {
    S.linesTried.clear(); S.autoRetryUsed = false;
    if (S.audioBadLines.has(S.lines[li].name)) {
      S.audioAutoOff = true;
    } else {
      S.audioBadLines.clear(); S.audioAutoOff = false;
    }
    S.audioSwitchTried.clear(); S.audioSwitchCtx = null;
    S.audioSwitchCooldown.clear(); S.audioSwitchFailCount = 0;
  }
  S.lineIndex = li; S.epIndex = ei;
  doSelect(startSeek || 0);
}

async function doSelect(startSeek) {
  const gen = ++S.gen;
  S.canplayed = false;
  ExtAudio.stop();   // 换流/换集/换线：旧流的外置音频立即停
  pbStopAll();   // 换流/换集/换线：旧流的暂停预取立即停（已囤缓存保留，回看仍可命中）
  S.linesTried.add(S.lineIndex);
  clearTimeout(S.watchdog);
  clearTimeout(S.slowHintTimer);
  clearTimeout(seekHintTimer);
  seekHintShown = false;
  S.resumeNote = null;   // 换集/换线/重播：上一集的续播提示作废
  showLoad(true, '正在解析播放直链…');
  $('#endedOverlay').classList.add('hidden');
  $('#startOverlay').classList.add('hidden');
  $('#fatalBox').classList.add('hidden');
  destroyHls();
  updateTitle();
  renderSidePanel();

  // 看门狗：默认 90s。网盘原画多线程推流（GB 级 4K 文件）冷启动实测
  // 40~70s（含一次网关超时重试）——但目标 URL 在解析响应回来后才知道
  // （旧实现读上一集残留的 curProxyBase 判类，首播恒判普通流），故解析
  // 成功后再按新 curProxyBase 延长到 150s（见下方 extendWatchdogForPan）
  S.watchdog = setTimeout(() => {
    if (gen === S.gen && !S.canplayed) {
      fail('timeout', '加载超时');
    }
  }, 90000);

  const line = currentLine(), ep = currentEp();
  if (!line || !ep) return;

  let data;
  // 同集重播/自动重试复用近期解析结果：转存+取直链在夸克限流期实测
  // 30~50s（占「等 1 分钟」的大头，session.create→首个流请求 47s），
  // 而直链令牌有效期约 2~3h——30min 内复用直接挂流，10s 内起播。
  // 失效（令牌过期/会话被回收）由 fail() 清缓存走全量重解析兜底
  const playKey = `${payload.playUrl}|${line.name}|${ep.id}`;
  if (!S.playCache) S.playCache = new Map();
  const cachedPlay = S.playCache.get(playKey);
  if (cachedPlay && Date.now() - cachedPlay.at < 30 * 60e3) {
    data = cachedPlay.data;
    S.lastPlayCacheKey = playKey;
    showLoad(true, '复用近期解析结果，直接起播…');
  } else {
    try {
      data = await safeFetchJson(payload.playUrl, { flag: line.name, id: ep.id }, 60000, undefined);
    } catch (e) {
      if (gen !== S.gen) return;
      S.lastPlayResp = null;   // 请求都没成功：无响应体可记
      return fail('parse', `解析请求失败：${e.name === 'AbortError' ? '超时' : e.message || e}`);
    }
    if (gen !== S.gen) return;
  }

  if (!data || !data.url || typeof data.url !== 'string' || !/^https?:/i.test(data.url)) {
    const msg = (data && (data.message || data.error || data.msg)) || '未返回可播放地址';
    S.lastPlayResp = data || null;   // 引擎响应摘录随 fail() 落诊断日志
  return fail('parse', String(msg));
  }
  // 解析成功：写入复用缓存（上限 8 条，FIFO）
  S.playCache.set(playKey, { at: Date.now(), data });
  S.lastPlayCacheKey = playKey;
  while (S.playCache.size > 8) {
    const oldest = S.playCache.keys().next().value;
    S.playCache.delete(oldest);
    if (S.lastPlayCacheKey === oldest) S.lastPlayCacheKey = null;
  }

  S.curHeader = data.header || {};
  const extra = '';
  S.curProxyBase = buildProxyUrl(data.url, S.curHeader, extra);
  // 网盘原画推流：重置看门狗为 150s 并挂冷启动提示（doSelect 入口先按
  // 普通流 90s 起跳——此刻才能判定目标是否为本机蜘蛛推流）
  const isPanProxy = /\/api\/stream\?url=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fspider%2F[^/]+%2Fproxy\//.test(S.curProxyBase) ||
    /\/spider\/[^/]+\/proxy\//.test(S.curProxyBase);
  if (isPanProxy && gen === S.gen && !S.canplayed) {
    clearTimeout(S.watchdog);
    S.watchdog = setTimeout(() => {
      if (gen === S.gen && !S.canplayed) fail('timeout', '加载超时');
    }, 150000);
    S.slowHintTimer = setTimeout(() => {
      if (gen === S.gen && !S.canplayed) showLoad(true, '大文件冷启动中（4K 原画通常 30~60 秒），请稍候…');
    }, 20000);
  }
  mountStream(gen, startSeek, isHlsUrl(data.url, data.format), data.subs);
}

function mountStream(gen, startSeek, useHls, extSubs) {
  const proxyUrl = S.curProxyBase;
  S.hlsMode = !!useHls;   // 暂停预缓冲按此分流：HLS 调 hls.js 缓冲上限 / 直连走网关代拉
  showLoad(true, '正在加载视频流…');
  // 外挂字幕并行预取：此前在 canplay（视频已起播）后才开拉，字幕全程落后
  // 视频一个完整启动周期（网盘原画冷启动 30~60s）——字幕迟到被感知为「加载
  // 慢」。解析响应此刻已含字幕地址，立即开拉，起播时通常已就绪
  S.extSubApplied = false;
  if (extSubs && extSubs.length) loadExternalSubTracks(extSubs, gen);
  else prefetchShareSubtitle(gen);   // 站点没给字幕且是网盘分享集 → 直读分享内字幕

  const onCanPlay = () => {
    if (gen !== S.gen || S.canplayed) return;
    S.canplayed = true;
    S.audioSwitchCtx = null;   // 自动换线已成功起播：失败回退现场作废
    S.audioSwitchFailCount = 0;   // 起播成功：连续失败计数归零
    logDiag({ event: 'play_ok', ...playDiagContext() });   // 记录本集最终直链，供日后对照
    // 无声检测兜底：嗅探超时/失败时也能启用本地解码。播放 5 秒后浏览器
    // 音频解码计数为 0 = 浏览器没解出任何音频 → 启动 ExtAudio（幂等；
    // 有可解音轨时计数增长，绝不误触发 → 不会双声）
    setTimeout(() => {
      if (gen !== S.gen || !S.canplayed) return;
      const cnt = video.webkitAudioDecodedByteCount;
      if (typeof cnt === 'number' && cnt === 0 && !ExtAudio.on) {
        ExtAudio.start();
      }
    }, 5000);
    S.autoRetryUsed = false;   // 播放成功：下一集/换线重置，恢复一次自动重试额度
    clearTimeout(S.watchdog);
    clearTimeout(S.slowHintTimer);
    showLoad(false);
    if (startSeek > 0 && isFinite(video.duration)) {
      try { video.currentTime = Math.min(startSeek, Math.max(0, video.duration - 5)); } catch (e) {}
    } else if (startSeek > 0) {
      video.addEventListener('loadedmetadata', () => {
        try { video.currentTime = Math.min(startSeek, Math.max(0, (video.duration || 1e9) - 5)); } catch (e) {}
      }, { once: true });
    }
    // 续播提示在真正起播时才展示（提前弹会被加载罩层盖住、且 toast 贴底不显眼）
    if (S.resumeNote) { showCenterNote(S.resumeNote); S.resumeNote = null; }
    applyRate();
    video.play().then(() => {
      $('#startOverlay').classList.add('hidden');
    }).catch(() => {
      $('#startOverlay').classList.remove('hidden');
    });
    // canplay 后才落历史（避免失败播放留下 0 进度记录）
    const line2 = currentLine(), ep2 = currentEp();
    if (line2 && ep2) {
      store.savePlayHistory({
        vodId: S.vodId, vodName: S.vod.vod_name || '', vodPic: S.vod.vod_pic || '',
        siteKey: S.siteKey, siteName: S.siteName,
        lineIndex: S.lineIndex, lineName: line2.name, epIndex: S.epIndex,
        epName: ep2.name, epId: ep2.id,
        currentTime: Math.floor(startSeek || 0), duration: 0
      });
      store.broadcast('history-updated', {});
    }
    // 预取字幕已挂上时不再叠记忆字幕（外挂按集匹配，比按影片粒度的记忆更准）
    if (!S.extSubApplied) restoreRememberedSub();
    saveProgress();
    fetchMediaTracks();
    loadDanmuForCurrent();
    // 播放中出错监听必须同步注册（canplay 后初始 once 监听已消耗，缺失会导致中途出错静默黑屏）
    video.addEventListener('error', () => {
      if (gen === S.gen && S.canplayed) {
        S.canplayed = false;
        fail('decode', '播放中出错');
      }
    }, { once: true });
  };

  if (useHls && window.Hls && Hls.isSupported()) {
    destroyHls();
    hls = new Hls({ enableWorker: true });
    hls.loadSource(proxyUrl);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      // 等首个 canplay
    });
    video.addEventListener('canplay', onCanPlay, { once: true });
    hls.on(Hls.Events.ERROR, (evt, d) => {
      if (gen !== S.gen) return;
      if (d && d.fatal) {
        fail('network', `HLS 错误：${d.details || d.type}`);
      }
    });
  } else if (useHls && video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = proxyUrl;
    video.addEventListener('canplay', onCanPlay, { once: true });
  } else {
    video.src = proxyUrl;
    video.addEventListener('canplay', onCanPlay, { once: true });
    video.addEventListener('error', () => {
      if (gen !== S.gen) return;
      const code = video.error && video.error.code;
      if (code === 3 || code === 4) fail('decode', '浏览器无法解码该资源（可能为 4K HEVC/H.265 等编码）');
      else fail('network', '视频流加载失败');
    }, { once: true });
  }
}

let hls = null;
function destroyHls() {
  if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
  hlsSavedCfg = null;
}

// ===================== 暂停后台预缓冲 =====================
// 默认链路暂停后不再加载缓存：hls.js 缓冲到播放位置 +30s（默认
// maxBufferLength）即停；直连文件由 Chromium 原生拉流，暂停后引擎主动停止
// 下载。此处补齐「暂停时后台预缓冲」（settings.pausePrebuffer 可关）：
//   - HLS：暂停时动态调大 hls.js 缓冲上限（hls.config 为组件共享引用，运行
//     时改写即时生效），让它继续向前拉 N 分钟；恢复播放还原（已缓冲数据保留）
//   - 直连文件：让网关代拉（/api/stream/prefetch/*，按段落入本地字节缓存），
//     续播/前跳进入已预取区间本地 206 秒出；进度条以浅青色段显示预取前沿
let hlsSavedCfg = null;
const pb = { timer: 0, epoch: 0, refined: false };

function pbEnabled() { return store.getSettings().pausePrebuffer !== false; }
function pbSeconds() {
  const m = Number(store.getSettings().pausePrebufferMinutes) || 3;
  return Math.max(1, Math.min(m, 20)) * 60;
}

// 当前播放位置所在缓冲区间的末端（暂停后即已缓存前沿；暂停中拖动后取新位置区间）
function pbBufferedEndSec() {
  try {
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5 && video.currentTime <= video.buffered.end(i)) {
        return video.buffered.end(i);
      }
    }
    if (video.buffered.length) return video.buffered.end(video.buffered.length - 1);
  } catch (e) {}
  return video.currentTime;
}

function pbHlsBoost() {
  if (!hls) return;
  if (!hlsSavedCfg) hlsSavedCfg = {
    maxBufferLength: hls.config.maxBufferLength,
    maxMaxBufferLength: hls.config.maxMaxBufferLength,
    maxBufferSize: hls.config.maxBufferSize
  };
  const sec = pbSeconds();
  hls.config.maxBufferLength = sec;
  hls.config.maxMaxBufferLength = sec + 60;
  hls.config.maxBufferSize = 320 * 1000 * 1000;
}

function pbHlsRestore() {
  if (hls && hlsSavedCfg) Object.assign(hls.config, hlsSavedCfg);
  hlsSavedCfg = null;
}

function pbHideBar() {
  const el = $('#pgPrefetch');
  if (el) { el.classList.add('hidden'); el.style.left = '0'; el.style.width = '0'; }
}

function pbStopAll() {
  pb.epoch++;
  if (pb.timer) { clearInterval(pb.timer); pb.timer = 0; }
  pbHlsRestore();
  fetch('/api/stream/prefetch/stop', { method: 'POST' }).catch(() => {});
  pbHideBar();
}

async function pbDirectStart() {
  if (!S.curProxyBase) return;
  let url = '', headers = '{}';
  try {
    const u = new URL(S.curProxyBase, location.origin);
    url = u.searchParams.get('url') || '';
    headers = u.searchParams.get('headers') || '{}';
  } catch (e) { return; }
  if (!/^https?:/i.test(url)) return;
  const d = video.duration;
  if (!isFinite(d) || d <= 0) return;
  const gen = S.gen, myEpoch = pb.epoch;
  pb.refined = false;
  try {
    const r = await fetch('/api/stream/prefetch/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url, headers,
        fromRatio: pbBufferedEndSec() / d,
        capBytes: 64 * 1024 * 1024   // 起步上限，拿到总长后按码率精调（pbDirectTick）
      })
    });
    if (gen !== S.gen || myEpoch !== pb.epoch) {
      // 期间已换流/恢复播放：立刻撤掉刚挂上的任务
      fetch('/api/stream/prefetch/stop', { method: 'POST' }).catch(() => {});
      return;
    }
    if (!r.ok) return;
    if (!pb.timer) pb.timer = setInterval(pbTick, 1000);
  } catch (e) { /* 网关不可达：静默 */ }
}

async function pbDirectTick() {
  const gen = S.gen;
  try {
    const r = await fetch('/api/stream/prefetch/status');
    if (gen !== S.gen) return;
    const st = await r.json();
    if (gen !== S.gen) return;
    // 码率精调：总长已知后按 设置时长 × 码率 重设预取上限（一次性）
    const d = video.duration;
    if (!pb.refined && st.total > 0 && isFinite(d) && d > 0) {
      pb.refined = true;
      const cap = Math.round(pbSeconds() * (st.total / d));
      fetch('/api/stream/prefetch/cap', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capBytes: Math.max(16 * 1024 * 1024, Math.min(cap, 480 * 1024 * 1024)) })
      }).catch(() => {});
    }
    updatePbBar(st);
  } catch (e) { /* 忽略单次轮询失败 */ }
}

function updatePbBar(st) {
  const el = $('#pgPrefetch');
  if (!el) return;
  const d = video.duration;
  if (!pb.timer || !st || !st.total || !isFinite(d) || d <= 0 || !(st.end > 0)) return pbHideBar();
  const endSec = (st.end / st.total) * d;
  const bufSec = pbBufferedEndSec();
  if (endSec <= bufSec + 0.5) return pbHideBar();
  el.classList.remove('hidden');
  el.style.left = `${(bufSec / d) * 100}%`;
  el.style.width = `${((endSec - bufSec) / d) * 100}%`;
}

// 暂停期间 1s 心跳：刷新缓冲条（HLS 暂停预缓冲时 hls.js 继续向前拉，而
// timeupdate/progress 暂停中不触发，需要主动刷）；直连则轮询网关预取进度
function pbTick() {
  if (!S.canplayed || video.ended || !pbEnabled()) return pbStopAll();
  updateProgressUI();
  if (S.hlsMode) return;   // HLS：缓冲上限已交给 hls.js 自身，无需网关参与
  pbDirectTick();
}

function onPausePrebuffer() {
  if (!S.canplayed || video.ended || video.seeking) return;
  if (!pbEnabled()) return;
  if (S.hlsMode && hls) pbHlsBoost();
  else if (!S.hlsMode) pbDirectStart();
  if (!pb.timer) pb.timer = setInterval(pbTick, 1000);
}

function fail(kind, msg) {
  if (S.gen <= 0) return;
  logDiag({ event: 'play_fail', kind, msg: String(msg || ''), ...playDiagContext(), resp: S.lastPlayResp });
  // 本次流播放失败：其解析结果视为可疑（令牌过期/会话被回收/wedge），
  // 清出复用缓存让下次重试走全量重解析拿新会话
  if (S.lastPlayCacheKey && S.playCache && S.playCache.has(S.lastPlayCacheKey)) {
    S.playCache.delete(S.lastPlayCacheKey);
  }
  S.lastPlayCacheKey = null;
  // 自动换线切过去的转码线失败：回退原线路（静音可播优先于彻底失败）。
  // 起播失败多为冷启动超时等瞬时原因——首次冷却 2 分钟后自动重试，
  // 连续 2 次才停用自动换线（避免在多条转码线间来回死循环）
  if (S.audioSwitchCtx && S.audioSwitchCtx.lineIndex !== S.lineIndex) {
    const ctx = S.audioSwitchCtx;
    const failedName = currentLine().name;
    S.audioSwitchCtx = null;
    S.audioSwitchFailCount++;
    if (S.audioSwitchFailCount >= 2) {
      S.audioBadLines.add(failedName);
      S.audioAutoOff = true;
      S.audioSwitchTried.add(failedName);
      toast(`转码线路（${failedName}）连续起播失败，本集保持原线路静音播放`, '', 3600);
    } else {
      S.audioSwitchCooldown.set(failedName, Date.now() + 120000);
      toast(`转码线路（${failedName}）起播失败，稍后自动重试；先回退原线路`, '', 3600);
    }
    S.lineIndex = ctx.lineIndex;
    S.epIndex = ctx.epIndex;
    doSelect(ctx.pos);
    return;
  }
  clearTimeout(S.watchdog);
  clearTimeout(S.slowHintTimer);
  const line = currentLine();
  const ep = currentEp();
  const pos = video.currentTime || 0;

  // stoken / 过期 / 转存 → 刷新详情重试同集（60s 限流）
  if (/stoken|过期|转存/i.test(msg || '') && Date.now() - S.lastDetailRefresh > 60000) {
    S.lastDetailRefresh = Date.now();
    toast('播放链接疑似过期，正在刷新选集…', '', 2600);
    refreshLinesFromDetail(true).then((ok) => {
      if (ok) doSelect(pos > 3 ? pos : S.startSeek);
      else failAfterRetry(kind, msg, pos);
    });
    return;
  }

  // 解码错误跳过同线路重试；同线路只自动重试一次（每次用户选择/换集重置）。
  // 原实现以 gen 比对做守卫，而每次 doSelect 都会 ++gen，守卫永远成立——
  // 单线路死链（如失效的分享/网盘链接）会以网络全速无限重试（实测 2 分钟 3.8 万次请求）
  if (kind !== 'decode' && !S.autoRetryUsed) {
    S.autoRetryUsed = true;
    toast(`${msg}，正在自动重试…`, '', 2200);
    doSelect(pos > 3 ? pos : S.startSeek);
    return;
  }

  // 切换下一条未尝试线路
  const nextLi = findNextUntriedLine();
  if (nextLi >= 0) {
    S.epIndex = Math.min(S.epIndex, S.lines[nextLi].eps.length - 1);
    toast(`切换到线路：${S.lines[nextLi].name}`, '', 2200);
    S.lineIndex = nextLi;
    doSelect(pos > 3 ? pos : S.startSeek);
    return;
  }

  // 终态
  (async () => {
    const alive = await serviceReachable();
    fatal(alive
      ? `播放失败：${msg}。已尝试全部可用线路。可在右侧面板手动更换线路或站点。`
      : '本地服务未响应，请确认 TVBox Win 应用正在运行。');
  })();
}
function failAfterRetry(kind, msg, pos = 0) {
  const nextLi = findNextUntriedLine();
  if (nextLi >= 0) {
    S.epIndex = Math.min(S.epIndex, S.lines[nextLi].eps.length - 1);
    S.lineIndex = nextLi;
    doSelect(pos > 3 ? pos : 0);   // 换线保留播放位置（原实现回 0 重看）
    return;
  }
  fatal(`播放失败：${msg}`);
}
function findNextUntriedLine() {
  for (let i = 0; i < S.lines.length; i++) {
    if (!S.linesTried.has(i)) return i;
  }
  return -1;
}

/** 重拉详情补线路。reorder=true 时与 bootstrap 同口径重排（登录网盘线路
 * 优先），供链接过期自动换线路径用——否则重拉后的原始顺序会让 S.lineIndex
 * 指向另一条线，静默播错线。首集拉详情路径（S.lineIndex 语义=原始顺序）
 * 必须保持不重排。 */
async function refreshLinesFromDetail(reorder = false) {
  try {
    const data = await safeFetchJson(payload.detailUrl, { id: S.vodId }, 45000);
    const vod = (data.list || [])[0];
    if (!vod) return false;
    let lines = parseLines(vod);
    if (lines.length) {
      if (reorder) lines = await preferLinesByLogin(lines);
      S.lines = lines; renderSidePanel(); return true;
    }
    return false;
  } catch (e) { return false; }
}

// ===================== 媒体轨（音轨 / 内嵌字幕） =====================
// Chromium 不带 AC-3/E-AC-3(Dolby)/DTS/TrueHD 专有音频解码器：这类音轨被静默丢弃，
// 画面正常播放但完全无声，且不触发 error 事件——必须主动嗅探编码给用户提示
function isUndecodableAudio(codec) {
  const s = String(codec || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^(AC3|EAC3|DTS|TRUEHD|MLP)/.test(s);
}
// 网盘线路命名约定：「极速/转码」线为网盘实时转码（H.264+AAC，浏览器可解）；
// 「原画/原盘」线为原盘直链（4K WEB-DL 常配 EAC3/DTS 音轨，浏览器解不了）
function lineProvider(name) { return String(name || '').replace(/\(.*$/, '').replace(/(原画|原盘|原代|极速|转码).*$/, '').trim(); }
function isTranscodeLine(name) {
  const n = String(name || '');
  // 「极速原画」是多线程原画直链（音轨仍不可解），要排除
  return /极速|转码/.test(n) && !/原画|原盘|原代/.test(n);
}
function pickTranscodeLineIdx() {
  const now = Date.now();
  const prov = lineProvider(S.lines[S.lineIndex] && S.lines[S.lineIndex].name);
  let fallback = -1;
  for (let i = 0; i < S.lines.length; i++) {
    const nm = S.lines[i].name;
    const cd = S.audioSwitchCooldown.get(nm);
    if (cd && cd > now) continue;   // 瞬时失败冷却中：跳过但可重试
    if (cd && cd <= now) S.audioSwitchCooldown.delete(nm);
    if (i === S.lineIndex || S.audioBadLines.has(nm) || S.audioSwitchTried.has(nm) || !S.lines[i].eps.length) continue;
    if (!isTranscodeLine(nm)) continue;
    if (prov && nm.startsWith(prov)) return i;   // 同网盘优先：夸克原画 → 夸克极速
    if (fallback < 0) fallback = i;
  }
  return fallback;
}
async function autoSwitchToDecodableLine(badCodecs) {
  if (S.audioAutoOff) return false;
  const gen = S.gen;
  const curEpName = currentEp() && currentEp().name;
  const pos = video.currentTime || 0;
  for (;;) {
    const target = pickTranscodeLineIdx();
    if (target < 0) return false;
    const tgt = S.lines[target];
    let ei = curEpName ? tgt.eps.findIndex((e2) => e2.name === curEpName) : -1;
    if (ei < 0) ei = Math.min(S.epIndex, tgt.eps.length - 1);
    // 先验证再切换：转码线解析失败（夸克转码对部分源不生效）时直接换下一个，
    // 否则会把本可静音播放的资源带进容灾阶梯，最终「全部线路失败」。
    // 失败分两类：解析超时/异常=瞬时（120s 冷却后可重试——慢隧道下解析
    // 偶发超时，永久拉黑会让整集卡在无声）；确认音轨不可解=永久跳过
    let ok = false;
    let resolveErr = false;
    toast(`正在尝试转码线路：${tgt.name}…`, '', 2400);
    try {
      const data = await safeFetchJson(payload.playUrl, { flag: tgt.name, id: tgt.eps[ei].id }, 60000);
      if (data && typeof data.url === 'string' && /^https?:/i.test(data.url)) {
        ok = true;
        try {
          const u2 = `/api/media_tracks?url=${encodeURIComponent(data.url)}&headers=${encodeURIComponent(JSON.stringify(data.header || {}))}`;
          const m2 = await safeFetchJson(u2, null, 45000);
          if (m2 && Array.isArray(m2.audioTracks) && m2.audioTracks.length && m2.audioTracks.every((t) => isUndecodableAudio(t.codec))) ok = false;
        } catch (e3) { /* 嗅探失败不阻断：转码线通常为 AAC */ }
      } else {
        resolveErr = true;
      }
    } catch (e2) { resolveErr = true; }
    if (gen !== S.gen) return true;   // 验证期间用户已换集/换线：静默放弃（不弹红提示）
    if (!ok) {
      if (resolveErr) {
        S.audioSwitchCooldown.set(tgt.name, Date.now() + 120000);
        // 冷却中的候选都排空时安排稍后自动重试（嗅探缓存 5 分钟，代价小）
        if (pickTranscodeLineIdx() < 0) {
          const gen0 = S.gen, ru = currentRawUrl();
          setTimeout(() => { if (S.gen === gen0 && currentRawUrl() === ru) fetchMediaTracks(true); }, 125000);
        }
      } else {
        S.audioSwitchTried.add(tgt.name);   // 确认音轨不可解：永久跳过
      }
      continue;
    }
    S.audioBadLines.add(currentLine().name);
    S.audioIdx = -1;
    // 用切换当下的进度（验证可长达数分钟，期间原线路仍在静音播放；
    // 入口时刻的进度会丢掉这段已看内容）
    const posNow = video.currentTime || 0;
    S.audioSwitchCtx = { lineIndex: S.lineIndex, epIndex: S.epIndex, pos: posNow > 3 ? posNow : 0 };
    toast(`音轨 ${badCodecs.join('、')} 无法解码（无声），已切换到转码线路：${tgt.name}`, '', 3200);
    S.lineIndex = target;
    S.epIndex = ei;
    doSelect(S.audioSwitchCtx.pos);
    return true;
  }
}
async function fetchMediaTracks(force = false) {
  try {
    const gen = S.gen;
    const rawUrl0 = currentRawUrl();
    if (!rawUrl0) return;
    // 嗅探结果缓存（按直链）：自动重试/重播同一集时 rawUrl 不变，无需重复
    // 拉 0.5~2.6MB 元数据（限流期这段同样被拖慢）。换集/换线/切音轨
    // 直链都会变 → 自然换 key，10 分钟过期
    if (!S.tracksCache) S.tracksCache = new Map();
    if (!force) {
      const hit = S.tracksCache.get(rawUrl0);
      if (hit && Date.now() - hit.at < 10 * 60e3) {
        await applyMediaTracks(hit.meta, gen, rawUrl0);
        return;
      }
    }
    const u = `/api/media_tracks?url=${encodeURIComponent(rawUrl0)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader))}`;
    const meta = await safeFetchJson(u, null, 120000);
    // 嗅探最长 120s：要拉 512KB~2.6MB 元数据经代理隧道，45s 在慢网络下
    // 实测会超时且静默——字幕菜单空、用户零提示。期间换集/换线（gen 变）
    // 或直链已变时旧结果作废，否则会拿旧线路的轨道数据覆盖/误判新线路
    if (gen !== S.gen || currentRawUrl() !== rawUrl0) return;
    S.tracksCache.set(rawUrl0, { at: Date.now(), meta });
    while (S.tracksCache.size > 6) S.tracksCache.delete(S.tracksCache.keys().next().value);
    if (S.sniffFails) delete S.sniffFails[rawUrl0];   // 成功：清失败计数
    await applyMediaTracks(meta, gen, rawUrl0);
  } catch (e) {
    // 嗅探失败不静默：提示 + 60s 后在同一直链上自动重试（换集/换线守卫，
    // force 绕过缓存）。连续失败封顶 3 次——每次重试都要拉 0.5~2.6MB，
    // 无限重试会与视频流抢带宽（实测反馈被感知为缓冲）
    S.sniffFails = S.sniffFails || {};
    const fails = (S.sniffFails[rawUrl0] || 0) + 1;
    S.sniffFails[rawUrl0] = fails;
    toast(`轨道嗅探失败（网络较慢），字幕/音轨稍后自动重试${fails >= 3 ? '（已多次失败，暂停自动重试）' : ''}`, '', 3200);
    if (fails >= 3) return;
    const gen0 = S.gen, ru = currentRawUrl();
    setTimeout(() => { if (S.gen === gen0 && currentRawUrl() === ru) fetchMediaTracks(true); }, 60000);
  }
}
async function applyMediaTracks(meta, gen, rawUrl0) {
  if (gen !== S.gen || currentRawUrl() !== rawUrl0) return;
  S.audioTracks = (meta && meta.audioTracks) || [];
    S.mediaContainer = (meta && meta.container) || '';
    S.embeddedSubs = (meta && meta.subtitleTracks) || [];
    $('#btnAudio').classList.toggle('hidden', S.audioTracks.length < 2);
    const badCodecs = [...new Set(S.audioTracks.filter((t) => isUndecodableAudio(t.codec)).map((t) => t.codec).filter(Boolean))];
    if (badCodecs.length) {
      if (S.audioTracks.every((t) => isUndecodableAudio(t.codec))) {
        if (await autoSwitchToDecodableLine(badCodecs)) return;   // 已换线重挂载/验证中用户操作，丢弃本次嗅探结果
        const cooling = [...S.audioSwitchCooldown.values()].some((t) => t > Date.now());
        if (S.audioAutoOff || S.audioSwitchTried.size) {
          toast(`音轨 ${badCodecs.join('、')} 无法解码（无声）；转码线路尝试未成功，已保持当前线路播放`, 'err', 6500);
        } else if (cooling) {
          toast(`音轨 ${badCodecs.join('、')} 无法解码（无声）；转码线路暂不可达，稍后自动重试`, '', 5000);
        } else {
          toast(`音轨为 ${badCodecs.join('、')}，浏览器无法解码：画面正常但没有声音。本资源没有可自动切换的转码线路，可手动换极速/转码线路（如 夸克极速）`, 'err', 6500);
        }
        // 兜底：本地 ffmpeg 解码（EAC3/DTS → PCM + Web Audio）——无论上面
        // 哪种提示，只要还停在这条不可解码线路上，就启用本地解码出声
        if (!isHlsUrl(currentRawUrl() || '')) ExtAudio.start();
      } else {
        // 混合音轨（部分可解 + EAC3/DTS）：Chromium 默认播第一个音轨，
        // 第一个不可解则必然无声——自动切到首个可解码音轨（用户尚未手动
        // 选轨、且非 HLS 时），不再让用户自己按 A 排查。
        // 其余情况（首轨本就可解/用户已手动选轨）声音无碍：不再弹提示
        // 打扰（实测反馈被当作异常）；真无声时 5s 无声检测会自动启用
        // 本地 ffmpeg 解码兜底，无需用户介入
        const goodIdx = S.audioTracks.findIndex((t) => !isUndecodableAudio(t.codec));
        const firstBad = S.audioTracks[0] && isUndecodableAudio(S.audioTracks[0].codec);
        if (firstBad && goodIdx > 0 && S.audioIdx < 0 && !isHlsUrl(currentRawUrl() || '')) {
          toast(`默认音轨为 ${S.audioTracks[0].codec}（浏览器无法解码、无声），已自动切换到音轨：${S.audioTracks[goodIdx].name || '#' + goodIdx}`, 'ok', 4000);
          S.audioSwitchCtx = null;   // 音轨内切换不涉换线，无回退现场
          switchAudioTrack(goodIdx);
        }
      }
    }
    if (S.embeddedSubs.length) {
      $('#btnSub').classList.add('active');
      showOsd(`检测到 ${S.embeddedSubs.length} 条内嵌字幕轨`);
      renderSubMenu();
    }
}
function currentRawUrl() {
  // 从代理 URL 还原原始直链
  try {
    const u = new URL(S.curProxyBase, location.origin);
    return u.searchParams.get('url') || '';
  } catch (e) { return ''; }
}

function switchAudioTrack(idx) {
  if (idx < 0 || idx >= S.audioTracks.length) return;
  S.audioIdx = idx;
  const pos = video.currentTime;
  const wasPaused = video.paused;
  const sep = S.curProxyBase.includes('?') ? '&' : '?';
  const clean = S.curProxyBase.replace(/([?&])audio_track=\d+/g, '$1').replace(/[?&]$/, '');
  const sep2 = clean.includes('?') ? '&' : '?';
  destroyHls();
  showLoad(true, `切换音轨：${S.audioTracks[idx].name || '#' + idx}…`);
  video.src = `${clean}${sep2}audio_track=${idx}`;
  video.addEventListener('loadedmetadata', () => {
    try { video.currentTime = pos; } catch (e) {}
    if (!wasPaused) video.play().catch(() => {});
    showLoad(false);
  }, { once: true });
  showOsd(`音轨：${S.audioTracks[idx].name || '#' + idx}`);
  renderAudioMenu();
}

function cycleAudioTrack() {
  if (S.audioTracks.length < 2) return;
  switchAudioTrack((S.audioIdx + 1) % S.audioTracks.length);
}

// ===================== 外置音频引擎（EAC3/DTS/AC3 本地解码） =====================
// 浏览器解不了的音轨：网关用 ffmpeg 把音轨转 PCM 裸流，这里用 Web Audio
// 与 <video> 同步播放（视频轨仍走原画元素；元素本身无声，不会双音）。
// 同步策略：锚点对齐 + 周期漂移校验，漂移>0.3s 或 seek/pause 后重开流
const ExtAudio = {
  on: false, gen: 0, ctrl: null, ctx: null, gain: null, hold: false, coolUntil: 0,
  nextStart: 0, anchorCtxT: 0, anchorVidT: 0, srcs: [], syncTimer: 0,
  async start() {
    if (ExtAudio.on) return;
    const raw = currentRawUrl();
    if (!raw || isHlsUrl(raw)) return;
    if (video.readyState < 3) {
      // 视频缓冲饥饿时不抢会话（PCM 与视频是两条夸克会话，实测并发时视频被
      // 饿死 22s+）——等视频 playing 后再启动本地解码
      const go = () => { video.removeEventListener('playing', go); video.removeEventListener('canplay', go); ExtAudio.start(); };
      video.addEventListener('playing', go);
      video.addEventListener('canplay', go);
      return;
    }
    ExtAudio.on = true;
    ExtAudio.gen++;
    try { ExtAudio.ctx = ExtAudio.ctx || new AudioContext(); } catch (e) { ExtAudio.on = false; return; }
    // Chromium autoplay 政策：无用户手势创建的 AudioContext 会被挂起，
    // 且 resume() 的 promise 此时可能永不 settle（实测引擎卡死在起跑线、
    // 后续全不执行）——手势监听先行 + 超时竞速，绝不阻塞
    const kick = () => { if (ExtAudio.ctx && ExtAudio.ctx.state === 'suspended') ExtAudio.ctx.resume().catch(() => {}); };
    // 每次重启先摘旧监听：start/stop 循环会累积重复监听器
    if (ExtAudio.gestureKick) {
      video.removeEventListener('click', ExtAudio.gestureKick);
      video.removeEventListener('keydown', ExtAudio.gestureKick);
    }
    video.addEventListener('click', kick);
    video.addEventListener('keydown', kick);
    ExtAudio.gestureKick = kick;
    if (ExtAudio.ctx.state === 'suspended') {
      await Promise.race([ExtAudio.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
      toast('已启用本地音频解码：点击一次画面即可听到声音', '', 6000);
    } else {
      toast('已启用本地音频解码（EAC3 → PCM）', '', 3200);
    }
    if (!ExtAudio.gain) { ExtAudio.gain = ExtAudio.ctx.createGain(); ExtAudio.gain.connect(ExtAudio.ctx.destination); }
    ExtAudio.gain.gain.value = video.volume;
    ExtAudio.stream(Math.max(0, (video.currentTime || 0) - 0.3), ExtAudio.gen);
    ExtAudio.syncTimer = setInterval(() => ExtAudio.checkSync(), 2500);
    ExtAudio.feeds = 0;
  },
  async stream(ss, gen) {
    if (!ExtAudio.on || gen !== ExtAudio.gen) return;
    if (ExtAudio.hold || Date.now() < ExtAudio.coolUntil) {
      // 覆盖前必须摘掉旧定时器：并发 stream() 会各自排重试链，到期后
      // 双链并发拉 /api/audio_pcm → 双声/调度互踩
      if (ExtAudio.holdRetry) clearTimeout(ExtAudio.holdRetry);
      ExtAudio.holdRetry = setTimeout(() => { ExtAudio.holdRetry = null; ExtAudio.stream(ss, gen); }, 3000);
      return;
    }
    const raw = currentRawUrl();
    const myCtrl = ExtAudio.ctrl = new AbortController();
    const signal = myCtrl.signal;
    try {
      const u = `/api/audio_pcm?url=${encodeURIComponent(raw)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader))}&ss=${ss.toFixed(3)}`;
      const r = await fetch(u, { signal });
      if (!r.ok || String(r.headers.get('content-type') || '').includes('json')) {
        const j = await r.json().catch(() => ({}));
        toast(`本地音频解码不可用：${j.error || 'HTTP ' + r.status}`, '', 4000);
        ExtAudio.stop(); return;
      }
      const reader = r.body.getReader();
      const ctx = ExtAudio.ctx;
      ExtAudio.nextStart = 0;
      let carry = new Uint8Array(0);
      let streamBytes = 0;            // 本流已消费的 PCM 字节（推算 pts 用）
      const BYTES_PER_SEC = 48000 * 4; // s16le 48k 立体声
      const MIN_BYTES = 48000 * 4;   // 攒 1s 再调度，减少碎片 AudioBuffer
      while (ExtAudio.on && gen === ExtAudio.gen) {
        const { done, value } = await reader.read();
        if (done) break;
        if (carry.length + value.length < MIN_BYTES) {
          const m = new Uint8Array(carry.length + value.length);
          m.set(carry); m.set(value, carry.length); carry = m; continue;
        }
        const all = new Uint8Array(carry.length + value.length);
        all.set(carry); all.set(value, carry.length);
        const usable = all.length - (all.length % 4);
        carry = all.slice(usable);
        // 本批 PCM 的媒体位置（秒）= ss + 已流过字节 / 字节率。
        // 慢冷启动下数据到达时视频早已走过 ss——过期批次直接丢弃，
        // 直到追上视频当前位置才开始调度（修复：漂移超限→重开流→更慢
        // 的死循环，实测原画冷启动 10-30s 必触发）
        if (video.readyState < 3) {
          // 视频缓冲不足：主动断 PCM 让路，playing 后重开（当前视频位置续播）
          try { myCtrl.abort(); } catch (e) {}
          ExtAudio.killSrcs();
          const go2 = () => { video.removeEventListener('playing', go2); ExtAudio.resync(); };
          video.addEventListener('playing', go2);
          return;
        }
        const pts = ss + streamBytes / BYTES_PER_SEC;
        const vnow = video.currentTime || 0;
        const stale = pts + usable / BYTES_PER_SEC < vnow - 0.15;
        streamBytes += usable;
        if (stale) continue;
        ExtAudio.feed(all, usable, pts);
      }
      // 流自然结束（到片尾）——正常结束，不报错
    } catch (e) {
      if (signal.aborted || !ExtAudio.on || gen !== ExtAudio.gen) return;
      // 网络闪断：3s 后从当前位置重开（一次），仍失败则停
      toast('音频流中断，重试…', '', 2500);
      setTimeout(() => {
        if (ExtAudio.on && gen === ExtAudio.gen) {
          ExtAudio.killSrcs();
          ExtAudio.stream(Math.max(0, (video.currentTime || 0) - 0.3), gen);
        }
      }, 3000);
    }
  },
  feed(all, usable, pts) {
    const ctx = ExtAudio.ctx;
    const n = Math.floor(usable / 4);
    const buf = ctx.createBuffer(2, n, 48000);
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      let l = all[o] | (all[o + 1] << 8); if (l & 0x8000) l -= 0x10000;
      let r = all[o + 2] | (all[o + 3] << 8); if (r & 0x8000) r -= 0x10000;
      L[i] = l / 32768; R[i] = r / 32768;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = video.playbackRate;
    // 调度目标：视频走到本批 pts 的那一刻。冷启动后首批到达时视频已
    // 越过 ss——旧 anchor 对齐会把「10 秒前的声音」立即播出（严重不同
    // 步）；现在按 pts 对齐，首批延迟 = 距离 pts 的播放时间差
    const rate = video.playbackRate || 1;
    const delaySec = (pts - (video.currentTime || 0)) / rate;
    let when;
    if (delaySec > 0.05) {
      when = ctx.currentTime + Math.min(delaySec, 30);
    } else {
      when = ctx.currentTime + 0.12;
    }
    ExtAudio.nextStart = when + buf.duration;
    src.connect(ExtAudio.gain);
    src.start(when);
    ExtAudio.srcs.push(src);
    src.onended = () => { const i = ExtAudio.srcs.indexOf(src); if (i >= 0) ExtAudio.srcs.splice(i, 1); };
  },
  checkSync() {
    if (!ExtAudio.on || !ExtAudio.ctx || ExtAudio.ctx.state !== 'running') return;
    // 缓冲耗尽（追赶播放进度）：重开流补齐
    if (ExtAudio.nextStart && ExtAudio.nextStart < ExtAudio.ctx.currentTime + 0.05) {
      ExtAudio.resync(); return;
    }
  },
  resync() {
    if (!ExtAudio.on || video.paused) return;
    if (ExtAudio.ctrl) { try { ExtAudio.ctrl.abort(); } catch (e) {} }
    ExtAudio.killSrcs();
    ExtAudio.stream(Math.max(0, (video.currentTime || 0) - 0.3), ExtAudio.gen);
  },
  killSrcs() {
    for (const s of ExtAudio.srcs) { try { s.stop(); } catch (e) {} }
    ExtAudio.srcs = [];
    ExtAudio.nextStart = 0;
  },
  stop() {
    if (!ExtAudio.on && !ExtAudio.ctx) return;
    ExtAudio.on = false;
    ExtAudio.gen++;
    if (ExtAudio.ctrl) { try { ExtAudio.ctrl.abort(); } catch (e) {} }
    clearInterval(ExtAudio.syncTimer);
    ExtAudio.hold = false; ExtAudio.holdRetry && clearTimeout(ExtAudio.holdRetry);
    ExtAudio.killSrcs();
    if (ExtAudio.ctx) { try { ExtAudio.ctx.suspend(); } catch (e) {} }
  }
};
// <video> 事件联动（seek/暂停/倍速/音量）
function extAudioHookVideo() {
  // 会话饥饿让路：PCM 与视频是两条夸克会话，限速窗口下 PCM 会饿死视频
  // （实测并发时视频 Range 22s+ 无响应、画面/进度条冻住但有声）。视频
  // 缓冲饥饿立即断 PCM 释放会话；恢复播放后冷却 10s 再重开（防震荡）
  let cool = null;
  const hold = () => { if (!ExtAudio.on || ExtAudio.hold) return; ExtAudio.hold = true; ExtAudio.holdRetry && clearTimeout(ExtAudio.holdRetry); if (ExtAudio.ctrl) { try { ExtAudio.ctrl.abort(); } catch (e) {} } ExtAudio.killSrcs(); };
  const release = () => { if (!ExtAudio.on || !ExtAudio.hold) return; ExtAudio.coolUntil = Date.now() + 10000; cool && clearTimeout(cool); cool = setTimeout(() => { ExtAudio.hold = false; ExtAudio.resync(); }, 10000); };
  video.addEventListener('seeked', () => { if (ExtAudio.on) ExtAudio.resync(); });
  video.addEventListener('stalled', hold);
  video.addEventListener('pause', () => { if (ExtAudio.on && ExtAudio.ctx) { try { ExtAudio.ctx.suspend(); } catch (e) {} } });
  video.addEventListener('play', () => { if (ExtAudio.on && ExtAudio.ctx) { try { ExtAudio.ctx.resume(); } catch (e) {} ExtAudio.resync(); } });
  video.addEventListener('ratechange', () => { if (ExtAudio.on) ExtAudio.resync(); });
  video.addEventListener('volumechange', () => { if (ExtAudio.on && ExtAudio.gain) ExtAudio.gain.gain.value = video.volume; });
  video.addEventListener('ended', () => ExtAudio.stop());
}

// ===================== 字幕系统 =====================
let currentSubKey = '';
function subMemoryKey() {
  return `tvbox_sub_${djb2(`${S.siteKey}|${S.vodId}`).toString(36)}`;
}

function decodeSubBuffer(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) {}
  try { return new TextDecoder('gbk').decode(buf); } catch (e) {}
  return new TextDecoder('utf-8').decode(buf);
}

function fmtVttTime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function toVTT(text) {
  text = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
  if (/^\s*WEBVTT/i.test(text)) return text;
  // SRT
  if (/-->/.test(text) && /，|,/.test(text.split('\n')[0] || '') !== undefined) {
    const blocks = text.split(/\n\s*\n/);
    const out = ['WEBVTT', ''];
    let any = false;
    for (const b of blocks) {
      const lines = b.split('\n').filter(l => l.trim());
      const tIdx = lines.findIndex(l => /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(l));
      if (tIdx < 0) continue;
      any = true;
      const timing = lines[tIdx].replace(/,/g, '.');
      const body = lines.slice(tIdx + 1).join('\n').replace(/<[^>]+>/g, '');
      out.push(timing, body, '');
    }
    if (any) return out.join('\n');
  }
  // ASS / SSA
  if (/\[Events\]/i.test(text)) {
    const out = ['WEBVTT', ''];
    let format = null, any = false;
    for (const line of text.split('\n')) {
      if (/^Format:/i.test(line)) {
        format = line.replace(/^Format:/i, '').split(',').map(s => s.trim().toLowerCase());
      } else if (/^Dialogue:/i.test(line) && format) {
        const parts = line.replace(/^Dialogue:/i, '').split(',');
        const si = format.indexOf('start'), ei = format.indexOf('end'), ti = format.indexOf('text');
        if (si < 0 || ei < 0 || ti < 0) continue;
        const parse = (t) => {
          const m = t.trim().match(/(\d+):(\d+):(\d+)[.,](\d+)/);
          return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / (m[4].length === 2 ? 100 : 1000) : 0;
        };
        const start = parse(parts[si]), end = parse(parts[ei]);
        const body = parts.slice(ti).join(',').replace(/\{\\[^}]*\}/g, '').replace(/\\N/gi, '\n');
        if (body.trim()) { any = true; out.push(`${fmtVttTime(start)} --> ${fmtVttTime(end)}`, body.trim(), ''); }
      }
    }
    if (any) return out.join('\n');
  }
  return 'WEBVTT\n\n' + text;
}

function clearSubTracks() {
  for (const t of video.querySelectorAll('track')) {
    try { if (t.src && t.src.startsWith('blob:')) URL.revokeObjectURL(t.src); } catch (e) {}
    t.remove();
  }
  clearEmbeddedTextTrack();   // 渐进挂载的 JS TextTrack 不在 DOM 里，单独清
}

function applySubtitle(name, subText) {
  clearSubTracks();
  const vtt = toVTT(subText);
  const blob = new Blob([vtt], { type: 'text/vtt' });
  const track = document.createElement('track');
  track.kind = 'subtitles';
  track.label = name;
  track.default = true;
  track.src = URL.createObjectURL(blob);
  video.appendChild(track);
  track.addEventListener('load', () => {
    try { track.track.mode = 'showing'; } catch (e) {}
  });
  setTimeout(() => { try { track.track.mode = 'showing'; } catch (e) {} }, 100);
  updateSubBtn('external', name);
  // 记忆（<400KB）
  if (vtt.length < 400e3 && S.siteKey && S.vodId) {
    try { localStorage.setItem(subMemoryKey(), JSON.stringify({ name, vtt })); } catch (e) {}
  }
  showOsd(`字幕：${name}`);
}

function updateSubBtn(state, name) {
  const btn = $('#btnSub');
  btn.classList.toggle('active', state === 'external');
  btn.title = name ? `字幕（C）· 当前：${name}` : '字幕（C）';
}

async function loadSubFromText(name, buf) {
  const text = decodeSubBuffer(buf);
  applySubtitle(name, text);
}

async function loadSubFromUrl(url, name, opts = {}) {
  const { gen, quiet } = opts;
  try {
    // 字幕 CDN 常校验 Referer/Cookie/UA（网盘外链尤甚）：必须与视频流一致带
    // S.curHeader——缺了会 403/挂起，串行队列被单个死链拖死。
    // 分享字幕直读（/api/subtitle/share）返回的已是本网关代理地址，直接用
    const proxied = url.startsWith('/api/')
      ? url
      : `/api/stream?url=${encodeURIComponent(url)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader || {}))}`;
    // 死链封顶 20s：此前 fetch 无超时，首条挂链会把整条串行队列无限拖住
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let buf;
    try {
      const res = await fetch(proxied, { signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buf = await res.arrayBuffer();
    } finally { clearTimeout(timer); }
    if (gen != null && gen !== S.gen) return false;   // 下载期间已换集/换线：丢弃
    await loadSubFromText(name || '网络字幕', buf);
    renderSubMenu();
    return true;
  } catch (e) {
    const msg = e.name === 'AbortError' ? '超时(20s)' : String(e.message || e);
    logDiag({ event: 'sub_fail', url: String(url).slice(0, 200), msg, ...playDiagContext() });
    if (!quiet) toast(`字幕加载失败：${msg}`, 'err');
    return false;
  }
}

async function loadExternalSubTracks(subs, gen) {
  // 串行加载、首条成功即挂载（原并发下"最终显示哪条"取决于网络完成顺序）
  const list = (subs || []).slice(0, 4);
  for (let i = 0; i < list.length; i++) {
    if (gen != null && gen !== S.gen) return;   // 换集/换线：本集字幕整体作废
    const ok = await loadSubFromUrl(list[i].url, list[i].name || `外挂字幕${i + 1}`, { gen, quiet: true });
    if (ok) { S.extSubApplied = true; return; }
  }
  if (gen != null && gen === S.gen && list.length) {
    toast('外挂字幕全部加载失败（详情见播放诊断日志），可手动打开本地字幕', 'err', 4000);
  }
}

// 网盘分享内置字幕直读：站点 play 不带 subs 且选集 id 是盘搜/语料分享格式时，
// 网关去分享目录找同名字幕（转存→直链），命中则并入预取队列自动挂载。
// 失败静默（详情落诊断日志）——没有字幕是常态，不能打扰起播
async function prefetchShareSubtitle(gen) {
  const ep = currentEp();
  const pan = ep && ep.id ? decodePanInfo(ep.id) : null;
  if (!pan) { await prefetchOnlineSubtitle(gen); return; }   // 非分享集：直接在线兜底
  const q = new URLSearchParams({
    provider: pan.provider, shareId: pan.shareId, fid: pan.fid || '',
    subFid: pan.subFid || '', subToken: pan.subToken || '', stoken: pan.stoken || '',
    name: (ep && ep.name) || ''
  });
  try {
    const out = await safeFetchJson(`/api/subtitle/share?${q}`, null, 95000);
    if (gen !== S.gen) return;
    const subs = (out && out.subs) || [];
    if (!(out && out.cached) && out && out.error) {
      logDiag({ event: 'share_sub_miss', provider: pan.provider, msg: String(out.error).slice(0, 160), ...playDiagContext() });
    }
    if (subs.length) {
      await loadExternalSubTracks(subs, gen);
    } else {
      await prefetchOnlineSubtitle(gen);   // 分享没字幕 → 在线兜底（不受网盘链路限制）
    }
  } catch (e) {
    logDiag({ event: 'share_sub_miss', provider: pan.provider, msg: e.name === 'AbortError' ? '超时(95s)' : String(e.message || e).slice(0, 160), ...playDiagContext() });
  }
}

// 在线字幕源兜底（share 未命中后自动链上）：subtitlecat 按标题/集号匹配英文 srt →
// 网关逐句机翻中文（NDJSON 渐进，与内嵌提取同一套挂载/记忆机制）。静默成功，
// 失败只落 online_sub_miss 诊断日志。优先级：站点/分享/记忆/提取中的字幕都不让位。
async function prefetchOnlineSubtitle(gen) {
  const ep = currentEp();
  if (!ep || !ep.name) return;
  try { if (localStorage.getItem(subMemoryKey())) return; } catch (e) {}   // 已有完整记忆：不再折腾
  const q = new URLSearchParams({ title: (S.vod && S.vod.vod_name) || '', ep: ep.name || '' });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 180000);   // 搜索+下载+翻译全程 3min 封顶
  const state = { list: [], seen: new Set() };
  let mounted = false, doneName = null;
  try {
    const res = await fetch(`/api/subtitle/online?${q}`, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      if (gen !== S.gen) { ctl.abort(); return; }
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.type === 'blocks') {
          // 首批到达时才挂轨（此刻再查一次优先级：别的字幕已上就丢弃在线结果）
          if (!mounted) {
            if (S.extSubApplied || S.subExtracting || gen !== S.gen) { ctl.abort(); return; }
            try { if (localStorage.getItem(subMemoryKey())) { ctl.abort(); return; } } catch (e) {}
            clearSubTracks();
            try { embeddedTextTrack = video.addTextTrack('subtitles', '在线字幕', 'zh-CN'); } catch (e) {}
            if (!embeddedTextTrack) { ctl.abort(); return; }
            embeddedTextTrack.mode = 'showing';
            S.subExtracting = true;   // 让位机制同样生效：记忆字幕不覆盖在线轨
            mounted = true;
          }
          addEmbeddedCues(state, 'embedded', msg.blocks);
        } else if (msg.type === 'done') doneName = msg;
        else if (msg.type === 'error') throw new Error(msg.error);
      }
    }
    clearTimeout(timer);
    if (gen !== S.gen) return;
    if (!state.list.length) throw new Error('在线源无可用字幕');
    // 完整字幕转正记忆：连播/重进秒挂；回看任意位置都有
    doneName = doneName || {};
    const name = doneName.name || '在线 · 中文';
    updateSubBtn('external', name);
    saveEmbeddedMemory(name, state.list);
    logDiag({ event: 'online_sub_hit', cues: state.list.length, ...playDiagContext() });
    renderSubMenu();
  } catch (e) {
    if (state.list.length && mounted) {
      // 部分已挂载：保留展示（完整度由日志说话），不写记忆
      logDiag({ event: 'online_sub_partial', cues: state.list.length, msg: String(e.message || e).slice(0, 160), ...playDiagContext() });
    } else {
      logDiag({ event: 'online_sub_miss', msg: e.name === 'AbortError' ? '超时(3min)' : String(e.message || e).slice(0, 160), ...playDiagContext() });
    }
  } finally {
    clearTimeout(timer);
    if (gen === S.gen) S.subExtracting = false;
  }
}

// 本地字幕
$('#subFileInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const buf = await f.arrayBuffer();
  await loadSubFromText(f.name, buf);
  renderSubMenu();
  e.target.value = '';
});
stage.addEventListener('dragover', (e) => e.preventDefault());
stage.addEventListener('drop', async (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f) return;
  if (/\.(srt|ass|ssa|vtt)$/i.test(f.name)) {
    const buf = await f.arrayBuffer();
    await loadSubFromText(f.name, buf);
    renderSubMenu();
  } else {
    toast('请拖入 .srt / .ass / .ssa / .vtt 字幕文件', 'err');
  }
});

// 记忆字幕解析缓存：subMemoryKey 按影片粒度，连播同片每集都会走
// restoreRememberedSub——400KB 级 JSON.parse 每集重复一次纯浪费
let subVttMemo = new Map();
function restoreRememberedSub() {
  if (!S.siteKey || !S.vodId) return;
  if (S.subExtracting) return;   // 渐进提取进行中：记忆字幕不得清掉提取轨
  try {
    const key = subMemoryKey();
    const raw = localStorage.getItem(key);
    if (raw) {
      let name, vtt;
      const memo = subVttMemo.get(key);
      if (memo) { ({ name, vtt } = memo); }
      else { ({ name, vtt } = JSON.parse(raw)); if (subVttMemo.size > 3) subVttMemo.clear(); subVttMemo.set(key, { name, vtt }); }
      clearSubTracks();
      const blob = new Blob([vtt], { type: 'text/vtt' });
      const track = document.createElement('track');
      track.kind = 'subtitles'; track.label = name; track.default = true;
      track.src = URL.createObjectURL(blob);
      video.appendChild(track);
      setTimeout(() => { try { track.track.mode = 'showing'; } catch (e) {} }, 150);
      updateSubBtn('external', name + '（记忆）');
    }
  } catch (e) {}
}

// ===================== 弹幕 =====================
async function loadDanmuForCurrent() {
  const ep = currentEp();
  const key = `${S.vodId}|${S.lineIndex}|${S.epIndex}`;
  if (S.danmuLoadedFor === key) return;
  S.danmuLoadedFor = key;
  // 按钮可见性与开关状态无关：默认关闭时也必须露出入口，否则永远无法开启
  $('#btnDanmu').classList.remove('hidden');
  $('#btnDanmuMenu').classList.remove('hidden');
  if (!danmuCfg.on) return;
  try {
    const r = await danmu.loadAuto((S.vod && S.vod.vod_name) || '', ep ? ep.name : '');
    if (r.count > 0) showOsd(`已加载弹幕 ${r.count} 条（${r.source}）`);
    else { showOsd('未匹配到弹幕'); }
  } catch (e) { /* 弹幕失败不影响播放 */ }
}

function danmuSet(on) {
  danmuCfg.on = !!on;
  saveDanmuCfg();
  danmu.setEnabled(on);
  $('#btnDanmu').classList.toggle('active', on);
  danmuLayer.style.opacity = on ? String(danmuCfg.opacity) : '0';
  renderDanmuMenu();
}

// ===================== 菜单 =====================
function closeMenus() {
  $$('.ctx-menu').forEach(m => m.classList.add('hidden'));
}
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.ctx-menu') && !e.target.closest('.cbtn')) closeMenus();
});

function toggleMenu(id, renderFn) {
  const menu = $(id);
  const was = !menu.classList.contains('hidden');
  closeMenus();
  if (!was) { renderFn(); menu.classList.remove('hidden'); }
}

function renderSubMenu() {
  const menu = $('#subMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '字幕',
    el('span', { class: 'grow' }),
    el('span', { style: { cursor: 'pointer' }, onclick: () => { clearSubTracks(); updateSubBtn('none'); try { localStorage.removeItem(subMemoryKey()); } catch (e) {} subVttMemo.delete(subMemoryKey()); renderSubMenu(); } }, '关闭字幕')));
  // 内嵌轨
  if (S.embeddedSubs.length) {
    const allGraphic = S.embeddedSubs.every((t) => t.isText === false);
    menu.append(el('div', { class: 'cm-note' }, allGraphic
      ? `内嵌字幕轨 ${S.embeddedSubs.length} 条均为图形字幕（位图，无法转文本）——推荐用外挂/分享字幕`
      : `内嵌字幕轨 ${S.embeddedSubs.length} 条（点击提取并加载）`));
    for (const t of S.embeddedSubs.slice(0, 6)) {
      const graphic = t.isText === false;
      menu.append(el('div', {
        class: 'cm-item',
        onclick: () => extractEmbeddedSubtitle(t)
      }, el('span', { class: 'grow' }, `${t.name || t.title || t.lang || '轨道 ' + t.trackId}${graphic ? '（图形·不可提取）' : ''}`),
        el('span', { class: 'muted', style: { fontSize: '11px' } }, t.codec || t.lang || '')));
    }
    menu.append(el('div', { class: 'cm-sep' }));
  }
  menu.append(el('div', { class: 'cm-item', onclick: () => $('#subFileInput').click() }, '📂 打开本地字幕…'));
  menu.append(el('div', { class: 'cm-note' }, '也可以直接把字幕文件拖进播放器'));
  menu.append(el('div', { class: 'cm-sep' }));
  const input = el('input', { class: 'cm-input', placeholder: '粘贴字幕 URL（.srt/.ass/.vtt）' });
  menu.append(input);
  menu.append(el('div', { class: 'cm-item', onclick: async () => {
    const u = input.value.trim();
    if (!u) return;
    const ok = await loadSubFromUrl(u, 'URL 字幕');
    if (ok) renderSubMenu();
  } }, '⬇ 从 URL 加载'));
}

// ===== 内嵌字幕渐进挂载：提取是分钟级（多 GB 全文件流式扫描），但字幕不必等扫完——
// 网关把解析出的字幕块按 NDJSON 流式推送，这里用 TextTrack.addCue 即到即挂
// （VTTCue 可运行时插入），扫到哪显示到哪：体感从「等好几分钟」变「几秒出字幕」
let embeddedTextTrack = null;
function clearEmbeddedTextTrack() {
  if (!embeddedTextTrack) return;
  try { embeddedTextTrack.mode = 'disabled'; video.removeTextTrack(embeddedTextTrack); } catch (e) {}
  embeddedTextTrack = null;
}
function addEmbeddedCues(state, trackRef, blocks) {
  for (const b of blocks) {
    const key = b.ms + '|' + b.text;
    if (state.seen.has(key)) continue;   // 重叠窗口/重复推送去重
    state.seen.add(key);
    const start = Math.max(0, b.ms) / 1000;
    let cue;
    try { cue = new VTTCue(start, start + 5, String(b.text).replace(/\r/g, '')); } catch (e) { continue; }
    state.list.push(cue);
    const liveTrack = trackRef === 'embedded' ? embeddedTextTrack : trackRef;
    if (!liveTrack) continue;
    try { liveTrack.addCue(cue); } catch (e) { continue; }
  }
  // 相邻修正（窗口乱序到达，全量重排最稳）：prev.end 收紧到 next.start，避免重叠双显
  state.list.sort((a, b) => a.startTime - b.startTime);
  for (let i = 1; i < state.list.length; i++) {
    const prev = state.list[i - 1], cur = state.list[i];
    if (prev.endTime > cur.startTime) {
      try { prev.endTime = Math.max(prev.startTime + 0.3, cur.startTime); } catch (e) {}
    }
  }
}
// 完成/中断后把已扫到的字幕转正为记忆字幕（与外挂同一套 key）：连播/重进秒挂
function saveEmbeddedMemory(name, cueList) {
  const sorted = [...cueList].sort((a, b) => a.startTime - b.startTime);
  const out = ['WEBVTT', ''];
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i].startTime;
    const nextS = i + 1 < sorted.length ? sorted[i + 1].startTime : s + 4;
    const e = Math.min(nextS, s + 10, Math.max(0.5, sorted[i].endTime));
    out.push(`${fmtVttTime(s)} --> ${fmtVttTime(e)}`, sorted[i].text, '');
  }
  const vtt = out.join('\n');
  if (vtt.length < 400e3 && S.siteKey && S.vodId) {
    try {
      localStorage.setItem(subMemoryKey(), JSON.stringify({ name, vtt }));
      subVttMemo.set(subMemoryKey(), { name, vtt });
    } catch (e) {}
  }
}

async function extractEmbeddedSubtitle(track) {
  const raw = currentRawUrl();
  if (!raw) return;
  const gen = S.gen;
  // 静默开始：字幕上来本身就是反馈，只在出错时提示。
  // 整轨清理（含记忆字幕的 blob track）：手动点提取 = 明确要用提取结果，防双显
  clearSubTracks();
  try { embeddedTextTrack = video.addTextTrack('subtitles', `内嵌字幕${track.lang ? ' · ' + track.lang : ''}`, track.lang || ''); } catch (e) {}
  if (!embeddedTextTrack) { toast('无法创建字幕轨', 'err'); return; }
  embeddedTextTrack.mode = 'showing';
  S.subExtracting = true;   // canplay 的记忆字幕挂载让位（否则 restoreRememberedSub 会清掉本轨）
  const state = { list: [], seen: new Set() };
  const ctl = new AbortController();
  // 提取器截止 20 分钟：客户端超时留到 25 分钟，避免渲染层先放弃
  const timer = setTimeout(() => ctl.abort(), 1500000);
  try {
    const u = `/api/subtitle/embed?url=${encodeURIComponent(raw)}&headers=${encodeURIComponent(JSON.stringify(S.curHeader))}&track=${track.trackId}`;
    const res = await fetch(u, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('ndjson')) {
      // 兜底：老格式（一次性 JSON）
      const out = await res.json();
      clearTimeout(timer);
      if (out && out.text) { applySubtitle(`内嵌 · ${out.name || track.name || '轨道'}`, out.text); renderSubMenu(); }
      else toast(`提取失败：${(out && out.error) || '未知错误'}`, 'err', 4000);
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', doneMsg = null;
    for (;;) {
      if (gen !== S.gen) { ctl.abort(); return; }   // 换集/换线：静默放弃
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.type === 'blocks') addEmbeddedCues(state, 'embedded', msg.blocks);
        else if (msg.type === 'done') doneMsg = msg;
        else if (msg.type === 'error') throw new Error(msg.error);
      }
    }
    clearTimeout(timer);
    if (gen !== S.gen) return;
    if (!state.list.length) { toast('提取完成但没有可显示的字幕内容', 'err', 4000); return; }
    const name = `内嵌 · ${(doneMsg && doneMsg.name) || track.name || '轨道'}`;
    updateSubBtn('external', name);
    saveEmbeddedMemory(name, state.list);
    showOsd(`字幕：${name}`);
    renderSubMenu();
  } catch (e) {
    clearTimeout(timer);
    if (gen !== S.gen) return;
    // 失败必落诊断日志（含轨号/编码/直链），用户回报时能直接定位
    logDiag({ event: 'sub_extract_fail', track: track.trackId, codec: track.codec || '', partial: state.list.length, msg: e.name === 'AbortError' ? '超时(25min)' : String(e.message || e).slice(0, 200), ...playDiagContext() });
    if (state.list.length) {
      // 中断但已有部分字幕：保留已挂载内容继续可看
      toast(`提取中断（已挂载 ${state.list.length} 条，先看已扫到的部分）：${e.message || e}`, 'err', 6000);
      // 部分覆盖写入记忆会让下次播放的未覆盖区间永远无字幕且不会重新提取
      updateSubBtn('external', `内嵌 · ${track.name || '轨道'}（部分）`);
    } else {
      toast(`提取失败：${e.message || e}`, 'err');
    }
  } finally {
    if (gen === S.gen) S.subExtracting = false;
  }
}

function renderAudioMenu() {
  const menu = $('#audioMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '音轨'));
  if (!S.audioTracks.length) {
    menu.append(el('div', { class: 'cm-note' }, '未检测到多音轨'));
    return;
  }
  S.audioTracks.forEach((t, i) => {
    const bad = isUndecodableAudio(t.codec);
    menu.append(el('div', {
      class: `cm-item ${i === S.audioIdx ? 'active' : ''}`,
      onclick: () => { switchAudioTrack(i); closeMenus(); }
    }, el('span', { class: 'grow' }, t.name || t.desc || `音轨 ${i + 1}`),
      el('span', { class: 'muted', style: { fontSize: '11px' }, title: bad ? '浏览器无法解码此音轨（无声）' : null },
        `${t.lang || ''} ${t.codec || ''}${bad ? ' ⚠无声' : ''}`)));
  });
}

function renderSpeedMenu() {
  const menu = $('#speedMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '倍速'));
  for (const s of SPEEDS) {
    menu.append(el('div', {
      class: `cm-item ${Math.abs(S.rate - s) < 0.01 ? 'active' : ''}`,
      onclick: () => { applyRate(s); closeMenus(); }
    }, s === 1 ? '1.0x（正常）' : `${s}x`));
  }
}

function renderDanmuMenu() {
  const menu = $('#danmuMenu');
  menu.innerHTML = '';
  menu.append(el('div', { class: 'cm-title' }, '弹幕设置',
    el('span', { class: 'grow' }),
    el('span', {
      style: { cursor: 'pointer' },
      onclick: () => danmuSet(!danmuCfg.on)
    }, danmuCfg.on ? '已开启' : '已关闭')));

  const slider = (label, min, max, step, val, fmt, cb) => {
    const wrap = el('div', { class: 'cm-note', style: { padding: '4px 10px 10px' } },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: '4px' } },
        el('span', {}, label), el('span', { class: 'muted' }, fmt(val))));
    const input = el('input', { type: 'range', min, max, step, value: val, style: { width: '100%' } });
    input.addEventListener('input', () => { cb(parseFloat(input.value)); wrap.querySelector('.muted').textContent = fmt(parseFloat(input.value)); });
    input.addEventListener('change', () => { saveDanmuCfg(); });
    wrap.append(input);
    return wrap;
  };
  menu.append(slider('不透明度', 0.2, 1, 0.05, danmuCfg.opacity, v => Math.round(v * 100) + '%', v => {
    danmuCfg.opacity = v; danmuLayer.style.opacity = danmuCfg.on ? String(v) : '0';
  }));
  menu.append(slider('滚动速度', 0.5, 2.5, 0.1, danmuCfg.speed, v => v + 'x', v => {
    danmuCfg.speed = v; danmu.speed = v;
  }));
  menu.append(slider('字号缩放', 0.6, 1.8, 0.05, danmuCfg.scale, v => Math.round(v * 100) + '%', v => {
    danmuCfg.scale = v; danmu.scale = v;
  }));

  menu.append(el('div', { class: 'cm-sep' }));
  // 手动换源
  const searchInput = el('input', { class: 'cm-input', placeholder: '弹幕搜片名，如：凡人修仙传' });
  menu.append(searchInput);
  const resultBox = el('div', {});
  menu.append(resultBox);
  menu.append(el('div', { class: 'cm-item', onclick: async () => {
    const kw = searchInput.value.trim();
    if (!kw) return;
    resultBox.innerHTML = '';
    resultBox.append(el('div', { class: 'cm-note' }, '搜索中…'));
    try {
      const r = await safeFetchJson(`/danmusearch/api/search?keyword=${encodeURIComponent(kw)}`, null, 20000);
      const items = (r && r.data && r.data.danmuapi && r.data.danmuapi.data) || [];
      resultBox.innerHTML = '';
      if (!items.length) { resultBox.append(el('div', { class: 'cm-note' }, '无结果')); return; }
      for (const it of items.slice(0, 12)) {
        resultBox.append(el('div', {
          class: 'cm-item', onclick: () => showEpisodes(it, resultBox)
        }, el('span', { class: 'grow' }, it.Name || it.id),
          el('span', { class: 'muted', style: { fontSize: '11px' } }, it.source || '')));
      }
    } catch (e) {
      resultBox.innerHTML = '';
      resultBox.append(el('div', { class: 'cm-note' }, `搜索失败：${e.message || e}`));
    }
  } }, '搜索弹幕库'));

  function showEpisodes(anime, box) {
    box.innerHTML = '';
    box.append(el('div', { class: 'cm-item', onclick: () => { renderDanmuMenu(); } }, '← 返回搜索'));
    box.append(el('div', { class: 'cm-note' }, anime.Name || ''));
    safeFetchJson(`/danmusearch/api/episodes?animeId=${encodeURIComponent(anime.Id || anime.animeId)}`, null, 20000)
      .then(r => {
        const eps = (r && r.data) || [];
        if (!eps.length) { box.append(el('div', { class: 'cm-note' }, '该条目无剧集数据')); return; }
        for (const ep of eps.slice(0, 40)) {
          box.append(el('div', {
            class: 'cm-item', onclick: async () => {
              try {
                const rr = await danmu.loadById(ep.Key, ep.Name);
                toast(`已加载弹幕 ${rr.count} 条`, 'ok');
                closeMenus();
              } catch (e) {
                toast(`加载弹幕失败：${e.message || e}`, 'err', 3200);
              }
            }
          }, el('span', { class: 'grow ellipsis' }, ep.Name || ep.Key)));
        }
      })
      .catch(e => box.append(el('div', { class: 'cm-note' }, `加载失败：${e.message || e}`)));
  }
}

// ===================== 控制条 =====================
const btnPlay = $('#btnPlay');
function togglePlay() {
  if (video.paused) video.play().catch(() => {});
  else video.pause();
}
video.addEventListener('play', () => { btnPlay.innerHTML = I.pause; $('#startOverlay').classList.add('hidden'); });
video.addEventListener('pause', () => { btnPlay.innerHTML = I.play; });
btnPlay.addEventListener('click', togglePlay);
$('#btnStartPlay').addEventListener('click', () => { video.play().catch(() => {}); });
$('#btnReplay').addEventListener('click', () => {
  $('#endedOverlay').classList.add('hidden');
  video.currentTime = 0;
  video.play().catch(() => {});
});
$('#btnNextEp').addEventListener('click', () => nextEpisode(true));

function nextEpisode(user) {
  const line = currentLine();
  if (line && S.epIndex < line.eps.length - 1) {
    selectEp(S.lineIndex, S.epIndex + 1, 0);
  } else if (S.lineIndex < S.lines.length - 1) {
    selectEp(S.lineIndex + 1, 0, 0);
  } else if (user) toast('已经是最后一集了');
}
function prevEpisode() {
  if (S.epIndex > 0) selectEp(S.lineIndex, S.epIndex - 1, 0);
  else if (S.lineIndex > 0) {
    const li = S.lineIndex - 1;
    selectEp(li, S.lines[li].eps.length - 1, 0);
  }
}
$('#btnNext').addEventListener('click', () => nextEpisode(true));
$('#btnPrev').addEventListener('click', prevEpisode);

// 进度条
const progressWrap = $('#progressWrap');
let dragging = false;
let dragRatio = -1;
let dragRect = null;   // 拖动期间缓存 rect：每事件 getBoundingClientRect
                       // 会强制同步重排（拖动最高 120Hz）
function eventRatio(e) {
  const rect = (dragging && dragRect) ? dragRect : progressWrap.getBoundingClientRect();
  return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
}
// 拖动期间只更新预览、绝不写 video.currentTime：每次赋值都是一次真实
// seek——Chromium 掐断在途 Range 请求并从新偏移重开（网盘原画还会牵动
// 后端推流会话收尾排队），拖一下进度条打出几十个半截请求全部超时，
// 松手后才真正开始加载，表现为拖动卡顿转圈。松手/取消才提交一次 seek
function updateDragPreview(ratio) {
  if (!isFinite(video.duration) || video.duration <= 0) return;
  const pct = ratio * 100;
  $('#pgPlayed').style.width = pct + '%';
  $('#pgKnob').style.left = pct + '%';
  const tip = $('#pgTip');
  tip.textContent = fmtTime(ratio * video.duration);
  tip.style.left = `${ratio * ((dragging && dragRect) ? dragRect : progressWrap.getBoundingClientRect()).width}px`;
  tip.classList.remove('hidden');
}
function commitSeek(ratio) {
  if (ratio < 0 || !isFinite(video.duration) || video.duration <= 0) return;
  try { video.currentTime = ratio * video.duration; } catch (e) {}
}
progressWrap.addEventListener('pointerdown', (e) => {
  if (!isFinite(video.duration) || video.duration <= 0) return;
  dragging = true;
  dragRect = progressWrap.getBoundingClientRect();   // 拖动期间复用，避免每事件同步重排
  dragRatio = eventRatio(e);
  progressWrap.setPointerCapture(e.pointerId);
  updateDragPreview(dragRatio);
});
progressWrap.addEventListener('pointermove', (e) => {
  const ratio = eventRatio(e);
  if (dragging) { dragRatio = ratio; updateDragPreview(ratio); return; }
  const tip = $('#pgTip');
  if (isFinite(video.duration) && video.duration > 0) {
    tip.textContent = fmtTime(ratio * video.duration);
    tip.style.left = `${ratio * progressWrap.getBoundingClientRect().width}px`;
    tip.classList.remove('hidden');
  }
});
progressWrap.addEventListener('pointerleave', () => { if (!dragging) $('#pgTip').classList.add('hidden'); });
const endDrag = () => {
  if (!dragging) return;
  dragging = false;
  dragRect = null;
  $('#pgTip').classList.add('hidden');
  commitSeek(dragRatio);
  dragRatio = -1;
};
progressWrap.addEventListener('pointerup', endDrag);
progressWrap.addEventListener('pointercancel', endDrag);

function updateProgressUI() {
  const d = video.duration;
  if (isFinite(d) && d > 0) {
    const pct = (video.currentTime / d) * 100;
    $('#pgPlayed').style.width = pct + '%';
    $('#pgKnob').style.left = pct + '%';
    $('#timeLabel').textContent = `${fmtTime(video.currentTime)} / ${fmtTime(d)}`;
    if (video.buffered.length) {
      const end = video.buffered.end(video.buffered.length - 1);
      $('#pgBuffer').style.width = `${(end / d) * 100}%`;
    }
  } else {
    $('#pgPlayed').style.width = '0%';
    $('#timeLabel').textContent = '直播 / 实时';
  }
}
video.addEventListener('timeupdate', () => {
  if (!dragging) updateProgressUI();
  // 进度节流保存（5s）
  if (!S.histTimer || Date.now() - S.histTimer > 5000) {
    S.histTimer = Date.now();
    saveProgress();
  }
});

// 起播后卡死兜底：canplay 后原 150s 看门狗已撤——推流会话 wedge/上游停摆
// 时播放态连续 45s 无帧推进，此前会永久黑屏 0:00 无任何恢复（实测反馈）
// → 走 fail('timeout') 既有的自动重试/换线流程。暂停/拖动 seek 中不判定
let lastTimeAdvance = Date.now();
video.addEventListener('timeupdate', () => { lastTimeAdvance = Date.now(); });
setInterval(() => {
  if (!S.canplayed || video.paused || video.seeking) return;
  if (Date.now() - lastTimeAdvance > 45000) {
    lastTimeAdvance = Date.now();   // 防 fail 处理期间重复触发
    // 网盘推流会话 wedge（实测同一 chunk 反复 incomplete）是会话内部卡死，
    // 重试同线大概率复现（新会话也躲不开账号级限流）——直接换线（如夸克
    // 极速转码 HLS），恢复时间 ~90s → ~45s
    if (/\/spider\/[^/]+\/proxy\//.test(S.curProxyBase || '')) S.autoRetryUsed = true;
    fail('timeout', '画面长时间无响应');
  }
}, 5000);
video.addEventListener('progress', updateProgressUI);

// 暂停后台预缓冲：暂停挂起（HLS 调大缓冲上限 / 直连网关代拉），播放恢复还原
video.addEventListener('pause', onPausePrebuffer);
video.addEventListener('play', () => pbStopAll());
video.addEventListener('seeked', () => {
  // 暂停中拖动：原预取区间已不在新位置前方，换到新位置重启（HLS 由 hls.js
  // 按调大后的缓冲上限自动跟到新位置，无需处理）
  if (video.paused && !video.ended && S.canplayed && pbEnabled() && !S.hlsMode) pbDirectStart();
});
window.addEventListener('pagehide', () => pbStopAll());

// 慢定位提示：网盘原画 seek 需要新建上游会话，长距离跳转 3s+ 无响应时
// 给出安抚文案（只补提示；seekHintShown 标记确保只收自己打开的加载层，
// 不与 mountStream 的加载态互踩）
let seekHintTimer = 0, seekHintShown = false;
video.addEventListener('seeking', () => {
  clearTimeout(seekHintTimer);
  seekHintTimer = setTimeout(() => {
    if (!video.seeking) return;
    seekHintShown = true;
    showLoad(true, '正在定位…网盘原画长距离拖动定位较慢，请稍候');
  }, 3000);
});
video.addEventListener('seeked', () => {
  clearTimeout(seekHintTimer);
  if (seekHintShown) { seekHintShown = false; showLoad(false); }
});

function saveProgress() {
  if (!S.siteKey || !S.vodId || !S.canplayed) return;
  store.updateHistoryProgress(S.siteKey, S.vodId, video.currentTime, video.duration);
}

video.addEventListener('ended', () => {
  saveProgress();
  const settings = store.getSettings();
  const line = currentLine();
  const hasNext = line && S.epIndex < line.eps.length - 1;
  if (settings.autoNext !== false && (hasNext || S.lineIndex < S.lines.length - 1)) {
    nextEpisode(false);
  } else {
    $('#endedOverlay').classList.remove('hidden');
  }
});
window.addEventListener('pagehide', saveProgress);

// 音量
const volSlider = $('#volSlider');
function setVolume(v) {
  v = Math.min(1, Math.max(0, v));
  video.volume = v;
  video.muted = v === 0;
  volSlider.value = Math.round(v * 100);
  $('#btnMute').innerHTML = v === 0 ? I.volumeMute : v < 0.5 ? I.volumeLow : I.volume;
}
volSlider.addEventListener('input', () => setVolume(volSlider.value / 100));
$('#btnMute').addEventListener('click', () => setVolume(video.muted || video.volume === 0 ? 0.8 : 0));
$('#btnMute').addEventListener('wheel', (e) => {
  e.preventDefault();
  setVolume(video.volume + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });

// 倍速
function applyRate(r) {
  if (r) S.rate = r;
  video.defaultPlaybackRate = S.rate;
  video.playbackRate = S.rate;
  $('#btnSpeed').textContent = S.rate === 1 ? '1.0x' : S.rate + 'x';
}
$('#btnSpeed').addEventListener('click', () => toggleMenu('#speedMenu', renderSpeedMenu));
S.rate = parseFloat(localStorage.getItem('tvbox_player_rate')) || 1;
$('#btnSpeed').addEventListener('dblclick', () => applyRate(1));

// 菜单按钮
$('#btnSub').addEventListener('click', () => toggleMenu('#subMenu', renderSubMenu));
$('#btnAudio').addEventListener('click', () => toggleMenu('#audioMenu', renderAudioMenu));
$('#btnDanmuMenu').addEventListener('click', () => toggleMenu('#danmuMenu', renderDanmuMenu));
$('#btnDanmu').addEventListener('click', () => danmuSet(!danmuCfg.on));

// 画中画
$('#btnPip').addEventListener('click', async () => {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  } catch (e) { toast('画中画不可用：' + (e.message || e), 'err'); }
});

// 截图
$('#btnShot').addEventListener('click', takeScreenshot);
function takeScreenshot() {
  if (!video.videoWidth) { toast('视频尚未就绪', 'err'); return; }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) { toast('截图失败', 'err'); return; }
      const a = document.createElement('a');
      const ep = currentEp();
      const t = fmtTime(video.currentTime).replace(/:/g, '-');
      a.href = URL.createObjectURL(blob);
      a.download = `${(S.vod.vod_name || '截图').replace(/[\\/:*?"<>|]/g, '')}_${ep ? ep.name.replace(/[\\/:*?"<>|]/g, '') : ''}_${t}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      showOsd('📸 截图已保存');
    }, 'image/png');
  } catch (e) {
    toast('截图失败：' + (e.message || e), 'err');
  }
}

// 旋转
$('#btnRotate').addEventListener('click', rotate);
function rotate() {
  S.rot = (S.rot + 90) % 360;
  video.classList.remove('rot90', 'rot180', 'rot270');
  if (S.rot === 90) {
    video.classList.add('rot90');
    video.style.setProperty('--rot-scale', String(stage.clientHeight / Math.max(1, stage.clientWidth)));
  } else if (S.rot === 180) {
    video.classList.add('rot180');
  } else if (S.rot === 270) {
    video.classList.add('rot270');
    video.style.setProperty('--rot-scale', String(stage.clientHeight / Math.max(1, stage.clientWidth)));
  }
  showOsd(`画面旋转 ${S.rot}°`);
}

// 全屏
$('#btnFs').addEventListener('click', toggleFullscreen);
$('#btnWebFs').addEventListener('click', toggleWebFs);
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else stage.requestFullscreen().catch(() => {});
}
function toggleWebFs() {
  document.documentElement.classList.toggle('is-webfs');
  showOsd(document.documentElement.classList.contains('is-webfs') ? '网页全屏' : '退出网页全屏');
}
document.addEventListener('fullscreenchange', () => {
  $('#btnFs').classList.toggle('active', !!document.fullscreenElement);
});

// 单击 / 双击
video.addEventListener('click', () => togglePlay());
video.addEventListener('dblclick', toggleFullscreen);

// 控制条自动隐藏
let hideTimer = 0;
function pokeUI() {
  $('#ctrls').classList.remove('away');
  stage.classList.remove('hide-cursor');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!video.paused && !dragging && $$('.ctx-menu:not(.hidden)').length === 0) {
      $('#ctrls').classList.add('away');
      stage.classList.add('hide-cursor');
    }
  }, 2800);
}
stage.addEventListener('mousemove', pokeUI);
stage.addEventListener('mousedown', pokeUI);
pokeUI();

// ===================== 侧栏 =====================
$('#btnPanel').addEventListener('click', () => $('#sidePanel').classList.toggle('away'));
$('#btnLocate').addEventListener('click', locateCurrentEp);

function renderSidePanel() {
  const body = $('#sideBody');
  body.innerHTML = '';
  const line = currentLine();
  const vod = S.vod || {};
  $('#sideTitle').textContent = line ? `选集 · 共 ${line.eps.length} 集` : '选集';

  // ---- 影片信息：海报 / 片名 / 来源 / 收藏 ----
  const siteLabel = S.siteName || S.siteKey || '';
  const favActive = store.isFavorite(S.siteKey, S.vodId);
  const meta = el('div', { class: 'side-meta' },
    el('div', { class: 'sm-poster' }, (() => {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = vod.vod_pic || '';
      img.alt = vod.vod_name || '';
      attachImgFade(img);
      return img;
    })()),
    el('div', { class: 'sm-info' },
      el('div', { class: 'sm-name', title: vod.vod_name || '' }, vod.vod_name || '未知影片'),
      el('div', { class: 'sm-src' },
        el('span', { class: 'badge acc', title: '资源来源：' + siteLabel }, '来源 · ' + siteLabel),
        el('button', {
          class: `sm-fav ${favActive ? 'active' : ''}`,
          title: favActive ? '取消收藏' : '加入收藏',
          onclick: toggleSideFav
        }, favActive ? '★' : '☆')
      )
    )
  );
  body.append(meta);

  // ---- 简介（点击展开/收起）----
  if (vod.vod_content) {
    body.append(el('div', {
      class: 'sm-desc', title: '点击展开 / 收起',
      onclick: (e) => e.currentTarget.classList.toggle('expanded')
    }, String(vod.vod_content).replace(/<[^>]+>/g, '').trim()));
  }

  // ---- 网盘分享链接（复制按钮在标题行右侧，链接独占一行避免挤压）----
  const ep = currentEp();
  if (ep) {
    const share = decodePanShare(ep.id);
    if (share) {
      body.append(el('div', { class: 'cm-note', style: { background: 'var(--bg-2)', borderRadius: '8px', padding: '10px', marginBottom: '10px' } },
        el('div', { class: 'row', style: { marginBottom: '6px' } },
          el('span', { style: { fontWeight: '600' } }, `${share.provider.toUpperCase()} 网盘分享`),
          el('span', { style: { flex: '1' } }),
          el('button', { class: 'btn sm', onclick: () => {
            navigator.clipboard.writeText(share.url).then(() => toast('链接已复制', 'ok')).catch(() => {});
          } }, '复制')),
        el('a', { href: share.url, target: '_blank', style: { fontSize: '12px', wordBreak: 'break-all' } }, share.url)));
    }
  }

  // ---- 线路 ----
  if (S.lines.length > 1) {
    const chips = el('div', { class: 'line-chips' });
    S.lines.forEach((l, li) => {
      chips.append(el('button', {
        class: `chip ${li === S.lineIndex ? 'active' : ''}`,
        title: `切换到线路：${l.name}`,
        onclick: () => selectEp(li, 0, 0)
      }, l.name));
    });
    body.append(chips);
  }

  // ---- 选集：名字长 → 单列一行一个；短 → 一行多个；悬停显示完整名字 ----
  if (!line) {
    body.append(el('div', { class: 'cm-note' }, '暂无选集数据'));
    return;
  }
  const isLong = line.eps.some(e2 => e2.name.length > 12);
  const grid = el('div', { class: `ep-list ${isLong ? 'single' : ''}` });
  line.eps.forEach((e2, ei) => {
    const chip = el('button', {
      class: `ep-chip ${ei === S.epIndex ? 'playing' : ''}`,
      title: e2.name,           // 悬停显示完整集名
      onclick: () => selectEp(S.lineIndex, ei, 0)
    }, e2.name);
    if (ei === S.epIndex) chip.dataset.current = '1';
    grid.append(chip);
  });
  body.append(grid);
}

/** 播放器内收藏切换（只更新星星，不重建面板，保留选区滚动位置） */
function toggleSideFav() {
  const added = store.toggleFavorite({
    vodId: S.vodId,
    vodName: (S.vod && S.vod.vod_name) || '',
    vodPic: (S.vod && S.vod.vod_pic) || '',
    siteKey: S.siteKey, siteName: S.siteName
  });
  store.broadcast('fav-updated', {});
  const btn = $('#sideBody .sm-fav');
  if (btn) {
    btn.classList.toggle('active', added);
    btn.textContent = added ? '★' : '☆';
    btn.title = added ? '取消收藏' : '加入收藏';
  }
  toast(added ? '已加入收藏' : '已取消收藏', 'ok', 1400);
}

function locateCurrentEp() {
  const cur = $('#sideBody .ep-chip[data-current]');
  if (cur) {
    cur.scrollIntoView({ block: 'center' });
    cur.classList.remove('flash');
    void cur.offsetWidth;
    cur.classList.add('flash');
  }
}

// ===================== 快捷键 =====================
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (/input|textarea/i.test(tag || '')) return;
  // 带 Ctrl/Alt/Meta 的组合键不抢：Ctrl+C 复制、Ctrl+S 保存等系统习惯
  // 操作不再误触单键快捷键（此前 Ctrl+C 会调出字幕菜单，实测反馈）
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  pokeUI();
  switch (e.key) {
    case ' ': case 'k': case 'K':
      e.preventDefault();
      if (!$('#startOverlay').classList.contains('hidden')) video.play().catch(() => {});
      else if (!$('#endedOverlay').classList.contains('hidden')) $('#btnReplay').click();
      else togglePlay();
      break;
    case 'ArrowLeft': video.currentTime = Math.max(0, video.currentTime - 5); showOsd('快退 5s'); break;
    case 'ArrowRight': video.currentTime = video.currentTime + 5; showOsd('快进 5s'); break;
    case 'ArrowUp': e.preventDefault(); setVolume(video.volume + 0.1); showOsd(`音量 ${Math.round(video.volume * 100)}%`); break;
    case 'ArrowDown': e.preventDefault(); setVolume(video.volume - 0.1); showOsd(`音量 ${Math.round(video.volume * 100)}%`); break;
    case 'n': case 'N': nextEpisode(true); break;
    case 'p': case 'P': prevEpisode(); break;
    case 'f': case 'F': toggleFullscreen(); break;
    case 'a': case 'A': if (S.audioTracks.length >= 2) cycleAudioTrack(); break;
    case 'm': case 'M': setVolume(video.muted || video.volume === 0 ? 0.8 : 0); break;
    case 't': case 'T': danmuSet(!danmuCfg.on); break;
    case 's': case 'S': takeScreenshot(); break;
    case 'r': case 'R': rotate(); break;
    case 'w': case 'W': toggleWebFs(); break;
    case 'i': case 'I': $('#btnPip').click(); break;
    case 'd': case 'D': downloadCurrent(); break;
    case 'e': case 'E': $('#sidePanel').classList.toggle('away'); break;
    case 'Escape':
      if ($$('.ctx-menu:not(.hidden)').length) closeMenus();
      else if (document.documentElement.classList.contains('is-webfs')) toggleWebFs();
      break;
  }
});

function downloadCurrent() {
  const raw = currentRawUrl();
  const ep = currentEp();
  if (!raw) return;
  if (/\.m3u8/i.test(raw)) { toast('HLS 直播流不支持下载', 'err'); return; }
  const m = raw.match(/\.(mp4|mkv|ts|flv|webm|mov|m4v)(\?|$)/i);
  if (!m) { toast('仅支持直链视频下载（mp4/mkv 等）', 'err'); return; }
  const a = document.createElement('a');
  a.href = S.curProxyBase;
  a.download = `${ep ? ep.name.replace(/[\\/:*?"<>|#]/g, '') : 'video'}.${m[1].toLowerCase()}`;
  a.click();
}

// ===================== 启动 =====================
// ===================== 线路优选（按已登录网盘） =====================
// 线路名 → 网盘 provider 键（与设置中心 /api/status 的 providers 对齐）
const LINE_PAN_MAP = [
  [/夸克|quark/i, 'quark'],
  [/UC|uc网盘/i, 'uc'],
  [/115/i, 'pan115'],
  [/百度|baidu/i, 'baidu'],
  [/天翼|189/i, 'pan189'],
  [/移动|139/i, 'new139'],
  [/123/i, 'pan123'],
  [/迅雷|thunder/i, 'thunder'],
  [/光鸭|guangya/i, 'guangya'],
];
let _panLoginCache = null;   // { at, set } 已登录 provider 集合
async function panLoginSet() {
  if (_panLoginCache && Date.now() - _panLoginCache.at < 600000) return _panLoginCache.set;
  const set = new Set();
  try {
    const r = await safeFetchJson('/website/api/status', null, 8000);
    const provs = (r && r.data && r.data.providers) || {};
    for (const [k, v] of Object.entries(provs)) {
      if (v && v.login) set.add(k);
    }
  } catch (e) { /* 状态拿不到就不排序（保持原顺序） */ }
  _panLoginCache = { at: Date.now(), set };
  return set;
}
/**
 * 已登录网盘线路排前、未登录网盘线路殿后，其余居中；组内保持原顺序。
 * 站点线路第 0 条常是未登录的网盘（如 115），点开即失败——优选后
 * 默认线路就是已登录网盘（如夸克/百度），符合"哪个网盘的资源用哪个网盘的 cookie"。
 */
async function preferLinesByLogin(lines) {
  if (!lines || lines.length <= 1) return lines;
  const loggedIn = await panLoginSet();
  if (!loggedIn.size) return lines;
  const rank = (line) => {
    for (const [re, prov] of LINE_PAN_MAP) {
      if (re.test(line.name || '')) return loggedIn.has(prov) ? 0 : 2;
    }
    return 1;   // 非网盘线路（抖音专线等）
  };
  return lines
    .map((l, i) => ({ l, i, r: rank(l) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.l);
}

async function bootstrap() {  window.__bootDone = true;
  initAppearanceSync();   // 主题色/背景/动效开关与主界面一致并实时跟随
  extAudioHookVideo();    // EAC3/DTS 本地解码的视频事件联动
  danmu.enabled = danmuCfg.on;
  danmu.speed = danmuCfg.speed;
  danmu.scale = danmuCfg.scale;
  danmuLayer.style.opacity = danmuCfg.on ? String(danmuCfg.opacity) : '0';
  $('#btnDanmu').classList.toggle('active', danmuCfg.on);
  danmu.start();
  applyRate();
  setVolume(0.9);

  if (payload.mode === 'detail') {
    setLoadText('正在获取选集…');
    let data = null;
    try {
      // 站点偶发限流/超时（引擎上游 25s 超时、主进程响应丢失等，实测同请求
      // 稍后重放即恢复）：瞬时类失败（fetch 抛错或引擎 {error:"…超时…"}）
      // 自动重试一次再定论；明确的资源类错误（资源失效等）不重试、如实上报
      const TRANSIENT = /超时|abort|network|econn|socket|fetch/i;
      const fetchDetail = () => safeFetchJson(payload.detailUrl, { id: payload.vodId }, 60000);
      let transientErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          setLoadText('站点响应较慢，自动重试中…');
          await new Promise(r => setTimeout(r, 2500));
        }
        try {
          data = await fetchDetail();
          if (data && data.error && TRANSIENT.test(String(data.error))) { transientErr = String(data.error); continue; }
          transientErr = null;
          break;
        } catch (e1) {
          if (!TRANSIENT.test(String(e1.message || e1))) throw e1;
          transientErr = String(e1.message || e1);
        }
      }
      if (transientErr) throw new Error(transientErr);
      // 引擎明确错误必须如实透出：原实现把 {error:"九七未返回分享链接…"}
      // 吞成通用「未获取到影片详情」，掩盖了真实原因（实测反馈）
      if (data && data.error) throw new Error(String(data.error));
      const vod = (data.list || [])[0];
      if (!vod) throw new Error((data && data.msg) || '未获取到影片详情');
      // 分享播放模式下以友好名称覆盖返回的链接名
      S.vod = { ...S.vod, ...vod, vod_name: payload.vodName || vod.vod_name || S.vod.vod_name };
      S.lines = parseLines(vod);
      if (!S.lines.length) {
        // 站点页面偶发限流/反爬变体会产出 metadata-only 详情（实测同一部
        // 片半小时内忽有忽无，重放即恢复）——等 2.5s 重拉一次再定论
        // （引擎侧已不缓存无选集的详情，此处重试必走真实上游）
        await new Promise(r => setTimeout(r, 2500));
        const data2 = await safeFetchJson(payload.detailUrl, { id: payload.vodId }, 60000);
        const vod2 = data2 && Array.isArray(data2.list) && data2.list[0];
        if (data2 && data2.error) throw new Error(String(data2.error));
        if (vod2) {
          S.vod = { ...S.vod, ...vod2, vod_name: payload.vodName || vod2.vod_name || S.vod.vod_name };
          S.lines = parseLines(vod2);
        }
      }
      if (!S.lines.length) {
        logDiag({ event: 'detail_fail', msg: '详情重试后仍无选集（站点页面可能临时限流/反爬或已改版）', site: S.siteKey || '', siteName: S.siteName || '', vod: (S.vod && S.vod.vod_name) || '', vodId: S.vodId || '', detailUrl: payload.detailUrl || '', resp: data || null });
        return fatal('站点详情未返回选集：站点页面可能临时限流或已改版，请稍后重试，或重新搜索本片/更换站点');
      }
      // 线路优选：已登录网盘的线路排前（哪个网盘的资源用哪个网盘的 cookie），
      // 未知/免登录线路居中，未登录网盘线路殿后；同组内保持站点原始顺序
      S.lines = await preferLinesByLogin(S.lines);
      // 续播决策：payload.resume > 本地历史 > 第一集
      let resume = payload.resume || null;
      if (!resume) {
        const h = store.getHistory().find(x => x.vodId === payload.vodId && x.siteKey === payload.siteKey);
        if (h && h.currentTime > 5 && (!h.duration || h.currentTime < h.duration - 60)) {
          if (S.lines[h.lineIndex] && S.lines[h.lineIndex].eps[h.epIndex]) resume = h;
        }
      }
      if (resume) {
        // 先按线路名定位（线路优选可能调整了顺序），找不到再退回记录的下标
        let li = resume.lineIndex || 0;
        if (resume.lineName) {
          const byName = S.lines.findIndex(l => l.name === resume.lineName);
          if (byName >= 0) li = byName;
        }
        // payload.resume 不经校验（与本地历史不同）：源刷新后线路/集数可能
        // 对不上，直接 selectEp 会命中守卫提前 return，播放器死在加载占位
        // ——校验失败回落第一集，保证永远能开播
        // 续播点两个字段都认：主窗构造的载荷带 startSeek（app.js
        // openPlayerForVod/resumeFromHistory），本地历史带 currentTime——
        // 只读 currentTime 会恒取 undefined，提示恒显「0:00」且从头播
        const seek = Math.floor(resume.startSeek ?? resume.currentTime ?? 0) || 0;
        const ei = resume.epIndex || 0;
        if (S.lines[li] && S.lines[li].eps[ei]) {
          S.lineIndex = li; S.epIndex = ei;
          if (seek > 5) {
            // 与本地历史同一阈值：位置过小视同从头播，不再弹「（0:00）」
            // 先 selectEp（doSelect 同步前缀会清 S.resumeNote），再暂存提示，
            // 真正起播时才在舞台正中展示（提前弹会被加载罩层盖住）
            selectEp(S.lineIndex, S.epIndex, seek, false);
            S.resumeNote = `已从上次位置继续（${fmtTime(seek)}）`;
          } else {
            selectEp(S.lineIndex, S.epIndex, 0, false);
          }
        } else {
          selectEp(0, 0, 0, false);
        }
      } else {
        selectEp(0, 0, 0, false);
      }
    } catch (e) {
      logDiag({ event: 'detail_fail', msg: String(e.message || e), site: S.siteKey || '', siteName: S.siteName || '', vod: payload.vodName || '', vodId: payload.vodId || '', detailUrl: payload.detailUrl || '', resp: data || null });
      fatal(`选集获取失败：${e.message || e}`);
    }
  } else {
    if (!S.lines.length) {
      // 只有 ep 无 lines → 拉详情
      const ok = await refreshLinesFromDetail();
      if (!ok) return fatal('缺少选集数据');
    }
    selectEp(S.lineIndex, S.epIndex, S.startSeek || 0, false);
  }

  // spider init 预热
  if (payload.initUrl) safeFetchJson(payload.initUrl, {}, 15000).catch(() => {});
}

if (payloadValid) bootstrap();
