// 设置中心入口：页签、应用开关、订阅与服务状态。各业务页签独立绑定控件。
import { confirmAction, $, $$, el, toast, fmtWhen } from './ui.js';
import * as store from './store.js';
import { bindSourceImport, sourceDescription } from './source-import.js';
import { openPanSourceDialog } from './pan-source.js';
import { initPreferences } from './settings/preferences.js';
import { initAppearanceSync } from './appearance.js';
import { api, busyAction } from './settings/api.js';
import { refreshPans } from './settings/accounts.js';
import { refreshSites, refreshSettingsRows, refreshEmby } from './settings/sites.js';
import { refreshWebdav } from './settings/backup.js';
import { renderAbout } from './settings/updates.js';
import { initParseSettings, refreshParses } from './settings/parses.js';
import { logInfo } from './logger.js';

// ===================== Tab 切换 =====================
function gotoTab(anchor) {
  const [tab, provider] = anchor.split('/');
  $$('.s-tab').forEach(b => {
    const selected = b.dataset.tab === tab;
    b.classList.toggle('active', selected);
    if (selected) {
      b.setAttribute('aria-current', 'page');
      $('#settingsTitle').textContent = b.textContent.trim();
    } else b.removeAttribute('aria-current');
  });
  $('#sMain').scrollTop = 0;
  $$('.s-page').forEach(p => p.classList.toggle('active', p.id === `tab-${tab}`));
  location.hash = `tab=${tab}`;
  if (tab === 'pan') refreshPans(provider);
  if (tab === 'sites') { refreshSites(); refreshSettingsRows(); refreshEmby(); }
  if (tab === 'parses') refreshParses();
  if (tab === 'app') { renderAppSrcList(); refreshStatus(); initAppSwitches(); }
  if (tab === 'data') refreshWebdav();
  if (tab === 'about') renderAbout();
}
window.__gotoTab = gotoTab;
$$('.s-tab').forEach(b => b.addEventListener('click', () => gotoTab(b.dataset.tab)));
const hashTab = new URLSearchParams(location.hash.slice(1)).get('tab') || 'pan';
// ===================== 服务状态灯 =====================
(async function pollSvc() {
  try {
    const r = await fetch('/health', { signal: AbortSignal.timeout(3000) });
    $('#svcDot .dot').className = `dot ${r.ok ? 'online' : 'waiting'}`;
  } catch (e) { $('#svcDot .dot').className = 'dot'; }
})();

// ===================== 应用设置 =====================
function renderAppSrcList() {
  const host = $('#srcListHost');
  const sources = store.getSources();
  host.innerHTML = '';
  if (!sources.length) {
    host.append(el('div', { class: 'muted tip' }, '尚未添加任何源配置。'));
  }
  const active = store.getActiveSourceIdx();
  sources.forEach((s, i) => {
    const description = `${s.name || ''} · ${sourceDescription(s)}`;
    host.append(el('div', { class: 'src-row' },
      el('span', { class: 'badge acc' }, store.sourceTypeBadge(s.url).label),
      el('span', { class: 'grow ellipsis', title: description }, description),
      s.lastUpdated ? el('span', { class: 'muted', style: { fontSize: '11px', flex: '0 0 auto' }, title: '上次更新时间' }, `更新于 ${fmtWhen(s.lastUpdated)}`) : el('span', { class: 'muted', style: { fontSize: '11px', flex: '0 0 auto' } }, '未更新过'),
      active === i ? el('span', { class: 'badge ok' }, '使用中') : el('button', { class: 'btn sm', onclick: () => { if (!store.setActiveSourceIdx(i)) return; store.setActiveSiteKey(''); store.broadcast('config-changed', {}); renderAppSrcList(); toast('已设为使用中（主界面将生效）', 'ok'); } }, '启用'),
      el('button', { class: 'btn sm', title: '强制刷新该源（绕过缓存）', onclick: () => {
        store.broadcast('src-refresh', { idx: i });
        toast('已通知主界面强制更新该源', 'ok');
      } }, '更新'),
      el('button', { class: 'btn sm danger', onclick: async () => {
        if (!await confirmAction('删除源', `删除源「${s.name || s.url}」？`, '删除')) return;
        if (!store.removeSource(s.url)) return;
        renderAppSrcList();
      } }, '删除')
    ));
  });
}
function sourcesAdded() {
  store.broadcast('config-changed', {});
  $('#appSrcName').value = ''; $('#appSrcUrl').value = '';
  renderAppSrcList();
}
bindSourceImport({ urlInput: $('#appSrcUrl'), onImport: sourcesAdded });
store.onBroadcast(({ type }) => {
  if (type === 'config-changed' && $('#tab-app').classList.contains('active')) renderAppSrcList();
});
$('#btnAppSrcAdd').addEventListener('click', () => {
  const name = $('#appSrcName').value.trim();
  const url = $('#appSrcUrl').value.trim();
  if (!store.addSource(name, url)) return;
  sourcesAdded();
  toast('已添加', 'ok');
});
$('#btnAddPanSource').addEventListener('click', () => openPanSourceDialog({
  onSave: source => {
    const saved = store.addSources([source]);
    if (!saved) throw Error('保存失败，请检查存储空间和目录权限');
    if (!saved.added) throw Error('该网盘资源配置已存在');
    sourcesAdded();
  }
}));

