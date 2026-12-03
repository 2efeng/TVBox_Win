/**
 * TVBox Win — 设置中心
 * 复用后端 /website/api/* 全套接口：网盘扫码/短信登录、站源启停排序、
 * 代理设置、Emby、KV 备份（本地/WebDAV）、转存日志。
 * 应用层设置（源管理/自启/托盘/弹幕默认）通过 preload IPC + localStorage。
 */
import { $, $$, el, toast, openModal, closeModal, fmtWhen } from './ui.js';
import * as store from './store.js';
import { initAppearanceSync } from './appearance.js';

// ===================== API 封装 =====================
async function api(path, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body != null) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`/website/api${path}`, opts);
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok || (data && data.code && data.code !== 0 && data.code !== 200)) {
    throw new Error((data && (data.msg || data.message)) || `HTTP ${res.status}`);
  }
  return data;
}

// ===================== Tab 切换 =====================
function gotoTab(tab) {
  $$('.s-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.s-page').forEach(p => p.classList.toggle('active', p.id === `tab-${tab}`));
  location.hash = `tab=${tab}`;
  if (tab === 'pan') refreshPans();
  if (tab === 'sites') { refreshSites(); refreshSettingsRows(); refreshEmby(); }
  if (tab === 'app') { renderAppSrcList(); refreshStatus(); initAppSwitches(); }
  if (tab === 'data') refreshWebdav();
  if (tab === 'about') renderAbout();
}
window.__gotoTab = gotoTab;
$$('.s-tab').forEach(b => b.addEventListener('click', () => gotoTab(b.dataset.tab)));
const hashTab = (location.hash.match(/tab=(\w+)/) || [])[1];
gotoTab(hashTab && ['pan', 'sites', 'app', 'data', 'about'].includes(hashTab) ? hashTab : 'pan');

// ===================== 服务状态灯 =====================
(async function pollSvc() {
  try {
    const r = await fetch('/health', { signal: AbortSignal.timeout(3000) });
    $('#svcDot .dot').className = `dot ${r.ok ? 'online' : 'waiting'}`;
  } catch (e) { $('#svcDot .dot').className = 'dot'; }
})();

// ===================== 网盘账号 =====================
const PROVIDERS = [
  { id: 'quark', name: '夸克网盘', icon: '🌩️', qr: 'quark', manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'uc', name: 'UC 网盘', icon: '🔵', qr: 'ucCookie', qrAlt: [{ label: 'TV Token 扫码', provider: 'ucToken' }],
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }, { key: 'token', label: 'TV Token', type: 'textarea' }, { key: 'refreshtoken', label: 'Refresh Token', type: 'textarea' }],
    clearAll: { path: '/uc', label: '清除 UC 全部配置' } },
  { id: 'baidu', name: '百度网盘', icon: '🔴', qr: 'baidu', manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'pan115', name: '115 网盘', icon: '🟢', qr: 'pan115', manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'pan123', name: '123 网盘', icon: '🟡', account: true,
    fields: [{ key: 'account', label: '账号' }, { key: 'password', label: '密码', type: 'password' }] },
  { id: 'pan123ziyuan', name: '123 分享社区', icon: '🟤',
    fields: [{ key: 'cookie', label: 'Cookie（pan1.me）', type: 'textarea' }] },
  { id: 'pan189', name: '天翼云盘', icon: '🟠', qr: 'pan189', manual: true, sms: 'pan189', account: { path: '/pan189/account' },
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }, { key: 'account', label: '账号' }, { key: 'password', label: '密码', type: 'password' }] },
  { id: 'new139', name: '移动云盘', icon: '🔵', sms: 'new139',
    fields: [{ key: 'session', label: '会话（自动）', type: 'textarea', readonly: true }] },
  { id: 'guangya', name: '光鸭网盘', icon: '🦆', qr: 'guangya', manual: true, sms: 'guangya',
    fields: [{ key: 'token', label: 'Token（JSON）', type: 'textarea' }] },
  { id: 'thunder', name: '迅雷云盘', icon: '⚡', sms: 'thunder',
    fields: [{ key: 'config', label: 'thunderCfg（JSON）', type: 'textarea' }] },
  { id: 'woniu4k', name: '蜗牛影视', icon: '🐌', verifyLogin: true,
    fields: [{ key: 'account', label: '账号' }, { key: 'password', label: '密码', type: 'password' }, { key: 'cookie', label: 'Cookie', type: 'textarea' }] },
  { id: 'bili', name: '哔哩哔哩', icon: '📺', qr: 'bili', qrDedicated: true, manual: true,
    fields: [{ key: 'cookie', label: 'Cookie', type: 'textarea' }] }
];

let panStatus = null, panCreds = null;

