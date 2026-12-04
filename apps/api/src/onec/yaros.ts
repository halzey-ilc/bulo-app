/**
 * Протокол HTTP-сервиса 1С «Ярос Групп» — yarosDataGate (см. docs/1c-exchange.md).
 * Здесь только чистые функции: собрать тело заказа, сопоставить статусы и способы оплаты, разобрать ответ.
 * Сеть и база — в onec-push.service.ts.
 */

/** Статусы документа «Доставка» в 1С, которые передаёт BULO. */
export type YarosStatus = 'created' | 'accepted' | 'processing' | 'sent' | 'completed' | 'rejected' | 'modified';
export type YarosPayMethod = 'cash' | 'visa' | 'elcart' | 'elsom' | 'o_money';
export type YarosPaymentStatus = 'pending' | 'paid' | 'reject' | 'failure' | 'expired';

const PAY_METHODS: readonly string[] = ['cash', 'visa', 'elcart', 'elsom', 'o_money'];

export interface YarosOptions {
  /** Код приложения, который Ярос регистрирует в 1С (ONEC_INFOSYSTEM) */
  infosystem: string;
  /** Префикс номера заказа в 1С: BULO-123 */
  orderPrefix: string;
  /** Чем считать в 1С оплату по QR и на расчётный счёт */
  payQr: YarosPayMethod;
  payBank: YarosPayMethod;
}

export function yarosOptionsFromEnv(env: Record<string, string | undefined> = process.env): YarosOptions {
  const pay = (v: string | undefined, fallback: YarosPayMethod): YarosPayMethod =>
    v && PAY_METHODS.includes(v.trim()) ? (v.trim() as YarosPayMethod) : fallback;
  return {
    infosystem: (env.ONEC_INFOSYSTEM ?? '').trim(),
    orderPrefix: env.ONEC_ORDER_PREFIX ?? 'BULO-',
    // ELQR — национальный QR-стандарт «Элкарт»
    payQr: pay(env.ONEC_PAY_QR, 'elcart'),
    payBank: pay(env.ONEC_PAY_BANK, 'visa'),
  };
}

/** Всё о заказе, что нужно 1С. Собирается из базы перед отправкой. */
export interface YarosOrderSource {
  number: number;
  channel: 'PARTNER' | 'CAFE';
  createdAt: Date;
  /** Дата доставки 'YYYY-MM-DD' (партнёр) */
  deliveryDate: string;
  /** Время самовывоза (бронь кофейни) */
  pickupAt: Date | null;
  deliveryAddress: string;
  comment: string | null;
  paymentMethod: string | null;
  paidAt: Date | null;
  total: number;
  /** Платная доставка партнёру (входит в total) */
  deliveryFee?: number;
  buyer: { name: string; nameOrg: string; phone: string | null; address: string };
  items: { productOneCId: string | null; name: string; qty: number; price: number; freeQty: number }[];
}

export interface YarosOrderItem {
  product_id: string;
  quantity: number;
  price: number;
  amount: number;
}

export interface YarosOrderBody {
  id: string;
  type: 'delivery';
  infosystem: string;
  status: YarosStatus;
  date: number;
  pay_method: YarosPayMethod;
  payment_status: YarosPaymentStatus;
  pickup_time?: number;
  delivery_type?: 'delivery' | 'pickup' | 'courier';
  delivery_fee?: number;
  address?: string;
  comment?: string;
  total?: number;
  user?: { name: string; nameOrg: string; phone: string; address: string };
  items?: YarosOrderItem[];
}

export const toUnix = (d: Date) => Math.floor(d.getTime() / 1000);

/** Полночь даты 'YYYY-MM-DD' по Бишкеку (GMT+6) в Unix-секундах. */
export function bishkekDateToUnix(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 1000) - 6 * 3600;
}

export function yarosOrderId(number: number, opts: Pick<YarosOptions, 'orderPrefix'>) {
  return `${opts.orderPrefix}${number}`;
}

