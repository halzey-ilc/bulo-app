#!/usr/bin/env node
/**
 * Живая проверка обмена с 1С: настоящий API BULO + симулятор yarosDataGate (scripts/yaros-simulator.mjs).
 * Запускается из scripts/e2e-1c.sh — он поднимает отдельную базу, симулятор и API.
 *
 * Сценарий: каталог из 1С → заказ партнёра → подтверждение → «Доставка» в 1С (accepted)
 * → сводная накладная (processing) → готов → курьер забрал (completed, продажа) ;
 * второй заказ: подтверждён и отменён (rejected).
 */
const API = process.env.BULO_API ?? 'http://localhost:4001/api';
const SIM = process.env.YAROS_SIM ?? 'http://localhost:4100';
const ADMIN = process.env.ADMIN_PASSWORD;
let failed = 0;

const ok = (cond, text, extra = '') => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${text}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failed++;
};

async function call(method, path, { token, body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(data?.message ?? data)}`);
  return data;
}
const login = async (l, p = 'bulo2026') => (await call('POST', '/auth/login', { body: { login: l, password: p } })).token;
const simOrder = async (n) => (await (await fetch(`${SIM}/debug/orders`)).json()).find((o) => o.id === `BULO-${n}`);
const trail = (o) => (o ? o.history.map((h) => h.status).join(' → ') : 'нет в 1С');

async function main() {
  const admin = await login('admin', ADMIN);
  const partner = await login('partner');
  const workshop = await login('workshop');
  const courier = await login('courier');

  console.log('\n1. Связь и каталог из 1С');
  const s1 = await call('POST', '/admin/onec/sync', { token: admin });
  ok(s1.check?.ok, 'проверка связи', s1.check?.message);
  ok(typeof s1.catalog === 'object' && s1.catalog?.goods === 155, 'все товары постранично', `${s1.catalog?.goods ?? s1.catalog}`);
  console.log('  каталог из 1С:', JSON.stringify(s1.catalog).slice(0, 400));
  const products = await call('GET', '/catalog/products', { token: partner });
  const p = products.find((x) => x.name === 'Синнабон с фисташкой');
  if (!p) {
    const adm = await call('GET', '/admin/catalog/products', { token: admin }).catch((e) => e.message);
    const twin = Array.isArray(adm) ? adm.find((x) => x.name === 'Синнабон с фисташкой') : null;
    console.log('  партнёр видит товаров:', products.length, '| у админа этот товар:', twin ? JSON.stringify({ visible: twin.visible, category: twin.category?.name, catVisible: twin.category?.visible, prices: twin.prices }) : 'нет', Array.isArray(adm) ? '' : adm);
  }
  ok(p && p.price > 0, 'товар из 1С виден партнёру с ценой', p ? `${p.price} сом` : 'не найден');
  ok(!products.some((x) => x.name === 'Круассан миндальный'), 'выключенный в 1С товар скрыт');
  if (!p) throw new Error('Нет товара из 1С — дальше проверять нечего');

  console.log('\n2. Заказ партнёра → подтверждение → «Доставка» в 1С');
  const rules = await call('GET', '/orders/rules', { token: partner });
  const mult = Number(p.multiplicity) || 1;
  const qty = Math.max(mult, Math.ceil((rules.minOrderSum || 0) / p.price / mult) * mult);
  // цех вносит выпуск: ровно на два заказа — третий партнёр уже не успеет
  await call('PUT', '/production/output', { token: workshop, body: { date: rules.earliestDeliveryDate, productId: p.id, qty: qty * 2 } });
  if (rules.late) console.log('  (сейчас после отсечки — заказы ждут менеджера, проверка резерва пропущена)');
  const order = await call('POST', '/orders', {
    token: partner,
    body: { deliveryDate: rules.earliestDeliveryDate, items: [{ productId: p.id, qty }], comment: 'Проверка обмена с 1С', paymentMethod: 'BANK' },
  });
  console.log(`  заказ №${order.number}: ${p.name} × ${qty} = ${order.total} сом`);
  await call('POST', '/admin/onec/sync', { token: admin });
  ok(!(await simOrder(order.number)), 'до подтверждения в 1С ничего нет');
  await call('POST', `/orders/${order.id}/confirm`, { token: admin, body: { paymentMethod: 'BANK' } });
  await call('POST', '/admin/onec/sync', { token: admin });
  let d = await simOrder(order.number);
  ok(d?.status === 'accepted', 'создана «Доставка» со статусом accepted', trail(d));
  ok(d?.pay_method === 'visa' && d?.payment_status === 'paid', 'оплата переводом, оплачено', `${d?.pay_method}/${d?.payment_status}`);
  ok(d?.user?.phone?.startsWith('+996'), 'телефон контрагента в формате +996', d?.user?.phone);
  ok(Number(d?.total) === Number(order.total), 'сумма совпадает', `${d?.total}`);

  console.log('\n3. Цех → курьер');
  await call('POST', '/production/sheets', { token: workshop, body: { date: rules.earliestDeliveryDate } });
  await call('POST', '/admin/onec/sync', { token: admin });
  d = await simOrder(order.number);
  ok(d?.status === 'processing', 'сводная накладная → processing', trail(d));
  await call('POST', `/orders/${order.id}/status`, { token: admin, body: { status: 'READY' } });
  await call('POST', `/orders/${order.id}/status`, { token: courier, body: { status: 'SHIPPED' } });
  await call('POST', '/admin/onec/sync', { token: admin });
  d = await simOrder(order.number);
  ok(d?.status === 'completed' && d?.sales === 1, 'передан курьеру → completed, один чек продажи', `${trail(d)}; чеков ${d?.sales}`);

  console.log('\n4. Отмена подтверждённого заказа');
  const o2 = await call('POST', '/orders', {
    token: partner,
    body: { deliveryDate: rules.earliestDeliveryDate, items: [{ productId: p.id, qty }], paymentMethod: 'CASH' },
  });
  await call('POST', `/orders/${o2.id}/confirm`, { token: admin, body: { paymentMethod: 'CASH' } });
  await call('POST', '/admin/onec/sync', { token: admin });
  d = await simOrder(o2.number);
  ok(d?.status === 'accepted' && d?.pay_method === 'cash' && d?.payment_status === 'pending', 'наличные при доставке: accepted, cash, pending', trail(d));
  await call('POST', `/orders/${o2.id}/status`, { token: admin, body: { status: 'CANCELLED', comment: 'Проверка отмены' } });
  await call('POST', '/admin/onec/sync', { token: admin });
  d = await simOrder(o2.number);
  ok(d?.status === 'rejected', 'отмена → rejected', trail(d));

  if (!rules.late) {
    console.log('\n4б. Кто успел — тот забрал');
    // первый заказ уже отгружен, второй отменён (резерв вернулся): свободно qty, берём всё
    const o3 = await call('POST', '/orders', { token: partner, body: { deliveryDate: rules.earliestDeliveryDate, items: [{ productId: p.id, qty }], paymentMethod: 'BANK' } });
    ok(!!o3.reservedAt, 'заказ до отсечки сразу резервирует товар');
    let blocked = false;
    try {
      // не меньше минимальной суммы и не тот же состав (иначе сработает защита от двойного нажатия) — отказать должен остаток
      await call('POST', '/orders', { token: partner, body: { deliveryDate: rules.earliestDeliveryDate, items: [{ productId: p.id, qty: qty + mult }], comment: 'опоздал' } });
    } catch (e) {
      blocked = /Не хватает|закончился/.test(e.message);
      if (!blocked) console.log('  ответ сервера:', e.message);
    }
    ok(blocked, 'опоздавший не может заказать сверх выпуска');
    const cat = await call('GET', `/catalog/products?date=${rules.earliestDeliveryDate}`, { token: partner });
    ok(cat.find((x) => x.id === p.id)?.stock === 0, 'в каталоге сразу «нет в наличии»');
  }

  console.log('\n5. Очередь');
  const errors = await call('GET', '/admin/onec/documents?status=ERROR', { token: admin });
  ok(errors.length === 0, 'ошибок обмена нет', errors.map((e) => e.lastError).join('; '));
  const st = await call('GET', '/admin/onec/status', { token: admin });
  ok(st.pushConfigured && st.infosystemConfigured, 'статус: обмен включён', `передано ${st.sent}, ждут ${st.pending}`);

  console.log(failed ? `\nПРОВАЛЕНО проверок: ${failed}` : '\nВСЁ ОК: обмен с 1С работает');
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error('\nОШИБКА:', e.message);
  process.exitCode = 1;
});
