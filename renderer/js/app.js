/**
 * TVBox Win — 主界面逻辑
 * 视图：首页推荐 / 全网搜索 / 收藏 / 历史
 * 数据流：源配置 → 站点 → init/home/category/detail → 播放器窗口
 */
import { $, $$, el, escapeHtml, toast, openModal, closeModal, bindOverlayClose,
         skeletonGrid, fmtTime, fmtWhen, attachImgFade, debounce } from './ui.js';
import { safeFetchJson, getSpiderApiUrl, spiderCall } from './spider.js';
import * as store from './store.js';
import { AP_DEFAULTS, AP_ACCENTS, getAppearanceState, applyAppearance as applyAppearanceShared,
         saveAndBroadcastAppearance } from './appearance.js';
import { I } from './icons.js';

// ===================== 全局状态 =====================
const state = {
  sources: store.getSources(),
  activeIdx: store.getActiveSourceIdx(),
  config: null,          // {sites, lives, parses, stats, warnings, engineType, sourceUrl}
  site: null,            // 当前站点
  classes: [],
  filters: {},
  tid: '', tidName: '',
  extend: {},
  page: 1, pagecount: 1,
  loadingHome: false,
  view: 'home',
  searchCtl: null,
  siteLoadGen: 0,
  srcLoadGen: 0
};

const content = $('#content');
// 留空：真实版本走 tvboxNative.getAppInfo()（app.getVersion()）——
// 此前硬编码初值为真值，!appVersion 永不成立，左下角永远显示旧版本号
let appVersion = '';

// ===================== 服务状态 =====================
let svcTimer = 0;
let svcFast = false;   // 未就绪时 1s 快轮询（引擎就绪立即点亮「服务正常」，
                       // 平均省 2.5s+；就绪后回 5s 常规节奏）
async function pollService() {
  try {
    const r = await fetch('/health', { signal: AbortSignal.timeout(2500) });
    const ok = r.ok;
    setSvcStatus(ok ? 'online' : 'waiting');
  } catch (e) { setSvcStatus('offline'); }
}
function setSvcStatus(s) {
  const dot = $('#svcStatus .dot');
  const txt = $('#svcStatusText');
  const prev = txt.dataset.state || '';
  dot.className = `dot ${s === 'online' ? 'online' : s === 'waiting' ? 'waiting' : ''}`;
  txt.textContent = s === 'online' ? '服务正常' : s === 'waiting' ? '引擎启动中…' : '服务离线';
  txt.dataset.state = s;
  svcFast = s !== 'online';
  // 引擎由离线/启动中恢复上线，且源尚未加载成功 → 自动补加载
  if (s === 'online' && prev !== 'online' && !state.config && state.sources.length) {
    bootstrapSource();
  }
  const notice = $('#homeNotice .notice-card');
  if (s !== 'online' && state.view === 'home' && !state.site) {
    showOfflineNotice(s === 'waiting');
  } else if (notice && notice.dataset.kind === 'offline') {
    notice.remove();
    if (state.view === 'home' && !state.site) bootstrapSource();
  }
}
function showOfflineNotice(waiting) {
  const host = $('#homeNotice');
  host.innerHTML = '';
  host.append(el('div', { class: 'notice-card', dataset: { kind: 'offline' } },
    el('div', { class: 'nc-title' }, waiting ? '影视引擎正在启动…' : '本地服务未响应'),
    el('div', { class: 'nc-desc' },
      waiting ? '后端引擎冷启动约需 5~20 秒，正在自动等待，无需操作。'
              : '网关进程可能仍在运行但后端引擎未就绪。可尝试重启应用，或到设置中心查看引擎状态。'),
    el('button', { class: 'btn primary', onclick: () => { setSvcStatus('waiting'); pollService(); } }, '重新检测')
  ));
}

// ===================== 视图切换 =====================
function switchView(name) {
  state.view = name;
  $$('.nav-item[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  for (const v of ['home', 'search', 'fav', 'history']) {
    const view = $(`#view${v[0].toUpperCase()}${v.slice(1)}`);
    view.classList.toggle('hidden', v !== name);
    if (v === name) {
      // 强制回流重播入场动画（否则 class 已存在，动画每个视图只播一次）
      view.classList.remove('fade-view');
      void view.offsetWidth;
      view.classList.add('fade-view');
    }
  }
  content.scrollTop = 0;
  if (name === 'fav') renderFavorites();
  if (name === 'history') renderHistory();
}
$$('.nav-item[data-view]').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
$('#navSettings').addEventListener('click', () => {
  if (window.tvboxNative) window.tvboxNative.openSettings();
  else window.open('/settings', '_blank');
});

// ===================== 源配置管理 =====================
function sourceTypeBadge(url) {
  if (!url) return { label: '?', cls: 'gray' };
  if (url === 'drpy-corpus://') return { label: 'JS库', cls: 'acc' };
  if (url === 'builtin://node') return { label: 'Node', cls: 'ok' };
  if (url.endsWith('.js.md5')) return { label: 'Node', cls: 'ok' };
  return { label: 'TVBox', cls: 'acc' };
}

function renderSourceMenu() {
  const menu = $('#sourceMenu');
  menu.innerHTML = '';
  if (!state.sources.length) {
    menu.append(el('div', { class: 'dropdown-note' }, '尚未添加源配置，点击下方添加。'));
  }
  state.sources.forEach((s, i) => {
    const badge = sourceTypeBadge(s.url);
    const age = s.lastUpdated ? fmtWhen(s.lastUpdated) : '';
    menu.append(el('div', {
      class: `dropdown-item ${i === state.activeIdx ? 'active' : ''}`,
      title: age ? `上次更新：${age}` : '尚未更新过',
      onclick: () => { selectSource(i); $('#sourceDrop').classList.remove('open'); }
    },
      el('span', { class: `badge ${badge.cls}` }, badge.label),
      el('span', { class: 'di-name' }, s.name || s.url),
      i === state.activeIdx ? el('span', { class: 'badge acc' }, '使用中') : null,
      el('span', {
        class: 'muted', title: '立即更新该源（绕过缓存）', style: { cursor: 'pointer', padding: '0 5px', display: 'inline-flex' },
        html: I.refresh,
        onclick: (e) => {
          e.stopPropagation();
          selectSource(i, { force: true });
          $('#sourceDrop').classList.remove('open');
        }
      }),
      el('span', {
        class: 'muted', title: '删除该源', style: { cursor: 'pointer', padding: '0 4px' },
        onclick: (e) => {
          e.stopPropagation();
          if (!confirm(`删除源「${s.name || s.url}」？`)) return;
          state.sources.splice(i, 1);
          store.saveSources(state.sources);
          store.deleteSourceCache(s.url);
          // 删除位在活跃源之前时索引左移，否则活跃源会静默变成另一个
          if (i < state.activeIdx) state.activeIdx--;
          if (state.activeIdx >= state.sources.length) state.activeIdx = state.sources.length - 1;
          store.setActiveSourceIdx(state.activeIdx);
          renderSourceMenu();
          broadcastConfigChanged();
          if (state.sources.length) selectSource(state.activeIdx);
          else { state.config = null; state.site = null; updateSourcePill(); renderSiteMenu(); showNoSourceUI(); }
        }
      }, '✕')
    ));
  });
  if (state.sources.length) {
    menu.append(el('div', { class: 'dropdown-sep' }));
    menu.append(el('div', { class: 'dropdown-item', onclick: () => { $('#sourceDrop').classList.remove('open'); openAddSourceModal(); } }, '＋ 添加 / 管理源…'));
  }
}

function updateSourcePill() {
  const s = state.sources[state.activeIdx];
  $('#sourceLabel').textContent = s ? (s.name || s.url) : '选择源配置';
  $('#footSourceInfo').textContent = s
    ? `${s.name || s.url}${state.config && state.config.stats ? ` · ${state.config.stats.playable}/${state.config.stats.total} 站可播` : ''}`
    : '未加载源配置';
  if (window.tvboxNative && !appVersion) {
    window.tvboxNative.getAppInfo().then(info => {
      appVersion = `TVBox Win v${info.version}`;
      $('#footVer').textContent = appVersion;
    }).catch(() => {});
  } else if (appVersion) {
    $('#footVer').textContent = appVersion;
  }
}

function selectSource(idx, opts = {}) {
  state.activeIdx = idx;
  store.setActiveSourceIdx(idx);
  store.setActiveSiteKey('');
  state.site = null;
  renderSourceMenu();
  if (state.view !== 'home') switchView('home');   // 切源后回到首页视图，让变化可见
  return loadActiveSource(opts);
}

/** 切换/加载源时的占位：立即清空上一个源的内容，给出可见的加载状态 */
function showSourceLoadingUI(srcName) {
  $('#homeNotice').innerHTML = '';
  $('#homeGridHost').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  content.scrollTop = 0;
  $('#homeGridHost').append(skeletonGrid(12));
  $('#homeNotice').append(el('div', { class: 'notice-card', dataset: { kind: 'src-loading' } },
    el('div', { class: 'nc-title' }, `正在加载源「${srcName}」…`),
    el('div', { class: 'nc-desc' }, '部分发布页源首次加载需要 5~30 秒，请稍候。')));
}

