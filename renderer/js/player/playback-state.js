import { djb2 } from '../ui.js';

export function resolveEpisode(lines, h) {
  if (!h) return null;
  const matches = lines.map((line, i) => ({ line, i })).filter(({ line }) => line.name === h.lineName);
  if (!h.lineName && lines[h.lineIndex]) matches.push({ line: lines[h.lineIndex], i: h.lineIndex });
  for (const { line, i } of matches) {
    let ep = h.epId ? line.eps.findIndex(e => e.id === h.epId) : -1;
    if (ep < 0 && h.epName && line.eps.filter(e => e.name === h.epName).length === 1) ep = line.eps.findIndex(e => e.name === h.epName);
    if (ep < 0 && !h.epName && !h.epId && !h.lineName && line.eps[h.epIndex]) ep = h.epIndex;
    if (ep >= 0) return { li: i, ei: ep, seek: Math.max(0, Number(h.startSeek ?? h.currentTime) || 0) };
  }
  return null;
}

export function workHash(work) {
  return djb2(JSON.stringify([work.sourceId, work.siteKey, String(work.vodId)])).toString(36);
}
export function subtitleKey(work, line, ep) {
  const ident = JSON.stringify([line?.name, ep?.name, ep?.id]);
  return 'tvbox_sub_v2_' + workHash(work) + '_' + djb2(ident).toString(36);
}
export function preferredTrack(tracks, language, kind) {
  if (!language) return -1;
  const exact = tracks.findIndex(t => [t.name, t.title, t.lang].includes(language));
  if (exact >= 0) return exact;
  const re = { zh: /中文|汉语|国语|普通话|简体|繁体|chi|zho|^zh/i, en: /英|eng|^en/i, ja: /日|jpn|^ja/i, yue: /粤|yue|cant/i }[language];
  return re ? tracks.findIndex(t => re.test([t.name, t.title, t.lang].join(' ')) && (kind !== 'sub' || t.isText !== false || /PGS/i.test(t.codec))) : -1;
}
