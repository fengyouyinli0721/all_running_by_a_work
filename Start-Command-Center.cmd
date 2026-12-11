@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。请安装 Node.js 22 或更新版本后重试。
  pause
  exit /b 1
)
node "%~dp0scripts\launch.mjs" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
exit /b 0