async function refreshPans() {
  const grid = $('#provGrid');
  grid.innerHTML = '';
  grid.append(el('div', { class: 'muted', style: { gridColumn: '1/-1', padding: '20px', textAlign: 'center' } }, '加载中…'));
  try {
    const [s, c] = await Promise.all([api('/status'), api('/credentials')]);
    panStatus = s.data || {}; panCreds = c.data || {};
  } catch (e) {
    grid.innerHTML = '';
    grid.append(el('div', { class: 'mono-note' }, `后端接口暂不可用：${e.message}\n请确认应用完全启动后重试。`));
    return;
  }
  grid.innerHTML = '';
  for (const p of PROVIDERS) {
    const st = (panStatus.providers && panStatus.providers[p.id]) || {};
    const badge = st.login ? 'ok' : (st.configured ? 'bad' : 'warn');
    grid.append(el('div', { class: 'prov-card', onclick: () => openProvider(p) },
      el('div', { class: 'pc-head' },
        el('span', { style: { fontSize: '22px' } }, p.icon),
        el('span', { class: 'pc-name' }, p.name),
        el('span', { class: `status-badge ${badge}` })),
      el('div', { class: 'pc-state' }, st.state || (st.login ? '已登录' : st.configured ? '已配置但疑似失效' : '未配置'))
    ));
  }
}

