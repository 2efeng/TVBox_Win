import { $ } from '../ui.js';
import * as store from '../store.js';

// ===================== 暂停后台预缓冲 =====================
// 默认链路暂停后不再加载缓存：hls.js 缓冲到播放位置 +30s（默认
// maxBufferLength）即停；直连文件由 Chromium 原生拉流，暂停后引擎主动停止
// 下载。此处补齐「暂停时后台预缓冲」（settings.pausePrebuffer 可关）：
//   - HLS：暂停时动态调大 hls.js 缓冲上限（hls.config 为组件共享引用，运行
//     时改写即时生效），让它继续向前拉 N 分钟；恢复播放还原（已缓冲数据保留）
//   - 直连文件：让网关代拉（/api/stream/prefetch/*，按段落入本地字节缓存），
//     续播/前跳进入已预取区间本地 206 秒出；进度条以浅青色段显示预取前沿
export function createPrebuffer({ video, S, instanceId, getHls, updateProgressUI }) {
  let hlsSavedCfg = null;
  const cacheLimit = () => ({ low: 64, balanced: 192, high: 480 }[store.getSettings().cacheMode] || 192) * 1024 * 1024;
  const prefetchURL = (action, task = pb.task) => '/api/stream/prefetch/' + action + '?owner=' + instanceId + '&task=' + task;
  const pb = { task: '', timer: 0, epoch: 0, refined: false };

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
    const hls = getHls();
    if (!hls) return;
    if (!hlsSavedCfg) hlsSavedCfg = {
      maxBufferLength: hls.config.maxBufferLength,
      maxMaxBufferLength: hls.config.maxMaxBufferLength,
      maxBufferSize: hls.config.maxBufferSize
    };
    const sec = pbSeconds();
    hls.config.maxBufferLength = sec;
    hls.config.maxMaxBufferLength = sec + 60;
    hls.config.maxBufferSize = Math.min(320000000, cacheLimit());
  }

  function pbHlsRestore() {
    const hls = getHls();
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
    if (pb.task) fetch(prefetchURL('stop'), { method: 'POST', keepalive: true }).catch(() => {});
    pb.task = '';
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
    const gen = S.gen, myEpoch = ++pb.epoch;
    const task = pb.task = crypto.randomUUID();
    pb.refined = false;
    try {
      const r = await fetch(prefetchURL('start', task), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url, headers,
          fromRatio: pbBufferedEndSec() / d,
          capBytes: 64 * 1024 * 1024   // 起步上限，拿到总长后按码率精调（pbDirectTick）
        })
      });
      if (gen !== S.gen || myEpoch !== pb.epoch) {
        // 期间已换流/恢复播放：立刻撤掉刚挂上的任务
        fetch(prefetchURL('stop', task), { method: 'POST' }).catch(() => {});
        return;
      }
      if (!r.ok || !(await r.json()).ok || task !== pb.task) return;
      if (!pb.timer) pb.timer = setInterval(pbTick, 1000);
    } catch (e) { /* 网关不可达：静默 */ }
  }

  async function pbDirectTick() {
    const gen = S.gen;
    try {
      const task = pb.task; if (!task) return;
      const r = await fetch(prefetchURL('status', task));
      if (gen !== S.gen) return;
      const st = await r.json();
      if (gen !== S.gen || task !== pb.task) return;
      // 码率精调：总长已知后按 设置时长 × 码率 重设预取上限（一次性）
      const d = video.duration;
      if (!pb.refined && st.total > 0 && isFinite(d) && d > 0) {
        pb.refined = true;
        const cap = Math.round(pbSeconds() * (st.total / d));
        fetch(prefetchURL('cap', task), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ capBytes: Math.max(16 * 1024 * 1024, Math.min(cap, cacheLimit())) })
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
    if (S.hlsMode && getHls()) pbHlsBoost();
    else if (!S.hlsMode) pbDirectStart();
    if (!pb.timer) pb.timer = setInterval(pbTick, 1000);
  }
  video.addEventListener('pause', onPausePrebuffer);
  video.addEventListener('play', () => pbStopAll());
  video.addEventListener('seeked', () => {
    // 暂停中拖动：原预取区间已不在新位置前方，换到新位置重启（HLS 由 hls.js
    // 按调大后的缓冲上限自动跟到新位置，无需处理）
    if (video.paused && !video.ended && S.canplayed && pbEnabled() && !S.hlsMode) pbDirectStart();
  });
  window.addEventListener('pagehide', pbStopAll);
  return { stop: pbStopAll, bufferedEnd: pbBufferedEndSec, restoreHls: pbHlsRestore };
}
