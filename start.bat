@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动接码订单服务...
node server.js
pause
