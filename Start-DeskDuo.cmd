@echo off
setlocal
cd /d "%~dp0gateway" || exit /b 1
if not exist dist-server\server\index.js (
  echo Build the gateway first with npm run build in the gateway directory.
  exit /b 1
)
set HOST=127.0.0.1
set PORT=4545
set LAN_HOST=tailscale
set LAN_PORT=4546
set DESKDUO_NO_UPSTREAM_UPDATES=1
node "%~dp0windows\protect-data-start.mjs"
if errorlevel 1 exit /b 1
npm.cmd start
