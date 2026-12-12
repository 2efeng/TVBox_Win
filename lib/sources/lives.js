'use strict';
const { httpRequest } = require('./http');
const LIVES_MAX_GROUPS = 40;
const LIVES_MAX_CHANNELS = 4000;

/* ================================================================
 * Lives parsing (m3u / txt(#genre#) / json gathers)
 * ================================================================ */
function parseM3UChannels(text, groupName) {
  const out = [];
  const lines = text.split(/\r?\n/);
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const nameM = line.split(',').slice(1).join(',').trim();
      const logo = (line.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
      const group = (line.match(/group-title="([^"]*)"/) || [])[1] || groupName || '';
      pending = { name: nameM || '未命名频道', logo, group };
    } else if (line.startsWith('#')) {
      continue;
    } else if (pending) {
      out.push({ name: pending.name, logo: pending.logo, group: pending.group || groupName || '直播', url: line });
      pending = null;
    } else {
      out.push({ name: line.split('/').pop().slice(0, 40) || '频道', logo: '', group: groupName || '直播', url: line });
    }
  }
  return out;
}

function parseTxtChannels(text, groupName) {
  const out = [];
  let group = groupName || '直播';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.includes('#genre#')) {
      group = line.split(',')[0].trim() || group;
      continue;
    }
    const comma = line.indexOf(',');
    if (comma > 0) {
      out.push({ name: line.slice(0, comma).trim(), logo: '', group, url: line.slice(comma + 1).trim() });
    }
  }
  return out;
}

function parseJsonLives(obj, fallbackName) {
  const groups = [];
  const pushChannels = (groupName, channels) => {
    const list = [];
    for (const ch of channels || []) {
      if (!ch) continue;
      const url = Array.isArray(ch.urls) ? ch.urls.find((u) => /^https?:/i.test(String(u))) : ch.url;
      if (url) list.push({ name: ch.name || '频道', logo: '', group: groupName, url: String(url) });
    }
    if (list.length) groups.push({ name: groupName, channels: list });
  };
  if (Array.isArray(obj.lives)) {
    for (const g of obj.lives) {
      const gname = g.group || g.name || fallbackName || '直播';
      if (Array.isArray(g.channels)) pushChannels(gname, g.channels);
    }
  } else if (Array.isArray(obj.channels)) {
    pushChannels(obj.group || fallbackName || '直播', obj.channels);
  } else if (Array.isArray(obj)) {
    pushChannels(fallbackName || '直播', obj);
  }
  return groups;
}

function groupChannelsByTitle(channels, fallbackName) {
  // honor m3u group-title when the list carries meaningful groups
  const titles = [];
  for (const ch of channels) {
    const t = ch.group || fallbackName;
    if (!titles.includes(t)) titles.push(t);
  }
  if (titles.length <= 1) return [{ name: titles[0] || fallbackName, channels }];
  return titles.map((t) => ({ name: t, channels: channels.filter((c) => (c.group || fallbackName) === t) }));
}

async function collectLiveGroups(entries) {
  const liveWarnings = [];
  const results = await Promise.allSettled((entries || []).slice(0, 20).map(async (live) => {
    if (!live || !live.url) return null;
    const headers = {};
    if (live.ua) headers['User-Agent'] = String(live.ua);
    const r = await httpRequest(String(live.url), { headers, timeout: 12000 });
    const text = r.body.toString('utf8');
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    const name = live.name || '直播';
    if (trimmed.startsWith('#EXTM3U')) {
      const channels = parseM3UChannels(trimmed, name);
      if (!channels.length) return null;
      return groupChannelsByTitle(channels, name);
    }
    if (trimmed.includes('#genre#')) {
      return parseTxtChannels(trimmed, name).length
        ? Object.values(parseTxtChannels(trimmed, name).reduce((acc, ch) => {
          (acc[ch.group] = acc[ch.group] || []).push(ch);
          return acc;
        }, {})).map((chs, i) => ({ name: chs[0].group || `分组${i + 1}`, channels: chs }))
        : null;
    }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const groups = parseJsonLives(JSON.parse(trimmed), name);
        if (groups.length) return groups;
      } catch (e) { /* fall through */ }
    }
    // bare url-per-line
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
    if (lines.length > 3) {
      return [{ name, channels: lines.slice(0, 300).map((u) => ({ name: '频道' + (lines.indexOf(u) + 1), logo: '', group: name, url: u })) }];
    }
    return null;
  }));

  const groups = [];
  let total = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'rejected') {
      liveWarnings.push(`直播源「${(entries[i] && entries[i].name) || i}」加载失败: ${(r.reason && r.reason.message) || r.reason}`);
      continue;
    }
    if (!r.value) {
      liveWarnings.push(`直播源「${(entries[i] && entries[i].name) || i}」内容为空或格式不支持`);
      continue;
    }
    for (const g of r.value) {
      if (groups.length >= LIVES_MAX_GROUPS || total >= LIVES_MAX_CHANNELS) break;
      const cap = Math.min(g.channels.length, LIVES_MAX_CHANNELS - total);
      groups.push({ name: g.name, channels: g.channels.slice(0, cap) });
      total += cap;
    }
  }
  return { groups, liveWarnings };
}

