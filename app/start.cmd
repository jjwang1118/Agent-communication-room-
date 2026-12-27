@echo off
chcp 65001 >nul
where node >nul 2>nul
if errorlevel 1 goto nonode
node "%~dp0server\launch.mjs"
if errorlevel 1 goto failed
exit /b 0
:nonode
echo.
echo 無法啟動 agent-console：找不到 Node.js。
echo 請先安裝 Node.js 22 以上的版本（https://nodejs.org），再雙擊一次 start.cmd。
echo.
pause
exit /b 1
:failed
pause
exit /b 1
