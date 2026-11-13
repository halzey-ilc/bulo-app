#!/usr/bin/env node
/**
 * Симулятор HTTP-сервиса 1С «Ярос Групп» (yarosDataGate) — чтобы проверить обмен без настоящей 1С.
 * Ведёт себя по документу «API 1С для B2B-заказов»: Basic-авторизация, каталог, цены, заказы «Доставка».
 *
 *   node scripts/yaros-simulator.mjs                 — сервер на http://localhost:4100/hs/yarosDataGate
 *   node scripts/yaros-simulator.mjs --port=4100 --fail-orders   — 1С отвечает ошибкой на заказы
 *
 * В apps/api/.env:
 *   ONEC_URL=http://localhost:4100/hs/yarosDataGate
 *   ONEC_LOGIN=bulo  ONEC_PASSWORD=bulo  ONEC_INFOSYSTEM=BULO
 *
 * Что пришло — видно в логе и на GET /debug/orders (без авторизации).
 */
import { createServer } from 'node:http';

const arg = (name, def) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? def;
const PORT = Number(arg('port', process.env.YAROS_PORT ?? 4100));
const LOGIN = arg('login', 'bulo');
const PASSWORD = arg('password', 'bulo');
const INFOSYSTEM = arg('infosystem', 'BULO');
const FAIL_ORDERS = process.argv.includes('--fail-orders');
const PREFIX = '/hs/yarosDataGate';

// «Справочники 1С»: группы и товары с GUID, цены по типам
const guid = (n) => `8f3c2a10-5b7e-11ef-a1b2-${String(n).padStart(12, '0')}`;
const CATEGORIES = [
  { ID: guid(1), PARENT_ID: '', TITLE: 'Выпечка', SORT_PRIORITY: 1, ACTIVITY: true, TITLE_EN: '', TITLE_KG: '' },
  { ID: guid(2), PARENT_ID: guid(1), TITLE: 'Синнабоны', SORT_PRIORITY: 10, ACTIVITY: true, TITLE_EN: '', TITLE_KG: '' },
  { ID: guid(3), PARENT_ID: guid(1), TITLE: 'Круассаны', SORT_PRIORITY: 20, ACTIVITY: true, TITLE_EN: '', TITLE_KG: '' },
];
const good = (n, cat, title, wholesale, retail, extra = {}) => ({
  ID: guid(100 + n),
  CATEGORY_ID: cat.ID,
  CATEGORY_NAME: cat.TITLE,
  TITLE: title,
  DESCRIPTION: '',
  MEASURE: 'шт',
  PRICE: String(wholesale),
  PRICES: [
    { TYPE: 'Розничная', PRICE: String(retail) },
    { TYPE: 'Оптовая', PRICE: String(wholesale) },
  ],
  IMAGE_URL: '',
  IMAGES: [],
  WEIGHT: '0.150',
  GRAMMAGE: '0.150',
  ACTIVITY: true,
  SORT_PRIORITY: n,
  ARTICLE: '',
  BARCODES: [],
  IS_WEIGHTED_PRODUCT: false,
  QUANTITY: '0',
  DISCOUNTED_PRICE: 0,
  DISCOUNT_AMOUNT: 0,
  DISCOUNT_PERCENT: 0,
  ...extra,
});
const GOODS = [
  good(1, CATEGORIES[1], 'Синнабон классический', 120, 150),
  good(2, CATEGORIES[1], 'Синнабон шоколадный', 135, 170),
  good(3, CATEGORIES[1], 'Синнабон с фисташкой', 150, 190, { GRAMMAGE: '0.170' }),
  good(4, CATEGORIES[2], 'Круассан классический', 90, 120, { GRAMMAGE: '0.080' }),
  good(5, CATEGORIES[2], 'Круассан миндальный', 110, 140, { ACTIVITY: false }),
];
// для проверки постраничной загрузки: ещё 150 технических товаров
for (let i = 0; i < 150; i++) GOODS.push(good(200 + i, CATEGORIES[2], `Тестовый товар ${i + 1}`, 50 + i, 70 + i));
GOODS.sort((a, b) => a.ID.localeCompare(b.ID));

/** Документы «Доставка» по id из приложения */
const ORDERS = new Map();
const CONTRACTORS = new Map(); // телефон → контрагент
const STATUSES = ['created', 'accepted', 'processing', 'sent', 'completed', 'rejected', 'modified'];
const PAY = ['cash', 'visa', 'elcart', 'elsom', 'o_money'];

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body === undefined ? '' : JSON.stringify(body));
};
const fail = (res, status, message) => send(res, status, { status: 'error', message });

