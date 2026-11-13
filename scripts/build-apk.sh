#!/usr/bin/env bash
# Сборка APK в облаке Expo (EAS) — без Android Studio на компьютере.
# Из PowerShell: wsl -- bash ~/bulo-app/scripts/build-apk.sh   (или build-apk.bat на рабочем столе)
set -e
export PATH="$HOME/.local/node/bin:$PATH"
cd "$HOME/bulo-app/apps/mobile"
EAS="npx -y eas-cli@latest"

if ! $EAS whoami >/dev/null 2>&1; then
  echo "Войдите в аккаунт Expo (если нет — зарегистрируйтесь бесплатно на https://expo.dev/signup):"
  $EAS login
fi
echo "Аккаунт Expo: $($EAS whoami)"

# привязать проект к аккаунту (один раз) и записать его ID в app.json
if ! grep -q '"projectId"' app.json; then
  $EAS init --force || true
  ID=$($EAS project:info 2>/dev/null | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)
  [ -n "$ID" ] || { echo "Не удалось получить ID проекта Expo"; exit 1; }
  node -e "const f='app.json',j=require('./'+f);j.expo.extra=j.expo.extra||{};j.expo.extra.eas={...(j.expo.extra.eas||{}),projectId:'$ID'};j.expo.owner=j.expo.owner||undefined;require('fs').writeFileSync(f,JSON.stringify(j,null,2)+'\n')"
  echo "Проект Expo: $ID"
fi

# ключ Firebase для push, если он есть рядом
if [ -f google-services.json ]; then
  $EAS env:create --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json \
    --environment preview --environment production --visibility secret --force --non-interactive >/dev/null 2>&1 || true
else
  echo "(google-services.json нет — сборка пройдёт, но push-уведомления работать не будут)"
fi

echo "Собираю APK в облаке Expo, это 10-20 минут. На вопрос про ключ подписи отвечайте Y."
$EAS build --platform android --profile preview
echo "Готово: ссылка на APK выше (Install / Download)."
