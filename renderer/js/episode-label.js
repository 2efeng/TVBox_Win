// 百度和夸克使用 [大小]文件名【目录】，目录本身也可能含【标签】。
const fileWithDirectory = /^(.+?\.[a-z0-9]+)【(.+)】$/i;

export function panFile(name) {
  const match = name.match(fileWithDirectory);
  const label = (match?.[1] || name).replace(/^\[\s*[\d.]+\s*[kmgt]?i?b\s*\]\s*/i, '');
  return { path: match?.[2] || '', label };
}

// 展示信息不改写原始标题和播放 ID。
export function episodeLabel(raw) {
  const original = String(raw ?? '').trim();
  const file = original.match(fileWithDirectory)?.[1] || original.replace(/【[^】]*】\s*$/, '');
  const code = file.match(/(?:^|[^a-z\d])(?:S(\d{1,3})[. _-]*)?E(?:P)?[. _-]*(\d{1,5})(?!\d)/i);
  const cn = file.match(/第\s*(\d{1,5})\s*[集话期]/);
  const number = code?.[2] || cn?.[1];
  const season = code?.[1] || file.match(/第\s*(\d+)\s*季/)?.[1];
  const resolution = file.match(/(?:4320p|2160p|1080[pi]|720p|480p|[248]K(?![a-z\d]))/i)?.[0].toUpperCase();
  const quality = ({'4320P':'8K','2160P':'4K'})[resolution] || resolution;
  const codec = /(?:HEVC|[hx][. ]?265)/i.test(file) ? 'HEVC'
    : /(?:AVC|[hx][. ]?264)/i.test(file) ? 'H.264' : /\bAV1\b/i.test(file) ? 'AV1' : '';
  const size = file.match(/(?:^|[\s[(【])(\d+(?:\.\d+)?)\s*([kmgt]i?b)(?=[\s\])】]|$)/i);
  const hdr = file.match(/HDR10\+?|HDR|Dolby[ .]Vision|杜比视界/i)?.[0];
  const meta = [quality, hdr, codec, size && size[1] + ' ' + size[2].toUpperCase()].filter(Boolean);
  const series = season ? '第 ' + Number(season) + ' 季' : '';
  const episode = number ? '第 ' + Number(number) + ' ' + (cn ? cn[0].slice(-1) : '集') : '';
  // 短标题和带剧情名的条目仍用原文，切勿把年份、片名中的数字当作集号。
  const formatted = !!episode && !!(code || (cn && (meta.length || /\.(mp4|mkv|ts|avi|mov)/i.test(file))));
  return {
    title: formatted ? [series, episode].filter(Boolean).join(' · ') : original,
    episode, series, formatted, meta: meta.join(' · '), original
  };
}

export function episodeNumber(name) {
  const { path, label } = panFile(String(name || '').normalize('NFKC'));
  const file = path ? label : label.replace(/【[^】]*】$/g, '');
  const text = file.replace(/\.(?:mp4|mkv|avi|srt|ass|vtt|ssa)$/i, '').trim();
  const pair = text.match(/S(\d{1,2})[\s._-]*E(\d{1,3})(?!\d)/i)
    || text.match(/(?:^|\D)(\d{1,2})x(\d{1,3})(?!\d)/i)
    || text.match(/第\s*(\d{1,2})\s*季\s*第?\s*(\d{1,3})\s*[集话]/);
  if (pair) return { season: Number(pair[1]), episode: Number(pair[2]) };
  const single = text.match(/第\s*(\d{1,3})\s*[集话]/)
    || text.match(/(?:^|[^a-z])EP?[\s._-]*(\d{1,3})(?!\d)/i)
    || text.match(/^(\d{1,3})(?=$|[\s._-]+(?:[248]k|\d{3,4}p|uhd|web|zh|chs|cht)(?![a-z0-9]))/i);
  if (!single) return null;
  // 合集中的同名 4.mp4 可属于不同季。以最近的明确季目录为准。
  const season = path.split('/').reverse().map(part =>
    part.match(/第\s*([\d零〇一二两三四五六七八九十]+)\s*季/) ||
    part.match(/^(?:S|Season\s*)(\d{1,2})$/i)).find(Boolean)?.[1];
  const result = { episode: Number(single[1]) };
  if (season) {
    const digits = season.replace(/〇/g, '零').replace(/两/g, '二')
      .replace(/[零一二三四五六七八九]/g, ch => '零一二三四五六七八九'.indexOf(ch))
      .replace(/^(\d?)十(\d?)$/, (_, tens, ones) => (tens || '1') + (ones || '0'));
    if (/^\d+$/.test(digits)) result.season = Number(digits);
  }
  return result;
}
