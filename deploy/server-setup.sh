#!/usr/bin/env bash
# Первичная настройка чистого сервера Ubuntu 22.04/24.04 (Oracle Cloud или любой VPS). Запускается от sudo.
#   sudo DUCKDNS_DOMAIN=bulo-kg DUCKDNS_TOKEN=... bash server-setup.sh
# Ставит Docker, открывает порты 80/443, добавляет swap (на малых VPS), обновление адреса DuckDNS каждые 5 минут.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Запустите через sudo"; exit 1; }
USER_NAME=${SUDO_USER:-root}

echo "== Docker"
if ! command -v docker >/dev/null; then
  apt-get update -q
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io docker-compose-v2 curl
fi
systemctl enable --now docker
[ "$USER_NAME" != root ] && usermod -aG docker "$USER_NAME" || true

echo "== Порты 80 и 443"
# образы Oracle Cloud закрывают всё, кроме 22, правилами iptables — открываем веб-порты
if iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  for p in 80 443; do
    iptables -C INPUT -p tcp --dport $p -m state --state NEW -j ACCEPT 2>/dev/null \
      || iptables -I INPUT 5 -p tcp --dport $p -m state --state NEW -j ACCEPT
  done
  command -v netfilter-persistent >/dev/null && netfilter-persistent save || true
fi
command -v ufw >/dev/null && ufw status | grep -q active && { ufw allow 80/tcp; ufw allow 443/tcp; } || true

echo "== Swap"
if [ "$(swapon --show | wc -l)" = 0 ] && [ "$(free -m | awk '/Mem:/{print $2}')" -lt 4000 ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if [ -n "${DUCKDNS_DOMAIN:-}" ] && [ -n "${DUCKDNS_TOKEN:-}" ]; then
  echo "== DuckDNS: ${DUCKDNS_DOMAIN}.duckdns.org"
  install -m 600 /dev/null /etc/duckdns.env
  printf 'DOMAIN=%s\nTOKEN=%s\n' "$DUCKDNS_DOMAIN" "$DUCKDNS_TOKEN" > /etc/duckdns.env
  cat > /usr/local/bin/duckdns-update <<'SH'
#!/bin/sh
. /etc/duckdns.env
curl -fsS "https://www.duckdns.org/update?domains=$DOMAIN&token=$TOKEN&ip=" -o /var/log/duckdns.log
SH
  chmod 700 /usr/local/bin/duckdns-update
  echo '*/5 * * * * root /usr/local/bin/duckdns-update' > /etc/cron.d/duckdns
  /usr/local/bin/duckdns-update && echo "DuckDNS: $(cat /var/log/duckdns.log)"
fi
echo "ГОТОВО: сервер подготовлен"
