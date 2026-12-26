'use strict';

// 只检查资源区提示。导航栏的登录按钮或影片简介里出现「登录」并不代表受限。
function woniuDetail(vod, page, hadLogin) {
  const notice = page('.pan-lock-title, .pan-lock-desc, .detail-panel-tag').text().replace(/\s+/g, '');
  if (!/登录后(?:才|即)?可(?:以)?(?:查看|获取|显示).{0,10}(?:网盘|链接|资源)|(?:请先|需要)登录.{0,8}(?:查看|获取|解锁)/.test(notice)) return vod;
  return { ...vod, loginRequired: true, loginProvider: 'woniu4k', loginRejected: hadLogin };
}

// 悦悦有时先返回正常剧集地址，直到取回清单才出现验证提示片。
// 只判断实际媒体行，不能凭时长、分片数量或个别插播片段拦截正片。
function isYueYueVerificationPlaylist(lines, base) {
  let found = false;
  for (const line of lines) {
    const uri = line.trim();
    if (!uri || uri.startsWith('#')) continue;
    let path;
    try { path = new URL(uri, base).pathname; } catch { return false; }
    if (!/\/2023\/03\/301159\/xl01\/(?:output_\d+\.ts|index2\.m3u8)$/i.test(path)) return false;
    found = true;
  }
  return found;
}

// 解析接口直接返回结构化提示。清单请求另加响应头，供 HLS 加载器区分普通 403。
function yueyueVerification(reply) {
  const code = 'YUEYUE_VERIFICATION_REQUIRED';
  if (reply) reply.code(403).header('X-TVBox-Playback-Error', code);
  return { code, message: '悦悦要求验证，未提供正片。' };
}

module.exports = { woniuDetail, isYueYueVerificationPlaylist, yueyueVerification };
