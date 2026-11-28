@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist node_modules (
  echo Сначала поставьте зависимости: start.bat
  pause
  exit /b 1
)

echo Запускаю туннель с автоперезапуском.
echo Первый заход: localtunnel попросит ввести IP, который покажет на странице.
echo Закрыть туннель: Ctrl+C
echo.

node tunnel.js
pause
