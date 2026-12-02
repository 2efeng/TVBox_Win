/**
 * TVBox Win — Electron 主进程入口
 * 职责：应用生命周期 / 主窗口·播放器窗口·设置窗口 / 托盘 / 单实例
 * 服务端（内嵌网关 + 后端引擎）由 ./server 与 ./backend-bridge 承担
 */
const { app, BrowserWindow, Tray, Menu, shell, ipcMain, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { getServerInfo } = require('./server');
const updater = require('./updater');

const APP_NAME = 'TVBox Win';
const BASE_URL = () => `http://127.0.0.1:${getServerInfo().port}`;

// 开发实例与打包实例隔离：app.getName() 在 dev 态同样返回 productName，
// 若不隔离，打包版驻留托盘时会持有单实例锁导致开发实例静默退出
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'tvbox-win-dev'));
}

// ---------- GPU 选择：排除虚拟显卡，强制 Chromium 使用真实硬件（否则无视频硬解，HEVC/4K 不可播） ----------
const GPU_CACHE_TTL = 30 * 86400e3;   // 显卡很少变：结果缓存 30 天，冷启动免跑 PowerShell（慢机省 1-6s）
function pickRealGpu() {
  if (process.env.TVBOX_GPU_VENDOR && process.env.TVBOX_GPU_DEVICE) {
    return { vendor: process.env.TVBOX_GPU_VENDOR, device: process.env.TVBOX_GPU_DEVICE };
  }
  // 命中缓存（未过期）直接用
  try {
    const cached = readFlags().gpu;
    if (cached && cached.vendor && cached.device && Date.now() - (cached.at || 0) < GPU_CACHE_TTL) {
      console.log(`[GPU] 使用缓存显卡 ${cached.vendor}:${cached.device}（${Math.round((Date.now() - cached.at) / 86400e3)} 天前探测）`);
      return { vendor: cached.vendor, device: cached.device };
    }
  } catch (e) {}
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPClass -eq "Display" } | ForEach-Object { $_.PNPDeviceID }'
    ], { timeout: 6000, encoding: 'utf8', windowsHide: true });
    const ids = String(out).split(/\r?\n/).map(s => s.trim()).filter(s => s.startsWith('PCI\\VEN_'));
    for (const id of ids) {
      const m = id.match(/VEN_([0-9A-Fa-f]{4})&DEV_([0-9A-Fa-f]{4})/i);
      if (m) {
        const found = { vendor: '0x' + m[1].toUpperCase(), device: '0x' + m[2].toUpperCase() };
        try { writeFlags({ gpu: { ...found, at: Date.now() } }); } catch (e) {}
        return found;
      }
    }
  } catch (e) { /* 探测失败则不干预 */ }
  return null;
}
const realGpu = pickRealGpu();
if (realGpu) {
  app.commandLine.appendSwitch('gpu-vendor-id', realGpu.vendor);
  app.commandLine.appendSwitch('gpu-device-id', realGpu.device);
  console.log(`[GPU] 使用真实显卡 ${realGpu.vendor}:${realGpu.device}（虚拟显卡已排除，视频硬解可用）`);
}
let mainWindow = null;
let tray = null;
let quitting = false;

// ---------- 数据目录（全部收敛到 exe 同目录 data/；dev = 项目根） ----------
// 打包后目标：exe 目录之外不落任何数据 ——
//   data/wexfnwconfig.json  后端配置（源站点启停/网盘 Cookie 等）
//   data/logs | resp_cache | vod_cache | data/   日志与缓存
//   data/profile/           Chromium userData（localStorage 源列表/收藏/历史、缓存、Cookie）
let _dataRootCache = null;
function exeBaseDir() {
  // 便携版 exe 解压运行：PORTABLE_EXECUTABLE_DIR 才是用户可见的 exe 所在目录
  return process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
}

function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-probe-${Date.now()}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (e) { return false; }
}