/** 源加载失败的明确错误卡片（含重试），不再让旧内容悄悄留在屏幕上 */
function showSourceErrorUI(src, msg) {
  $('#homeNotice').innerHTML = '';
  $('#homeGridHost').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  content.scrollTop = 0;
  $('#homeNotice').append(el('div', { class: 'notice-card' },
    el('div', { class: 'nc-title' }, '源加载失败'),
    el('div', { class: 'nc-desc' },
      el('div', {}, `源：${src.name || src.url}`),
      el('div', {}, msg || '未知错误'),
      el('div', { style: { marginTop: '8px', color: 'var(--text-3)' } },
        '常见原因：源站失效/停更（返回网页而非配置）、网络超时，或需要特定客户端访问。')),
    el('div', { class: 'row', style: { justifyContent: 'center' } },
      el('button', { class: 'btn primary', onclick: () => loadActiveSource({ force: true }) }, '重试'),
      el('button', { class: 'btn', onclick: openAddSourceModal }, '换一个源')
    )));
}

/**
 * 加载当前源。策略：缓存优先秒开 → 后台拉取最新 → 静默更新站点列表。
 * opts.force=true 时带 refresh=1 强制绕过引擎缓存。
 */
async function loadActiveSource(opts = {}) {
  const src = state.sources[state.activeIdx];
  if (!src) {
    state.config = null;
    updateSourcePill();
    renderSiteMenu();
    showNoSourceUI();
    return false;
  }
  // 代数守卫：慢加载（最长 60s）可能被更快的后续加载超越，旧响应
  // 不得回头覆盖新源已渲染的界面（站点菜单/统计/pill 与数据错位）
  const srcGen = ++state.srcLoadGen;
  const srcStale = () => srcGen !== state.srcLoadGen;
  updateSourcePill();
  const url = src.url;
  const force = !!opts.force;

  // 缓存优先：首次打开或刚切换源时，先用缓存渲染站点列表（含离线兜底）
  const cached = store.getSourceCache(url);
  let showedCache = false;
  if (cached && cached.sites && cached.sites.length &&
      (!state.config || state.config.sourceUrl !== url)) {
    applyConfig(cached.sites, cached.lives || [], cached.stats || null, [], url, cached.updatedAt, true);
    showedCache = true;
  } else if (!state.config || state.config.sourceUrl !== url) {
    // 无缓存可显示：立即清空旧源内容，展示加载占位（否则旧内容残留，像"没切换"）
    showSourceLoadingUI(src.name || src.url);
  }

  try {
    let sites = [], lives = [], stats = null, warnings = [];
    if (url.endsWith('.js.md5') || url === 'builtin://node') {
      const data = await safeFetchJson('/api/config', null, 15000);
      const cfgRoot = data.video || data;
      sites = (cfgRoot.sites || []).map(s => ({ ...s, _ok: true }));
      lives = (cfgRoot.lives || []);
      stats = { total: sites.length, playable: sites.length, unsupported: 0 };
    } else if (url === 'drpy-corpus://') {
      const data = await safeFetchJson(`/api/ext/config?url=${encodeURIComponent(url)}${force ? '&refresh=1' : ''}`, null, 60000);
      if (data.error) throw new Error(data.error);
      sites = (data.config && data.config.sites) || [];
      lives = (data.config && data.config.lives) || [];
      stats = data.stats; warnings = data.warnings || [];
    } else {
      let data = null;
      data = await safeFetchJson(`/api/ext/config?url=${encodeURIComponent(url)}${force ? '&refresh=1' : ''}`, null, 60000);
      if (data.error) throw new Error(data.error);   // 引擎明确报错（配置无效/源站网页等）→ 直接呈现原因
      if (data.config) {
        sites = data.config.sites || [];
        lives = data.config.lives || [];
        stats = data.stats; warnings = data.warnings || [];
      } else if (Array.isArray(data.sites)) {
        sites = data.sites.map(s => ({ ...s, _ext: true, _extSrc: url, _ok: null }));
      } else {
        // 引擎端点无有效响应（兼容旧网关）→ 原样抓取
        data = await safeFetchJson(`/api/fetch_source?url=${encodeURIComponent(url)}`, null, 30000);
        const cfg = data.config || data;
        sites = (cfg.sites || []).map(s => ({ ...s, _ext: true, _extSrc: url, _ok: null }));
      }
    }
    if (!sites.length && cached && cached.sites && cached.sites.length) {
      // 远端异常返回空列表时保底用缓存
      throw new Error('远端返回空站点列表');
    }
    if (!sites.length) {
      if (srcStale()) return false;
      // 该源确实没有可用站点：清掉加载占位，给出明确提示
      $('#homeNotice').innerHTML = '';
      $('#homeGridHost').innerHTML = '';
      $('#categoryBar').innerHTML = '';
      $('#filterPanel').classList.add('hidden');
      $('#homeNotice').append(el('div', { class: 'notice-card' },
        el('div', { class: 'nc-title' }, '该源没有返回可用站点'),
        el('div', { class: 'nc-desc' }, `源：${src.name || src.url}。可能是源已停更，或站点类型暂不支持。`),
        el('div', { class: 'row', style: { justifyContent: 'center' } },
          el('button', { class: 'btn primary', onclick: () => loadActiveSource({ force: true }) }, '重新加载'),
          el('button', { class: 'btn', onclick: openAddSourceModal }, '换一个源')
        )));
      toast('该源没有返回可用站点', 'err', 3200);
      renderSiteMenu();
      return false;
    }
    if (srcStale()) return false;
    applyConfig(sites, lives, stats, warnings, url, Date.now(), false);
    store.setSourceCache(url, { sites, lives, stats, warnings, updatedAt: Date.now() });
    // 记录更新时间到源条目（设置页/自动更新判定使用）
    const list = store.getSources();
    const li = list.findIndex(s => s.url === url);
    if (li >= 0) { list[li].lastUpdated = Date.now(); store.saveSources(list); state.sources = list; }
    if (force) toast(`源已更新${stats && stats.total ? `（${stats.total} 站）` : ''}`, 'ok');
    return true;
  } catch (e) {
    if (srcStale()) return false;   // 旧加载的失败不得清掉新源正在展示的内容
    const shownFromCache = showedCache || (state.config && state.config.sourceUrl === url);
    if (shownFromCache) {
      toast(`源更新失败，继续使用本地缓存：${e.message || e}`, 'err', 3200);
    } else {
      state.config = null;
      showSourceErrorUI(src, e.message || String(e));
      toast(`源加载失败：${e.message || e}`, 'err', 3600);
    }
    return false;
  }
}

/** 应用站点配置：保持当前站点选中（后台刷新不打断浏览），否则自动挑选 */
function applyConfig(sites, lives, stats, warnings, sourceUrl, updatedAt, fromCache) {
  const prevKey = state.site ? (state.site.key || state.site.name) : null;
  state.config = { sites, lives, parses: [], stats, warnings, sourceUrl, updatedAt };
  if (warnings && warnings.length && !fromCache) toast(warnings[0], '', 3200);
  renderSiteMenu();
  const prev = prevKey ? sites.find(s => (s.key || s.name) === prevKey) : null;
  if (prev) {
    // 后台刷新：保持当前站点（仅更新引用与统计），不打断浏览
    state.site = prev;
    updateSitePill();
    updateSourcePill();
  } else {
    autoPickSite();
  }
}

function showNoSourceUI() {
  $('#homeNotice').innerHTML = '';
  $('#homeGridHost').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  $('#homeNotice').append(el('div', { class: 'notice-card' },
    el('div', { class: 'nc-title' }, '欢迎使用 TVBox Win'),
    el('div', { class: 'nc-desc' }, '第一步：添加一个源配置。推荐「一键添加 JS 源库」——内置约 280 个社区源，零依赖开箱即用；也可粘贴 TVBox JSON 订阅地址。'),
    el('button', { class: 'btn primary', onclick: openAddSourceModal }, '＋ 添加源配置')
  ));
}

function currentSites() { return (state.config && state.config.sites) || []; }

function renderSiteMenu() {
  const menu = $('#siteMenu');
  const btn = $('#siteBtn');
  menu.innerHTML = '';
  const sites = currentSites();
  if (!sites.length) {
    btn.disabled = true;
    $('#siteLabel').textContent = '站点';
    menu.append(el('div', { class: 'dropdown-note' }, '当前源没有可用站点'));
    return;
  }
  btn.disabled = false;
  const searchable = sites.filter(s => s.api || s._ext);
  for (const s of searchable) {
    const flag = s._ok === false ? '🔒' : (s._ok === true ? '✓' : '·');
    menu.append(el('div', {
      class: `dropdown-item ${state.site && s.key === state.site.key ? 'active' : ''}`,
      title: s._ok === false ? (s._reason || '需安卓 Dex 引擎') : s.name,
      onclick: () => { selectSite(s); $('#siteDrop').classList.remove('open'); }
    },
      el('span', { class: 'di-name' }, `${flag} ${s.name || s.key}`),
      s.searchable === 0 ? el('span', { class: 'badge gray' }, '不可搜') : null
    ));
  }
}

function autoPickSite() {
  const sites = currentSites();
  if (!sites.length) { state.site = null; updateSitePill(); return; }
  const savedKey = store.getActiveSiteKey();
  let pick = savedKey ? sites.find(s => (s.key || s.name) === savedKey) : null;
  if (!pick) pick = sites.find(s => s._ok !== false && (s.api || s._ext));
  if (!pick) pick = sites[0];
  selectSite(pick, true);
}

function updateSitePill() {
  $('#siteLabel').textContent = state.site ? (state.site.name || state.site.key) : '站点';
  $('#siteBtn').disabled = !state.site;
}

function selectSite(site, silent) {
  state.site = site;
  state.tid = ''; state.extend = {};
  state.classes = []; state.filters = {};
  store.setActiveSiteKey(site.key || site.name);
  updateSitePill();
  renderSiteMenu();
  if (state.view !== 'home') switchView('home');
  loadSiteHome();
}

