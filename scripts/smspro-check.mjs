// Проверка настроек SMSPRO из apps/api/.env: баланс, цена SMS и пробная отправка.
//   cd apps/api && npx nest build && node ../../scripts/smspro-check.mjs [телефон]          — пробная отправка без списания (<test>1</test>)
//   cd apps/api && npx nest build && node ../../scripts/smspro-check.mjs <телефон> --real   — настоящая SMS (спишется ≈ 2 сома)
// Код выхода: 0 — всё в порядке, 2 — имя отправителя ещё не согласовано, 1 — другая ошибка.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve(process.cwd(), 'package.json'));
require('dotenv').config();
const sp = require(resolve(process.cwd(), 'dist/auth/smspro.js'));

const phone = process.argv[2];
const real = process.argv.includes('--real');
const post = async (path, body) => {
  const o = sp.smsProOptionsFromEnv({ ...process.env, SMSPRO_TEST: real ? 'false' : 'true' });
  const res = await fetch(`${o.baseUrl}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    body: body(o),
    signal: AbortSignal.timeout(15_000),
  });
  return res.text();
};

try {
  const info = sp.parseSmsProInfo(await post('info', (o) => sp.smsProInfoBody(o)));
  if (!info.ok) {
    const why = { 2: 'неверный логин или пароль', 3: 'IP-адрес не разрешён в «Мой профиль → Параметры API»' }[info.status] ?? `код ${info.status}`;
    console.log(`SMSPRO: вход не удался — ${why}`);
    process.exit(1);
  }
  console.log(`SMSPRO: аккаунт ${info.active ? 'активен' : 'НЕ АКТИВЕН'}, баланс ${info.balance} сом, цена SMS ${info.smsPrice} сом`);
  if (!phone) process.exit(info.active ? 0 : 1);
  const to = sp.smsProPhone(phone);
  const r = sp.parseSmsProSend(
    await post('message', (o) => sp.smsProMessageBody(o, sp.smsProMessageId(), to, 'BULO: проверка SMS, код 0000')),
  );
  if (r.ok) console.log(real ? 'SMS отправлена — проверьте телефон' : 'Пробная отправка принята (без списания): логин, имя отправителя и номер в порядке');
  else console.log(`Отправка не прошла: ${r.error}`);
  process.exit(r.ok ? 0 : r.status === 5 ? 2 : 1);
} catch (e) {
  console.log('Ошибка:', e.message);
  process.exit(1);
}
