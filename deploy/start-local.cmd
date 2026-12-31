@echo off
REM Local beta on Windows: double-click after logging in.
REM Opens two windows: backend (port 3001) and Caddy (port 8080).
REM Public access goes through the Cloudflare Tunnel Windows service (installed once, starts by itself).
REM Needs: frontend built (npm run build), backend\.env filled, caddy.exe in this folder.
start "AnimaVox backend" /d "%~dp0.." cmd /k npm run start -w backend
start "Caddy" /d "%~dp0" cmd /k caddy run --config Caddyfile.local --adapter caddyfile