// ===================== 添加源 =====================
function openAddSourceModal() {
  openModal($('#addSourceOverlay'));
  setTimeout(() => $('#newSourceUrl').focus(), 60);
}
$('#btnAddSource').addEventListener('click', openAddSourceModal);
$('#btnCloseAddSource').addEventListener('click', () => closeModal($('#addSourceOverlay')));
bindOverlayClose($('#addSourceOverlay'));
$('#btnSaveNewSource').addEventListener('click', () => {
  const name = $('#newSourceName').value.trim();
  const url = $('#newSourceUrl').value.trim();
  if (!url) { toast('请填写源地址', 'err'); return; }
  if (state.sources.some(s => s.url === url)) { toast('该源已存在', 'err'); return; }
  state.sources.push({ name: name || defaultSourceName(url), url });
  store.saveSources(state.sources);
  closeModal($('#addSourceOverlay'));
  $('#newSourceName').value = ''; $('#newSourceUrl').value = '';
  selectSource(state.sources.length - 1);
  broadcastConfigChanged();
});
$('#btnAddCorpus').addEventListener('click', async () => {
  if (state.sources.some(s => s.url === 'drpy-corpus://')) {
    toast('JS 源库已在列表中');
    return;
  }
  try {
    const info = await safeFetchJson('/api/ext/corpus_info', null, 5000);
    state.sources.push({ name: `内置 JS 源库${info && info.corpusCount ? `（${info.corpusCount} 站）` : ''}`, url: 'drpy-corpus://' });
    store.saveSources(state.sources);
    closeModal($('#addSourceOverlay'));
    selectSource(state.sources.length - 1);
    broadcastConfigChanged();
  } catch (e) {
    state.sources.push({ name: '内置 JS 源库', url: 'drpy-corpus://' });
    store.saveSources(state.sources);
    closeModal($('#addSourceOverlay'));
    selectSource(state.sources.length - 1);
  }
});
function defaultSourceName(url) {
  if (url === 'drpy-corpus://') return '内置 JS 源库';
  if (url === 'builtin://node') return '内置 Node 站点';
  try { return new URL(url).hostname; } catch (e) { return url.slice(0, 24); }
}
function broadcastConfigChanged() { store.broadcast('config-changed', {}); }