function authorized(req) {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  return Buffer.from(h.slice(6), 'base64').toString() === `${LOGIN}:${PASSWORD}`;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return null;
  return JSON.parse(raw);
}

/** Проверка заказа так, как это делает 1С: обязательные поля и форматы. */
function validate(o, { create }) {
  if (!o || typeof o !== 'object') return 'Заказ не объект';
  if (!o.id) return 'Не передан id';
  if (o.type !== 'delivery') return `type должен быть "delivery", пришло ${JSON.stringify(o.type)}`;
  if (o.infosystem !== INFOSYSTEM) return `Неизвестная информационная система ${JSON.stringify(o.infosystem)}`;
  if (!STATUSES.includes(o.status)) return `Неизвестный статус ${JSON.stringify(o.status)}`;
  if (o.date !== undefined && (!Number.isInteger(o.date) || o.date > 4e9)) return 'date — Unix time в секундах';
  if (o.pickup_time !== undefined && (!Number.isInteger(o.pickup_time) || o.pickup_time > 4e9)) return 'pickup_time — Unix time в секундах';
  if (o.pay_method !== undefined && !PAY.includes(o.pay_method)) return `Неизвестный pay_method ${o.pay_method}`;
  if (o.delivery_type !== undefined && !['delivery', 'pickup', 'courier'].includes(o.delivery_type)) return 'Неверный delivery_type';
  if (o.payment_status !== undefined && !['pending', 'paid', 'reject', 'failure', 'expired'].includes(o.payment_status)) return 'Неверный payment_status';
  if (create || o.items !== undefined) {
    if (!Array.isArray(o.items) || !o.items.length) return 'Не переданы строки items';
    for (const i of o.items) {
      if (!GOODS.some((g) => g.ID === i.product_id)) return `Товар ${i.product_id} не найден`;
      if (!Number.isInteger(i.quantity) || i.quantity <= 0) return `quantity должно быть целым > 0 (${i.quantity})`;
      if (i.price === undefined && i.amount === undefined) return 'Нужно price или amount';
    }
  }
  if (create && !o.user?.phone) return 'Не передан телефон клиента';
  return null;
}

