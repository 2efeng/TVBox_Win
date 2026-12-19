import { $, toast } from '../ui.js';
import * as store from '../store.js';
import { barControls, titleControls, controlOptions } from './control-options.js';

export function initControlBar({ stage, video, isDragging, cancelDrag }) {
  const bar = $('#ctrls'), osd = $('#osd');
  let options, idleTimer, osdTimer;

  function showOsd(text) {
    if (!options.osd) return;
    osd.textContent = text;
    osd.classList.remove('hidden');
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => osd.classList.add('hidden'), options.osdDelay * 1000);
  }

  function pokeUI() {
    clearTimeout(idleTimer);
    bar.classList.remove('away');
    stage.classList.remove('hide-cursor');
    if (video.paused && options.keepPaused) return;
    idleTimer = setTimeout(() => {
      if (isDragging() || $('#volSlider:active') || $('.ctx-menu:not(.hidden)')) return;
      bar.classList.toggle('away', options.mode === 'auto');
      stage.classList.toggle('hide-cursor', !video.paused);
    }, options.delay * 1000);
  }

  function apply() {
    const previous = options;
    options = controlOptions(store.getSettings().playerControls);
    // 用 E 临时开合后，改动其他选项时应保留面板的当前状态。
    if (previous?.showPlaylist !== options.showPlaylist) $('#sidePanel').classList.toggle('away', !options.showPlaylist);
    const hideBar = options.mode === 'hidden';
    if (hideBar || options.hidden.includes('progressWrap')) cancelDrag();
    bar.classList.toggle('control-off', hideBar);
    for (const [id] of [...barControls, ...titleControls]) {
      $('#' + id).classList.toggle('control-off', options.hidden.includes(id));
    }
    for (const [button, menu] of [['btnSub', 'subMenu'], ['btnAudio', 'audioMenu'], ['btnSpeed', 'speedMenu'], ['btnQuality', 'qualityMenu']]) {
      if (hideBar || options.hidden.includes(button)) {
        $('#' + menu).classList.add('hidden');
        if (button === 'btnQuality') $('#btnQuality').setAttribute('aria-expanded', 'false');
      }
    }
    if (!options.osd) {
      clearTimeout(osdTimer);
      osd.classList.add('hidden');
    } else if (previous?.osdDelay !== options.osdDelay && !osd.classList.contains('hidden')) {
      showOsd(osd.textContent);
    }
    pokeUI();
  }

  $('#btnControls').onclick = async () => {
    try {
      if (window.tvboxNative) await window.tvboxNative.openSettings('controls');
      else window.open('/settings#tab=controls');
    } catch (e) { toast('无法打开播放控制设置，' + e.message, 'err'); }
  };
  stage.addEventListener('mousemove', pokeUI);
  stage.addEventListener('mousedown', pokeUI);
  bar.addEventListener('focusin', pokeUI);
  $('#volSlider').addEventListener('lostpointercapture', pokeUI);
  video.addEventListener('play', pokeUI);
  video.addEventListener('pause', pokeUI);
  document.addEventListener('fullscreenchange', pokeUI);
  store.onBroadcast(({ type }) => {
    if (type === 'player-controls-changed') apply();
  });
  apply();
  return { pokeUI, showOsd };
}
