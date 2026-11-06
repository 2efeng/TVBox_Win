/**
 * TVBox Win — 外观设置共享模块（index / player / settings 三窗口统一）
 * 主界面（app.js）负责编辑与面板交互；
 * player / settings 启动时调用 initAppearanceSync() 应用 + 监听跨窗口实时同步。
 */
import * as store from './store.js';

export const AP_DEFAULTS = {
  cardW: 158, gap: 16, radius: 12,
  accent: '', bg: 'default', view: 'poster',
  showSub: true, hoverLift: true, anim: true
};
export const AP_ACCENTS = [
  { v: '',        name: '默认紫' },
  { v: '#4f9cff', name: '蓝' },
  { v: '#22c3a6', name: '青' },
  { v: '#3ddc97', name: '绿' },
  { v: '#fb923c', name: '橙' },
  { v: '#f472b6', name: '粉' },
  { v: '#f87171', name: '红' },
  { v: '#fbbf24', name: '金' }
];
export const AP_BGS = ['black', 'navy', 'graphite', 'pine', 'wine', 'cocoa'];

export function getAppearanceState() {
  return { ...AP_DEFAULTS, ...(store.getAppearance() || {}) };
}

/** 把外观状态落到当前文档（CSS 变量 + body class） */
export function applyAppearance(apState) {
  const r = document.documentElement.style;
  r.setProperty('--card-w', `${apState.cardW}px`);
  r.setProperty('--card-gap', `${apState.gap}px`);
  r.setProperty('--card-radius', `${apState.radius}px`);
  if (apState.accent) {
    r.setProperty('--accent', apState.accent);
    r.setProperty('--accent-soft', `color-mix(in srgb, ${apState.accent} 16%, transparent)`);
    r.setProperty('--accent-2', `color-mix(in srgb, ${apState.accent} 55%, #4f9cff)`);
    r.setProperty('--grad', `linear-gradient(135deg, ${apState.accent} 0%, color-mix(in srgb, ${apState.accent} 55%, #4f9cff) 100%)`);
  } else {
    for (const k of ['--accent', '--accent-soft', '--accent-2', '--grad']) r.removeProperty(k);
  }
  const b = document.body.classList;
  b.toggle('ap-list', apState.view === 'list');
  for (const bg of AP_BGS) b.toggle(`ap-bg-${bg}`, apState.bg === bg);
  b.toggle('hide-sub', !apState.showSub);
  b.toggle('no-lift', !apState.hoverLift);
  b.toggle('no-anim', !apState.anim);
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
