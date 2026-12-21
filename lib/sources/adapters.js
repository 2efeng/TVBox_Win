'use strict';
const { httpRequest, decodeText, requestHeaders } = require('./http');
const { tryJsonParse } = require('./config');
const { normalizePosters } = require('./poster');
const { prepareBatch } = require('./cms-details');
const { parseHtml, nodeText } = require('../ext-dom');

/* ================================================================
 * CMS engine (MacCMS10 provide/vod, JSON + XML)
 * ================================================================ */
function cmsBase(api) {
  let base = String(api).trim();
  base = base.replace(/\?(ac|at)=[^&]*.*$/i, '');
  if (!/\/$/.test(base)) base += '/';
  return base;
}

function cmsRequestUrl(base, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return base + '?' + qs;
}

// CMS JSON 常用超过 Number.MAX_SAFE_INTEGER 的影片 ID；JSON.parse 会四舍五入，
// 导致详情接口按 ID 查询不到。仅在字符串外把不安全整数转成字符串再解析。
function parseJsonPreservingBigInts(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      out += c; i++;
      while (i < n) {
        const ch = text[i++];
        out += ch;
        if (ch === '\\' && i < n) { out += text[i++]; continue; }
        if (ch === '"') break;
      }
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (m) {
        const token = m[0];
        if (!/[.eE]/.test(token) && !Number.isSafeInteger(Number(token))) out += '"' + token + '"';
        else out += token;
        i += token.length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

function xmlToCmsResult(text) {
  const root = parseHtml(text);
  const classes = [];
  const list = [];
  let hasEmptyCollection = false;
  const visit = (node) => {
    if ((node.tag === 'list' || node.tag === 'class') &&
        node.children.every(child => child.tag === '#text' && !child.text.trim())) hasEmptyCollection = true;
    if (node.tag === 'ty' && node.attrs.id !== undefined) {
      classes.push({ type_id: node.attrs.id, type_name: nodeText(node).trim() });
    }
    if (node.tag === 'video') {
      const get = (tag) => {
        for (const c of node.children) if (c.tag === tag) return nodeText(c).trim();
        return '';
      };
      const getAll = (tag) => node.children.filter((c) => c.tag === tag).map((c) => nodeText(c).trim()).filter(Boolean);
      const videoId = get('id') || get('video_id') || get('last');
      const name = get('name');
      if (videoId && name) {
        const dts = [];
        const dds = [];
        for (const child of node.children) {
          if (child.tag !== 'dl') continue;
          for (const entry of child.children) {
            if (entry.tag !== 'dd') continue;
            const flag = entry.attrs.flag || entry.attrs.from || '';
            const value = nodeText(entry).trim();
            if (flag) dts.push(flag);
            if (value) dds.push(value);
          }
        }
        if (!dds.length) {
          dts.push(...getAll('dt'));
          dds.push(...getAll('dd'));
        }
        list.push({
          vod_id: videoId,
          vod_name: name,
          vod_pic: get('pic') || get('pic_url') || get('cover') || get('poster'),
          vod_remarks: get('note'),
          vod_play_from: dts.length ? dts.join('$$$') : get('dt'),
          vod_play_url: dds.length ? dds.join('$$$') : get('dd')
        });
      }
    }
    for (const c of node.children) visit(c);
  };
  visit(root);
  // 防止把 HTTP 200 的拦截页、普通网页或 XML 错误信息当作空列表。
  if (!hasEmptyCollection && !classes.length && !list.length) throw new Error('采集接口返回的 XML 格式错误');
  return { class: classes, list };
}

async function cmsJsonOrXml(base, params, site, options) {
  const url = cmsRequestUrl(base, { at: 'json', ...params });
  const r = await httpRequest(url, {
    headers: (site && site.headers) || {},
    headerRules: (site && site._headerRules) || [],
    ...options
  });
  if (r.statusCode >= 400) throw new Error(`源站 HTTP ${r.statusCode}`);
  const text = decodeText(r.body, r.headers).trim();
  let obj;
  if (text.startsWith('<')) obj = xmlToCmsResult(text);
  else {
    try { obj = parseJsonPreservingBigInts(text); } catch { obj = tryJsonParse(text); }
  }
  if (!obj) throw new Error('采集接口返回非 JSON/XML 内容');
  normalizePosters(obj.list, r.finalUrl || base, { rootRelative: true });
  return obj;
}

// MacCMS 的 ac=list 常只有片名和更新状态。按原站影片 ID 批量补图，
// 不按返回顺序匹配，也不把详情中的播放地址、分类或筛选数据混入原列表。
async function fillCmsPosters(list, base, site, timeout = 3000) {
  if (!Array.isArray(list)) return;
  const missing = new Map();
  const pictures = new Map();
  for (const item of list) {
    const key = item?.vod_id;
    if (typeof key !== 'string' && !Number.isSafeInteger(key)) continue;
    const id = String(key);
    if (!id || /[,\s]/.test(id)) continue;
    if (item.vod_pic) pictures.set(id, item.vod_pic);
    else {
      if (!missing.has(id)) missing.set(id, []);
      missing.get(id).push(item);
    }
  }
  // 每页最多补取一批，限制请求行长度。慢站和不支持批量详情的站点仍可显示原列表。
  const ids = [];
  let length = 0;
  for (const id of missing.keys()) {
    if (pictures.has(id) || id.length > 128 || !id.isWellFormed()) continue;
    length += encodeURIComponent(id).length + 3;
    if (length > 4096) break;
    ids.push(id);
  }
  if (ids.length) {
    const remember = prepareBatch(site, base, ids, missing);
    const detail = await cmsJsonOrXml(base, { ac: 'detail', ids: ids.join(',') }, site, {
      signal: AbortSignal.timeout(timeout), noRetry: true, noIpRotate: true
    }).catch(() => null);
    if (Array.isArray(detail?.list) && !detail.error && detail.success !== false && detail.ok !== false) {
      remember?.(detail);
      const requested = new Set(ids);
      for (const item of detail.list) {
        if (!item?.vod_pic || (typeof item.vod_id !== 'string' && !Number.isSafeInteger(item.vod_id))) continue;
        const id = String(item.vod_id);
        if (requested.has(id)) pictures.set(id, item.vod_pic);
      }
    }
  }
  for (const [id, items] of missing) {
    const pic = pictures.get(id);
    if (pic) for (const item of items) item.vod_pic = pic;
  }
}

// 各站支持的列表接口不同。保留已成功的响应（包括空列表），只有全部失败才报错。
async function cmsBrowse(base, site, pg, category) {
  let data, firstError;
  async function load(params) {
    try {
      const page = await cmsJsonOrXml(base, params, site);
      const list = Array.isArray(page.list) ? page.list : null;
      const classes = !category && Array.isArray(page.class) ? page.class : null;
      // MacCMS 的失败码 0 在部分兼容接口表示成功，避免误判正常空列表。
      const denied = String(page.code) === '0' && !list?.length && !classes?.length &&
        /拒绝|禁止|权限|受限|失败|异常|错误|登录|验证|频繁|限流|封禁|维护|denied|forbidden|unauthorized|error|failed/i.test(page.msg || page.message);
      if (page.code >= 400 && page.code < 600) throw new Error('采集接口返回错误码 ' + Number(page.code));
      if (denied || (page.error && page.error !== '0') || page.success === false || page.ok === false) {
        throw new Error('采集接口返回错误');
      }
      const validList = list && (list.length || category || page.class == null || classes);
      const validClasses = classes && (classes.length || page.list == null);
      if (!validList && !validClasses) throw new Error('采集接口返回的列表格式错误');
      data = {
        ...page,
        class: classes?.length ? classes : data?.class || [],
        list: list?.length ? list : data?.list || [],
        filters: category ? page.filters ?? data?.filters : data?.filters ?? page.filters
      };
    } catch (err) {
      firstError ??= err;
    }
  }
  if (category) {
    await load({ ac: 'videolist', pg, ...category });
  } else {
    await load({ ac: 'list' });
    if (!data?.class.length) await load({ ac: 'list', pg });
  }
  if (!data?.list.length) await load({ ac: 'detail', pg, ...category });
  if (!data) throw firstError;
  return data;
}

async function cmsEngineCall(site, action, payload) {
  const base = cmsBase(site._extCmsBase || site.api);
  const pg = Number(payload.pg) || 1;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    const { class: classes, list, filters } = await cmsBrowse(base, site, pg);
    const visible = list.slice(0, 60);
    // 整页仅简略字段时详情响应可能较大。分类及多站搜索仍用原来的短时限。
    await fillCmsPosters(visible, base, site, visible.some(v => v?.vod_pic) ? 3000 : 5000);
    return { class: classes, list: visible, ...(filters && { filters }) };
  }
  if (action === 'category') {
    const data = await cmsBrowse(base, site, pg, { t: payload.tid, ...payload.extend });
    await fillCmsPosters(data.list, base, site);
    const out = { list: data.list };
    if (data.filters) out.filters = data.filters;
    if (data.pagecount) out.pagecount = Number(data.pagecount);
    else if (data.total !== undefined && data.limit) out.pagecount = Math.ceil(Number(data.total) / Number(data.limit));
    return out;
  }
  if (action === 'detail') {
    const id = String(payload.id ?? '').split('?')[0];
    // 播放器冷启动已有一次受控重试。两种详情格式共用本次预算，避免与 HTTP
    // 客户端的通用重试叠加。手动刷新和其他调用仍沿用原有网络策略。
    const opening = site._engine === 'cms' && [1, 2].includes(payload.openAttempt);
    const options = opening ? {
      signal: AbortSignal.timeout(payload.openAttempt === 1 ? 6500 : 12000),
      noRetry:true, noIpRotate:true
    } : undefined;
    const data = await cmsJsonOrXml(base, { ac: 'detail', ids: id }, site, options)
      .catch(err => {
        if (options?.signal.aborted) throw Error('获取选集超时');
        throw err;
      });
    // 有些 CMS/AppYs 将登录限制放在列表外。保留明确的登录信号，避免透传整份响应。
    const detail = value => {
      const result = { list: value.list || [] };
      if (!result.list[0]?.vod_play_url) {
        const message = value.msg || value.message || value.error;
        if (value.loginRequired === true || value.needLogin === true || Number(value.code) === 401 ||
            /(?:请|需要|必须)先?登[录陆]|未登[录陆]|登录后(?:才|即)?(?:可以?|能)?(?:查看|获取|播放|观看)|login[_ ]required/i.test(message)) {
          result.loginRequired = true;
        }
      }
      return result;
    };
    const first = detail(data);
    if (first.list.length || first.loginRequired) return first;
    const alt = await cmsJsonOrXml(base, { ac: 'videolist', ids: id }, site, options).catch(() => null);
    return alt ? detail(alt) : first;
  }
  if (action === 'search') {
    const data = await cmsJsonOrXml(base, { ac: 'videolist', wd: payload.wd, pg }, site)
      .catch(() => cmsJsonOrXml(base, { ac: 'detail', wd: payload.wd, pg }, site));
    await fillCmsPosters(data.list, base, site);
    return { list: data.list || [] };
  }
  if (action === 'play') {
    const id = String(payload.id || '');
    if (/^https?:\/\//i.test(id)) {
      return { url: id, header: requestHeaders(id, site._headerRules || [], site.headers || {}) };
    }
    throw new Error('该影片需要网页解析播放，Web 端暂不支持此资源');
  }
  throw new Error('未知操作: ' + action);
}

/* ================================================================
 * AppYsV2/V3 engine (generic app-collection APIs)
 * ================================================================ */
async function appysResolveBases(state, site) {
  const cached = state.appysCache.get(site.key);
  if (cached) return cached;
  const ext = site.ext;
  let bases = [];
  const resolveSingle = (u) => ({ name: site.name || u, api: u });
  try {
    if (typeof ext === 'string' && /^https?:\/\//i.test(ext)) {
      const r = await httpRequest(ext, {
        timeout: 10000,
        headers: site.headers || {},
        headerRules: site._headerRules || []
      });
      const text = decodeText(r.body, r.headers).trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        const obj = tryJsonParse(text);
        if (obj && Array.isArray(obj.sites)) {
          bases = obj.sites.slice(0, 12).map((s) => ({ name: s.name || s.api, api: s.api })).filter((s) => s.api);
        } else if (obj && typeof obj.url === 'string') {
          bases = [resolveSingle(obj.url)];
        } else if (obj && (obj.class || obj.list)) {
          bases = [resolveSingle(ext)];
        }
      } else {
        bases = [resolveSingle(ext)];
      }
    } else if (ext && typeof ext === 'object') {
      if (Array.isArray(ext.sites)) {
        bases = ext.sites.slice(0, 12).map((s) => ({ name: s.name || s.api, api: s.api })).filter((s) => s.api);
      } else if (typeof ext.url === 'string') {
        bases = [resolveSingle(ext.url)];
      } else if (typeof ext.ext === 'string' && /^https?:\/\//i.test(ext.ext)) {
        return appysResolveBases(state, { ...site, ext: ext.ext });
      }
    } else if (typeof ext === 'string' && ext) {
      bases = [resolveSingle(ext)];
    }
  } catch (e) {
    throw new Error('加载 AppYs 配置失败: ' + e.message);
  }
  if (!bases.length) throw new Error('AppYs 配置未包含可用接口');
  state.appysCache.set(site.key, bases);
  return bases;
}

