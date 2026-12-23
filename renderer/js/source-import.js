import { $, el, toast } from './ui.js';
import * as store from './store.js';

export function sourceDescription(source) {
  if (source.url === 'pan-search://') return '旧版内置入口已移除，请删除后使用“配置网盘资源”添加自己的接口';
  if (source.url.startsWith('tvbox-local://')) {
    const { sites, lives } = source.localConfig || {};
    const pan = Array.isArray(sites) ? sites.find(site => site?.api === 'pansearch') : null;
    if (pan) {
      let host = '';
      try { host = new URL(pan.ext?.baseUrl || pan.ext?.searchPath).host; } catch {}
      return `网盘资源配置${host ? ' · ' + host : ''}`;
    }
    return `本地 JSON · ${Array.isArray(sites) ? sites.length : 0} 个站点 · ${Array.isArray(lives) ? lives.length : 0} 组直播`;
  }
  try { return decodeURI(source.url); } catch { return source.url; }
}

function renderChoices(dialog, result, activate, onImport) {
  const body = $('.modal-body', dialog);
  const sources = store.newSources(result.sources);
  const duplicates = result.sources.length - sources.length;
  body.replaceChildren();
  if (duplicates) body.append(el('div', { class: 'muted' }, '已跳过 ' + duplicates + ' 个重复源'));
  if (result.warnings?.length) {
    body.append(el('div', { class: 'source-import-warnings' }, result.warnings.join('\n')));
  }
  if (!sources.length) {
    body.append(el('div', {}, duplicates ? '所有源都已添加。' : '没有找到可导入的源。'));
    $('#btnImportCancel', dialog).textContent = '关闭';
    return;
  }

  const all = el('input', { class: 'source-import-select-all', type: 'checkbox' });
  const list = el('div', { class: 'source-import-list' });
  const checks = sources.map(source => {
    const check = el('input', { type: 'checkbox', checked: true });
    const detail = sourceDescription(source);
    list.append(el('label', { class: 'row' }, check,
      el('span', { class: 'grow' },
        el('span', { class: 'ellipsis', title: source.name }, source.name),
        el('span', { class: 'muted ellipsis', title: detail }, detail))));
    return check;
  });
  const confirm = el('button', { id: 'btnImportSelected', class: 'btn primary' });
  function update() {
    const count = checks.filter(check => check.checked).length;
    all.checked = count === checks.length;
    all.indeterminate = count > 0 && !all.checked;
    confirm.disabled = !count;
    confirm.textContent = '导入选中（' + count + '）';
  }
  all.onchange = () => {
    for (const check of checks) check.checked = all.checked;
    update();
  };
  list.onchange = update;
  const error = el('div', { class: 'source-import-warnings', role: 'alert' });
  confirm.onclick = () => {
    const selected = sources.filter((_, i) => checks[i].checked);
    const saved = store.addSources(selected);
    if (!saved) {
      error.textContent = '保存失败，请减少选择数量，或检查存储空间和目录权限。';
      error.scrollIntoView({ block: 'nearest' });
      return;
    }
    dialog.close();
    if (!saved.added) return toast('所选源都已添加', 'warn');
    onImport(saved.list, saved.list.length - saved.added);
    toast('已导入 ' + saved.added + ' 个源', 'ok');
  };
  body.append(el('div', { class: 'row wrap' },
    el('label', { class: 'row' }, all, '全选'),
    el('span', { class: 'muted' }, activate ? '导入后自动启用第一个新源。' : '导入后可在源列表中启用。')));
  if (sources.some(source => source.localConfig)) {
    body.append(el('div', { class: 'muted' }, '本地 JSON 会保存为副本，修改原文件后请重新导入。'));
  }
  body.append(list, error);
  $('.modal-foot', dialog).append(confirm);
  update();
  all.focus();
}

export function bindSourceImport({ urlInput, activate = false, onImport }) {
  async function preview(local) {
    if (!window.tvboxNative?.importSources) return toast('请在 TVBox Win 应用内导入', 'err');
    const url = urlInput.value.trim();
    if (!local && !url) {
      urlInput.focus();
      return toast('请先填写多仓地址', 'err');
    }
    const body = el('div', { class: 'modal-body' },
      el('div', { class: 'row', role: 'status' }, el('span', { class: 'spinner' }), '正在读取配置…'));
    const dialog = el('dialog', { class: 'modal source-import', 'aria-labelledby': 'sourceImportTitle' },
      el('div', { class: 'modal-head', id: 'sourceImportTitle' }, local ? '导入本地 JSON' : '导入多仓'),
      body, el('div', { class: 'modal-foot' },
        el('button', { id: 'btnImportCancel', class: 'btn', onclick: () => dialog.close() }, '取消')));
    document.body.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    try {
      const result = await window.tvboxNative.importSources(local ? undefined : url);
      if (!dialog.open) return;
      if (!result) return dialog.close();
      if (result.error) throw Error(result.error);
      renderChoices(dialog, result, activate, onImport);
    } catch (e) {
      if (!dialog.open) return;
      body.replaceChildren(el('div', { role: 'alert' }, '读取失败，' + e.message));
      $('#btnImportCancel', dialog).textContent = '关闭';
    }
  }
  $('#btnParseSources').onclick = () => preview(false);
  $('#btnImportLocalSources').onclick = () => preview(true);
}
