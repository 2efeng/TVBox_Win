/**
 * 开发预览服务器：以纯 Node 起第二个网关实例（默认 8992），
 * 复用已运行的后端引擎（9989），供浏览器面板预览渲染层。
 * 仅开发用，不参与打包（package.json build.files 未包含 scripts/）。
 */
process.env.TVBOX_WIN_PORT = process.env.TVBOX_WIN_PORT || '8992';
const { startServer } = require('../main/server');
startServer({ dataRoot: require('path').join(__dirname, '..') })
  .then(port => console.log(`[preview] http://127.0.0.1:${port}`))
  .catch(err => { console.error('[preview] 启动失败:', err.message); process.exit(1); });
