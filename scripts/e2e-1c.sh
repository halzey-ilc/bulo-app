#!/usr/bin/env bash
# Живая проверка обмена с 1С на отдельной базе bulo_e2e (рабочая база bulo не трогается).
# Из PowerShell:  wsl -- bash ~/bulo-app/scripts/e2e-1c.sh
set -euo pipefail
export PATH="$HOME/.local/node/bin:$PATH"
ROOT="$HOME/bulo-app"
cd "$ROOT/apps/api"
ADMIN_PASSWORD=$(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)
DB=postgresql://bulo:bulo@localhost:5432/bulo_e2e
LOGS=/tmp/bulo-e2e; mkdir -p "$LOGS"

echo "== Отдельная база bulo_e2e"
sudo -n service postgresql start >/dev/null 2>&1 || true
PGPASSWORD=bulo dropdb -h localhost -U bulo --if-exists bulo_e2e
PGPASSWORD=bulo createdb -h localhost -U bulo bulo_e2e
DATABASE_URL=$DB npx prisma migrate deploy >/dev/null
DATABASE_URL=$DB ADMIN_PASSWORD=$ADMIN_PASSWORD SEED_DEMO=true npx prisma db seed >/dev/null
DATABASE_URL=$DB npm run catalog:import --silent >/dev/null 2>&1 || echo "(каталог КП не загрузился)"

echo "== Сборка API"
npx nest build >/dev/null

echo "== Симулятор 1С и API на порту 4001"
node "$ROOT/scripts/yaros-simulator.mjs" > "$LOGS/yaros.log" 2>&1 &
SIM=$!
DATABASE_URL=$DB PORT=4001 ADMIN_PASSWORD=$ADMIN_PASSWORD \
  ONEC_URL=http://localhost:4100/hs/yarosDataGate ONEC_LOGIN=bulo ONEC_PASSWORD=bulo ONEC_INFOSYSTEM=BULO \
  node dist/main.js > "$LOGS/api.log" 2>&1 &
API=$!
trap 'kill $SIM $API 2>/dev/null || true' EXIT
for i in $(seq 1 60); do
  curl -sf http://localhost:4001/api/orders/rules >/dev/null 2>&1 && break
  sleep 1
done

BULO_API=http://localhost:4001/api ADMIN_PASSWORD=$ADMIN_PASSWORD node "$ROOT/scripts/e2e-1c.mjs" || {
  mkdir -p /mnt/c/Users/user/Desktop/BULO/e2e-logs && cp "$LOGS"/*.log /mnt/c/Users/user/Desktop/BULO/e2e-logs/ 2>/dev/null
  echo; echo "--- ошибки API:"; grep -iE "error|warn|1C" "$LOGS/api.log" | tail -15; exit 1;
}
echo; echo "--- что получила «1С»:"; grep -E 'POST|PATCH|чек' "$LOGS/yaros.log" || true