/** 旧版 userData（%APPDATA%）里的 localStorage/Cookie 等搬到 exe 目录 profile */
function migrateOldProfile(newDataRoot) {
  const NAMES = ['Local Storage', 'Session Storage', 'IndexedDB', 'Network'];
  try {
    const oldUD = app.getPath('userData');   // 重定向前 = %APPDATA%\TVBox Win
    if (!fs.existsSync(oldUD)) return;
    const newProfile = path.join(newDataRoot, 'profile');
    if (fs.existsSync(path.join(newProfile, 'Local Storage'))) return;   // 已迁移过
    for (const name of NAMES) {
      const src = path.join(oldUD, name);
      if (!fs.existsSync(src)) continue;
      try { fs.cpSync(src, path.join(newProfile, name), { recursive: true, force: false }); } catch (e) {}
    }
    logLine(`[Migrate] userData(localStorage 等) -> ${newProfile}`);
  } catch (e) { logLine('[Migrate] profile failed: ' + e.message); }
}

// 打包版：把 userData 重定向进 exe 目录（必须在 ready 前设置）。
// exe 目录不可写时保持默认 %APPDATA%（保底可用优先）。
if (app.isPackaged) {
  const portableData = path.join(exeBaseDir(), 'data');
  if (dirWritable(portableData)) {
    migrateOldProfile(portableData);
    app.setPath('userData', path.join(portableData, 'profile'));
  }
}

function dataRoot() {
  if (!app.isPackaged) return path.join(__dirname, '..');
  if (_dataRootCache) return _dataRootCache;
  const preferred = path.join(exeBaseDir(), 'data');
  if (dirWritable(preferred)) {
    _dataRootCache = preferred;
  } else {
    // exe 在 Program Files 等无写权限位置 → 回退 userData（保持可用优先）
    _dataRootCache = path.join(app.getPath('userData'), 'appdata');
    logLine(`[DataDir] ${preferred} 不可写，回退 ${_dataRootCache}`);
  }
  try { fs.mkdirSync(_dataRootCache, { recursive: true }); } catch (e) {}
  migrateLegacyData(_dataRootCache);
  return _dataRootCache;
}

/** 旧版数据在 userData/appdata，升级后自动搬迁核心数据（跳过可再生缓存） */
function migrateLegacyData(newRoot) {
  try {
    const oldRoot = path.join(app.getPath('userData'), 'appdata');
    if (!fs.existsSync(oldRoot) || oldRoot === newRoot) return;
    if (fs.existsSync(path.join(newRoot, 'wexfnwconfig.json'))) return;   // 已迁移过
    for (const name of ['wexfnwconfig.json', 'appFlags.json']) {
      const src = path.join(oldRoot, name);
      if (fs.existsSync(src) && !fs.existsSync(path.join(newRoot, name))) {
        fs.copyFileSync(src, path.join(newRoot, name));
        logLine(`[Migrate] ${name} -> ${newRoot}`);
      }
    }
    const oldData = path.join(oldRoot, 'data');
    if (fs.existsSync(oldData)) {
      const dst = path.join(newRoot, 'data');
      fs.mkdirSync(dst, { recursive: true });
      for (const f of fs.readdirSync(oldData)) {
        const target = path.join(dst, f);
        if (!fs.existsSync(target)) {
          try { fs.copyFileSync(path.join(oldData, f), target); } catch (e) {}
        }
      }
    }
  } catch (e) { logLine('[Migrate] failed:', e.message); }
}

