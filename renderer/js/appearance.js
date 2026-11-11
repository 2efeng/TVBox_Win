/**
 * TVBox Win — 外观设置共享模块（index / player / settings 三窗口统一）
 * 主界面（app.js）负责编辑与面板交互；
 * player / settings 启动时调用 initAppearanceSync() 应用 + 监听跨窗口实时同步。
 */
import * as store from './store.js';

export const AP_DEFAULTS = {
  cardW: 158, gap: 16, radius: 8,
  accent: '', bg: 'default', view: 'poster',
  showSub: true, hoverLift: true, anim: true
};
/** 默认强调色 = 无彩度「放映白」（胶片暗房方向：海报与影像是画面里唯一的颜色） */
export const AP_DEFAULT_ACCENT = '#e8e4da';
/** 浅色背景下的默认强调色 = Apple 蓝按钮色（放映白在白底上不可见） */
export const AP_LIGHT_ACCENT = '#0071e3';
export const AP_ACCENTS = [
  { v: '',        name: '放映白（默认）' },
  { v: '#4f9cff', name: '蓝' },
  { v: '#22c3a6', name: '青' },
  { v: '#3ddc97', name: '绿' },
  { v: '#fb923c', name: '橙' },
  { v: '#f472b6', name: '粉' },
  { v: '#f87171', name: '红' },
  { v: '#fbbf24', name: '金' }
];
// 背景风格仅保留：淡白 light / 暗黑 default（无类）/ 纯黑 black；
// 'default' 不挂类，其余历史值（navy/graphite/pine/wine/cocoa）已下架
export const AP_BGS = ['light', 'black'];
const AP_BG_VALID = new Set(['light', 'default', 'black']);

export function getAppearanceState() {
  const ap = { ...AP_DEFAULTS, ...(store.getAppearance() || {}) };
  // 历史外观值迁移：已下架的彩色背景回落到暗黑
  if (!AP_BG_VALID.has(ap.bg)) ap.bg = 'default';
  return ap;
}

/** 按相对亮度反算强调色填充上应使用的文字色（浅色 accent 用深字，修掉"金色白字低对比"旧病） */
export function onAccentText(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = n >> 16 & 255, g = n >> 8 & 255, b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.55 ? '#17150f' : '#f3efe6';
}

/** 把外观状态落到当前文档（CSS 变量 + body class） */
export function applyAppearance(apState) {
  const r = document.documentElement.style;
  r.setProperty('--card-w', `${apState.cardW}px`);
  r.setProperty('--card-gap', `${apState.gap}px`);
  r.setProperty('--card-radius', `${apState.radius}px`);
  // 强调色一律实色填充；未选色时按背景取默认（深底=放映白 / 浅底=Apple 蓝）
  const acc = apState.accent || (apState.bg === 'light' ? AP_LIGHT_ACCENT : AP_DEFAULT_ACCENT);
  r.setProperty('--accent', acc);
  r.setProperty('--on-accent', onAccentText(acc));
  r.setProperty('--accent-soft', `color-mix(in srgb, ${acc} 14%, transparent)`);
  r.setProperty('--grad', acc);
  const b = document.body.classList;
  b.toggle('ap-list', apState.view === 'list');
  for (const bg of AP_BGS) b.toggle(`ap-bg-${bg}`, apState.bg === bg);
  b.toggle('hide-sub', !apState.showSub);
  b.toggle('no-lift', !apState.hoverLift);
  b.toggle('no-anim', !apState.anim);
  // WCO 原生标题栏跟随明暗（Electron IPC；浏览器预览下安全跳过）
  if (window.tvboxNative && window.tvboxNative.setTitleBarTheme) {
    try { window.tvboxNative.setTitleBarTheme(apState.bg === 'light' ? 'light' : 'dark'); } catch (e) {}
  }
}

/** 保存并广播（主界面编辑路径调用；其他窗口监听后实时跟随） */
export function saveAndBroadcastAppearance(apState) {
  store.saveAppearance(apState);
  store.broadcast('appearance-changed', {});
}

/**
 * 非主窗口启动时调用：立即应用当前外观 + 监听主窗口的修改广播。
 * 注意 store.onBroadcast 是单 handler 覆盖式 —— 调用方若还需要自己的
 * broadcast 分发，请改用 initAppearanceSync(handledElsewhere) 返回的
 * 订阅方式，或在外层 handler 里自行处理 appearance-changed。
 */
export function initAppearanceSync() {
  applyAppearance(getAppearanceState());
  store.onBroadcast(({ type }) => {
    if (type === 'appearance-changed') applyAppearance(getAppearanceState());
  });
}