function openProvider(p) {
  $('#provTitle').textContent = `${p.icon} ${p.name}`;
  const body = $('#provBody');
  const foot = $('#provFoot');
  body.innerHTML = '';
  foot.innerHTML = '';
  const creds = panCreds[p.id] || {};
  const fieldInputs = {};   // f.key → input 元素（登录按钮必须读当前值，不能按索引/快照取）

  // 二维码登录区
  if (p.qr) {
    const qrBox = el('div', { class: 'qr-box hidden', id: 'qrBox' });
    body.append(el('div', { class: 'row', style: { marginBottom: '10px' } },
      el('button', { class: 'btn primary', onclick: () => startQr(p, p.qr) }, '扫码登录'),
      ...(p.qrAlt || []).map(a => el('button', { class: 'btn', onclick: () => startQr(p, a.provider) }, a.label)),
      p.manual ? el('span', { class: 'muted', style: { fontSize: '12px' } }, '（扫码后需手动确认）') : null
    ));
    body.append(qrBox);
  }

  // 字段表单
  for (const f of p.fields) {
    const val = creds[f.key] || '';
    const isSecret = f.type === 'password';
    const input = el(f.type === 'textarea' ? 'textarea' : 'input', {
      class: 'input grow',
      rows: f.type === 'textarea' ? 3 : null,
      type: f.type === 'password' ? 'password' : 'text',
      value: f.type === 'textarea' ? undefined : val,
      placeholder: f.readonly ? '由登录流程自动写入' : `输入${f.label}`
    });
    if (f.type === 'textarea') input.value = val;
    if (f.readonly) input.readOnly = true;
    fieldInputs[f.key] = input;
    body.append(el('div', { class: 'pv-form-row' },
      el('label', {}, f.label),
      input,
      el('button', { class: 'btn sm', onclick: async () => {
        try {
          await api(`/credential/${p.id}/${f.key}`, 'PUT', { value: input.value });
          toast(`已保存 ${f.label}`, 'ok');
          refreshPans();
        } catch (e) { toast(`保存失败：${e.message}`, 'err'); }
      } }, '保存'),
      el('button', { class: 'btn sm danger', onclick: async () => {
        if (!input.value) return;
        try {
          await api(`/credential/${p.id}/${f.key}`, 'DELETE');
          input.value = '';
          toast(`已清除 ${f.label}`, 'ok');
          refreshPans();
        } catch (e) { toast(`清除失败：${e.message}`, 'err'); }
      } }, '清除')
    ));
  }

  // 账号密码登录（带验证码：蜗牛）
  if (p.account) {
    const row = el('div', { class: 'row', style: { marginTop: '10px' } });
    if (p.verifyLogin) {
      const capImg = el('img', { style: { height: '36px', borderRadius: '6px', display: 'none' } });
      const capInput = el('input', { class: 'input', placeholder: '验证码', style: { width: '110px' } });
      const taskIdHolder = { v: '' };
      row.append(
        el('button', { class: 'btn', onclick: async () => {
          try {
            const r = await api('/woniu4k/verify');
            taskIdHolder.v = r.data.taskId;
            capImg.src = r.data.image;
            capImg.style.display = 'block';
          } catch (e) { toast(`获取验证码失败：${e.message}`, 'err'); }
        } }, '获取验证码'),
        capImg, capInput,
        el('button', { class: 'btn primary', onclick: async () => {
          try {
            await api('/woniu4k/login', 'PUT', {
              account: (fieldInputs.account && fieldInputs.account.value) || creds.account || '',
              password: (fieldInputs.password && fieldInputs.password.value) || creds.password || '',
              verify: capInput.value, taskId: taskIdHolder.v
            });
            toast('蜗牛登录成功', 'ok'); closeModal($('#provOverlay')); refreshPans();
          } catch (e) { toast(`登录失败：${e.message}`, 'err'); }
        } }, '登录')
      );
      body.append(el('div', { class: 'pv-form-row' }, el('label', {}, '验证码登录'), row));
    } else if (p.sms && p.account && p.id === 'pan189') {
      // 天翼账密登录（可能触发短信）
      const accInput = fieldInputs.account;
      const pwdInput = fieldInputs.password;
      if (!accInput || !pwdInput) { console.warn('[prov] pan189 缺少账号/密码字段'); }
      row.append(el('button', { class: 'btn primary', onclick: async () => {
        try {
          const r = await api('/pan189/account', 'PUT', { account: (accInput || {}).value || '', password: (pwdInput || {}).value || '' });
          if (r && r.sms) { toast('需要短信验证，请在短信登录区完成', 'warn', 4000); }
          else { toast('已保存/登录', 'ok'); closeModal($('#provOverlay')); refreshPans(); }
        } catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, '账号登录'));
      body.append(el('div', { class: 'pv-form-row' }, el('label', {}, '账密登录'), row));
    }
  }

  // 短信登录区
  if (p.sms) {
    body.append(buildSmsFlow(p));
  }

  // 清除全部
  if (p.clearAll) {
    foot.append(el('button', { class: 'btn danger', onclick: async () => {
      if (!confirm(`确定${p.clearAll.label}？`)) return;
      try { await api(p.clearAll.path, 'DELETE'); toast('已清除', 'ok'); closeModal($('#provOverlay')); refreshPans(); }
      catch (e) { toast(`失败：${e.message}`, 'err'); }
    } }, p.clearAll.label));
  }
  foot.append(el('button', { class: 'btn primary', onclick: () => { closeModal($('#provOverlay')); refreshPans(); } }, '完成'));
  openModal($('#provOverlay'));
}
$('#btnProvClose').addEventListener('click', () => { closeModal($('#provOverlay')); refreshPans(); });

// ---- 扫码 ----
let qrTimer = 0;
async function startQr(p, provider) {
  clearTimeout(qrTimer);
  const box = $('#qrBox');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = '';
  box.append(el('div', { class: 'spinner' }), el('div', { class: 'qr-tip' }, '正在获取二维码…'));
  try {
    const r = p.qrDedicated
      ? await api('/bili/login/start', 'POST', {})
      : await api('/login/start', 'POST', { provider });
    if (!r || (!r.qrImage && !r.qrUrl)) throw new Error(r && r.msg || '未返回二维码');
    box.innerHTML = '';
    if (r.qrImage) box.append(el('img', { src: r.qrImage }));
    box.append(el('div', { class: 'qr-tip' }, p.manual
      ? '请用对应 App 扫码，并在手机上确认后，点击下方按钮'
      : '请用对应 App 扫码，确认后自动完成…'));
    const taskId = r.taskId;
    if (p.manual) {
      box.append(el('button', { class: 'btn primary', onclick: () => pollQr(p, provider, taskId, true) }, '我已扫码确认'));
    } else {
      pollQrLoop(p, provider, taskId);
    }
  } catch (e) {
    box.innerHTML = '';
    box.append(el('div', { class: 'qr-tip' }, `获取二维码失败：${e.message}`));
  }
}

function pollQrLoop(p, provider, taskId, attempt = 0) {
  // 弹窗已关闭：停止轮询（否则后台空转最长 5 分钟，重开后还会对着已重建的 DOM 继续跑）
  const overlayOpen = () => { const o = $('#provOverlay'); return !!o && o.classList.contains('open'); };
  if (!overlayOpen()) return;
  if (attempt > 200) {   // 约 5 分钟后停止轮询
    const box = $('#qrBox');
    if (box) {
      box.innerHTML = '';
      box.append(el('div', { class: 'qr-tip', style: { color: 'var(--warn)' } }, '轮询超时，请重新获取二维码'));
    }
    return;
  }
  qrTimer = setTimeout(async () => {
    if (!overlayOpen()) return;
    const done = await pollQr(p, provider, taskId, false);
    if (!done) pollQrLoop(p, provider, taskId, attempt + 1);
  }, 1500);
}

async function pollQr(p, provider, taskId, manual) {
  const box = $('#qrBox');
  try {
    const r = p.qrDedicated
      ? await api('/bili/login/poll', 'POST', { taskId })
      : await api('/login/poll', 'POST', { provider, taskId });
    const status = r && r.status;
    if (status === 'success') {
      box.innerHTML = '';
      box.append(el('div', { class: 'qr-tip', style: { color: 'var(--ok)' } }, '登录成功！凭证已保存'));
      toast(`${p.name} 扫码登录成功`, 'ok');
      refreshPans();
      return true;
    }
    if (status === 'expired' || status === 'error') {
      box.innerHTML = '';
      box.append(el('div', { class: 'qr-tip', style: { color: 'var(--err)' } }, (r && r.msg) || '二维码已过期，请重新获取'));
      return true;
    }
    if (manual) {
      // 手动确认模式：单次查询
      const tip = box.querySelector('.qr-tip');
      if (tip) tip.textContent = r && r.msg ? `状态：${r.msg}` : '尚未确认，请扫码后在手机上确认…';
      return false;
    }
    return false;
  } catch (e) {
    if (manual) { toast(`查询失败：${e.message}`, 'err'); return true; }
    return false;
  }
}

// ---- 短信流程 ----
function buildSmsFlow(p) {
  const wrap = el('div', { style: { marginTop: '14px', borderTop: '1px solid var(--line)', paddingTop: '14px' } });
  wrap.append(el('div', { class: 'muted', style: { fontSize: '12px', marginBottom: '10px' } }, '📱 短信登录'));
  const phone = el('input', { class: 'input', placeholder: '手机号', style: { width: '160px' } });
  const code = el('input', { class: 'input', placeholder: '验证码', style: { width: '110px' } });
  const row = el('div', { class: 'row wrap' }, phone);
  const extra = el('div', {});
  const loginHeadersHolder = { v: null };
  const captchaHolder = { url: '', headers: null };

  row.append(el('button', { class: 'btn', onclick: async () => {
    try {
      extra.innerHTML = '';
      if (p.sms === 'new139') {
        const r = await api('/new139/sms/send', 'POST', { phone: phone.value });
        if (r.captchaUrl) {
          captchaHolder.url = r.captchaUrl;
          captchaHolder.headers = r.loginHeaders || null;
          const frame = el('iframe', { src: r.captchaUrl, style: { width: '100%', height: '260px', border: 'none', borderRadius: '10px', background: '#fff' } });
          extra.append(el('div', { class: 'muted', style: { fontSize: '12px', margin: '8px 0' } }, '检测到滑块验证，请在下方完成后再输入短信验证码：'), frame);
        }
        loginHeadersHolder.v = r.loginHeaders || captchaHolder.headers;
        toast('验证码已发送', 'ok');
      } else {
        const r = await api(`/${p.sms}/sms/send`, 'POST', p.sms === 'guangya' ? { phone: phone.value } : { mobile: phone.value, phone: phone.value });
        if (p.sms === 'guangya') { window.__gyTaskId = r.taskId; }
        toast('验证码已发送', 'ok');
      }
    } catch (e) { toast(`发送失败：${e.message}`, 'err'); }
  } }, '发送验证码'));
  row.append(code);
  row.append(el('button', { class: 'btn primary', onclick: async () => {
    try {
      if (p.sms === 'new139') {
        await api('/new139/login', 'POST', { phone: phone.value, code: code.value, headers: loginHeadersHolder.v });
      } else if (p.sms === 'guangya') {
        await api('/guangya/sms/login', 'POST', { taskId: window.__gyTaskId, code: code.value });
      } else {
        await api(`/${p.sms}/sms/login`, 'POST', { code: code.value, mobile: phone.value, phone: phone.value });
      }
      toast('登录成功', 'ok');
      closeModal($('#provOverlay'));
      refreshPans();
    } catch (e) { toast(`登录失败：${e.message}`, 'err'); }
  } }, '登录'));

  if (p.sms === 'new139') {
    row.append(el('button', { class: 'btn', onclick: async () => {
      try { await api('/new139/refresh', 'POST', {}); toast('已刷新登录态', 'ok'); } catch (e) { toast(`失败：${e.message}`, 'err'); }
    } }, '刷新登录'));
    row.append(el('button', { class: 'btn', onclick: async () => {
      try { await api('/new139/device/reset', 'POST', {}); toast('设备信息已重建', 'ok'); } catch (e) { toast(`失败：${e.message}`, 'err'); }
    } }, '重建设备'));
    row.append(el('button', { class: 'btn danger', onclick: async () => {
      if (!confirm('确定清除移动云盘会话？')) return;
      try { await api('/new139/session', 'DELETE'); toast('已清除', 'ok'); refreshPans(); } catch (e) { toast(`失败：${e.message}`, 'err'); }
    } }, '清除会话'));
  }
  if (p.sms === 'thunder') {
    row.append(el('button', { class: 'btn danger', onclick: async () => {
      if (!confirm('确定清除迅雷登录？')) return;
      try { await api('/thunder', 'DELETE'); toast('已清除', 'ok'); refreshPans(); } catch (e) { toast(`失败：${e.message}`, 'err'); }
    } }, '清除迅雷登录'));
  }
  wrap.append(row, extra);
  return wrap;
}

// ===================== 站源列表 =====================
let sitesCache = [];
async function refreshSites() {
  try {
    const r = await api('/sites');
    sitesCache = r.data || [];
  } catch (e) {
    $('#siteList').innerHTML = '';
    $('#siteList').append(el('div', { class: 'mono-note' }, `加载失败：${e.message}`));
    return;
  }
  $('#sitesCount').textContent = `共 ${sitesCache.length} 个站源`;
  renderSiteRows();
}
function typeName(t) {
  if (t < 10) return '视频';
  if (t < 20) return '阅读';
  if (t < 30) return '漫画';
  if (t < 40) return '音乐';
  if (t < 50) return '网盘';
  return '其他';
}
function renderSiteRows() {
  const host = $('#siteList');
  host.innerHTML = '';
  sitesCache.forEach((s, i) => {
    const row = el('div', { class: 'site-row', draggable: 'true' },
      el('span', { class: 'drag-handle' }, '⠿'),
      el('input', { type: 'checkbox', ...(s.enable !== false ? { checked: true } : {}), onchange: (e) => { sitesCache[Number(row.dataset.idx)].enable = e.target.checked; } }),
      el('span', { class: 'type-badge' }, typeName(s.type)),
      el('span', { class: 's-name' }, s.name || s.key),
      el('span', { class: 'muted', style: { fontSize: '11px' } }, s.key),
      el('span', { class: 'prio-btns' },
        el('button', { class: 'prio-btn', onclick: () => moveSite(Number(row.dataset.idx), -1) }, '▲'),
        el('button', { class: 'prio-btn', onclick: () => moveSite(Number(row.dataset.idx), 1) }, '▼'))
    );
    row.dataset.idx = String(i);   // 动态索引：▲▼换位后不重渲染，闭包仍指向正确行
    row.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', row.dataset.idx); row.classList.add('dragging'); });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
      const to = Number(row.dataset.idx);
      if (Number.isInteger(from) && from !== to) {
        const [moved] = sitesCache.splice(from, 1);
        sitesCache.splice(to, 0, moved);
        renderSiteRows();
      }
    });
    host.append(row);
  });
}
function moveSite(i, d) {
  const j = i + d;
  if (j < 0 || j >= sitesCache.length) return;
  [sitesCache[i], sitesCache[j]] = [sitesCache[j], sitesCache[i]];
  // DOM 局部换位（原全量重渲染且 scrollTop 归零：94 行列表点 ▲ 后跳回顶部）
  const host = $('#siteList');
  const a = host.children[i], b = host.children[j];
  if (!a || !b) { renderSiteRows(); return; }
  a.dataset.idx = String(j);
  b.dataset.idx = String(i);
  if (d === -1) host.insertBefore(a, b);
  else host.insertBefore(b, a);
}
$('#btnSitesSave').addEventListener('click', async () => {
  try {
    await api('/sites', 'PUT', { list: sitesCache });
    toast('站源已保存', 'ok');
  } catch (e) { toast(`保存失败：${e.message}`, 'err'); }
});
$('#btnSitesReset').addEventListener('click', async () => {
  if (!confirm('重置为后端默认站源列表？')) return;
  try { await api('/sites', 'DELETE'); toast('已重置', 'ok'); refreshSites(); }
  catch (e) { toast(`失败：${e.message}`, 'err'); }
});

