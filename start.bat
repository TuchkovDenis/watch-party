@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist node_modules (
  echo Первый запуск: ставлю зависимости...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo Не получилось поставить зависимости. Проверьте Node.js и интернет.
    pause
    exit /b 1
  )
)

echo.
echo Синхрон запускается: http://localhost:3000
echo Чтобы дать доступ друзьям, запустите tunnel.bat
echo Закрыть сервер: Ctrl+C
echo.
node server.js
pause