const switches = {
  swAutoNext: 'autoNext',
  swPreResolveNext: 'preResolveNext',
  swPausePrebuffer: 'pausePrebuffer'
};
const readFlags = () => store.readJSON('tvboxw_appflags', {});
function initNetworkMode(info) {
  const input = $('#selNetworkMode');
  if (!input || !info.networkMode) return;
  let saved = info.networkMode;
  function show() {
    input.value = saved;
    $('#networkModeHint').textContent = {
      direct: '仅使用物理网卡及其 DNS。网站可见本地宽带的公网 IP。直连失败时停止请求，不切换到 TUN 或代理。',
      smart: '优先使用物理网卡及其 DNS。物理网卡均无法连接目标时，自动尝试虚拟网卡和系统网络（可能经过 TUN）。直连时网站可见宽带公网 IP。',
      system: '使用系统默认网络，流量可能经过 TUN。'
    }[saved];
    $('#networkModeStatus').textContent = info.activeNetworkMode===saved ? '' :
      '已保存。请从托盘退出 TVBox Win 后重新打开，新模式才会生效。';
    input.disabled = false;
  }
  input.onchange = async () => {
    input.disabled = true;
    try {
      if (!await window.tvboxNative.setFlag('networkMode',input.value)) throw Error();
      saved = input.value;
    } catch { toast('网络模式保存失败','err'); }
    show();
  };
  show();
}
function initAppSwitches() {
  (async () => {
    if (window.tvboxNative) {
      const info = await window.tvboxNative.getAppInfo();
      initNetworkMode(info);
      $('#swAutostart').classList.toggle('on', !!info.loginItemEnabled);
    }
  })();
  $('#swCloseTray').classList.toggle('on', readFlags().closeToTray !== false);
  const settings = store.getSettings();
  for (const [id, key] of Object.entries(switches)) {
    $('#' + id).classList.toggle('on', settings[key] !== false);
  }
  $('#selPrebufferMin').value = String(settings.pausePrebufferMinutes || 3);
  $('#swLogEnabled').classList.toggle('on', settings.logEnabled !== false);
  $('#selLogLevel').value = ['error', 'warn', 'info', 'debug'].includes(settings.logLevel) ? settings.logLevel : 'info';
  $('#selLogLevel').disabled = settings.logEnabled === false;
}
$('#swAutostart').addEventListener('click', busyAction(async (e) => {
  const control = e.currentTarget;
  const on = !control.classList.contains('on');
  if (window.tvboxNative) {
    try {
      const now = await window.tvboxNative.setLoginItem(on);
      // 以系统实际状态回写开关（失败时不再显示与事实相反的 UI）
      control.classList.toggle('on', !!now);
      toast(now ? '已开启开机自启' : '已关闭开机自启', 'ok');
    } catch (err) {
      control.classList.toggle('on', !on);
      toast(`设置失败：${err.message}`, 'err');
    }
  } else {
    e.currentTarget.classList.toggle('on', on);
  }
}));
$('#swCloseTray').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  const flags = readFlags();
  flags.closeToTray = on;
  if (!store.writeJSON('tvboxw_appflags', flags)) { e.currentTarget.classList.toggle('on', !on); return; }
  if (window.tvboxNative && window.tvboxNative.setFlag) window.tvboxNative.setFlag('closeToTray', on);
  toast(on ? '关闭时将最小化到托盘' : '关闭时直接退出', 'ok');
});
for (const [id, key] of Object.entries(switches)) {
  const control = $('#' + id);
  control.addEventListener('click', () => {
    const value = !control.classList.contains('on');
    if (!store.saveSettings({ [key]: value })) return;
    control.classList.toggle('on', value);
    if (key === 'preResolveNext') store.broadcast('pre-resolve-changed');
  });
}
$('#selPrebufferMin').addEventListener('change', (e) => {
  store.saveSettings({ pausePrebufferMinutes: Number(e.target.value) || 3 });
});
$('#swLogEnabled').addEventListener('click', (e) => {
  const control = e.currentTarget;
  const on = !control.classList.contains('on');
  if (!store.saveSettings({ logEnabled: on })) return;
  control.classList.toggle('on', on);
  $('#selLogLevel').disabled = !on;
  if (on) logInfo('Settings', '运行日志已开启');
});
$('#selLogLevel').addEventListener('change', (e) => {
  const level = ['error', 'warn', 'info', 'debug'].includes(e.target.value) ? e.target.value : 'info';
  if (!store.saveSettings({ logLevel: level })) {
    e.target.value = store.getSettings().logLevel || 'info';
    return;
  }
  logInfo('Settings', '日志等级已调整为 ' + level);
});

