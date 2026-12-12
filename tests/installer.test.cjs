'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const cp=require('node:child_process');

function compiler() {
  const cache=path.join(process.env.LOCALAPPDATA || '', 'electron-builder','Cache','nsis-3.0.4.1');
  if(process.env.MAKENSIS) return process.env.MAKENSIS;
  if (!fs.existsSync(cache)) return;
  return fs.readdirSync(cache).map(n=>path.join(cache,n,'Bin','makensis.exe')).find(p=>fs.existsSync(p));
}

// 用真实 NSIS 执行安装前备份、安装后恢复和卸载备份宏。测试不注册应用、不调用任何已安装的卸载器。
// 仅把注册表换成临时 INI、把系统进程查找换成“未运行”。模拟目录中放置标记文件。
test('安装保护：首次备份、重名避让、换目录恢复、卸载与重装', {skip:process.platform!=='win32'},t=>{
  const exe=compiler();
  if (!exe) return t.skip('本机未缓存 NSIS，可指定 MAKENSIS');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tvbox-nsis-'));
  t.after(()=>{
    if(path.dirname(root)===path.resolve(os.tmpdir()) && /^tvbox-nsis-[A-Za-z0-9]{6}$/.test(path.basename(root))) {
      fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
    }
  });
  const text=fs.readFileSync(path.resolve(__dirname,'../build/installer.nsh'),'utf8')
    .replace(/WriteRegStr SHELL_CONTEXT/g,'WriteINIStr "$EXEDIR\\test.ini"')
    .replace(/ReadRegStr (\$\w+) (?:SHELL_CONTEXT|HKCU)/g,'ReadINIStr $1 "$EXEDIR\\test.ini"')
    .replace(/DeleteRegValue SHELL_CONTEXT/g,'DeleteINIStr "$EXEDIR\\test.ini"')
    .replace(/\$\{nsProcess::FindProcess\}.+/g, 'StrCpy $R0 603')
    .replace(/\$\{nsProcess::Unload\}/g,'')
    .replace(/\$\{UAC_IsAdmin\}/g, '1 == 1');
  assert.doesNotMatch(text,/\b(?:ReadReg|WriteReg|DeleteReg)\w+/);
  fs.writeFileSync(path.join(root,'run.nsi'),[
    'Unicode true','!include LogicLib.nsh','Name "TVBox installer test"',
    'RequestExecutionLevel user','SilentInstall silent','OutFile "run.exe"',
    '!define INSTALL_REGISTRY_KEY "Test"','!define UNINSTALL_FILENAME "Uninstall test.exe"',
    '!define APP_EXECUTABLE_FILENAME "test.exe"','Var installMode',text,
    'Function .onInit',
    '  StrCpy $installMode "all"',
    '  StrCpy $INSTDIR "$EXEDIR\\new app"',
    '  WriteINIStr "$EXEDIR\\test.ini" "Test" "InstallLocation" "$EXEDIR\\old app"',
    'FunctionEnd',
    '!insertmacro customHeader',
    'Section "Test"',
    '  IfFileExists "$EXEDIR\\old app\\data\\*.*" 0 +2',
    '  Abort',
    '  !insertmacro customInstall',
    '  IfFileExists "$INSTDIR\\data\\marker" +2 0',
    '  Abort',
    '  !insertmacro customUnInstall',
    '  StrCpy $TvboxBackup ""',
    '  !insertmacro customInstall',
    'SectionEnd'
  ].join('\r\n'),'utf8');
  const options={cwd:root,windowsHide:true,timeout:15000};
  cp.execFileSync(exe,['/V2','/INPUTCHARSET','UTF8','run.nsi'],options);
  const old=path.join(root,'old app');
  const newDir=path.join(root,'new app');
  fs.mkdirSync(old);fs.mkdirSync(newDir);
  fs.writeFileSync(path.join(old,'Uninstall test.exe'),'test');
  for(const n of [0,1,2]) {
    const marker=path.join(old,'data','marker');
    fs.mkdirSync(path.dirname(marker));
    fs.writeFileSync(marker,'check'+n);
    cp.execFileSync(path.join(root,'run.exe'),[],options);
    assert.equal(fs.existsSync(marker),false);
    const recovered=path.join(newDir,'data','marker');
    assert.equal(fs.readFileSync(recovered,'utf8'),'check'+n);
    const prior=path.join(root,'TVBoxWin-Data'+(n?'-'+n:''));
    assert.equal(fs.existsSync(prior),false);
    fs.renameSync(path.dirname(recovered),prior);
    for(let j=0;j<=n;j++) assert.equal(fs.readFileSync(path.join(root,'TVBoxWin-Data'+(j?'-'+j:''),'marker'),'utf8'),'check'+j);
  }
});