function getLives(state) {
  if (state.livesPromise) return state.livesPromise;
  state.livesPromise = collectLiveGroups(state.config.lives)
    .catch(() => ({ groups: [] }))
    .then(({ groups, liveWarnings }) => {
      state.livesGroups = groups;
      if (liveWarnings?.length) state.warnings = (state.warnings || []).concat(liveWarnings);
      if (!groups.length && state.byKey.delete('__lives__')) {
        state.sites = state.sites.filter(s => !s._virtualLives);
        if (state.stats) {
          state.stats.total = Math.max(0, state.stats.total - 1);
          state.stats.playable = Math.max(0, state.stats.playable - 1);
          state.stats.hasLives = false;
        }
      }
      return groups;
    });
  return state.livesPromise;
}

/* ================================================================
 * Lives engine
 * ================================================================ */
function channelToVod(gi, ci, ch) {
  return {
    vod_id: `g${gi}-${ci}`,
    vod_name: ch.name,
    vod_pic: ch.logo || '',
    vod_remarks: '直播'
  };
}

async function livesEngineCall(state, site, action, payload) {
  let groups;
  if (site._virtualLives) {
    groups = await getLives(state);
  } else {
    // a type:4 site with its own url
    if (!state.siteLives) state.siteLives = new Map();
    let g = state.siteLives.get(site.key);
    if (!g) {
      const res = await collectLiveGroups([{ name: site.name || '直播', url: site.api, ua: (site.ext && site.ext.ua) || '' }]);
      g = res.groups;
      state.siteLives.set(site.key, g);
    }
    groups = g;
  }
  if (!groups.length) throw new Error('直播源不可用（列表为空或格式不支持）');

  const PAGE = 60;
  if (action === 'init') return { ok: true };
  if (action === 'home') {
    const cls = groups.map((g, i) => ({ type_id: `g${i}`, type_name: g.name }));
    const first = groups[0];
    return { class: cls, list: first.channels.slice(0, PAGE).map((ch, ci) => channelToVod(0, ci, ch)) };
  }
  if (action === 'category') {
    const gi0 = parseInt(String(payload.tid || '').replace(/^g/, ''), 10) || 0;
    const gi = Math.min(gi0, groups.length - 1);
    const group = groups[gi];
    const pg = Number(payload.pg) || 1;
    const start = (pg - 1) * PAGE;
    return { list: group.channels.slice(start, start + PAGE).map((ch, ci) => channelToVod(gi, start + ci, ch)), pagecount: Math.ceil(group.channels.length / PAGE) };
  }
  if (action === 'detail') {
    const m = /^g(\d+)-(\d+)$/.exec(String(payload.id || ''));
    if (!m) throw new Error('无效的频道 id');
    const gi = parseInt(m[1], 10);
    const ci = parseInt(m[2], 10);
    const group = groups[gi];
    const ch = group && group.channels[ci];
    if (!ch) throw new Error('频道不存在');
    return {
      list: [{
        vod_id: payload.id,
        vod_name: ch.name,
        vod_pic: ch.logo || '',
        vod_remarks: group.name,
        type_name: group.name,
        vod_play_from: '直播',
        vod_play_url: `${ch.name}$${ch.url}`
      }]
    };
  }
  if (action === 'play') {
    const url = String(payload.id || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('无效的直播地址');
    return { url, header: {} };
  }
  if (action === 'search') {
    const wd = String(payload.wd || '').toLowerCase();
    const out = [];
    for (let gi = 0; gi < groups.length && out.length < 100; gi++) {
      groups[gi].channels.forEach((ch, ci) => {
        if (out.length < 100 && ch.name.toLowerCase().includes(wd)) out.push(channelToVod(gi, ci, ch));
      });
    }
    return { list: out };
  }
  throw new Error('未知操作: ' + action);
}

module.exports = { getLives, collectLiveGroups, livesEngineCall, parseM3UChannels, parseTxtChannels };
