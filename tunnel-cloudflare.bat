@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "CF=%~dp0cloudflared.exe"
if not exist "%CF%" (
  where cloudflared >nul 2>nul
  if errorlevel 1 (
    echo Cloudflared не найден.
    echo Поставьте его командой: winget install --id Cloudflare.cloudflared
    pause
    exit /b 1
  )
  set "CF=cloudflared"
)

echo Открываю туннель Cloudflare к http://localhost:3000
echo Если в логе будет "Register tunnel error" — провайдер блокирует
echo Cloudflare Tunnel. Тогда используйте tunnel.bat (localtunnel).
echo.
"%CF%" tunnel --url http://localhost:3000 --no-autoupdate
pause
