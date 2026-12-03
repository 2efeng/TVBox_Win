/**
 * TVBox Win — 持久化状态（localStorage）
 * 历史/源等沿用原 TVBox_Web 的 key，升级用户可无损迁移；
 * 新增能力使用 tvboxw_ 前缀。
 */

const K = {
  SOURCES: 'tvbox_user_sources',        // [{name,url,lastUpdated?}]
  ACTIVE_SRC: 'tvbox_active_source_idx', // number
  ACTIVE_SITE: 'tvbox_active_site_key',
  HISTORY: 'tvbox_play_history',         // 兼容原项目
  SEARCH_HISTORY: 'tvbox_search_history',
  FAVS: 'tvboxw_favorites',
  SETTINGS: 'tvboxw_settings',
  RATE: 'tvbox_player_rate',
  DANMU: 'tvboxw_danmu',
  APPEARANCE: 'tvboxw_appearance',
  SRC_CACHE: 'tvboxw_src_cache'          // url → {sites,lives,stats,warnings,updatedAt}
};

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch (e) { return fallback; }
}
function writeJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
}

// ---------- 源配置 ----------
export function getSources() { return readJSON(K.SOURCES, []); }
export function saveSources(list) { writeJSON(K.SOURCES, list); }

// ---------- 外观设置（卡片大小 / 配色 / 视图等） ----------
export function getAppearance() { return readJSON(K.APPEARANCE, {}); }
export function saveAppearance(v) { writeJSON(K.APPEARANCE, v || {}); }

// ---------- 源站点列表缓存（秒开站点列表 + 离线兜底） ----------
// 内存写穿层：热路径（排序比较器/跨源定位）不再每次整表 JSON.parse 数百 KB
let _srcMap = null;
// storage 事件跨窗口同步（同源多窗口共享 localStorage）——只在模块加载时
// 注册一次，此前挂在 srcMap 重建路径里，每次失效重建都会多挂一个监听器
window.addEventListener('storage', (e) => {
  if (e.key === K.SRC_CACHE) _srcMap = null;   // 失效，下次读时重建
});
function srcMap() {
  if (_srcMap) return _srcMap;
  _srcMap = readJSON(K.SRC_CACHE, {});
  return _srcMap;
}
export function getSourceCache(url) { return srcMap()[url] || null; }
export function setSourceCache(url, data) {
  const map = srcMap();
  map[url] = { ...data, updatedAt: data.updatedAt || Date.now() };
  try {
    writeJSON(K.SRC_CACHE, map);
  } catch (e) {
    // 超出 localStorage 配额：只保留当前源的缓存
    try { writeJSON(K.SRC_CACHE, { [url]: map[url] }); _srcMap = { [url]: map[url] }; } catch (e2) {}
  }
}
export function deleteSourceCache(url) {
  const map = srcMap();
  if (map[url]) { delete map[url]; writeJSON(K.SRC_CACHE, map); }
}
export function getActiveSourceIdx() {
  const n = Number(readJSON(K.ACTIVE_SRC, -1));
  return Number.isInteger(n) ? n : -1;
}
export function setActiveSourceIdx(i) { writeJSON(K.ACTIVE_SRC, i); }
export function getActiveSiteKey() { return readJSON(K.ACTIVE_SITE, '') || ''; }
export function setActiveSiteKey(k) { writeJSON(K.ACTIVE_SITE, k || ''); }

// ---------- 播放历史（与原项目同格式，上限 200） ----------
// 写穿缓存：播放期间 updateHistoryProgress 每 5s 一次 + 跨窗口 storage
// 事件触发全量重读——无缓存时等于每 5s 一次大对象 JSON.parse
let _histCache = null, _favCache = null;
window.addEventListener('storage', (e) => {
  if (e.key === K.HISTORY) _histCache = null;
  if (e.key === K.FAVS) _favCache = null;
});
export function getHistory() { if (!_histCache) _histCache = readJSON(K.HISTORY, []); return _histCache; }

export function savePlayHistory(entry) {
  if (!entry || !entry.vodId || !entry.siteKey) return;
  const list = getHistory().filter(h =>
    !(h.vodId === entry.vodId && h.siteKey === entry.siteKey));
  entry.updatedAt = Date.now();
  list.unshift(entry);
  const out = list.slice(0, 200);
  writeJSON(K.HISTORY, out);
  _histCache = out;
}

export function updateHistoryProgress(siteKey, vodId, currentTime, duration) {
  if (!siteKey || !vodId) return;
  const list = getHistory();
  const it = list.find(h => h.vodId === vodId && h.siteKey === siteKey);
  if (!it) return;
  // 永不把有效进度覆盖为 0
  if (currentTime > 0) it.currentTime = Math.floor(currentTime);
  if (duration && Number.isFinite(duration)) it.duration = Math.floor(duration);
  it.updatedAt = Date.now();
  writeJSON(K.HISTORY, list);
}

export function removeHistoryItem(siteKey, vodId) {
  const out = getHistory().filter(h => !(h.vodId === vodId && h.siteKey === siteKey));
  writeJSON(K.HISTORY, out);
  _histCache = out;
}
export function clearHistory() { writeJSON(K.HISTORY, []); _histCache = []; }

// ---------- 收藏 ----------
export function getFavorites() { if (!_favCache) _favCache = readJSON(K.FAVS, []); return _favCache; }
export function isFavorite(siteKey, vodId) {
  return getFavorites().some(f => f.siteKey === siteKey && f.vodId === vodId);
}
export function toggleFavorite(item) {
  let list = getFavorites();
  const exists = list.some(f => f.siteKey === item.siteKey && f.vodId === item.vodId);
  if (exists) list = list.filter(f => !(f.siteKey === item.siteKey && f.vodId === item.vodId));
  else {
    list.unshift({ ...item, addedAt: Date.now() });
    if (list.length > 500) list.length = 500;
  }
  writeJSON(K.FAVS, list);
  _favCache = list;
  return !exists;
}

// ---------- 搜索历史 ----------
export function getSearchHistory() { return readJSON(K.SEARCH_HISTORY, []); }
export function addSearchHistory(kw) {
  if (!kw) return;
  let list = getSearchHistory().filter(k => k !== kw);
  list.unshift(kw);
  writeJSON(K.SEARCH_HISTORY, list.slice(0, 12));
}
export function removeSearchHistory(kw) {
  writeJSON(K.SEARCH_HISTORY, getSearchHistory().filter(k => k !== kw));
}
export function clearSearchHistory() { writeJSON(K.SEARCH_HISTORY, []); }

// ---------- 应用设置 ----------
const DEFAULT_SETTINGS = {
  danmuDefaultOn: true,
  autoNext: true,
  pausePrebuffer: true,       // 暂停时后台预缓冲（HLS 调大缓冲上限 / 直连网关预取）
  pausePrebufferMinutes: 3,   // 预缓冲时长（分钟）：暂停期间向前囤的量
  sourceAutoUpdateHours: 12   // 源配置自动更新间隔（0=关闭）
};
export function getSettings() {
  return { ...DEFAULT_SETTINGS, ...readJSON(K.SETTINGS, {}) };
}
export function saveSettings(patch) {
  writeJSON(K.SETTINGS, { ...getSettings(), ...patch });
}

// ---------- 跨窗口联动 ----------
const bus = new BroadcastChannel('tvboxwin-bus');
export function broadcast(type, data) { bus.postMessage({ type, data }); }
export function onBroadcast(handler) {
  bus.onmessage = (e) => handler(e.data || {});
}
