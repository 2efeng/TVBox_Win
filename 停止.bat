@echo off
chcp 65001 >nul 2>&1
title TVBox Win 停止器
echo 正在停止 TVBox Win（网关 8990-8999 / 引擎 9989）...

rem 按端口找监听进程，但只结束属于本应用的 PID（electron.exe / 打包版
rem TVBoxWin.exe，防止无关程序恰好占用同端口时被连根杀掉进程树）。
rem 网关端口被占用时会顺延到 8991-8999（bindWithRetry），逐个排查。
for %%p in (8990 8991 8992 8993 8994 8995 8996 8997 8998 8999 9989) do (
  for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%%p " ^| findstr "LISTENING"') do (
    tasklist /FI "PID eq %%a" 2>nul | findstr /I "electron.exe TVBoxWin.exe" >nul && taskkill /F /T /PID %%a >nul 2>&1
  )
)

echo 已停止。如未完全退出，可在任务管理器结束 TVBox Win / electron.exe 进程。
timeout /t 2 >nul
exit /b 0
