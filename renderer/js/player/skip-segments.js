// 严格按来源、站点、作品查找。分集和播放线路可能换地址，不用首集或解析后的直链作键。
// 分享播放的作品 ID 可能是完整链接，持久化时只保留摘要。
export async function skipResourceKey({ sourceId, siteKey, vodId }, playUrl) {
  if (!siteKey || vodId == null || !String(vodId).trim()) return null;
  const url = new URL(playUrl, 'https://tvbox.invalid');
  const src = url.searchParams.get('src') || '';
  const identity = JSON.stringify([sourceId || '', src, siteKey, String(vodId)]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function skipTimes(value) {
  const seconds = n => Number.isInteger(n) && n > 0 && n <= 600 ? n : 0;
  return { skipIntro: seconds(value?.skipIntro), skipOutro: seconds(value?.skipOutro) };
}

// 同剧预告、花絮可能比正片短，不能把整段内容跳掉。
export function fitsVideo({ skipIntro, skipOutro }, duration) {
  return Number.isFinite(duration) && duration > skipIntro + skipOutro;
}
