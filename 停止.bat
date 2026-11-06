@echo off
chcp 65001 >nul 2>&1
title TVBox Win 停止器
echo 正在停止 TVBox Win（端口 8990 / 9989）...

rem 按端口找监听进程，但只结束属于 electron.exe 的 PID
rem （防止无关程序恰好占用同端口时被连根杀掉进程树）
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8990" ^| findstr "LISTENING"') do (
  tasklist /FI "PID eq %%a" 2>nul | findstr /I "electron.exe" >nul && taskkill /F /T /PID %%a >nul 2>&1
)
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":9989" ^| findstr "LISTENING"') do (
  tasklist /FI "PID eq %%a" 2>nul | findstr /I "electron.exe" >nul && taskkill /F /T /PID %%a >nul 2>&1
)

echo 已停止。如未完全退出，可在任务管理器结束 electron.exe 进程。
timeout /t 2 >nul
exit /b 0
