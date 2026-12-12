import { $, el, toast } from '../ui.js';
import { api } from './api.js';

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

export { refreshWebdav };
