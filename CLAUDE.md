# TVBox Win — 项目工作约定

## 每次代码修改完成后必须编译新安装包

任何代码修改（bug 修复/功能/重构）完成并验证后，执行完整打包并确认产物生成：

```bash
cd D:/WorkSpace/publish/TVBox_Win
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
npm run dist > dist/build-v<版本号无点>.log 2>&1
```

- 产物：`dist/TVBoxWin-Setup.exe`（NSIS 安装包）+ `dist/TVBoxWin-Portable.exe`（便携版）
- 版本号先在 `package.json` 递增，并同步更新 `CHANGELOG.md`（格式见文件内既有条目）
- 构建日志按惯例落 `dist/build-v<版本号>.log`，结束后确认日志尾部 `REAL_EXIT_CODE: 0` 与两个 exe 的更新时间
- `scripts/build-portable.js` 会临时改 `package.json` 剔除 `data/**` 再恢复，异常中断后需检查 package.json 是否被还原