// ===================== 播放与代理设置 =====================
async function refreshSettingsRows() {
  try {
    const s = await api('/status');
    const d = s.data || {};
    $('#swTranscode').classList.toggle('on', !!d.showTranscode);
    $('#swAutoDanmaku').classList.toggle('on', !!d.autoDanmaku);
    $('#selProxyMode').value = d.proxyMode || 'legacy';
    // 网盘优先级
    const prio = (d.panPriority || 'quark,uc,baidu,pan115,pan123,pan189,new139,guangya,thunder,direct').split(',').filter(Boolean);
    const names = d.providerNames || {};
    const host = $('#panPriorityHost');
    host.innerHTML = '';
    prio.forEach((id, i) => {
      const fixed = id === 'direct';
      const chip = el('span', { class: `prio-chip ${fixed ? 'fixed' : ''}` },
        `${names[id] || id}`,
        fixed ? null : el('span', { class: 'prio-btns' },
          el('button', { class: 'prio-btn', onclick: () => {
            if (i === 0) return;
            [prio[i - 1], prio[i]] = [prio[i], prio[i - 1]];
            savePanPriority(prio);
          } }, '▲'),
          el('button', { class: 'prio-btn', onclick: () => {
            if (i >= prio.length - 2) return;
            [prio[i + 1], prio[i]] = [prio[i], prio[i + 1]];
            savePanPriority(prio);
          } }, '▼')));
      host.append(chip);
    });
    // livetovod
    try {
      const lv = await api('/livetovod/url');
      $('#inpLivetovod').value = (lv.data && (lv.data.url || lv.data)) || '';
      if (typeof (lv.data) === 'string') $('#inpLivetovod').value = lv.data;
    } catch (e) {}
  } catch (e) { /* 静默 */ }
}
async function savePanPriority(prio) {
  try {
    await api('/settings/pan-priority', 'PUT', { priority: prio.join(',') });
    toast('优先级已保存', 'ok');
    refreshSettingsRows();
  } catch (e) { toast(`失败：${e.message}`, 'err'); }
}
$('#swTranscode').addEventListener('click', async (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  try { await api('/settings/transcode', 'PUT', { enabled: on }); } catch (err) { toast(`失败：${err.message}`, 'err'); e.currentTarget.classList.toggle('on'); }
});
$('#swAutoDanmaku').addEventListener('click', async (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  try { await api('/settings/auto-danmaku', 'PUT', { enabled: on }); } catch (err) { toast(`失败：${err.message}`, 'err'); e.currentTarget.classList.toggle('on'); }
});
$('#selProxyMode').addEventListener('change', async (e) => {
  try { await api('/settings/proxy-mode', 'PUT', { mode: e.target.value }); toast('代理模式已保存', 'ok'); }
  catch (err) { toast(`失败：${err.message}`, 'err'); }
});
$('#btnLivetovodSave').addEventListener('click', async () => {
  try { await api('/livetovod/url', 'PUT', { url: $('#inpLivetovod').value.trim() }); toast('LiveToVod 已保存', 'ok'); }
  catch (e) { toast(`失败：${e.message}`, 'err'); }
});

