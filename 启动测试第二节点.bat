@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 轻传 AirLink（本机第二测试节点，端口 52386）...
node server/index.mjs --port 52386 --name "测试节点-2" --data-dir ".airlink-peer2" --open
pause
