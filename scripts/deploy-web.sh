#!/bin/bash
# Собирает веб-версию приложения и заливает её на сервер: https://app.<DOMAIN>
#   bash scripts/deploy-web.sh [HOST] [DOMAIN] [USER]
set -e
HOST=${1:-92.5.89.69}
DOMAIN=${2:-92-5-89-69.sslip.io}
SSH_USER=${3:-ubuntu}
KEY=${SSH_KEY:-$HOME/.ssh/bulo-oracle}
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

bash "$ROOT/scripts/build-web.sh" "https://app.$DOMAIN/api"

DIST="$ROOT/apps/mobile/dist"
# Чтобы на iPhone «На экран Домой» открывалось как приложение (без панели Safari)
cp "$ROOT/apps/mobile/assets/icon.png" "$DIST/apple-touch-icon.png"
cat > "$DIST/manifest.json" <<'EOF'
{
  "name": "bulo.factory",
  "short_name": "BULO",
  "start_url": "/",
  "display": "standalone",
  "background_color": "#F9F5E6",
  "theme_color": "#E94F15",
  "icons": [{ "src": "/apple-touch-icon.png", "sizes": "1024x1024", "type": "image/png" }]
}
EOF
sed -i.bak 's|<html lang="en">|<html lang="ru">|' "$DIST/index.html"
sed -i.bak 's|</head>|<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="BULO"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/manifest.json"></head>|' "$DIST/index.html"
sed -i.bak 's|initial-scale=1, shrink-to-fit=no|initial-scale=1, maximum-scale=1, viewport-fit=cover|' "$DIST/index.html"
rm -f "$DIST/index.html.bak"  # sed -i.bak работает и на Linux, и на macOS

SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new"
$SSH "$SSH_USER@$HOST" 'mkdir -p ~/bulo-web'
rsync -az --delete -e "$SSH" "$DIST/" "$SSH_USER@$HOST:bulo-web/"
echo "WEB_DEPLOY_OK: https://app.$DOMAIN"