// ===================== 分享链接直接播放 =====================
// 后端内置 push（推送）站点：POST /api/spider/push/detail 传分享链接 → 解析网盘文件 → play 播放。
// 这里负责从用户粘贴的任意文本中提取分享链接与提取码，并按网盘类型把提取码拼进链接
// （各网盘解析器只从链接串中读提取码，格式需与后端正则匹配）。
const SHARE_PROVIDERS = [
  { id: 'quark',   name: '夸克网盘', re: /https?:\/\/pan\.quark\.cn\/s\/[A-Za-z0-9_-]+/i, codeStyle: null },
  { id: 'uc',      name: 'UC网盘',   re: /https?:\/\/drive\.uc\.cn\/s\/[A-Za-z0-9_-]+/i, codeStyle: null },
  { id: 'baidu',   name: '百度网盘', re: /https?:\/\/pan\.baidu\.com\/s\/[A-Za-z0-9_-]+/i, codeStyle: 'query' },
  { id: 'pan115',  name: '115网盘',  re: /https?:\/\/(?:www\.)?(?:(?:115|anxia)\.com|115cdn\.com)\/s\/[A-Za-z0-9_-]+/i, codeStyle: 'hash' },
  { id: 'pan123',  name: '123网盘',  re: /https?:\/\/(?:www\.)?(?:123(?:684|865|912|592|pan)\.(?:com|cn)|[A-Za-z0-9]+\.share\.[A-Za-z0-9.-]+)\/(?:s|123pan)\/[\w-]+/i, codeStyle: 'query' },
  { id: 'pan189',  name: '天翼云盘', re: /https?:\/\/(?:cloud\.189\.cn|content\.21cn\.com)\/[^\s<>"'[\]()（）【】、。，；：！？]+/i, codeStyle: 'query' },
  { id: 'new139',  name: '移动云盘', re: /https?:\/\/(?:yun\.139\.com|caiyun\.139\.com|share-kd-njs\.yun\.139\.com)\/[^\s<>"'[\]()（）【】、。，；：！？]+/i, codeStyle: 'query' },
  { id: 'guangya', name: '光鸭网盘', re: /https?:\/\/(?:www\.)?guangyapan\.com\/s\/[A-Za-z0-9_-]+/i, codeStyle: null },
  { id: 'thunder', name: '迅雷云盘', re: /https?:\/\/pan\.xunlei\.com\/s\/[A-Za-z0-9_-]+/i, codeStyle: 'query' }
];
const SHARE_DIRECT_RE = /https?:\/\/[^\s<>"'[\]()（）【】、。，；：！？]+\.(?:mp4|mkv|m3u8|mov|ts|webm)(?:\?[^\s<>"'[\]()（）【】]*)?/i;
const SHARE_CODE_RE = /(?:提取码|访问码|密码|pwd|passcode|receive_code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})\b/i;
const SHARE_URL_RE = /https?:\/\/[^\s<>"'[\]()（）【】、。，；：！？《》“”‘’…—]+/gi;

/**
 * 从粘贴文本提取分享信息。
 * @returns {{kind:'pan'|'direct', provider:string, providerName:string, url:string, code:string, finalUrl:string}|null}
 */
function extractShareInfo(text) {
  text = String(text || '');
  const urls = (text.match(SHARE_URL_RE) || [])
    .map(u => u.replace(/[，。；、,.;:！？!?）)】'"！？.,;]+$/g, ''))
    .filter(Boolean);
  // 两轮扫描：优先网盘分享链接，其次视频直链
  for (const raw of urls) {
    const provider = SHARE_PROVIDERS.find(p => p.re.test(raw));
    if (provider) {
      let code = extractShareCode(text, raw);
      return {
        kind: 'pan', provider: provider.id, providerName: provider.name,
        url: raw, code,
        finalUrl: appendShareCode(provider, raw, code)
      };
    }
  }
  for (const raw of urls) {
    if (SHARE_DIRECT_RE.test(raw)) {
      return { kind: 'direct', provider: 'direct', providerName: '视频直链', url: raw, code: '', finalUrl: raw };
    }
  }
  return null;
}

function extractShareCode(text, url) {
  // 链接自身已带提取码参数时直接取用；否则从文本里找
  const inUrl = url.match(/[?&#](?:pwd|password|passcode|receive_code|accessCode)=([A-Za-z0-9]{4,8})/i);
  if (inUrl) return inUrl[1];
  const m = text.match(SHARE_CODE_RE);
  return m ? m[1] : '';
}

/** 按后端各网盘解析器接受的格式，把提取码拼进链接 */
function appendShareCode(provider, url, code) {
  if (!code || !provider.codeStyle) return url;
  if (/([?&#])(?:pwd|password|passcode|receive_code|accessCode)=/i.test(url)) return url;   // 已带
  const sep = provider.codeStyle === 'hash' ? '#'
    : (url.includes('?') ? '&' : '?');
  return `${url}${sep}pwd=${code}`;
}

function openSharePlayModal() {
  openModal($('#sharePlayOverlay'));
  setTimeout(() => $('#sharePlayInput').focus(), 60);
  updateSharePreview();
}

function updateSharePreview() {
  const box = $('#sharePlayPreview');
  const info = extractShareInfo($('#sharePlayInput').value);
  box.innerHTML = '';
  if (!info) {
    box.classList.remove('ok', 'err');
    box.textContent = $('#sharePlayInput').value.trim() ? '未识别到可播放的分享链接' : '等待粘贴分享内容…';
    $('#btnSharePlayGo').disabled = true;
    return;
  }
  box.classList.add('ok');
  box.classList.remove('err');
  const kids = [
    el('span', { class: 'sp-provider' }, info.providerName),
    el('span', { class: 'sp-url' }, info.finalUrl)
  ];
  if (info.code) kids.push(el('span', { class: 'sp-code' }, `提取码 ${info.code}`));
  box.append(...kids);
  $('#btnSharePlayGo').disabled = false;
}

function playShareLink(info) {
  const vodName = `分享播放·${info.providerName}`;
  launchPlayerWindow({
    mode: 'detail',
    vodId: info.finalUrl,
    vod: { vod_id: info.finalUrl, vod_name: vodName, vod_pic: '' },
    vodName,
    siteKey: 'push', siteName: '分享播放',
    initUrl: '/api/spider/push/init',
    detailUrl: '/api/spider/push/detail',
    playUrl: '/api/spider/push/play'
  });
}

$('#btnSharePlay').addEventListener('click', openSharePlayModal);
$('#btnCloseSharePlay').addEventListener('click', () => closeModal($('#sharePlayOverlay')));
bindOverlayClose($('#sharePlayOverlay'));
$('#btnSharePlayCancel').addEventListener('click', () => closeModal($('#sharePlayOverlay')));
$('#sharePlayInput').addEventListener('input', debounce(updateSharePreview, 200));
$('#btnSharePlayPaste').addEventListener('click', async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (t) { $('#sharePlayInput').value = t; updateSharePreview(); }
  } catch (e) { toast('读取剪贴板失败，请手动粘贴', 'err'); }
});
$('#btnSharePlayGo').addEventListener('click', () => {
  const info = extractShareInfo($('#sharePlayInput').value);
  if (!info) { toast('未识别到分享链接', 'err'); return; }
  closeModal($('#sharePlayOverlay'));
  $('#sharePlayInput').value = '';
  updateSharePreview();
  playShareLink(info);
  toast(`正在打开：${info.providerName}`, 'ok');
});

$('#btnAddBuiltin').addEventListener('click', () => {
  if (state.sources.some(s => s.url === 'builtin://node')) {
    toast('内置 Node 站点源已存在');
    return;
  }
  state.sources.push({ name: '内置 Node 站点（稳定）', url: 'builtin://node' });
  store.saveSources(state.sources);
  closeModal($('#addSourceOverlay'));
  selectSource(state.sources.length - 1);
  broadcastConfigChanged();
});

// ===================== 外观设置 =====================
// token/落盘/广播在 appearance.js（三窗口共享）；此处只保留面板交互
let apState = getAppearanceState();
function applyAppearance() { applyAppearanceShared(apState); }
function saveAppearance() { saveAndBroadcastAppearance(apState); }
const saveAppearanceDebounced = debounce(() => saveAppearance(), 300);
// 关窗/关页兜底冲刷，防抖 300ms 内的最后一步不丢
window.addEventListener('pagehide', () => { try { saveAppearance(); } catch (e) {} });

function setAppearance(patch) {
  apState = { ...apState, ...patch };
  applyAppearance();
  saveAppearanceDebounced();
  refreshAppearancePanel();
}

function openAppearancePanel() {
  $('#apOverlay').classList.add('open');
  renderAppearancePanel();
}
function closeAppearancePanel() {
  $('#apOverlay').classList.remove('open');
  saveAppearance();   // 立即冲刷防抖中的改动
}

let apPanelBuilt = false;
function renderAppearancePanel() {
  if (!apPanelBuilt) { buildAppearancePanel(); apPanelBuilt = true; }
  refreshAppearancePanel();
}

/** 色板等静态结构只建一次（原每 tick 全量重建：自定义色 input 拖动中自身被反复移出 DOM） */
function buildAppearancePanel() {
  const sw = $('#apSwatches');
  sw.innerHTML = '';
  for (const a of AP_ACCENTS) {
    sw.append(el('button', {
      class: 'ap-swatch',
      'data-v': a.v,
      title: a.name,
      style: { background: a.v || 'var(--accent)' },
      onclick: () => setAppearance({ accent: a.v })
    }));
  }
  const custom = el('div', { class: 'ap-swatch ap-swatch-custom', title: '自定义颜色' });
  const colorInput = document.createElement('input');
  colorInput.type = 'color';
  colorInput.id = 'apCustomColor';
  colorInput.addEventListener('input', () => setAppearance({ accent: colorInput.value }));
  custom.append(colorInput);
  sw.append(custom);
}

/** 刷新只改 active class / 数值文本 / 色轮当前值，不重建节点 */
function refreshAppearancePanel() {
  $('#apCardW').value = apState.cardW;  $('#apCardWVal').textContent = `${apState.cardW}px`;
  $('#apGap').value = apState.gap;      $('#apGapVal').textContent = `${apState.gap}px`;
  $('#apRadius').value = apState.radius; $('#apRadiusVal').textContent = `${apState.radius}px`;
  $$('#apView .ap-chip').forEach(b => b.classList.toggle('active', b.dataset.v === apState.view));
  $$('#apBg .ap-chip').forEach(b => b.classList.toggle('active', b.dataset.v === apState.bg));
  $$('#apToggles .ap-chip').forEach(b => b.classList.toggle('active', !!apState[b.dataset.k]));
  $$('#apSwatches .ap-swatch[data-v]').forEach(b => {
    const v = b.dataset.v || '';
    b.classList.toggle('active', apState.accent === v);
  });
  const colorInput = $('#apCustomColor');
  if (colorInput) colorInput.value = /^#[0-9a-f]{6}$/i.test(apState.accent) ? apState.accent : '#e8e4da';
}

$('#btnAppearance').addEventListener('click', openAppearancePanel);
$('#btnApClose').addEventListener('click', closeAppearancePanel);
$('#btnApDone').addEventListener('click', closeAppearancePanel);
$('#btnApReset').addEventListener('click', () => setAppearance({ ...AP_DEFAULTS }));
$('#apCardW').addEventListener('input', e => { apState.cardW = Number(e.target.value); applyAppearance(); $('#apCardWVal').textContent = `${apState.cardW}px`; saveAppearanceDebounced(); });
$('#apGap').addEventListener('input', e => { apState.gap = Number(e.target.value); applyAppearance(); $('#apGapVal').textContent = `${apState.gap}px`; saveAppearanceDebounced(); });
$('#apRadius').addEventListener('input', e => { apState.radius = Number(e.target.value); applyAppearance(); $('#apRadiusVal').textContent = `${apState.radius}px`; saveAppearanceDebounced(); });
$$('#apView .ap-chip').forEach(b => b.addEventListener('click', () => setAppearance({ view: b.dataset.v })));
$$('#apBg .ap-chip').forEach(b => b.addEventListener('click', () => setAppearance({ bg: b.dataset.v })));
$$('#apToggles .ap-chip').forEach(b => b.addEventListener('click', () => setAppearance({ [b.dataset.k]: !apState[b.dataset.k] })));
applyAppearance();

// ===================== 播放窗口唤回 =====================
// 有播放器窗口打开时，顶栏出现「显示播放窗口」按钮，一键置前（不用去任务栏找）。
(function initPlayerFocusButton() {
  const btn = $('#btnPlayers');
  const badge = $('#btnPlayersBadge');
  if (!window.tvboxNative) return;   // 纯浏览器环境无 IPC，按钮保持隐藏
  const sync = (n) => {
    btn.classList.toggle('hidden', !(n > 0));
    if (badge) {
      badge.textContent = n;
      badge.style.display = n > 1 ? 'grid' : 'none';
    }
  };
  window.tvboxNative.onPlayerWindows(sync);
  window.tvboxNative.getPlayerCount().then(sync).catch(() => {});
  btn.addEventListener('click', async () => {
    try {
      const n = await window.tvboxNative.focusPlayer();
      if (!n) toast('没有正在运行的播放窗口', 'err');
    } catch (e) { /* ignore */ }
  });
})();

// 下拉开合
function bindDropdown(btnId, menuHostId) {
  const root = $(menuHostId).parentElement;
  $(btnId).addEventListener('click', (e) => {
    e.stopPropagation();
    const was = root.classList.contains('open');
    $$('.dropdown.open').forEach(d => d.classList.remove('open'));
    if (!was) root.classList.add('open');
  });
  root.addEventListener('mousedown', (e) => e.stopPropagation());
}
bindDropdown('#sourceBtn', '#sourceMenu');
bindDropdown('#siteBtn', '#siteMenu');
document.addEventListener('mousedown', (e) => {
  $$('.dropdown.open').forEach(d => d.classList.remove('open'));
  // 搜索框区域（含历史弹层）内的 mousedown 不隐藏弹层：
  // 否则弹层在 mousedown 时被 display:none，mouseup 落空，click 永远到不了历史项
  if (!$('#searchBox').contains(e.target)) {
    $('#searchHistoryPop').classList.add('hidden');
  }
});

// ===================== 首页 / 分类 =====================
async function loadSiteHome(retried) {
  const gen = ++state.siteLoadGen;
  if (!state.site) return;
  $('#homeNotice').innerHTML = '';
  $('#categoryBar').innerHTML = '';
  $('#filterPanel').classList.add('hidden');
  $('#homeGridHost').innerHTML = '';
  $('#homeGridHost').append(skeletonGrid(18));
  $('#infiniteSentinel').classList.add('hidden');
  state.loadingHome = true;
  try {
    spiderCall(state.site, 'init', {}, state.config.sourceUrl, 20000).catch(() => {});
    const data = await spiderCall(state.site, 'home', {}, state.config.sourceUrl, 45000);
    if (gen !== state.siteLoadGen) return;
    if (data.error) throw new Error(data.error);
    state.classes = data.class || [];
    state.filters = data.filters || {};
    state._siteErrStreak = null;   // 加载成功：连败计数清零，下次失败重新起算
    renderCategoryBar();
    renderFilterPanel();
    renderVideoCards(data.list || [], $('#homeGridHost'), true);
    if (!(data.list || []).length) renderEmpty($('#homeGridHost'), '该站点首页暂无推荐内容');
    setViewTitle('');
  } catch (e) {
    if (gen !== state.siteLoadGen) return;
    const msg = e.message || String(e);
    // 引擎未就绪（无缓存可用的冷启动）→ 提示并等待上线后自动重试
    if (/backend unreachable|引擎启动中/i.test(msg)) {
      renderEngineBootingCard(gen);
      return;
    }
    // 源站上游超时/网络类错误 → 自动重试一次（drpy 源首次冷连接常见）
    if (!retried && /超时|timeout|network|ENOTFOUND|ECONN|EAI_AGAIN|fetch failed|socket hang up/i.test(msg)) {
      const host = $('#homeGridHost');
      host.innerHTML = '';
      host.append(el('div', { class: 'detail-loading' },
        el('div', { class: 'spinner' }),
        el('div', { class: 'muted' }, `首次连接 ${state.site.name || state.site.key} 超时，正在自动重试…`)));
      setTimeout(() => { if (gen === state.siteLoadGen) loadSiteHome(true); }, 1500);
      return;
    }
    renderSiteError(msg);
  } finally {
    if (gen === state.siteLoadGen) state.loadingHome = false;
  }
}

/** 引擎启动中卡片：等待引擎上线后自动重载（gen 失守即放弃） */
function renderEngineBootingCard(gen) {
  $('#homeGridHost').innerHTML = '';
  $('#homeNotice').innerHTML = '';
  $('#homeNotice').append(el('div', { class: 'notice-card', dataset: { kind: 'booting' } },
    el('div', { class: 'nc-title' }, '影视引擎正在启动…'),
    el('div', { class: 'nc-desc' }, '首次启动需要 5~20 秒加载引擎配置。当前站点内容将在引擎就绪后自动加载。'),
    el('div', { class: 'row', style: { justifyContent: 'center' } },
      el('div', { class: 'spinner' }),
      el('span', { class: 'muted', style: { fontSize: '12.5px' } }, '自动等待中，无需操作'))));
  const timer = setInterval(async () => {
    if (gen !== state.siteLoadGen) { clearInterval(timer); return; }
    try {
      const r = await fetch('/health', { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        clearInterval(timer);
        if (gen === state.siteLoadGen) loadSiteHome();
      }
    } catch (e) { /* 引擎仍未就绪，继续等 */ }
  }, 1500);
}

function renderCategoryBar() {
  const bar = $('#categoryBar');
  bar.innerHTML = '';
  bar.append(el('button', {
    class: `chip ${!state.tid ? 'active' : ''}`,
    onclick: () => loadSiteHome()
  }, '推荐首页'));
  for (const c of state.classes) {
    bar.append(el('button', {
      class: `chip ${state.tid === c.type_id ? 'active' : ''}`,
      onclick: () => loadCategory(c.type_id, c.type_name, {})
    }, c.type_name));
  }
}

function renderFilterPanel() {
  const panel = $('#filterPanel');
  const fidFilters = state.filters[state.tid];
  if (!state.tid || !fidFilters || !fidFilters.length) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  panel.innerHTML = '';
  for (const group of fidFilters) {
    const row = el('div', { class: 'filter-row' },
      el('div', { class: 'fkey' }, group.name || group.key));
    const vals = el('div', { class: 'fvals' });
    for (const opt of (group.value || [])) {
      const active = (state.extend[group.key] || '') === (opt.v || '');
      vals.append(el('span', {
        class: `fval ${active ? 'active' : ''}`,
        onclick: () => {
          if (opt.v) state.extend[group.key] = opt.v;
          else delete state.extend[group.key];
          renderFilterPanel();
          loadCategory(state.tid, state.tidName, { ...state.extend });
        }
      }, opt.n));
    }
    row.append(vals);
    panel.append(row);
  }
}

async function loadCategory(tid, tidName, extend, append = false) {
  const gen = ++state.siteLoadGen;
  if (!state.site) return;
  state.tid = tid; state.tidName = tidName || '';
  state.extend = extend || {};
  renderCategoryBar();
  renderFilterPanel();
  setViewTitle(tidName ? `${tidName} · ` : '');
  if (!append) {
    state.page = 1; state.pagecount = 1;
    $('#homeGridHost').innerHTML = '';
    $('#homeGridHost').append(skeletonGrid(18));
    content.scrollTop = 0;
  } else {
    $('#infiniteSentinel').classList.remove('hidden');
  }
  try {
    const body = { tid: tid || undefined, pg: state.page, filter: true };
    if (Object.keys(state.extend).length) body.extend = state.extend;
    const data = await spiderCall(state.site, 'category', body, state.config.sourceUrl, 45000);
    if (gen !== state.siteLoadGen) return;
    state.pagecount = data.pagecount || 1;
    state._siteErrStreak = null;   // 加载成功：连败计数清零，下次失败重新起算
    if (!append) {
      $('#homeGridHost').innerHTML = '';
      renderVideoCards(data.list || [], $('#homeGridHost'), true);
      if (!(data.list || []).length) renderEmpty($('#homeGridHost'), '该分类下暂无内容');
    } else {
      renderVideoCards(data.list || [], $('#homeGridHost'), false);
    }
    if (state.page >= state.pagecount) $('#infiniteSentinel').classList.add('hidden');
  } catch (e) {
    if (gen !== state.siteLoadGen) return;
    if (!append) {
      if (/backend unreachable|引擎启动中/i.test(e.message || '')) { renderEngineBootingCard(gen); return; }
      renderSiteError(e.message || String(e));
    } else {
      // 追加失败：回滚页码（失败页不被永久跳过），sentinel 保持可见供再次触发
      state.page = Math.max(1, state.page - 1);
      toast(`加载更多失败：${e.message || e}`, 'err');
    }
  } finally {
    // 只允许当前代次的请求动 sentinel：旧请求的 finally 会把新分类
    // 刚亮出的 sentinel 藏掉，无限滚动从此失灵（直到重选分类）
    if (gen === state.siteLoadGen) {
      $('#infiniteSentinel').classList.toggle('hidden', state.page >= state.pagecount);
    }
  }
}

// 无限滚动：IntersectionObserver 预加载（rootMargin 60% 提前量，滚动中持续触发），
// 替代原「尾沿 debounce」——滚到底部不再出现「硬停-等加载-再滚」顿挫
let loadingNext = false;
const sentinelIO = new IntersectionObserver((ents) => {
  if (!ents.some(x => x.isIntersecting)) return;
  if (state.view !== 'home' || !state.tid || state.loadingHome || loadingNext) return;
  if (state.page >= state.pagecount) return;
  loadingNext = true;
  state.page++;
  loadCategory(state.tid, state.tidName, { ...state.extend }, true).finally(() => { loadingNext = false; });
}, { root: content, rootMargin: '60% 0px' });
sentinelIO.observe($('#infiniteSentinel'));

function renderSiteError(msg) {
  $('#homeGridHost').innerHTML = '';
  const host = $('#homeNotice');
  host.innerHTML = '';
  // 连接被远端中断/超时类错误：多为网络瞬断（本机代理/TUN 开启时常见），
  // 引擎层已自动重试仍失败才会走到这里——提示「重试可愈」而非「站点不可用」。
  // 同站点同错误连续失败 ≥2 次（手动重试过仍失败）→ 升级为出口过滤指引：
  // 这类站点按 IP 过滤非家宽出口（实测玩偶系 333291/666291/muoua 全家），
  // TUN 把非 CN 域名连同真实 IP 连接一起路由进境外节点，任何重试都无效，
  // 只有代理侧按域名 DIRECT 直连（家宽出口）或关 TUN 才能恢复
  const transient = /socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|请求超时|time[\s-]?out/i.test(String(msg || ''));
  const sk = state.site && state.site.key;
  const st = state._siteErrStreak || (state._siteErrStreak = {});
  if (st.key === sk && st.msg === msg) st.count++; else Object.assign(st, { key: sk, msg, count: 1 });
  const persistent = transient && st.count >= 2;
  const hint = !transient ? ''
    : persistent
      ? '连接被对方接受后立即断开，已自动+手动多次重试仍失败——这不是站点挂了，而是本机代理/TUN 把该站点路由到了境外节点，站点拒绝非家宽出口。请在 Clash 中为该站点的域名添加直连规则（如 DOMAIN-SUFFIX,域名,DIRECT，置于规则列表靠前位置），或临时关闭 TUN 模式后重试；'
      : '多为网络瞬断（本机代理/TUN 开启时常见），点「重试」通常即可恢复；';
  host.append(el('div', { class: 'site-error' },
    el('div', { class: 'se-title' }, `「${state.site.name || state.site.key}」加载失败`),
    el('div', { class: 'se-desc' }, `${escapeHtml(msg || '未知错误')}。${hint}该站点可能暂时不可用，可尝试切换其他站点。`),
    el('div', { class: 'row' },
      el('button', { class: 'btn', onclick: () => loadSiteHome() }, '重试'),
      quickSiteBtn('dkewl', '切到独播'),
      quickSiteBtn('guazi', '瓜子'),
      quickSiteBtn('豆瓣', '豆瓣')
    )
  ));
}
function quickSiteBtn(kw, label) {
  return el('button', { class: 'btn sm', onclick: () => switchQuickSite(kw) }, label);
}
function switchQuickSite(kw) {
  const s = currentSites().find(x =>
    x._ok !== false && ((x.key || '').toLowerCase().includes(kw.toLowerCase()) ||
                        (x.name || '').includes(kw)));
  if (s) selectSite(s);
  else toast(`当前源未找到「${kw}」站点`, 'err');
}

function renderEmpty(host, msg) {
  host.append(el('div', { class: 'empty' },
    el('div', { class: 'empty-icon', html: I.filmFrame }),
    el('div', { class: 'empty-title' }, '这里空空如也'),
    el('div', { class: 'empty-desc' }, msg)));
}

function setViewTitle(prefix) {
  const siteName = state.site ? (state.site.name || state.site.key) : '';
  document.title = `${prefix}${siteName} · TVBox Win`;
}

// ===================== 卡片 =====================
// 事件委托：卡片交互统一挂 grid 容器（千卡场景监听器从 ~6000 个降为每 grid 6 个），
// card→数据 的映射走 WeakMap（卡片被 innerHTML 清空后自动可回收）
const cardData = new WeakMap();   // card element -> { item, site, pressed }
function bindGridDelegation(grid) {
  if (grid.__delegated) return;
  grid.__delegated = true;
  const pressTimers = new Map();   // pointerId -> { card, timer, pressed }
  let lastPress = null;            // { card, pressed }：长按触发后吞掉随后的 click

  grid.addEventListener('click', (e) => {
    const card = e.target.closest('.vcard');
    if (!card) return;
    const rec = cardData.get(card);
    if (!rec) return;
    if (lastPress && lastPress.card === card && lastPress.pressed) {
      lastPress.pressed = false;
      return;   // 长按已消费这次按压
    }
    openPlayerForVod(rec.item, rec.site);
  });
  grid.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.vcard');
    if (!card) return;
    const rec = cardData.get(card);
    if (!rec) return;
    e.preventDefault();
    performSearch(rec.item.vod_name);
  });
  grid.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;   // 仅左键长按；右键由 contextmenu 处理
    const card = e.target.closest('.vcard');
    if (!card) return;
    const rec = cardData.get(card);
    if (!rec) return;
    const entry = { card, pressed: false, timer: 0 };
    entry.timer = setTimeout(() => {
      entry.pressed = true;
      lastPress = { card, pressed: true };
      if (navigator.vibrate) navigator.vibrate(45);
      performSearch(rec.item.vod_name);
    }, 520);
    pressTimers.set(e.pointerId, entry);
  });
  const cancel = (e) => {
    const entry = pressTimers.get(e.pointerId);
    if (entry) { clearTimeout(entry.timer); pressTimers.delete(e.pointerId); }
  };
  grid.addEventListener('pointermove', cancel);
  grid.addEventListener('pointerup', cancel);
  grid.addEventListener('pointerleave', cancel);
  grid.addEventListener('pointercancel', cancel);
}

function createVideoCard(item, opts = {}) {
  const name = item.vod_name || '未知';
  const remarks = item.vod_remarks || '';
  const card = el('div', { class: 'vcard', title: name });
  const poster = el('div', { class: 'poster', 'data-hint': `右键 / 长按：全网搜「${name.slice(0, 8)}…」` });
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.src = item.vod_pic || '';
  img.alt = name;
  attachImgFade(img);
  poster.append(img);
  if (remarks) poster.append(el('span', { class: 'remarks' }, remarks));
  if (opts.siteLabel) poster.append(el('span', { class: 'site-tag' }, opts.siteLabel));
  if (opts.isFav) poster.append(el('span', { class: 'fav-tag' }, '★'));
  card.append(poster);
  card.append(el('div', { class: 'vname' }, name));
  card.append(el('div', { class: 'vsub' }, item.vod_actor || item.type_name || remarks || ''));
  cardData.set(card, { item, site: opts.site || null, pressed: false });
  return card;
}

function renderVideoCards(list, host, replace) {
  if (replace) host.innerHTML = '';
  let grid = host.querySelector(':scope > .grid');
  if (!grid) {
    grid = el('div', { class: 'grid' });
    bindGridDelegation(grid);
    host.append(grid);
  }
  const frag = document.createDocumentFragment();
  for (const item of list) {
    if (!item || !item.vod_name) continue;
    frag.append(createVideoCard(item));
  }
  grid.append(frag);
}

// ===================== 直达播放器 =====================
/**
 * 点卡片直接打开播放器窗口（detail 模式：播放器自行拉取详情/选集/续播点），
 * 详情信息（海报/简介/来源/集数）展示在播放器右侧面板中。
 */
function openPlayerForVod(item, siteOverride, resumeFrom = null) {
  if (!item || item.vod_id == null) { toast('无效的影片条目', 'err'); return; }
  const site = siteOverride || state.site;
  if (!site || !state.config) { toast('请先选择源与站点', 'err'); return; }
  const siteKey = site.key || site.name;
  const siteName = site.name || site.key;
  launchPlayerWindow({
    mode: 'detail',
    vodId: item.vod_id,
    vod: { vod_id: item.vod_id, vod_name: item.vod_name || '', vod_pic: item.vod_pic || '' },
    siteKey, siteName,
    initUrl: getSpiderApiUrl(site, 'init', state.config.sourceUrl),
    playUrl: getSpiderApiUrl(site, 'play', state.config.sourceUrl),
    detailUrl: getSpiderApiUrl(site, 'detail', state.config.sourceUrl),
    resume: resumeFrom ? {
      lineIndex: resumeFrom.lineIndex || 0,
      epIndex: resumeFrom.epIndex || 0,
      startSeek: resumeFrom.startSeek ?? resumeFrom.currentTime ?? 0
    } : null
  });
}

// ===================== 播放器窗口 =====================
function b64(obj) {
  return btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
}

function launchPlayerWindow(payload) {
  payload.createdAt = Date.now();
  const k = 'pp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  try { localStorage.setItem(`tvbox_popup_payload_${k}`, JSON.stringify(payload)); } catch (e) {}
  let p = encodeURIComponent(b64(payload));
  if (p.length > 48000) {
    p = encodeURIComponent(b64({ ...payload, lines: payload.lines ? [payload.lines[payload.lineIndex]] : [], lineIndex: 0 }));
  }
  window.open(`/player.html?v=${Date.now()}#k=${k}&p=${p}`, '_blank');
}

// 清扫 1 小时前的孤儿 payload（原仅启动跑一次：应用常驻托盘数天后残留堆积）
function sweepPayloads() {
  try {
    const now = Date.now();
    // 倒序遍历：removeItem 会把后续索引前移，正序遍历每个删除后都会跳过紧邻的下一个键
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.startsWith('tvbox_popup_payload_')) {
        try {
          const v = JSON.parse(localStorage.getItem(key));
          if (!v || !v.createdAt || now - v.createdAt > 3600e3) localStorage.removeItem(key);
        } catch (e) { localStorage.removeItem(key); }
      }
    }
  } catch (e) {}
}
sweepPayloads();
setInterval(sweepPayloads, 60e3);

// ===================== 全网搜索 =====================
function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

let builtinSitesCache = null;
async function getBuiltinSites() {
  if (builtinSitesCache) return builtinSitesCache;
  try {
    const data = await safeFetchJson('/api/config', null, 15000);
    const cfgRoot = data.video || data;
    const sites = (cfgRoot.sites || []).map(s => ({ ...s, _ok: true, __builtin: true }));
    builtinSitesCache = sites;
    return sites;
  } catch (e) { return []; }
}

async function buildSearchPool() {
  const pool = [];
  const aliasSeen = new Set();
  for (const s of currentSites()) {
    if (!s.api && !s._ext) continue;
    if (s.searchable === 0) continue;
    if (s._ok === false) continue;
    const alias = s._alias || s.key || s.name;
    if (aliasSeen.has(alias)) continue;
    aliasSeen.add(alias);
    pool.push(s);
  }
  const builtins = await getBuiltinSites();
  for (const s of builtins) {
    const alias = s.key || s.name;
    if (aliasSeen.has(alias)) continue;
    // 与当前源站点同名/同别名的内置站跳过
    if (currentSites().some(x => (x._alias || x.key || x.name) === alias)) continue;
    aliasSeen.add(alias);
    pool.push(s);
  }
  return pool.slice(0, 70);
}

async function performSearch(kw) {
  kw = String(kw || '').trim();
  if (!kw) return;
  store.addSearchHistory(kw);
  searchFilterAlias = '';   // 新搜索重置源筛选，避免旧筛选把新结果过滤成空
  searchChipsSig = '';
  switchView('search');
  $('#searchInput').value = kw;
  $('#searchHead').innerHTML = '';
  $('#srcChips').classList.add('hidden');
  const host = $('#searchGridHost');
  host.innerHTML = '';
  host.append(skeletonGrid(18));

  if (state.searchCtl) state.searchCtl.abort();
  const ctl = new AbortController();
  state.searchCtl = ctl;

  // 搜索结果不做任何缓存（含内存/磁盘层）：时效性强，重复搜索永远实时打引擎

  const pool = await buildSearchPool();
  if (ctl.signal.aborted) return;
  const extSrc = state.config ? state.config.sourceUrl : '';
  const groups = new Map();   // normKey → {title, remarks, items:[{item, site}]}
  let failCount = 0, done = 0;
  const startTime = Date.now();
  let renderTimer = null;

  const scheduleRender = () => {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (!ctl.signal.aborted) renderSearchResults(kw, groups, failCount, pool.length, done, Date.now() - startTime > 3000);
    }, 350);
  };

  const searchOne = async (site) => {
    try {
      const data = await spiderCall(site, 'search', { wd: kw, pg: 1 }, extSrc, 30000, ctl.signal);
      if (ctl.signal.aborted) return;
      const list = data.list || [];
      for (const item of list) {
        if (!item || !item.vod_name) continue;
        const key = `${normTitle(item.vod_name)}|${String(item.vod_remarks || '').slice(0, 10)}`;
        if (!groups.has(key)) groups.set(key, { title: item.vod_name, remarks: item.vod_remarks || '', items: [] });
        const g = groups.get(key);
        if (g.items.length < 6) g.items.push({ item, site, aliasLabel: site.__aliasLabel || '' });
      }
    } catch (e) {
      if (!ctl.signal.aborted) failCount++;
    } finally {
      done++;
      scheduleRender();
    }
  };

  // 并发池：固定 10 路并发持续消化站点队列，单个慢站（30s 超时）不再拖住整批
  let cursor = 0, pending = 0, finished = false;
  const Kick = () => {
    if (ctl.signal.aborted) return;
    while (pending < 10 && cursor < pool.length) {
      const site = pool[cursor++];
      pending++;
      searchOne(site).finally(() => {
        pending--;
        if (ctl.signal.aborted) return;   // 已被新搜索中止：旧尾包不得覆盖新结果
        if (cursor >= pool.length && pending === 0) {
          if (finished) return;
          finished = true;
          renderSearchResults(kw, groups, failCount, pool.length, done, true);
        } else {
          Kick();
        }
      });
    }
    if (cursor >= pool.length && pending === 0 && !finished && !ctl.signal.aborted) {
      finished = true;
      renderSearchResults(kw, groups, failCount, pool.length, done, true);
    }
  };
  Kick();
}

let searchFilterAlias = '';
let searchChipsSig = '', searchChipsBuiltAt = 0;   // chips 重建签名/上次构建时间
function renderSearchResults(kw, groups, failCount, poolSize, doneCount, settled) {
  const head = $('#searchHead');
  const host = $('#searchGridHost');
  const list = Array.from(groups.values());
  head.innerHTML = '';
  head.append(el('h2', {}, `全网聚合搜索「${kw}」`),
    el('div', { class: 'sub' }, settled
      ? `共 ${list.length} 部 · 覆盖 ${poolSize} 个源${failCount ? ` · ${failCount} 个源未响应` : ''}`
      : `正在搜索… 已完成 ${doneCount}/${poolSize} 个源 · 已找到 ${list.length} 部`));

  // 源筛选 chips：结果累积期间每 350ms 重渲染一次，70 源时是每秒 2~3 次
  // 的「销毁+重建 70 按钮 + O(源×组×条目) 计数」——按签名跳过未变化的重建
  // （结果数在变的时段由进度文案承担反馈），2s 强制刷新一次计数
  const chips = $('#srcChips');
  const aliases = new Set();
  for (const g of list) for (const it of g.items) aliases.add(it.site.name || it.site.key);
  const aliasSig = [...aliases].sort().join('|');
  const chipsStale = !searchChipsSig || searchChipsSig !== aliasSig || Date.now() - searchChipsBuiltAt > 2000 || settled;
  if (aliases.size > 1) {
    chips.classList.remove('hidden');
    if (chipsStale) {
      searchChipsSig = aliasSig;
      searchChipsBuiltAt = Date.now();
      chips.innerHTML = '';
      chips.append(el('button', {
        class: `chip ${!searchFilterAlias ? 'active' : ''}`,
        onclick: () => { searchFilterAlias = ''; renderSearchResults(kw, groups, failCount, poolSize, doneCount, settled); }
      }, `全部源`));
      for (const a of aliases) {
        const count = list.reduce((n, g) => n + g.items.filter(it => (it.site.name || it.site.key) === a).length, 0);
        chips.append(el('button', {
          class: `chip ${searchFilterAlias === a ? 'active' : ''}`,
          onclick: () => { searchFilterAlias = a; renderSearchResults(kw, groups, failCount, poolSize, doneCount, settled); }
        }, `${a} (${count})`));
      }
    } else {
      // 只同步选中态
      [...chips.children].forEach((btn, i) => {
        if (i === 0) btn.classList.toggle('active', !searchFilterAlias);
        else btn.classList.toggle('active', btn.textContent.startsWith(searchFilterAlias + ' ('));
      });
    }
  } else {
    chips.classList.add('hidden');
    searchChipsSig = '';
  }

  // 增量渲染（首帧清掉骨架屏；筛选源变化时全量重绘——增量逻辑只适配"只增不减"）
  if (host.querySelector('.skeleton')) host.innerHTML = '';
  const filterKey = searchFilterAlias || '__all__';
  if (host.dataset.filter !== filterKey) {
    host.innerHTML = '';
    host.dataset.filter = filterKey;
  }
  const filtered = searchFilterAlias
    ? list.map(g => ({ ...g, items: g.items.filter(it => (it.site.name || it.site.key) === searchFilterAlias) }))
        .filter(g => g.items.length)
    : list;
  const total = filtered.reduce((n, g) => n + g.items.length, 0);
  const rendered = host.querySelectorAll('.vcard').length;
  if (settled && !total && !rendered) {
    host.innerHTML = '';
    host.append(el('div', { class: 'empty' },
      el('div', { class: 'empty-icon', html: I.search }),
      el('div', { class: 'empty-title' }, failCount >= poolSize ? '所有源均未响应' : '没有找到相关影片'),
      el('div', { class: 'empty-desc' }, failCount >= poolSize
        ? '请检查网络连接，或稍后重试。'
        : '试试其他关键词，或切换包含更多站点的源配置。')));
    return;
  }
  if (rendered >= total) return;
  if (!rendered) host.innerHTML = '';
  const grid = host.querySelector('.grid') || (() => { const g = el('div', { class: 'grid' }); bindGridDelegation(g); host.append(g); return g; })();
  let idx = 0;
  for (const g of filtered) {
    for (const it of g.items) {
      if (idx++ < rendered) continue;
      grid.append(createVideoCard(it.item, {
        site: it.site,
        siteLabel: (it.aliasLabel ? it.aliasLabel + ' · ' : '') + (it.site.name || it.site.key)
      }));
    }
  }
}

// 搜索框交互
const searchInput = $('#searchInput');
searchInput.addEventListener('keydown', (e) => {
  // isComposing/keyCode 229：中文输入法组词时按 Enter 是"上屏"不是"搜索"，必须放行
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
    const kw = searchInput.value.trim();
    if (kw) { $('#searchHistoryPop').classList.add('hidden'); performSearch(kw); }
  }
});
searchInput.addEventListener('focus', renderSearchHistoryPop);
searchInput.addEventListener('input', renderSearchHistoryPop);
function renderSearchHistoryPop() {
  const pop = $('#searchHistoryPop');
  const list = store.getSearchHistory();
  pop.innerHTML = '';
  if (!list.length) { pop.classList.add('hidden'); return; }
  pop.append(el('div', { class: 'sp-title' }, '最近搜索',
    el('span', { class: 'grow' }),
    el('span', { style: { cursor: 'pointer' }, onclick: () => { store.clearSearchHistory(); renderSearchHistoryPop(); } }, '清空')));
  for (const kw of list) {
    pop.append(el('div', { class: 'sp-item', onclick: () => { pop.classList.add('hidden'); performSearch(kw); } },
      el('span', { class: 'grow ellipsis' }, kw),
      el('span', {
        class: 'del', onclick: (e) => { e.stopPropagation(); store.removeSearchHistory(kw); renderSearchHistoryPop(); }
      }, '×')
    ));
  }
  pop.classList.remove('hidden');
}
// （点击外部关闭历史弹层的逻辑已并入上方统一的 document mousedown 处理器）

// ===================== 收藏视图 =====================
function updateBadges() {
  $('#favBadge').textContent = store.getFavorites().length;
  $('#historyBadge').textContent = store.getHistory().length;
}

function renderFavorites() {
  const host = $('#favHost');
  const list = store.getFavorites();
  $('#favCount').textContent = `共 ${list.length} 部`;
  host.innerHTML = '';
  if (!list.length) {
    host.append(el('div', { class: 'empty' },
      el('div', { class: 'empty-icon', html: I.star }),
      el('div', { class: 'empty-title' }, '还没有收藏'),
      el('div', { class: 'empty-desc' }, '在影片详情页点击 ☆ 即可收藏，收藏按当前源站点关联。')));
    return;
  }
  const grid = el('div', { class: 'grid' });
  bindGridDelegation(grid);
  for (const f of list) {
    const card = createVideoCard(
      { vod_id: f.vodId, vod_name: f.vodName, vod_pic: f.vodPic, vod_remarks: '' },
      { isFav: true });
    // 收藏卡：点击时定位站点再开详情（跳过卡片内按钮）
    card.addEventListener('click', (e) => {
      if (e.target.closest && e.target.closest('.btn')) return;
      e.stopImmediatePropagation();
      openFavorite(f);
    }, true);
    // 悬浮删除
    const del = el('button', {
      class: 'btn sm danger', style: { marginTop: '6px', width: '100%' },
      onclick: (e) => {
        e.stopPropagation();
        store.toggleFavorite({ siteKey: f.siteKey, vodId: f.vodId });
        renderFavorites(); updateBadges();
      }
    }, '取消收藏');
    card.append(del);
    grid.append(card);
  }
  host.append(grid);
}

/**
 * 跨源定位站点：当前源 → 其他源缓存（秒查，命中自动切源）→ 其他源在线加载（带进度）。
 * 找不到时自动切回原源。返回 { site, switched, srcName } 或 null。
 */
async function locateSiteAcrossSources(siteKey, siteName) {
  const match = (s) => s && ((s.key || s.name) === siteKey || (!!siteName && (s.name || s.key) === siteName));
  // 1) 当前源
  let site = currentSites().find(match);
  if (site) return { site, switched: false, srcName: '' };
  const originIdx = state.activeIdx;
  const order = state.sources.map((s, i) => i).filter(i => i !== originIdx);
  // 有缓存的源排前面（秒查）——预计算布尔数组，避免比较器内反复触发整表 JSON.parse
  const hasCache = state.sources.map(s => !!(store.getSourceCache(s.url) || {}).sites);
  order.sort((a, b) => (hasCache[a] ? 0 : 1) - (hasCache[b] ? 0 : 1));
  // 2) 其他源缓存秒查，命中直接切换
  for (const i of order) {
    const cached = store.getSourceCache(state.sources[i].url) || {};
    if ((cached.sites || []).some(match)) {
      await selectSource(i);
      site = currentSites().find(match);
      if (site) return { site, switched: true, srcName: state.sources[i].name || state.sources[i].url };
    }
  }
  // 3) 缓存未命中 → 在线逐个加载查找
  for (let n = 0; n < order.length; n++) {
    const i = order[n];
    const src = state.sources[i];
    toast(`正在查找「${siteName || siteKey}」所在源：${src.name || src.url}（${n + 1}/${order.length}）…`, '', 3000);
    const ok = await selectSource(i);
    if (ok) {
      site = currentSites().find(match);
      if (site) return { site, switched: true, srcName: src.name || src.url };
    }
  }
  // 未找到：切回原源
  if (state.activeIdx !== originIdx) await selectSource(originIdx);
  return null;
}

async function openFavorite(f) {
  // 分享播放收藏（siteKey=push）：同 resumeFromHistory，直接走 push 引擎
  if (f.siteKey === 'push') {
    launchPlayerWindow({
      mode: 'detail',
      vodId: f.vodId,
      vod: { vod_id: f.vodId, vod_name: f.vodName || '', vod_pic: f.vodPic || '' },
      vodName: f.vodName || '分享播放',
      siteKey: 'push', siteName: '分享播放',
      initUrl: '/api/spider/push/init',
      detailUrl: '/api/spider/push/detail',
      playUrl: '/api/spider/push/play'
    });
    return;
  }
  const res = await locateSiteAcrossSources(f.siteKey, f.siteName);
  if (!res) {
    toast(`站点「${f.siteName || f.siteKey}」不在任何已配置的源中（可能已被源更新移除）`, 'err', 4200);
    return;
  }
  if (res.switched) toast(`已切换到源「${res.srcName}」`, 'ok');
  openPlayerForVod({ vod_id: f.vodId, vod_name: f.vodName, vod_pic: f.vodPic }, res.site);
}

// ===================== 历史视图 =====================
function renderHistory() {
  const host = $('#historyHost');
  const list = store.getHistory();
  $('#historyCount').textContent = `共 ${list.length} 条`;
  host.innerHTML = '';
  if (!list.length) {
    host.append(el('div', { class: 'empty' },
      el('div', { class: 'empty-icon', html: I.clock }),
      el('div', { class: 'empty-title' }, '暂无播放记录'),
      el('div', { class: 'empty-desc' }, '开始观影后，播放进度会自动记录在这里，随时续播。')));
    return;
  }
  for (const h of list) {
    const pct = h.duration ? Math.min(100, Math.round((h.currentTime / h.duration) * 100)) : 0;
    const row = el('div', { class: 'h-item' },
      el('div', { class: 'h-poster' }, (() => { const img = document.createElement('img'); img.loading = 'lazy'; img.src = h.vodPic || ''; attachImgFade(img); return img; })()),
      el('div', { class: 'h-info' },
        el('div', { class: 'h-name ellipsis' }, h.vodName || h.vodId),
        el('div', { class: 'h-meta' },
          `${h.siteName || h.siteKey || ''} · ${h.lineName || '线路?'} · ${h.epName || ''} · 看到 ${fmtTime(h.currentTime)}${h.duration ? ' / ' + fmtTime(h.duration) : ''} · ${fmtWhen(h.updatedAt)}`),
        el('div', { class: 'h-bar' }, el('i', { style: { width: pct + '%' } }))
      ),
      el('div', { class: 'h-actions' },
        el('button', { class: 'btn sm primary', onclick: (e) => { e.stopPropagation(); resumeFromHistory(h); } }, '续播'),
        el('button', {
          class: 'icon-btn', title: '删除',
          onclick: (e) => { e.stopPropagation(); store.removeHistoryItem(h.siteKey, h.vodId); renderHistory(); updateBadges(); }
        }, '✕')
      )
    );
    row.addEventListener('click', () => resumeFromHistory(h));
    host.append(row);
  }
}

async function resumeFromHistory(h) {
  // 分享播放条目（siteKey=push）：站点不在任何源里，直接走 push 引擎续播，
  // 不做跨源定位（否则会去搜遍所有源最后报"不在任何已配置的源中"）
  if (h.siteKey === 'push') {
    launchPlayerWindow({
      mode: 'detail',
      vodId: h.vodId,
      vod: { vod_id: h.vodId, vod_name: h.vodName || '', vod_pic: h.vodPic || '' },
      vodName: h.vodName || '分享播放',
      siteKey: 'push', siteName: '分享播放',
      initUrl: '/api/spider/push/init',
      detailUrl: '/api/spider/push/detail',
      playUrl: '/api/spider/push/play',
      resume: {
        lineIndex: h.lineIndex || 0,
        epIndex: h.epIndex || 0,
        startSeek: h.currentTime ?? h.startSeek ?? 0
      }
    });
    return;
  }
  const res = await locateSiteAcrossSources(h.siteKey, h.siteName);
  if (!res) {
    toast(`「${h.siteName || h.siteKey}」不在任何已配置的源中（可能已被源更新移除）`, 'err', 4200);
    return;
  }
  if (res.switched) toast(`已切换到源「${res.srcName}」`, 'ok');
  openPlayerForVod({ vod_id: h.vodId, vod_name: h.vodName, vod_pic: h.vodPic }, res.site,
    { lineIndex: h.lineIndex, epIndex: h.epIndex, startSeek: h.currentTime });
}

$('#btnClearHistory').addEventListener('click', () => {
  if (!store.getHistory().length) return;
  if (confirm('确定清空全部播放历史？')) {
    store.clearHistory();
    renderHistory();
    updateBadges();
    toast('已清空播放历史', 'ok');
  }
});

// ===================== 跨窗口联动 =====================
store.onBroadcast(({ type, data }) => {
  if (type === 'history-updated' || type === 'fav-updated') updateBadges();
  if (type === 'config-changed') {
    state.sources = store.getSources();
    const newIdx = store.getActiveSourceIdx();
    const changedSource = state.activeIdx !== newIdx ||
      !(state.config && state.sources[newIdx] && state.sources[newIdx].url === state.config.sourceUrl);
    state.activeIdx = newIdx;
    renderSourceMenu();
    updateSourcePill();
    if (changedSource) {
      state.site = null;
      loadActiveSource();
    }
  }
  if (type === 'src-refresh' && data) {
    // 设置中心「立即更新」：切到该源并强制刷新
    const idx = Number(data.idx);
    if (Number.isInteger(idx) && idx >= 0 && idx < state.sources.length) {
      if (idx === state.activeIdx) loadActiveSource({ force: true });
      else selectSource(idx, { force: true });
    }
  }
});
// 播放期间另一窗口每 5s 写一次进度 → storage 事件风暴：徽标更新防抖
let badgeTimer = 0;
window.addEventListener('storage', (e) => {
  if (e.key === 'tvbox_play_history' || e.key === 'tvboxw_favorites') {
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(updateBadges, 800);
  }
});

// ===================== 刷新 / 快捷键 =====================
$('#btnRefresh').addEventListener('click', () => {
  if (state.view === 'home') {
    if (state.tid) loadCategory(state.tid, state.tidName, { ...state.extend });
    else loadSiteHome();
  } else if (state.view === 'fav') renderFavorites();
  else if (state.view === 'history') renderHistory();
  else if (state.view === 'search' && searchInput.value.trim()) performSearch(searchInput.value.trim());
});

document.addEventListener('keydown', (e) => {
  const inInput = /input|textarea/i.test(document.activeElement && document.activeElement.tagName || '');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
    return;
  }
  if (e.key === 'Escape') {
    // 逐层关闭：外观抽屉（最高层）→ 分享播放 → 添加源
    for (const id of ['#apOverlay', '#sharePlayOverlay', '#addSourceOverlay']) {
      const ov = $(id);
      if (ov && ov.classList.contains('open')) { ov.classList.remove('open'); return; }
    }
  }
  if (inInput) return;
  if (e.key === '/') { e.preventDefault(); searchInput.focus(); }
});

// ===================== 指针跟随光斑（Fluent reveal，仅海报与主按钮） =====================
// 事件委托 + rAF 节流：每帧最多向当前悬停的一个元素写 --mx/--my，
// 伪元素 radial-gradient 重绘范围仅一张海报，无布局抖动。
(function pointerReveal() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let raf = 0, target = null, lastEvt = null;
  const apply = () => {
    raf = 0;
    if (!target || !lastEvt) return;
    const r = target.getBoundingClientRect();   // 只读，不强制 layout
    target.style.setProperty('--mx', (lastEvt.clientX - r.left) + 'px');
    target.style.setProperty('--my', (lastEvt.clientY - r.top) + 'px');
  };
  document.addEventListener('pointermove', (e) => {
    if (document.body.classList.contains('no-anim')) { target = null; return; }
    lastEvt = e;
    const t = e.target.closest ? e.target.closest('.vcard .poster, .btn.primary') : null;
    target = t;
    if (target && !raf) raf = requestAnimationFrame(apply);
  }, { passive: true });
  document.addEventListener('pointerleave', () => { target = null; }, true);
})();

