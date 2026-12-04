#!/bin/bash
# Веб-версия приложения (то же приложение, что на телефоне) — для iPhone и тестов в браузере.
#   bash scripts/build-web.sh [API_URL]   → apps/mobile/dist
set -e
export PATH=$HOME/.local/node/bin:$PATH
API_URL=${1:-https://92-5-89-69.sslip.io/api}
cd "$(dirname "$0")/../apps/mobile"
rm -rf dist
EXPO_PUBLIC_API_URL="$API_URL" npx expo export -p web --output-dir dist
echo "WEB_BUILD_OK: $(du -sh dist | cut -f1), API=$API_URL"
