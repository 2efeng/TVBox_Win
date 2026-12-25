// 每项的首字段对应播放器里的元素 ID。只接受清单内的 ID，旧备份不会隐藏新加的功能。
export const barControls = [
  ['progressWrap', '进度条'], ['pgBuffer', '缓冲进度'], ['pgTip', '时间预览'], ['timeLabel', '播放时间'],
  ['btnPlay', '播放 / 暂停', '空格'], ['btnPrev', '上一集', 'P'], ['btnNext', '下一集', 'N'], ['volWrap', '音量', 'M'],
  ['btnAudio', '音轨', 'A'], ['btnSub', '字幕', 'C'], ['btnQuality', '清晰度'], ['btnSpeed', '倍速'], ['btnPip', '画中画', 'I'],
  ['btnView', '画面比例与翻转', 'V'], ['btnShot', '截图', 'S'], ['btnRotate', '旋转', 'R'], ['btnWebFs', '网页全屏', 'W'], ['btnFs', '全屏', 'F']
];
export const titleControls = [
  ['btnPin', '置顶'], ['btnInfo', '播放信息', 'Q'], ['btnSkipSegments', '片头片尾'],
  ['btnPanel', '剧集', 'E'], ['btnControls', '播放控制']
];
const ids = [...barControls, ...titleControls].map(([id]) => id);

function seconds(value, fallback) {
  return Number.isFinite(value) ? Math.max(0.5, Math.min(60, Math.round(value * 10) / 10)) : fallback;
}

export function controlOptions(value) {
  return {
    mode: ['auto', 'always', 'hidden'].includes(value?.mode) ? value.mode : 'auto',
    delay: seconds(value?.delay, 2.8),
    keepPaused: value?.keepPaused !== false,
    showPlaylist: value?.showPlaylist !== false,
    osd: value?.osd !== false,
    osdDelay: seconds(value?.osdDelay, 1.4),
    hidden: Array.isArray(value?.hidden) ? ids.filter(id => value.hidden.includes(id)) : []
  };
}
