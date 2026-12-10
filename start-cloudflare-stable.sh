#!/usr/bin/env bash
# Linux/macOS twin of start-cloudflare-stable.bat: stable URL on your own domain (needs .env, see README section 3.4).
cd "$(dirname "$0")" || exit 1                      # = cd /d "%~dp0"
npm start -- --tunnel cloudflare-named
read -n 1 -s -r -p "Press any key to continue . . . "; echo   # = pause