async function refreshStatus() {
  const host = $('#statusHost');
  try {
    const info = window.tvboxNative ? await window.tvboxNative.getAppInfo() : null;
    const s = await api('/status').catch(() => null);
    const lines = [];
    if (info) {
      lines.push(`应用版本：${info.name} v${info.version}`);
      lines.push(`Electron ${info.electron} · Chromium ${info.chrome} · Node ${info.node}`);
      lines.push(`内部通信：应用协议和 Windows 命名管道（无本地 TCP 监听）`);
      if (info.dataDir) {
        lines.push(`数据目录：${info.dataDir}`);
        lines.push('  ├ wexfnwconfig.json   配置库（网盘 Cookie / 站源开关 / 运行设置）');
        lines.push('  ├ data/               预置数据（115 分享库等）');
        lines.push('  ├ logs/               运行日志（main.log · backend.log · play-debug.log）');
        lines.push('  └ vod_cache/          视频流缓存（可随时清空）');
      }
    }
    if (s && s.data) {
      lines.push(`配置库大小：${((s.data.dbSize || 0) / 1024).toFixed(1)} KB`);
      const provs = Object.entries(s.data.providers || {});
      lines.push(`网盘登录：${provs.filter(([, v]) => v.login).length}/${provs.length} 个已登录`);
    }
    host.textContent = lines.join('\n');
  } catch (e) {
    host.textContent = `状态获取失败：${e.message}`;
  }
}
$('#btnRefreshStatus').addEventListener('click', busyAction(refreshStatus));

// ---------- 日志查看器 / 数据目录 ----------
let logAutoTimer = 0;
async function refreshEngineLog() {
  const view = $('#engineLogView');
  if (!window.tvboxNative || !window.tvboxNative.readLog) {
    view.textContent = '（仅在应用内可用；浏览器访问请查看数据目录 logs/ 下的日志文件）';
    return;
  }
  try {
    const logs = await window.tvboxNative.readLog();
    const which = $('#selLogFile').value;
    const text = (which === 'backend' ? logs.backend : which === 'play' ? logs.play : logs.main) || '（暂无日志）';
    view.textContent = text;
    view.scrollTop = view.scrollHeight;
  } catch (e) {
    view.textContent = '读取失败：' + e.message;
  }
}
$('#btnRefreshLog').addEventListener('click', busyAction(refreshEngineLog));
$('#selLogFile').addEventListener('change', refreshEngineLog);
$('#ckLogAuto').addEventListener('change', (e) => {
  clearInterval(logAutoTimer);
  if (e.target.checked) logAutoTimer = setInterval(refreshEngineLog, 5000);
});
$('#btnOpenDataDir').addEventListener('click', () => {
  if (window.tvboxNative && window.tvboxNative.openPath) window.tvboxNative.openPath('data');
  else toast('请在应用内使用此按钮', 'err');
});
$('#btnOpenLogDir').addEventListener('click', () => {
  if (window.tvboxNative && window.tvboxNative.openPath) window.tvboxNative.openPath('logs');
  else toast('请在应用内使用此按钮', 'err');
});
// （已移除未勾选自动刷新时的 15s 定时重读：该路径每 15s 经 IPC 读全部
// 三个日志并整块重渲染数 MB 文本——需要新鲜日志时勾选自动刷新或点「刷新」）

// ---------- 源自动更新设置 ----------
const selSrcUpdate = $('#selSrcUpdate');
selSrcUpdate.value = String(store.getSettings().sourceAutoUpdateHours ?? 12);
selSrcUpdate.addEventListener('change', () => {
  const hours = Number(selSrcUpdate.value);
  store.saveSettings({ sourceAutoUpdateHours: hours });
  toast(hours ? `源自动更新：每 ${hours} 小时` : '源自动更新已关闭', 'ok');
});

// 开关键盘可达性：div.switch 原本 Tab 不可达；补 role/tabindex/aria-checked
// （class 变化经 MutationObserver 同步，兼容异步失败回滚的路径）与 Space/Enter 触发
$$('.switch').forEach(sw => {
  sw.setAttribute('role', 'switch');
  sw.setAttribute('tabindex', '0');
  sw.setAttribute('aria-checked', String(sw.classList.contains('on')));
  new MutationObserver(() => sw.setAttribute('aria-checked', String(sw.classList.contains('on'))))
    .observe(sw, { attributes: true, attributeFilter: ['class'] });
  sw.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); sw.click(); }
  });
});

// 外观（主题色/背景/动效开关）与主界面保持一致并实时跟随
initAppearanceSync();
initPreferences(api);
initParseSettings();
gotoTab($$('.s-tab').some(btn => btn.dataset.tab === hashTab.split('/')[0]) ? hashTab : 'pan');