// ===================== Emby =====================
let embyData = [];
async function refreshEmby() {
  try {
    const r = await api('/emby/config');
    embyData = (r.data && r.data.data) || r.data || [];
    if (!Array.isArray(embyData)) embyData = [];
  } catch (e) { embyData = []; }
  renderEmby();
}
function renderEmby() {
  const host = $('#embyList');
  host.innerHTML = '';
  embyData.forEach((sv, i) => {
    host.append(el('div', { class: 'emby-row' },
      el('input', { class: 'input', style: { width: '130px' }, placeholder: '名称', value: sv.servername || '', onchange: (e) => embyData[i].servername = e.target.value }),
      el('input', { class: 'input grow', placeholder: 'http://server:8096', value: sv.serverurl || '', onchange: (e) => embyData[i].serverurl = e.target.value }),
      el('input', { class: 'input', style: { width: '110px' }, placeholder: '用户名', value: sv.username || '', onchange: (e) => embyData[i].username = e.target.value }),
      el('input', { class: 'input', style: { width: '110px' }, placeholder: '密码', type: 'password', value: sv.password || '', onchange: (e) => embyData[i].password = e.target.value }),
      el('button', { class: `btn sm ${sv.choose ? 'primary' : ''}`, title: '设为默认', onclick: async () => {
        try { await api('/emby/choose', 'PUT', { index: i }); toast('已设为默认', 'ok'); refreshEmby(); }
        catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, sv.choose ? '✓ 默认' : '设默认'),
      el('button', { class: 'btn sm', onclick: async () => {
        try {
          await api('/emby/config', 'PUT', { data: embyData });
          const r = await api('/emby/test', 'POST', { index: i });
          toast(r && r.data && r.data.ok ? '连接成功' : `测试结果：${JSON.stringify(r && r.data).slice(0, 80)}`, r && r.data && r.data.ok ? 'ok' : 'err');
        } catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, '测试'),
      el('button', { class: 'btn sm danger', onclick: async () => {
        try { await api(`/emby/${i}`, 'DELETE'); embyData.splice(i, 1); renderEmby(); toast('已删除', 'ok'); }
        catch (e) { toast(`失败：${e.message}`, 'err'); }
      } }, '删除')
    ));
  });
}
$('#btnEmbyAdd').addEventListener('click', () => {
  embyData.push({ servername: '', serverurl: '', username: '', password: '', choose: 0 });
  renderEmby();
});
document.addEventListener('change', async (e) => {
  if (e.target.closest && e.target.closest('.emby-row')) {
    try { await api('/emby/config', 'PUT', { data: embyData }); } catch (err) {}
  }
});

// ===================== 应用设置 =====================
function renderAppSrcList() {
  const host = $('#srcListHost');
  const sources = store.getSources();
  host.innerHTML = '';
  if (!sources.length) {
    host.append(el('div', { class: 'muted tip' }, '尚未添加任何源配置。'));
  }
  sources.forEach((s, i) => {
    host.append(el('div', { class: 'src-row' },
      el('span', { class: 'badge acc' }, s.url === 'drpy-corpus://' ? 'JS库' : s.url === 'builtin://node' ? 'Node' : s.url.endsWith('.js.md5') ? 'Node' : 'TVBox'),
      el('span', { class: 'grow ellipsis' }, `${s.name || ''} · ${s.url}`),
      s.lastUpdated ? el('span', { class: 'muted', style: { fontSize: '11px', flex: '0 0 auto' }, title: '上次更新时间' }, `更新于 ${fmtWhen(s.lastUpdated)}`) : el('span', { class: 'muted', style: { fontSize: '11px', flex: '0 0 auto' } }, '未更新过'),
      store.getActiveSourceIdx() === i ? el('span', { class: 'badge ok' }, '使用中') : el('button', { class: 'btn sm', onclick: () => { store.setActiveSourceIdx(i); renderAppSrcList(); toast('已设为使用中（主界面将生效）', 'ok'); } }, '启用'),
      el('button', { class: 'btn sm', title: '强制刷新该源（绕过缓存）', onclick: () => {
        store.broadcast('src-refresh', { idx: i });
        toast('已通知主界面强制更新该源', 'ok');
      } }, '更新'),
      el('button', { class: 'btn sm danger', onclick: () => {
        if (!confirm(`删除源「${s.name || s.url}」？`)) return;
        const list = store.getSources(); list.splice(i, 1); store.saveSources(list);
        store.deleteSourceCache(s.url);
        // 删除位在活跃源之前时索引左移（与主页删除逻辑同口径），否则活跃
        // 源静默变成另一个；并广播主界面同步刷新
        const ai = store.getActiveSourceIdx();
        if (i < ai) store.setActiveSourceIdx(ai - 1);
        else if (ai >= list.length) store.setActiveSourceIdx(list.length - 1);
        store.broadcast('config-changed', {});
        renderAppSrcList();
      } }, '删除')
    ));
  });
}
$('#btnAppSrcAdd').addEventListener('click', () => {
  const name = $('#appSrcName').value.trim();
  const url = $('#appSrcUrl').value.trim();
  if (!url) { toast('请填写源地址', 'err'); return; }
  const list = store.getSources();
  if (list.some(s => s.url === url)) { toast('该源已存在', 'err'); return; }
  list.push({ name: name || url.slice(0, 30), url });
  store.saveSources(list);
  store.broadcast('config-changed', {});
  $('#appSrcName').value = ''; $('#appSrcUrl').value = '';
  renderAppSrcList();
  toast('已添加', 'ok');
});

function readFlags() {
  // appFlags 经由主进程 IPC 同步（不可直读文件），本地缓存镜像。
  // 损坏的 localStorage 不能让本函数抛错——它在模块求值早期被 gotoTab
  // 调用，一旦抛错整个 settings.js 后续监听器全部注册不上（页面僵尸）
  try { return JSON.parse(localStorage.getItem('tvboxw_appflags') || '{}'); }
  catch (e) { return {}; }
}
function initAppSwitches() {
  (async () => {
    if (window.tvboxNative) {
      const info = await window.tvboxNative.getAppInfo();
      $('#swAutostart').classList.toggle('on', !!info.loginItemEnabled);
    }
  })();
  $('#swCloseTray').classList.toggle('on', readFlags().closeToTray !== false);
  $('#swAutoNext').classList.toggle('on', store.getSettings().autoNext !== false);
  $('#swDanmuOn').classList.toggle('on', store.getSettings().danmuDefaultOn !== false);
  $('#swPausePrebuffer').classList.toggle('on', store.getSettings().pausePrebuffer !== false);
  $('#selPrebufferMin').value = String(store.getSettings().pausePrebufferMinutes || 3);
}
$('#swAutostart').addEventListener('click', async (e) => {
  const on = !e.currentTarget.classList.contains('on');
  if (window.tvboxNative) {
    try {
      const now = await window.tvboxNative.setLoginItem(on);
      // 以系统实际状态回写开关（失败时不再显示与事实相反的 UI）
      e.currentTarget.classList.toggle('on', !!now);
      toast(now ? '已开启开机自启' : '已关闭开机自启', 'ok');
    } catch (err) {
      e.currentTarget.classList.toggle('on', !on);
      toast(`设置失败：${err.message}`, 'err');
    }
  } else {
    e.currentTarget.classList.toggle('on', on);
  }
});
$('#swCloseTray').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  const flags = readFlags();
  flags.closeToTray = on;
  localStorage.setItem('tvboxw_appflags', JSON.stringify(flags));
  if (window.tvboxNative && window.tvboxNative.setFlag) window.tvboxNative.setFlag('closeToTray', on);
  toast(on ? '关闭时将最小化到托盘' : '关闭时直接退出', 'ok');
});
$('#swAutoNext').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  store.saveSettings({ autoNext: on });
});
$('#swDanmuOn').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  store.saveSettings({ danmuDefaultOn: on });
});
$('#swPausePrebuffer').addEventListener('click', (e) => {
  const on = !e.currentTarget.classList.contains('on');
  e.currentTarget.classList.toggle('on', on);
  store.saveSettings({ pausePrebuffer: on });
});
$('#selPrebufferMin').addEventListener('change', (e) => {
  store.saveSettings({ pausePrebufferMinutes: Number(e.target.value) || 3 });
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
      lines.push(`服务地址：${info.baseUrl}（仅本机）`);
      if (info.dataDir) {
        lines.push(`数据目录：${info.dataDir}`);
        lines.push('  ├ wexfnwconfig.json   配置库（网盘 Cookie / 站源开关 / 运行设置）');
        lines.push('  ├ data/               预置数据（115 分享库等）');
        lines.push('  ├ logs/               运行日志（main.log 网关 · backend.log 引擎）');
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
$('#btnRefreshStatus').addEventListener('click', refreshStatus);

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
$('#btnRefreshLog').addEventListener('click', refreshEngineLog);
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

// ===================== 数据备份 =====================
$('#btnDbExport').addEventListener('click', async () => {
  try {
    const r = await api('/db/json');
    const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `wexfnwconfig-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30e3);   // 释放 blob 引用
    toast('已导出', 'ok');
  } catch (e) { toast(`导出失败：${e.message}`, 'err'); }
});
$('#btnDbDownload').addEventListener('click', () => {
  window.open('/website/api/db', '_blank');
});
$('#dbImportFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  if (!confirm('导入将整体覆盖当前配置，确定继续？')) { e.target.value = ''; return; }
  try {
    const text = await f.text();
    const obj = JSON.parse(text);
    await api('/db', 'POST', obj);
    toast('导入成功', 'ok');
  } catch (err) { toast(`导入失败：${err.message}`, 'err'); }
  e.target.value = '';
});

async function refreshWebdav() {
  try {
    const r = await api('/backup/webdav');
    const d = r.data || {};
    $('#wdServer').value = d.server || '';
    $('#wdUser').value = d.user || '';
    $('#wdPass').value = d.pass || '';
  } catch (e) {}
}
$('#btnWdSave').addEventListener('click', async () => {
  try {
    await api('/backup/webdav', 'PUT', { server: $('#wdServer').value.trim(), user: $('#wdUser').value.trim(), pass: $('#wdPass').value });
    toast('WebDAV 配置已保存', 'ok');
  } catch (e) { toast(`失败：${e.message}`, 'err'); }
});
$('#btnWdDelete').addEventListener('click', async () => {
  if (!confirm('删除本地 WebDAV 配置？')) return;
  try { await api('/backup/webdav', 'DELETE'); toast('已删除', 'ok'); refreshWebdav(); } catch (e) { toast(`失败：${e.message}`, 'err'); }
});
$('#btnWdTest').addEventListener('click', async () => {
  try {
    await api('/backup/webdav/test', 'POST', {});
    toast('连接成功', 'ok');
  } catch (e) { toast(`连接失败：${e.message}`, 'err'); }
});
$('#btnWdBackup').addEventListener('click', async () => {
  try {
    await api('/backup/webdav/backup', 'POST', {});
    toast('已备份到云端 /wexfnw/wexfnwconfig.json', 'ok');
  } catch (e) { toast(`备份失败：${e.message}`, 'err'); }
});
$('#btnWdRestore').addEventListener('click', async () => {
  if (!confirm('恢复将用云端配置覆盖本地，确定继续？')) return;
  try { await api('/backup/webdav/restore', 'POST', {}); toast('已从云端恢复', 'ok'); }
  catch (e) { toast(`恢复失败：${e.message}`, 'err'); }
});

// 日志
$('#btnLogsRefresh').addEventListener('click', refreshLogs);
async function refreshLogs() {
  const host = $('#logsHost');
  host.innerHTML = '';
  try {
    const r = await api('/quark-play-logs');
    const files = (r.data || []);
    if (!files.length) { host.append(el('div', { class: 'muted tip' }, '暂无日志')); return; }
    for (const f of files) {
      host.append(el('div', { class: 'log-row', onclick: () => viewLog(f.name) },
        el('span', { class: 'grow' }, f.name),
        el('span', { class: 'muted' }, `${((f.size || 0) / 1024).toFixed(1)} KB`),
        el('button', { class: 'btn sm danger', onclick: async (e) => {
          e.stopPropagation();
          try { await api(`/quark-play-logs/${encodeURIComponent(f.name)}`, 'DELETE'); refreshLogs(); } catch (err) { toast(`失败：${err.message}`, 'err'); }
        } }, '清空')));
    }
  } catch (e) {
    host.append(el('div', { class: 'muted tip' }, `日志加载失败：${e.message}`));
  }
}
async function viewLog(name) {
  try {
    const r = await api(`/quark-play-logs/${encodeURIComponent(name)}`);
    const v = $('#logView');
    v.classList.remove('hidden');
    v.textContent = (r.data && r.data.text) || '（空）';
  } catch (e) { toast(`读取失败：${e.message}`, 'err'); }
}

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
    idle:        ['自动更新（GitHub Releases）', false, false],
    checking:    ['正在检查更新…', false, false],
    available:   ['发现新版本，正在后台下载…', false, false],
    none:        ['已是最新版本', false, false],
    downloading: ['正在下载新版本…', true, false],
    downloaded:  ['新版本已就绪，退出应用时将自动安装', false, true],
    error:       ['更新失败，可重试或稍后再试', false, false],
    unsupported: ['', false, false]
  };
  const render = (s) => {
    if (!s) return;
    if (s.status === 'unsupported') {   // 绿色版/开发模式：隐藏自动更新区，只留备用通道
      autoRow.classList.add('hidden');
      progressRow.classList.add('hidden');
      return;
    }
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
    render(await NAT.updateGetState());
  })();
})();

// 外观（主题色/背景/动效开关）与主界面保持一致并实时跟随
initAppearanceSync();
