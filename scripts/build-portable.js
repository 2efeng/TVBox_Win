const { execFileSync } = require('child_process');
const path = require('path');
execFileSync(process.execPath,[require.resolve('electron-builder/cli.js'),'--win','portable','--x64',
  '--config','scripts/portable.cjs',...process.argv.slice(2)],{
  stdio:'inherit', windowsHide:true, cwd:path.join(__dirname,'..'),
  env:{
    ...process.env,
    ELECTRON_MIRROR:process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR:process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/'
  }
});
