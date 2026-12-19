'use strict';
// 第三方引擎升级后手工重放。每个补丁都检查唯一锚点，防止误改其他站点。
const fs = require('node:fs');
const path = require('node:path');
const entry = path.resolve(__dirname, '../backend/index.js');
const launch = 's.dailyTransfer.prepare(),';
const marker = '/* TVBox Win: daily transfer disabled */';
const anchor = 's.get("/health",';

function patchLaunch(source) {
  const original = launch + anchor;
  const patched = marker + anchor;
  const count = token => source.split(token).length - 1;
  if (count(patched) === 1 && !source.includes('.dailyTransfer.prepare(')) return source;
  if (count(original) !== 1 || count('.dailyTransfer.prepare(') !== 1 || source.includes(marker)) {
    throw Error('引擎启动逻辑已变化，请核对每日任务入口并更新补丁和回归测试');
  }
  return source.replace(original, patched);
}

// 蜗牛详情页会正常返回影片资料，只有网盘区域标出登录限制。
// 只在没有可解析的分享链接时保留这个信号，不传出页面、链接或登录凭据。
const emptyDetail = 'm=OFt(c,n);if(!m.length)return d;';
const loginDetail = 'm=OFt(c,n);if(!m.length)return require("./site-access.cjs").woniuDetail(d,c,!!e.cookie);';
function patchEngine(source) {
  const result = patchLaunch(source);
  const count = token => result.split(token).length - 1;
  if (count(emptyDetail) + count(loginDetail) !== 1) {
    throw Error('蜗牛详情解析已变化，请核对登录限制判断和回归测试');
  }
  return result.replace(emptyDetail, loginDetail);
}

if (require.main === module) {
  const source = fs.readFileSync(entry, 'utf8');
  const result = patchEngine(source);
  if (result !== source) {
    if (process.argv.includes('--check')) throw Error('引擎补丁不完整，请执行 npm run patch:engine 后复测');
    fs.writeFileSync(entry, result);
  }
  console.log('引擎检查通过，已禁用每日转存并保留站点登录提示');
}
module.exports = { patchEngine };