// ===================== 启动 =====================
updateBadges();
renderSourceMenu();
updateSourcePill();
renderSiteMenu();
pollService();
// 自适应轮询：未就绪 1s（快速点亮「服务正常」），就绪后 5s
(async function scheduleSvc() {
  clearTimeout(svcTimer);
  try { await pollService(); } catch (e) {}
  svcTimer = setTimeout(scheduleSvc, svcFast ? 1000 : 5000);
})();

// 立即加载源（不等待引擎）：源配置有本地缓存秒开；站点内容请求由网关
// stale 缓存兜底（引擎冷启动期间也直出上次数据）；引擎上线后由 pollService 触发补加载
let bootstrapping = false;
async function bootstrapSource() {
  if (bootstrapping) return;
  bootstrapping = true;
  try {
    if (state.sources.length) await loadActiveSource();
    else showNoSourceUI();
  } finally {
    bootstrapping = false;
  }
}
bootstrapSource();

// ===================== 源自动更新 =====================
// 每 60 秒检查一次：当前源距上次更新超过设定间隔（设置中心可调）即强制刷新。
// 后台静默更新：当前站点仍存在则不打断浏览（applyConfig 保持选中）。
let autoUpdating = false;
setInterval(async () => {
  if (autoUpdating) return;
  const hours = Number(store.getSettings().sourceAutoUpdateHours);
  if (!hours) return;   // 0 = 关闭
  const src = state.sources[state.activeIdx];
  if (!src || !state.config) return;
  let last = src.lastUpdated || state.config.updatedAt || 0;
  if (!last) {          // 无记录（旧数据）→ 视为刚更新，避免反复触发
    last = Date.now();
    const list = store.getSources();
    const li = list.findIndex(s => s.url === src.url);
    if (li >= 0) { list[li].lastUpdated = last; store.saveSources(list); }
  }
  if (Date.now() - last < hours * 3600e3) return;
  autoUpdating = true;
  try {
    toast('源配置已到自动更新时间，正在后台刷新…', '', 2200);
    await loadActiveSource({ force: true });
  } finally {
    autoUpdating = false;
  }
}, 60e3);