function applyStatus(doc, status) {
  const before = doc.status;
  doc.status = status;
  doc.history.push({ at: new Date().toISOString(), status });
  if (status === 'completed' && before !== 'completed') {
    doc.sales += 1;
    log(`   ↳ 1С: создан чек продажи по ${doc.id} (всего чеков: ${doc.sales})`);
  }
  if (status === 'rejected' && before === 'completed') log(`   ↳ 1С: чек по ${doc.id} отменён`);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/debug/orders') return send(res, 200, [...ORDERS.values()]);
  if (!url.pathname.startsWith(PREFIX)) return send(res, 404);
  const path = url.pathname.slice(PREFIX.length) || '/';
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="1C"' });
    return res.end();
  }
  const q = url.searchParams;

  if (req.method === 'GET' && path === '/check') return send(res, 200);

  if (path === '/categories') {
    if (req.method === 'GET') {
      const id = q.get('catID');
      return send(res, 200, { status: 'success', categories: id ? CATEGORIES.filter((c) => c.ID === id) : CATEGORIES });
    }
    if (req.method === 'POST') {
      const ids = new Set(((await readJson(req))?.categories ?? []).map((c) => c.catID));
      return send(res, 200, { status: 'success', categories: CATEGORIES.filter((c) => ids.has(c.ID)) });
    }
  }

  if (path === '/goods') {
    if (req.method === 'GET') {
      const id = q.get('prodID');
      const amount = q.get('amount') ? Number(q.get('amount')) : null;
      let list = GOODS;
      if (id && amount) {
        list = GOODS.filter((g) => g.ID > id).slice(0, amount); // следующая страница после ID
      } else if (id) {
        const sub = new Set([id, ...CATEGORIES.filter((c) => c.PARENT_ID === id).map((c) => c.ID)]);
        list = GOODS.filter((g) => g.ID === id || sub.has(g.CATEGORY_ID));
      } else if (amount) {
        list = GOODS.slice(0, amount);
      }
      return send(res, 200, { status: 'success', goods: list });
    }
    if (req.method === 'POST') {
      const ids = new Set(((await readJson(req))?.goods ?? []).map((g) => g.prodID));
      return send(res, 200, { status: 'success', goods: GOODS.filter((g) => ids.has(g.ID)) });
    }
  }

  if (req.method === 'GET' && path === '/goodsId') return send(res, 200, { status: 'success', goods: GOODS.map((g) => ({ ID: g.ID })) });

  if (req.method === 'GET' && path === '/contractors') {
    return send(res, 200, { status: 'success', contractors: [...CONTRACTORS.values()].map((c) => ({ ID: c.ID, TITLE: c.TITLE })) });
  }

  if (path === '/orders') {
    if (req.method === 'GET') {
      const doc = ORDERS.get(q.get('orderID'));
      return send(res, 200, { status: 'success', orders: doc ? [doc.view()] : [] });
    }
    let body;
    try {
      body = await readJson(req);
    } catch {
      return fail(res, 400, 'Неверный JSON');
    }
    if (!Array.isArray(body?.orders)) return fail(res, 400, 'Не передан массив orders');
    const results = [];
    for (const o of body.orders) {
      const create = req.method === 'POST';
      const err = validate(o, { create });
      if (err || FAIL_ORDERS) {
        log(`✗ ${req.method} ${o?.id}: ${err ?? 'симуляция ошибки'}`);
        return send(res, 500, { id: o?.id, status: 'error', message: err ?? 'Ошибка при проведении документа (симуляция)' });
      }
      if (create) {
        if (ORDERS.has(o.id)) {
          log(`= POST ${o.id}: уже есть`);
          results.push({ id: o.id, status: 'exist', message: `Заказ "${o.id}" уже существует` });
          continue;
        }
        const name = o.user.nameOrg || o.user.name;
        const c = CONTRACTORS.get(o.user.phone) ?? { ID: guid(9000 + CONTRACTORS.size), TITLE: name };
        c.TITLE = name;
        CONTRACTORS.set(o.user.phone, c);
        const sum = o.items.reduce((s, i) => s + (i.amount ?? i.quantity * i.price), 0);
        const doc = {
          ...o,
          status: o.status,
          history: [{ at: new Date().toISOString(), status: o.status }],
          sales: 0,
          contractor: c.TITLE,
          total: o.total ?? sum + (o.delivery_fee ?? 0),
          view() {
            const { history, sales, view, contractor, ...rest } = this;
            return { ...rest, user: { name: contractor, phone: this.user.phone } };
          },
        };
        if (Math.abs(sum + (o.delivery_fee ?? 0) - doc.total) > 0.01) log(`   ⚠ сумма строк ${sum} ≠ total ${doc.total}`);
        ORDERS.set(o.id, doc);
        if (o.status === 'completed') doc.sales = 1;
        log(`+ POST ${o.id}: «Доставка» ${o.status}, ${c.TITLE}, ${o.items.length} стр., ${doc.total} сом, ${o.pay_method ?? 'cash'}`);
        results.push({ id: o.id, status: 'created', message: `Заказ "${o.id}" успешно создан!` });
      } else {
        const doc = ORDERS.get(o.id);
        if (!doc) {
          log(`? PATCH ${o.id}: нет такого заказа`);
          results.push({ id: o.id, status: 'absent', message: `Заказ "${o.id}" не найден` });
          continue;
        }
        if (o.date === undefined) log(`   ⚠ PATCH ${o.id} без date — 1С поставит текущую дату`);
        if (o.pay_method === undefined) log(`   ⚠ PATCH ${o.id} без pay_method — оплата станет наличной`);
        doc.date = o.date ?? Math.floor(Date.now() / 1000);
        doc.pay_method = o.pay_method ?? 'cash';
        for (const k of ['address', 'comment', 'total', 'payment_status', 'items']) if (o[k] !== undefined) doc[k] = o[k];
        log(`~ PATCH ${o.id}: ${doc.status} → ${o.status}${o.payment_status ? `, оплата ${o.payment_status}` : ''}`);
        applyStatus(doc, o.status);
        results.push({ id: o.id, status: 'updated', message: `Заказ "${o.id}" изменён` });
      }
    }
    return send(res, 200, { status: 'complete', message: 'Операция завершена', orders: results });
  }

  return fail(res, 400, `Метод ${req.method} ${path} не поддерживается`);
}

createServer((req, res) =>
  handle(req, res).catch((e) => {
    log('Ошибка симулятора:', e);
    fail(res, 500, e.message);
  }),
).listen(PORT, () => {
  log(`Симулятор 1С yarosDataGate: http://localhost:${PORT}${PREFIX}  (логин ${LOGIN}, пароль ${PASSWORD}, infosystem ${INFOSYSTEM})`);
  log(`Товаров: ${GOODS.length}, групп: ${CATEGORIES.length}. Заказы: GET http://localhost:${PORT}/debug/orders`);
});
