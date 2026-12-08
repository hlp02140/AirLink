@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 轻传 AirLink ...
node server/index.mjs --open
pause
