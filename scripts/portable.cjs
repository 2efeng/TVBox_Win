// 显式配置文件替代 package.json 构建段，避免打包中断改变项目清单。
const {build} = require('../package.json');
module.exports = {...build, files:build.files.filter(f=>f!=='data/**')};
