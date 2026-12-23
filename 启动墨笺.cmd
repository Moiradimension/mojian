@echo off
chcp 65001 >nul
title 墨笺 · 小说笔记同步服务
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [提示] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)

echo.
echo   正在启动【墨笺】小说笔记与同步服务...
echo   关闭此窗口将停止同步（手机本地内容仍会安全保留）。
echo.
start "" cmd /c "timeout /t 1 /nobreak >nul && start http://localhost:3780"
node server.mjs
pause
