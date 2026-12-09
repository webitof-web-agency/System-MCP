@echo off
cd /d "%~dp0"
npm start -- --tunnel cloudflare-named
pause