// ---------- 文件日志（打包后无控制台，日志落盘便于诊断） ----------
const logFile = () => path.join(dataRoot(), 'logs', 'main.log');
function logLine(msg) {
  try {
    const dir = path.dirname(logFile());
    fs.mkdirSync(dir, { recursive: true });
    let stat = null;
    try { stat = fs.statSync(logFile()); } catch (e) {}
    if (stat && stat.size > 300 * 1024) fs.writeFileSync(logFile(), '');   // 轻量轮转
    fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${msg}\n`);
  } catch (e) {}
}
const origLog = console.log, origErr = console.error;
const fmtArg = (x) => {
  if (typeof x === 'string') return x;
  try { return JSON.stringify(x); } catch (e) { return '[unserializable]'; }
};
console.log = (...a) => { const s = a.map(fmtArg).join(' '); origLog(s); logLine(s); };
console.error = (...a) => { const s = a.map(fmtArg).join(' '); origErr(s); logLine('[ERR] ' + s); };

// ---------- 首运初始化：随包资源落到可写数据目录 ----------
function firstRunSetup() {
  if (!app.isPackaged) return;
  try {
    const bundledData = path.join(process.resourcesPath, 'app', 'data');
    const dst = path.join(dataRoot(), 'data');
    fs.mkdirSync(dst, { recursive: true });
    if (fs.existsSync(bundledData)) {
      for (const f of fs.readdirSync(bundledData)) {
        const target = path.join(dst, f);
        if (!fs.existsSync(target)) {
          try { fs.copyFileSync(path.join(bundledData, f), target); logLine(`[Init] 预置 ${f} -> 数据目录`); } catch (e) {}
        }
      }
    }
  } catch (e) {}
}

// ---------- 单实例 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow('second-instance'));
}

// ---------- 任务栏/通知身份（缺省时 Windows 通知可能显示为 electron.exe） ----------
app.setAppUserModelId('com.tvbox.win');

// ---------- 权限收敛：渲染层只放行媒体（画中画/音视频），其余一律拒绝 ----------
const { session } = require('electron');
try {
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    cb(['media', 'audio', 'video', 'clipboard-read'].includes(permission));
  });
} catch (e) {}

// ---------- WCO 标题栏明暗跟随外观主题（浅色主题下深色标题栏会割裂） ----------
const TITLEBAR_THEMES = {
  dark: { color: '#191613', symbolColor: '#ece7dc' },
  light: { color: '#fafafb', symbolColor: '#1d1d1f' }
};
ipcMain.handle('app:set-titlebar-theme', (e, mode) => {
  const t = TITLEBAR_THEMES[mode === 'light' ? 'light' : 'dark'];
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.setTitleBarOverlay({ ...t, height: overlayTheme.height }); } catch (err) {}
  }
});

// ---------- 崩溃兜底：渲染进程崩溃自动重载（限 3 次防死循环），未捕获异常落盘不闪退 ----------
const rendererReloads = new WeakMap();
app.on('render-process-gone', (e, wc, details) => {
  logLine(`[Crash] renderer gone: ${details.reason} exitCode=${details.exitCode}`);
  try {
    const win = BrowserWindow.fromWebContents(wc);
    if (!win || win.isDestroyed()) return;
    const n = (rendererReloads.get(win) || 0) + 1;
    rendererReloads.set(win, n);
    if (n <= 3) {
      logLine(`[Crash] 重载窗口（第 ${n} 次）`);
      wc.reload();
    } else {
      dialog.showErrorBox('TVBox Win', '界面进程反复崩溃，已停止自动恢复。\n请重启应用；若持续出现请查看日志目录中的 main.log。');
    }
  } catch (err) {}
});
app.on('child-process-gone', (e, details) => {
  logLine(`[Crash] child-process gone: ${details.type} reason=${details.reason}`);
});
process.on('uncaughtException', (err) => {
  try { logLine(`[Crash] uncaughtException: ${err && err.stack || err}`); } catch (e) {}
});
process.on('unhandledRejection', (reason) => {
  try { logLine(`[Crash] unhandledRejection: ${reason && reason.stack || reason}`); } catch (e) {}
});

// ---------- 窗口创建 ----------
const overlayTheme = { color: '#191613', symbolColor: '#ece7dc', height: 38 };

// ---------- 窗口状态记忆：尺寸/位置/最大化持久化，多显示器拔插后校验可见性 ----------
const { screen } = require('electron');
function savedWindowBounds(kind) {
  try { return (readFlags().windows || {})[kind] || null; } catch (e) { return null; }
}
/** 用记忆的 bounds 覆盖默认值；越界（拔掉的显示器）则退回默认 */
function applySavedBounds(opts, kind) {
  const saved = savedWindowBounds(kind);
  if (!saved || !saved.w || !saved.h) return opts;
  const visible = screen.getAllDisplays().some(d => {
    const wa = d.workArea;
    return saved.x >= wa.x - 8 && saved.y >= wa.y - 8 &&
           saved.x + saved.w <= wa.x + wa.width + 8 && saved.y + saved.h <= wa.y + wa.height + 8;
  });
  if (!visible) return opts;
  return { ...opts, x: saved.x, y: saved.y, width: saved.w, height: saved.h };
}
/** 记录窗口状态变化（500ms 防抖落盘，关闭时立即保存最大化状态） */
function trackWindowBounds(win, kind) {
  let timer = null;
  const save = (immediate) => {
    const write = () => {
      try {
        if (win.isDestroyed()) return;
        const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
        writeFlags({ windows: { ...(readFlags().windows || {}), [kind]: { x: b.x, y: b.y, w: b.width, h: b.height } } });
      } catch (e) {}
    };
    if (immediate) write();
    else { clearTimeout(timer); timer = setTimeout(write, 500); }
  };
  win.on('resize', () => save(false));
  win.on('move', () => save(false));
  win.on('close', () => save(true));
}
/** Ctrl+滚轮/Ctrl+加减缩放会破版且无重置入口：三窗口一律锁定 100% */
function lockZoom(win) {
  try { win.webContents.setZoomLimit(1, 1); } catch (e) {}
}

/** 首次显示必须抢到前台：ready-to-show 里仅 show() 在 Windows 下不保证激活
 * （主窗仍持焦点时新窗会压在主窗后面，点卡片「播放页不弹出」即此因）。
 * 与托盘唤回/设置唤回/focus-player 同一套路：restore + show + focus，仍未获焦再 moveTop 兜底 */
function showRaised(win) {
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    setImmediate(() => {
      try {
        if (!win.isDestroyed() && !win.isFocused()) { win.moveTop(); win.focus(); }
      } catch (e) {}
    });
  } catch (e) {}
}

/** 可靠唤回主窗口：托盘点击 / 重复启动 / second-instance 统一走这里 */
function showMainWindow(reason) {
  console.log(`[SecondInstance] showMainWindow reason=${reason} hasWin=${!!mainWindow}`);
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
    // 兜底：某些 Windows 状态下 show 后仍不在前台，再 restore 一次
    if (mainWindow.isMinimized()) mainWindow.restore();
  } catch (e) {
    console.error('[SecondInstance] show failed:', e.message);
  }
}

function createMainWindow() {
  const win = new BrowserWindow(applySavedBounds({
    width: 1360,
    height: 860,
    minWidth: 980,
    minHeight: 620,
    show: false,
    backgroundColor: '#141210',
    autoHideMenuBar: true,
    title: APP_NAME,
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    },
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayTheme
  }, 'main'));

  win.loadURL(`${BASE_URL()}/?win=main`);
  win.once('ready-to-show', () => showRaised(win));
  lockZoom(win);
  trackWindowBounds(win, 'main');

  win.webContents.setWindowOpenHandler(({ url, features }) => {
    return handleOpen(url, features, win);
  });

  // 外部链接一律走系统浏览器；阻止顶层导航到外部站点
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(BASE_URL())) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  win.on('close', (e) => {
    console.log(`[Close] close 事件触发 quitting=${quitting} toTray=${shouldCloseToTray()}`);
    if (!quitting && shouldCloseToTray()) {
      e.preventDefault();
      win.hide();
      // 首次进托盘给一次气泡提示，避免用户以为没退出去
      if (!readFlags().closeHintShown) {
        writeFlags({ closeHintShown: true });
        try {
          if (tray) tray.displayBalloon({
            iconType: 'info',
            title: 'TVBox Win 仍在运行',
            content: '应用已最小化到系统托盘（右下角图标）。点击托盘图标或再次启动程序即可回到窗口。'
          });
        } catch (err) {}
      }
    }
  });

  win.on('closed', () => { mainWindow = null; });
  return win;
}

function createPlayerWindow(url) {
  const win = new BrowserWindow(applySavedBounds({
    width: 1280,
    height: 780,
    minWidth: 900,
    minHeight: 560,
    show: false,
    backgroundColor: '#141210',
    autoHideMenuBar: true,
    title: 'TVBox 播放器',
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    },
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...overlayTheme, color: '#191613' }
  }, 'player'));
  win.__kind = 'player';
  win.loadURL(url);
  // 点卡片立即弹窗，不等 ready-to-show：主题底色先上屏（无白闪），
  // 页面加载完成后自然接上「正在解析播放直链…」加载态。配合静态资源
  // ETag/304（server.js serveStatic），二次打开内容几乎是即时的
  showRaised(win);
  lockZoom(win);
  trackWindowBounds(win, 'player');
  win.webContents.setWindowOpenHandler(({ url: u }) => handleOpen(u, '', win));
  win.webContents.on('will-navigate', (e, u) => {
    if (!u.startsWith(BASE_URL())) { e.preventDefault(); shell.openExternal(u); }
  });
  win.on('closed', () => notifyPlayerCount());
  notifyPlayerCount();
  return win;
}

// ---------- 播放器窗口管理（主页一键唤回） ----------
function playerWindows() {
  return BrowserWindow.getAllWindows().filter(w => w.__kind === 'player' && !w.isDestroyed());
}

/** 播放器窗口数量变化 → 通知主页（按钮显隐） */
function notifyPlayerCount() {
  try {
    const n = playerWindows().length;
    const mw = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    if (mw) mw.webContents.send('player-windows', n);
  } catch (e) {}
}

function createSettingsWindow(anchor) {
  const existing = BrowserWindow.getAllWindows().find(w => w.__kind === 'settings');
  if (existing) {
    if (anchor) existing.webContents.executeJavaScript(
      `window.__gotoTab && window.__gotoTab(${JSON.stringify(anchor)})`).catch(() => {});
    existing.show(); existing.focus();
    return existing;
  }
  const win = new BrowserWindow(applySavedBounds({
    width: 1180,
    height: 800,
    minWidth: 860,
    minHeight: 580,
    show: false,
    backgroundColor: '#141210',
    autoHideMenuBar: true,
    title: `${APP_NAME} · 设置中心`,
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    },
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayTheme
  }, 'settings'));
  win.__kind = 'settings';
  win.loadURL(`${BASE_URL()}/settings${anchor ? `#tab=${anchor}` : ''}`);
  win.once('ready-to-show', () => showRaised(win));
  lockZoom(win);
  trackWindowBounds(win, 'settings');
  win.webContents.setWindowOpenHandler(({ url: u }) => handleOpen(u, '', win));
  // 与主窗/播放器窗一致：阻止顶层导航到外部站点（防第三方内容劫持设置页）
  win.webContents.on('will-navigate', (e, u) => {
    if (!u.startsWith(BASE_URL())) { e.preventDefault(); shell.openExternal(u); }
  });
  return win;
}

// ---------- window.open 分流：播放器页 → 播放器窗口；外链 → 系统浏览器 ----------
function handleOpen(url, features, parent) {
  try {
    const u = new URL(url, BASE_URL());
    if (u.origin === BASE_URL() && u.pathname.startsWith('/player')) {
      createPlayerWindow(u.href);
      return { action: 'deny' };
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      shell.openExternal(u.href);
    }
  } catch (e) { /* ignore */ }
  return { action: 'deny' };
}

// ---------- 托盘 ----------
function flagsPath() { return path.join(dataRoot(), 'appFlags.json'); }

function readFlags() {
  try {
    const p = flagsPath();
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
  } catch (e) {}
  return {};
}

function writeFlags(patch) {
  try {
    const flags = { ...readFlags(), ...patch };
    fs.writeFileSync(flagsPath(), JSON.stringify(flags, null, 2), 'utf8');
  } catch (e) {}
}

// 默认：点 ✕ 最小化到托盘（引擎保持可用、下次打开秒开）；设置里可改回直接退出
function shouldCloseToTray() {
  return readFlags().closeToTray !== false;
}

function createTray() {
  try {
    // 托盘用 16px 原生小图（原 192px 大图运行时缩放发糊）
    let img = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'assets', 'tray-16.png'));
    if (img.isEmpty()) img = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'assets', 'icon-192.png'));
    tray = new Tray(img);
    tray.setToolTip(APP_NAME);
    const menu = Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { label: '设置中心', click: () => createSettingsWindow() },
      { label: '检查更新', click: async () => {
        const s = await updater.check(false);
        if (s.status === 'none' && typeof tray.displayBalloon === 'function') {
          tray.displayBalloon({ title: 'TVBox Win', content: `已是最新版本（v${app.getVersion()}）`, iconType: 'info' });
        }
        // 发现新版本/下载完成时由 updater 自行气泡提示，无需在此重复
      } },
      { type: 'separator' },
      { label: '打开数据目录', click: () => {
        try { shell.openPath(dataRoot()); } catch (e) {}
      } },
      { label: '打开日志目录', click: () => {
        try { fs.mkdirSync(path.join(dataRoot(), 'logs'), { recursive: true }); } catch (e) {}
        shell.openPath(path.join(dataRoot(), 'logs'));
      } },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => showMainWindow('tray-click'));
    tray.on('double-click', () => showMainWindow('tray-double-click'));  } catch (e) {
    console.error('[Main] tray failed:', e.message);
  }
}

// ---------- IPC ----------
ipcMain.handle('app:info', () => ({
  name: APP_NAME,
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  isPackaged: app.isPackaged,
  baseUrl: BASE_URL(),
  dataDir: dataRoot(),
  loginItemEnabled: app.getLoginItemSettings().openAtLogin
}));

// ---------- 日志 / 数据目录（后台可视化） ----------
ipcMain.handle('app:read-log', () => {
  const dir = path.join(dataRoot(), 'logs');
  const read = (f) => {
    try {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) return '';
      const buf = fs.readFileSync(p);
      return buf.length > 200 * 1024
        ? '…（已截断，仅显示最后 200KB，完整内容请打开日志目录）\n' + buf.slice(-200 * 1024).toString('utf8')
        : buf.toString('utf8');
    } catch (e) { return '读取失败：' + e.message; }
  };
  return { main: read('main.log'), backend: read('backend.log'), play: read('play-debug.log') };
});

// ---------- 播放诊断日志（渲染层播放失败/起播直链 → logs/play-debug.log） ----------
// 「未返回可播放地址」「已尝试全部可用线路」这类失败此前只弹在界面上，
// 进程日志无从排查是哪条线哪个直链坏了。播放器在 fail()/起播成功时
// 经此通道落一条含链接与引擎响应摘录的记录，1MB 轻量轮转
ipcMain.handle('app:log-diagnostic', (e, entry) => {
  try {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const clean = {};
    for (const [k, v] of Object.entries(entry)) {
      if (v == null) continue;
      let s = typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch (e2) { return String(v); } })();
      clean[k] = s.length > 1000 ? s.slice(0, 1000) + '…' : s;   // 单字段截断，整行 ≤ ~4KB
    }
    const dir = path.join(dataRoot(), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'play-debug.log');
    let stat = null;
    try { stat = fs.statSync(f); } catch (e2) {}
    if (stat && stat.size > 1024 * 1024) fs.writeFileSync(f, '');
    fs.appendFileSync(f, `[${new Date().toISOString()}] ${JSON.stringify(clean)}\n`);
    return true;
  } catch (e) { return false; }
});

ipcMain.handle('app:open-path', (e, which) => {
  const dir = which === 'logs' ? path.join(dataRoot(), 'logs') : dataRoot();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) {}
  return shell.openPath(dir);
});

ipcMain.handle('app:open-external', (e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle('app:set-login-item', (e, enable) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enable, path: process.execPath });
    return app.getLoginItemSettings().openAtLogin;
  } catch (err) { return false; }
});

ipcMain.handle('app:set-flag', (e, { key, value }) => {
  try {
    const flags = readFlags();
    flags[key] = value;
    fs.writeFileSync(flagsPath(), JSON.stringify(flags, null, 2), 'utf8');
    return true;
  } catch (err) { return false; }
});

ipcMain.handle('app:open-settings', (e, anchor) => { createSettingsWindow(anchor); });
ipcMain.handle('app:quit', () => { quitting = true; app.quit(); });

// 播放器窗口：唤回 / 计数（主页按钮显隐）
ipcMain.handle('app:focus-player', () => {
  const wins = playerWindows();
  for (const w of wins) {
    try {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    } catch (e) {}
  }
  return wins.length;
});
ipcMain.handle('app:player-count', () => playerWindows().length);

// ---------- 生命周期 ----------
app.whenReady().then(async () => {
  if (!gotLock) return;   // 抢锁失败的实例：app.quit() 是异步的，这里必须守住，防止抢先起服务/窗口
  firstRunSetup();
  logLine(`[Boot] TVBox Win 启动: gpu=${realGpu ? realGpu.vendor + ':' + realGpu.device : '默认'} packaged=${app.isPackaged} version=${app.getVersion()} userData=${app.getPath('userData')}`);
  const { startServer } = require('./server');
  const backendBridge = require('./backend-bridge');
  backendBridge.init({ dataRoot: dataRoot() });
  try {
    await startServer({ dataRoot: dataRoot() });   // 端口绑定完成后再开窗口
  } catch (e) {
    // 端口链全部被占用等致命启动错误：必须给出可见提示，否则双击无窗永久挂死
    dialog.showErrorBox('TVBox Win 启动失败', `${e.message}`);
    app.quit();
    return;
  }
  backendBridge.start();

  mainWindow = createMainWindow();
  createTray();
  updater.init({ getTray: () => tray, log: logLine });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
    else showMainWindow('activate');
  });
});

app.on('before-quit', () => { quitting = true; });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('quit', () => {
  try { require('./backend-bridge').stop(); } catch (e) {}
  try { require('./server').stopServer(); } catch (e) {}
});
