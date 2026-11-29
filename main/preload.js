/**
 * TVBox Win — preload（contextIsolation 安全桥）
 * 仅暴露受控的最小能力集给渲染层。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tvboxNative', {
  isElectron: true,
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  openSettings: (anchor) => ipcRenderer.invoke('app:open-settings', anchor || null),
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  setLoginItem: (enable) => ipcRenderer.invoke('app:set-login-item', enable),
  setFlag: (key, value) => ipcRenderer.invoke('app:set-flag', { key, value }),
  setTitleBarTheme: (mode) => ipcRenderer.invoke('app:set-titlebar-theme', mode),
  readLog: () => ipcRenderer.invoke('app:read-log'),
  logDiagnostic: (entry) => ipcRenderer.invoke('app:log-diagnostic', entry),
  openPath: (which) => ipcRenderer.invoke('app:open-path', which),
  quit: () => ipcRenderer.invoke('app:quit'),
  focusPlayer: () => ipcRenderer.invoke('app:focus-player'),
  getPlayerCount: () => ipcRenderer.invoke('app:player-count'),
  onPlayerWindows: (cb) => ipcRenderer.on('player-windows', (e, n) => cb(n))
});