async function appysEngineCall(state, site, action, payload) {
  const bases = await appysResolveBases(state, site);
  const primary = bases[0];
  const pg = Number(payload.pg) || 1;

  if (action === 'init') return { ok: true };
  if (action === 'home') {
    // 部分 AppYs 只提供固定分类和分类接口，首页不可用时仍可进入这些分类。
    const cates = typeof site.ext?.cates === 'string' ? site.ext.cates.trim() : '';
    const data = await cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'home', payload)
      .catch(err => {
        if (!cates) throw err;
        return { class: [], list: [] };
      });
    if (!data.class.length && cates) {
      data.class = cates.split('&').map((n, i) => ({ type_id: i + 1, type_name: n }));
    }
    return data;
  }
  if (action === 'category') {
    return cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'category', payload);
  }
  if (action === 'detail') {
    const raw = String(payload.id || '');
    const sep = raw.indexOf(':');
    const idx = sep > 0 ? parseInt(raw.slice(0, sep), 10) : 0;
    const vodId = sep > 0 ? raw.slice(sep + 1) : raw;
    const base = bases[Math.min(idx, bases.length - 1)];
    const data = await cmsEngineCall({ api: base.api, headers: site.headers, _headerRules: site._headerRules }, 'detail', { id: vodId });
    return data;
  }
  if (action === 'search') {
    const wd = String(payload.wd || '');
    const jobs = bases.slice(0, 12).map((b, i) =>
      cmsEngineCall({ api: b.api, headers: site.headers, _headerRules: site._headerRules, name: b.name }, 'search', { wd, pg })
        .then((r) => (r.list || []).map((v) => ({ ...v, vod_id: `${i}:${v.vod_id}` })))
        .catch(() => [])
    );
    const lists = await Promise.all(jobs);
    return { list: lists.flat().slice(0, 200) };
  }
  if (action === 'play') {
    return cmsEngineCall({ api: primary.api, headers: site.headers, _headerRules: site._headerRules }, 'play', payload);
  }
  throw new Error('未知操作: ' + action);
}

module.exports = { cmsEngineCall, appysEngineCall };