export function yarosPayMethod(method: string | null, opts: Pick<YarosOptions, 'payQr' | 'payBank'>): YarosPayMethod {
  if (method === 'QR' || method === 'PARTIAL') return opts.payQr;
  if (method === 'BANK') return opts.payBank;
  return 'cash';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Строки для 1С. Подарок по акции — отдельной строкой с нулевой ценой: 1С берёт цены как есть,
 * поэтому сумма строк сходится с total заказа.
 */
export function yarosItems(items: YarosOrderSource['items']): YarosOrderItem[] {
  const missing = items.filter((i) => !i.productOneCId).map((i) => `«${i.name}»`);
  if (missing.length) throw new Error(`Нет кода 1С у товаров: ${missing.join(', ')}. Синхронизируйте каталог с 1С`);
  const out: YarosOrderItem[] = [];
  for (const i of items) {
    const free = Math.min(Math.max(i.freeQty, 0), i.qty);
    const paid = round2(i.qty - free);
    if (paid > 0) out.push({ product_id: i.productOneCId!, quantity: paid, price: i.price, amount: round2(paid * i.price) });
    if (free > 0) out.push({ product_id: i.productOneCId!, quantity: free, price: 0, amount: 0 });
  }
  return out;
}

/** Полное тело заказа — для создания (POST /orders). */
export function yarosOrderBody(o: YarosOrderSource, status: YarosStatus, opts: YarosOptions): YarosOrderBody {
  const cafe = o.channel === 'CAFE';
  if (!o.buyer.phone) throw new Error('У покупателя нет телефона — 1С не сможет найти контрагента');
  return {
    ...yarosStatusBody(o, status, opts),
    pickup_time: cafe && o.pickupAt ? toUnix(o.pickupAt) : bishkekDateToUnix(o.deliveryDate),
    delivery_type: cafe ? 'pickup' : 'delivery',
    // доставка: 250 сом до 3000 сом за товары, иначе 0. Без явного 0 1С подставит сумму доставки из своих настроек
    delivery_fee: round2(o.deliveryFee ?? 0),
    address: o.deliveryAddress,
    comment: o.comment ?? '',
    total: round2(o.total),
    user: {
      name: o.buyer.name,
      nameOrg: o.buyer.nameOrg,
      phone: o.buyer.phone,
      address: o.buyer.address,
    },
    items: yarosItems(o.items),
  };
}

/**
 * Тело для смены статуса (PATCH /orders). date и pay_method передаём всегда:
 * без них 1С перезапишет дату на текущую, а оплату на наличные.
 */
export function yarosStatusBody(o: YarosOrderSource, status: YarosStatus, opts: YarosOptions): YarosOrderBody {
  if (!opts.infosystem) throw new Error('Не задан код приложения в 1С (ONEC_INFOSYSTEM) — его выдаёт Ярос');
  return {
    id: yarosOrderId(o.number, opts),
    type: 'delivery',
    infosystem: opts.infosystem,
    status,
    date: toUnix(o.createdAt),
    pay_method: yarosPayMethod(o.paymentMethod, opts),
    payment_status: o.paidAt ? 'paid' : 'pending',
  };
}

/** Результат по одному заказу из ответа 1С. */
export interface YarosOrderResult {
  ok: boolean;
  /** created | exist | updated | absent | error */
  status: string;
  message: string;
}

/**
 * Разбор ответа на POST/PATCH /orders.
 * Успех: { status: "complete", orders: [{ id, status, message }] }.
 * Ошибка: { id, status: "error", message } или { status: "error", message } с HTTP 400/500.
 */
export function parseYarosOrderResponse(httpStatus: number, body: unknown, orderId: string): YarosOrderResult {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const msg = (v: unknown) => (typeof v === 'string' ? v : '');
  const orders = Array.isArray(b.orders) ? (b.orders as Record<string, unknown>[]) : [];
  const mine = orders.find((x) => x && x.id === orderId) ?? (orders.length === 1 ? orders[0] : undefined);
  if (mine && typeof mine.status === 'string') {
    const s = mine.status;
    return { ok: ['created', 'exist', 'updated'].includes(s), status: s, message: msg(mine.message) };
  }
  if (b.status === 'error' || httpStatus >= 400) {
    return { ok: false, status: 'error', message: msg(b.message) || `1С ответила ${httpStatus}` };
  }
  return { ok: false, status: 'error', message: `Непонятный ответ 1С (HTTP ${httpStatus})` };
}

// ---------- каталог ----------

export interface YarosCategory {
  ID: string;
  PARENT_ID?: string;
  TITLE: string;
  SORT_PRIORITY?: number;
  ACTIVITY?: boolean;
}

export interface YarosGood {
  ID: string;
  CATEGORY_ID?: string;
  CATEGORY_NAME?: string;
  TITLE: string;
  DESCRIPTION?: string;
  MEASURE?: string;
  PRICE?: string | number;
  PRICES?: { TYPE: string; PRICE: string | number }[];
  IMAGE_URL?: string;
  WEIGHT?: string;
  GRAMMAGE?: string;
  ACTIVITY?: boolean;
  SORT_PRIORITY?: number;
}

/** Цена из 1С: строка с точкой → число. Пусто, ноль или мусор → null. */
export function parseYarosPrice(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.').replace(/\s/g, ''));
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}

/** Вес «0.150» (кг) → «150 г»; «1.200» → «1.2 кг». */
export function yarosWeight(v: string | undefined): string | undefined {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1 ? `${Math.round(n * 1000)} г` : `${round2(n)} кг`;
}
