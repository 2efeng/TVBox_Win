/**
 * 便携版瘦身构建：剔除 data/**（38MB 的 115 预置库）后构建 portable，
 * 构建完恢复 package.json。安装版（nsis）始终带全量文件。
 * 用法：node scripts/build-portable.js [透传给 electron-builder 的额外参数，如 --publish always]
 */
const { execSync } = require('child_process');
const fs = require('fs');

const pkgPath = require('path').join(__dirname, '..', 'package.json');
const raw = fs.readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(raw);
const full = pkg.build.files;
pkg.build.files = full.filter(f => f !== 'data/**');
try {
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const extraArgs = process.argv.slice(2).join(' ');
  execSync(`npx electron-builder --win portable --x64 ${extraArgs}`.trim(), {
    stdio: 'inherit',
    cwd: require('path').join(__dirname, '..'),
    env: {
      ...process.env,
      ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
      ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/'
    }
  });
} finally {
  fs.writeFileSync(pkgPath, raw);
}
