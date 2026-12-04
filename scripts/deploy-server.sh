#!/usr/bin/env bash
# Выкладка BULO на сервер с этого компьютера (WSL). Повторный запуск = обновление кода, данные на сервере не трогаются.
#   bash scripts/deploy-server.sh <ip-сервера> <домен> [пользователь ssh, по умолчанию ubuntu]
#   --copy-data   первый раз: перенести базу, фото товаров и ключ Firebase с этого компьютера на сервер
# Ключ SSH: ~/.ssh/bulo-oracle (его открытая часть добавлена на сервер при создании).
set -euo pipefail
HOST=${1:?ip сервера}; DOMAIN=${2:?домен, например bulo-kg.duckdns.org}; U=${3:-ubuntu}
COPY_DATA=false; [[ " $* " == *" --copy-data "* ]] && COPY_DATA=true
[[ "$U" == --* ]] && U=ubuntu
KEY=$HOME/.ssh/bulo-oracle
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new $U@$HOST"
APP=$HOME/bulo-app
R=/home/$U/bulo; [ "$U" = root ] && R=/root/bulo

echo "== 1. Код → $HOST:$R"
$SSH "mkdir -p $R/deploy/keys $R/deploy/data/uploads"
rsync -az --delete -e "ssh -i $KEY" \
  --exclude node_modules --exclude dist --exclude .next --exclude '*.tsbuildinfo' --exclude .git \
  --exclude apps/mobile --exclude apps/api/uploads --exclude '.env' \
  --exclude deploy/data --exclude deploy/keys --exclude deploy/.env --exclude deploy/api.env \
  "$APP/" "$U@$HOST:$R/"

echo "== 2. Настройки"
# deploy/.env: домен и пароль базы (пароль создаётся один раз на сервере и больше не меняется)
$SSH "cd $R/deploy && touch .env && chmod 600 .env && \
  (grep -q '^DB_PASSWORD=' .env || echo DB_PASSWORD=\$(openssl rand -hex 24) >> .env) && \
  sed -i '/^DOMAIN=/d' .env && echo DOMAIN=$DOMAIN >> .env"
# api.env: настройки API с этого компьютера, кроме адресов базы, сервера и путей к ключам (их задаёт docker-compose)
grep -vE '^(DATABASE_URL|PUBLIC_URL|PORT|FCM_SERVICE_ACCOUNT)=' "$APP/apps/api/.env" \
  | $SSH "umask 077 && cat > $R/deploy/api.env"

if $COPY_DATA; then
  echo "== 3. Ключ Firebase и фото товаров"
  [ -f "$HOME/bulo-keys/firebase-adminsdk.json" ] && \
    $SSH "umask 077 && cat > $R/deploy/keys/firebase-adminsdk.json" < "$HOME/bulo-keys/firebase-adminsdk.json"
  rsync -az -e "ssh -i $KEY" "$APP/apps/api/uploads/" "$U@$HOST:$R/deploy/data/uploads/"
fi

echo "== 4. Сборка и запуск (первый раз 5-15 минут)"
$SSH "cd $R/deploy && docker compose up -d --build db"
if $COPY_DATA; then
  echo "== 5. База данных"
  EMPTY=$($SSH "cd $R/deploy && until docker compose exec -T db pg_isready -U bulo -q; do sleep 2; done; \
    docker compose exec -T db psql -U bulo -d bulo -tAc \"select count(*) from information_schema.tables where table_schema='public'\"")
  if [ "$EMPTY" = 0 ]; then
    PGPASSWORD=bulo pg_dump -h 127.0.0.1 -U bulo -d bulo --no-owner --no-acl \
      | sed -E '/^\\(un)?restrict /d' \
      | $SSH "cd $R/deploy && docker compose exec -T db psql -q -U bulo -d bulo -v ON_ERROR_STOP=1" >/dev/null
    echo "База перенесена"
  else
    echo "На сервере база уже есть — не трогаю (перенос только в пустую базу)"
  fi
fi
$SSH "cd $R/deploy && docker compose up -d --build && docker image prune -f >/dev/null"

echo "== 6. Проверка https://$DOMAIN"
for i in $(seq 1 60); do
  curl -fsS "https://$DOMAIN/api/orders/rules" >/dev/null 2>&1 && { echo "РАБОТАЕТ: https://$DOMAIN (веб-панель), API https://$DOMAIN/api"; exit 0; }
  sleep 5
done
echo "Сайт пока не отвечает. Логи: ssh в сервер и 'cd ~/bulo/deploy && docker compose logs --tail 50'"
exit 1
