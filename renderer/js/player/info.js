import { $, el, toast } from '../ui.js';

export function infoPanel(video, state, details, onOffset) {
  const panel = $('#playInfo');
  const data = el('div', { class: 'info-rows' });
  const close = el('button', { class: 'btn sm', onclick: () => toggle() }, '关闭');
  const sub = el('input', { type: 'number', min: -15, max: 15, step: 0.1, title: '正值延后显示' });
  const audio = el('input', { type: 'number', min: -3, max: 3, step: 0.1, title: '仅适用于 FFmpeg 本地音频，正值延后播放' });
  panel.append(el('div', { class: 'row' }, el('strong', { class: 'grow' }, '播放信息'), close), data,
    el('label', {}, '字幕延时（秒）', sub), el('label', {}, '本地音频延时（秒）', audio));
  for (const [key, input] of [['subOffset', sub], ['audioOffset', audio]]) {
    input.onchange = () => {
      const n = Math.max(+input.min, Math.min(+input.max, +input.value || 0));
      input.value = n;
      onOffset(key, n);
    };
  }
  let lastTransfer, speed, timer, cache = 0, frames, frameTime, fps = 0;
  async function update() {
    const q = video.getVideoPlaybackQuality();
    const t = performance.now();
    if (frameTime && t - frameTime >= 500) fps = Math.max(0, (q.totalVideoFrames - frames) * 1000 / (t - frameTime));
    frames = q.totalVideoFrames; frameTime = t;
    const d = details();
    const decoded = (video.webkitVideoDecodedByteCount || 0) + (video.webkitAudioDecodedByteCount || 0);
    const stallMs = (state.stallMs || 0) + (state.stallAt != null ? t - state.stallAt : 0);
    const rows = [
      ['播放线路', d.line || '—'],
      ['封装', state.hlsMode ? 'HLS' : state.mediaContainer?.toUpperCase() || '自动'],
      ['视频', [d.codec, video.videoWidth ? video.videoWidth + ' × ' + video.videoHeight : '—'].filter(Boolean).join(' · ')],
      ['实时帧率', fps.toFixed(1) + ' fps'],
      ['丢帧 / 总帧', q.droppedVideoFrames + ' / ' + q.totalVideoFrames],
      ['音轨', state.audioTracks?.[Math.max(0, state.audioIdx)]?.codec || '默认'],
      ['音频输出', state.remuxActive ? '原画 · FFmpeg AAC' : d.local ? 'FFmpeg · PCM' : '系统解码'],
      ['字幕', d.sub || '关闭'],
      ['已缓冲', Math.max(0, d.buffered - video.currentTime).toFixed(1) + ' 秒'],
      ['网关流量', speed == null ? '采样中' : speed.toFixed(2) + ' MiB/s'],
      ['卡顿', (state.stalls || 0) + ' 次 · ' + (stallMs / 1000).toFixed(1) + ' 秒'],
      ['视频首帧', state.frameMs ? (state.frameMs / 1000).toFixed(2) + ' 秒' : '—'],
      ['网关流缓存', (cache / 1048576).toFixed(1) + ' MiB'],
      ['已解码数据', (decoded / 1048576).toFixed(1) + ' MiB'],
      ['线路解析', state.resolveMs != null ? (state.resolveMs / 1000).toFixed(2) + ' 秒' + (state.fromCache ? ' · 缓存' : '') : '—'],
      ['媒体加载', state.mediaMs != null ? (state.mediaMs / 1000).toFixed(2) + ' 秒' : '—'],
      ['点击到可播放', state.startMs != null ? (state.startMs / 1000).toFixed(2) + ' 秒' : '加载中']
    ];
    data.replaceChildren(...rows.map(([a, b]) => el('div', {}, el('span', {}, a), el('strong', {}, b))));
    audio.disabled = !d.local;
    if (document.activeElement !== sub) sub.value = state.trackPrefs?.subOffset || 0;
    if (document.activeElement !== audio) audio.value = state.trackPrefs?.audioOffset || 0;
    try {
      const info = await (await fetch('/api/stream/cache-info')).json();
      cache = info.bytes;
      if (lastTransfer && t > lastTransfer.t) speed = (info.streamBytes - lastTransfer.bytes) * 1000 / (t - lastTransfer.t) / 1048576;
      lastTransfer = { bytes: info.streamBytes, t };
    } catch {}
  }
  function toggle() {
    panel.classList.toggle('hidden');
    clearInterval(timer);
    if (!panel.classList.contains('hidden')) {
      frameTime = 0; lastTransfer = null; speed = null; fps = 0;
      update(); timer = setInterval(update, 1000);
    }
  }
  $('#btnInfo').onclick = toggle;
  const pin = $('#btnPin');
  if (window.tvboxNative?.pin) pin.onclick = async() => {
    const active = await window.tvboxNative.pin();
    pin.textContent = active ? '取消置顶' : '置顶';
    toast(active ? '窗口已置顶' : '已取消置顶');
  };
  else pin.hidden = true;
  return toggle;
}
