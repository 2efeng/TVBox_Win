import { $, toast } from '../ui.js';
import * as store from '../store.js';

// ===================== 关于 =====================
async function renderAbout() {
  if (window.tvboxNative) {
    const info = await window.tvboxNative.getAppInfo();
    $('#aboutVersion').textContent = `v${info.version}`;
    $('#aboutInfo').textContent = `Electron ${info.electron}\nChromium ${info.chrome}\nNode.js ${info.node}\n运行模式：${info.isPackaged ? '打包版' : '开发版'}\n服务仅监听本机（127.0.0.1），不对局域网开放`;
  }
}

// ===================== 版本更新检查 =====================
function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
let _updateDownloadUrl = '';
async function checkUpdate(silent) {
  const feed = $('#updateFeedUrl').value.trim();
  const st = $('#updateStatus');
  $('#btnOpenDownload').classList.add('hidden');
  if (!feed) {
    if (!silent) toast('请先填写更新源地址', 'warn');
    return;
  }
  store.saveSettings({ updateFeedUrl: feed, lastUpdateCheck: Date.now() });
  st.textContent = '正在检查…';
  try {
    // 经网关代理抓取（任意跨域 feed 都可读）
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10000);
    const r = await fetch('/api/fetch_source?url=' + encodeURIComponent(feed), { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(t);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    let cur = '';
    try { if (window.tvboxNative) cur = (await window.tvboxNative.getAppInfo()).version; } catch (e) {}
    if (j && j.version && cur && cmpVersion(j.version, cur) > 0) {
      st.textContent = `发现新版本 v${j.version}${j.notes ? '：' + String(j.notes).slice(0, 60) : ''}`;
      _updateDownloadUrl = j.url || '';
      if (_updateDownloadUrl) $('#btnOpenDownload').classList.remove('hidden');
      if (!silent) toast(`发现新版本 v${j.version}`, 'ok', 5000);
    } else {
      st.textContent = cur ? `已是最新版本（v${cur}）` : `远端版本 v${(j && j.version) || '未知'}`;
      if (!silent) toast('已是最新版本', 'ok');
    }
  } catch (e) {
    st.textContent = `检查失败：${e.message}`;
    if (!silent) toast(`检查更新失败：${e.message}`, 'err');
  }
}
const _updateSettings = store.getSettings();
$('#updateFeedUrl').value = _updateSettings.updateFeedUrl || '';
$('#updateFeedUrl').addEventListener('change', () => store.saveSettings({ updateFeedUrl: $('#updateFeedUrl').value.trim() }));
$('#btnCheckUpdate').addEventListener('click', () => checkUpdate(false));
$('#btnOpenDownload').addEventListener('click', () => { if (_updateDownloadUrl) window.open(_updateDownloadUrl, '_blank'); });
// 已配置更新源时每天自动静默检查一次
if (_updateSettings.updateFeedUrl && Date.now() - (_updateSettings.lastUpdateCheck || 0) > 86400e3) {
  checkUpdate(true);
}

// ===================== GitHub 自动更新（安装版专用） =====================
// 主进程 updater.js 经 preload 推送状态；绿色版/开发模式 status=unsupported，自动整行隐藏并回退上方备用通道
(() => {
  const NAT = window.tvboxNative;
  if (!NAT || !NAT.updateGetState) return;
  const autoRow = $('#autoUpdateRow'), progressRow = $('#updateProgressRow');
  const fill = $('#updateProgress'), percent = $('#updatePercent');
  // status → [文案, 进度条是否显示, 「重启安装」按钮是否显示]
  const VIEW = {
    idle: ['自动更新（GitHub Releases）', false, false],
    checking: ['正在检查更新…', false, false],
    available: ['发现新版本，正在后台下载…', false, false],
    none: ['已是最新版本', false, false],
    downloading: ['正在下载新版本…', true, false],
    downloaded: ['新版本已就绪，退出应用时将自动安装', false, true],
    error: ['更新失败，可重试或稍后再试', false, false],
    unsupported: ['', false, false]
  };
  const render = (s) => {
    if (!s) return;
    if (s.status === 'unsupported') {   // 绿色版/开发模式：隐藏自动更新区，只留备用通道
      autoRow.classList.add('hidden');
      progressRow.classList.add('hidden');
      return;
    }
    const notes = $('#releaseNotes');
    notes.textContent = Array.isArray(s.notes) ? s.notes.map(n => n.note).join('\n') : String(s.notes || '').replace(/<[^>]+>/g, ' ');
    notes.classList.toggle('hidden', !notes.textContent.trim() || ['idle', 'none'].includes(s.status));
    const [text, showBar, showInstall] = VIEW[s.status] || VIEW.idle;
    $('#autoStatus').textContent = s.status === 'available' && s.version ? `发现新版本 v${s.version}，正在后台下载…`
      : s.status === 'downloading' && s.version ? `正在下载 v${s.version}…`
      : s.status === 'downloaded' && s.version ? `v${s.version} 已就绪，退出应用时将自动安装`
      : s.status === 'none' ? `已是最新版本（v${$('#curVersion').textContent.replace(/^v/, '') || ''}）`
      : s.status === 'error' ? `更新失败：${String(s.message || '').slice(0, 80)}（可重试）`
      : text;
    $('#btnInstallUpdate').classList.toggle('hidden', !showInstall);
    progressRow.classList.toggle('hidden', !showBar);
    if (showBar) {
      fill.style.width = `${s.percent || 0}%`;
      percent.textContent = `${s.percent || 0}%`;
    }
    $('#btnAutoCheck').disabled = (s.status === 'checking' || s.status === 'downloading');
  };
  NAT.onUpdateState(render);
  $('#btnAutoCheck').addEventListener('click', async () => {
    if (NAT.updateCheck) { render(await NAT.updateCheck()); }
  });
  $('#btnInstallUpdate').addEventListener('click', () => { if (NAT.updateInstall) NAT.updateInstall(); });
  (async () => {
    try { $('#curVersion').textContent = `v${(await NAT.getAppInfo()).version}`; } catch (e) { $('#curVersion').textContent = ''; }
    try { render(await NAT.updateGetState()); } catch { render({ status: 'unsupported' }); }
  })();
})();
export { renderAbout };
