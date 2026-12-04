import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OneCDocument, OrderStatus } from '@prisma/client';
import { normalizePhone } from '../auth/phone';
import { fromDbDate } from '../common/dates';
import { PrismaService } from '../common/prisma.service';
import type { StockImportDto } from './onec.dto';
import { normName, OneCService } from './onec.service';
import {
  parseYarosOrderResponse,
  parseYarosPrice,
  yarosOptionsFromEnv,
  yarosOrderBody,
  yarosOrderId,
  YarosCategory,
  YarosGood,
  YarosOrderResult,
  YarosOrderSource,
  YarosStatus,
  yarosStatusBody,
  yarosWeight,
} from './yaros';

const MAX_ATTEMPTS = 10;
const PAGE = 100;

/** 1С недоступна (сеть, публикация, логин): очередь ждёт и попытки не тратит. */
class OneCUnreachable extends Error {}

/** Статус BULO → статус «Доставки» в 1С для создания заказа. «Выполнен» и «Отклонён» шлют только SALE и CANCEL. */
function createStatus(s: OrderStatus): YarosStatus {
  return s === 'IN_PRODUCTION' || s === 'READY' || s === 'SHIPPED' || s === 'DELIVERED' ? 'processing' : 'accepted';
}

/**
 * Обмен с 1С «Ярос Групп» через их HTTP-сервис yarosDataGate (docs/1c-exchange.md).
 * Включается, когда в .env заданы ONEC_URL, ONEC_LOGIN, ONEC_PASSWORD и ONEC_INFOSYSTEM.
 *
 * Заказ партнёра попадает в 1С документом «Доставка» в момент подтверждения (accepted),
 * сводная накладная цеха переводит его в «Готовится» (processing), передача курьеру — в «Выполнен»
 * (completed, 1С создаёт продажу), отмена — в «Отклонён» (rejected).
 * Каталог партнёров (группы, товары, оптовые цены) BULO забирает из 1С раз в 30 минут.
 * Без этих настроек работает режим «1С сама забирает /api/onec/outbox» и Excel.
 */
@Injectable()
export class OneCPushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('1C');
  private timers: NodeJS.Timeout[] = [];
  private busy = false;
  private catalogBusy = false;
  /** Последняя ошибка связи — чтобы не писать её в журнал каждые 15 секунд */
  private lastUnreachable: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly onec: OneCService,
  ) {}

  private get base() {
    return (process.env.ONEC_URL ?? '').trim().replace(/\/+$/, '');
  }

  private get opts() {
    return yarosOptionsFromEnv();
  }

  /** Брони кофейни в 1С не шлём, пока Ярос не подтвердит, что кассир не пробивает их второй раз. */
  private get sendCafe() {
    return process.env.ONEC_SEND_CAFE === 'true';
  }

  get configured() {
    return !!(this.base && process.env.ONEC_LOGIN);
  }

  onModuleInit() {
    if (!this.configured || process.env.NODE_ENV === 'test') return;
    if (!this.opts.infosystem) this.logger.warn('ONEC_INFOSYSTEM не задан — 1С не примет заказы. Код приложения выдаёт Ярос');
    this.logger.log(`Обмен с 1С включён: ${this.base}`);
    const every = (ms: number, fn: () => Promise<unknown>) =>
      this.timers.push(setInterval(() => void fn().catch((e) => this.logger.warn((e as Error).message)), ms));
    every(15_000, () => this.pushDocuments());
    every(30 * 60_000, () => this.syncCatalog());
    if (process.env.ONEC_STOCK_PATH) every(2 * 60_000, () => this.pullStock());
    setTimeout(() => void this.syncNow().catch((e) => this.logger.warn((e as Error).message)), 5_000);
  }

  onModuleDestroy() {
    this.timers.forEach(clearInterval);
  }

  // ---------- HTTP ----------

  private async call(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const auth = Buffer.from(`${process.env.ONEC_LOGIN}:${process.env.ONEC_PASSWORD ?? ''}`).toString('base64');
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code;
      throw new OneCUnreachable(`1С недоступна: ${cause ?? (e as Error).message}`);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new OneCUnreachable('1С не пускает: неверный логин или пароль (ONEC_LOGIN, ONEC_PASSWORD)');
    if (res.status === 404 && !text.trim().startsWith('{')) throw new OneCUnreachable(`Не найден адрес ${path} — проверьте ONEC_URL`);
    if (res.status >= 502 && res.status <= 504) throw new OneCUnreachable(`Публикация 1С не отвечает (HTTP ${res.status})`);
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  /** GET со списком из ответа { status: "success", <key>: [...] } */
  private async list<T>(path: string, key: string): Promise<T[]> {
    const r = await this.call('GET', path);
    const b = (r.body ?? {}) as Record<string, unknown>;
    if (r.status !== 200 || b.status !== 'success' || !Array.isArray(b[key])) {
      throw new Error(`1С: ${path} → HTTP ${r.status} ${typeof b.message === 'string' ? b.message : ''}`.trim());
    }
    return b[key] as T[];
  }

  private async noteReachable(e: unknown) {
    if (!(e instanceof OneCUnreachable)) {
      this.lastUnreachable = null;
      return;
    }
    if (this.lastUnreachable === e.message) return;
    this.lastUnreachable = e.message;
    this.logger.warn(e.message);
    await this.prisma.oneCSyncLog.create({ data: { direction: 'OUT', entity: 'connection', ok: false, count: 0, message: e.message } });
  }

  /** Проверка связи: GET /check → 200, если адрес, логин и пароль верные. */
  async check() {
    if (!this.configured) return { ok: false, message: 'Адрес и логин 1С не заданы (ONEC_URL, ONEC_LOGIN, ONEC_PASSWORD)' };
    try {
      const r = await this.call('GET', '/check');
      if (r.status !== 200) return { ok: false, message: `1С ответила ${r.status}` };
      if (!this.opts.infosystem) return { ok: false, message: 'Связь есть, но не задан код приложения ONEC_INFOSYSTEM — его выдаёт Ярос' };
      return { ok: true, message: 'Связь с 1С есть' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  // ---------- заказы ----------

  /** Заказ из базы в том виде, который нужен 1С. */
  private async source(orderId: string): Promise<{ src: YarosOrderSource; status: OrderStatus }> {
    const o = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        partner: true,
        branch: true,
        createdBy: { select: { name: true, phone: true } },
        items: { include: { product: { select: { oneCId: true } } } },
      },
    });
    const phone = o.partner?.phone ?? o.createdBy.phone;
    const src: YarosOrderSource = {
      number: o.number,
      channel: o.channel,
      createdAt: o.createdAt,
      deliveryDate: fromDbDate(o.deliveryDate),
      pickupAt: o.pickupAt,
      deliveryAddress: o.deliveryAddress,
      comment: o.comment,
      paymentMethod: o.paymentMethod,
      paidAt: o.paidAt,
      total: Number(o.total),
      deliveryFee: Number(o.deliveryFee),
      buyer: o.partner
        ? {
            // 1С ищет контрагента по телефону, наименование берёт из nameOrg — оба должны быть всегда одинаковыми
            name: o.partner.contactName,
            nameOrg: o.partner.name,
            phone: phone ? (normalizePhone(phone) ?? phone) : null,
            address: o.deliveryAddress,
          }
        : {
            name: o.createdBy.name,
            nameOrg: '',
            phone: phone ? (normalizePhone(phone) ?? phone) : null,
            address: o.branch?.address ?? o.deliveryAddress,
          },
      items: o.items.map((i) => ({
        productOneCId: i.product.oneCId,
        name: i.name,
        qty: Number(i.qty),
        price: Number(i.price),
        freeQty: i.freeQty,
      })),
    };
    return { src, status: o.status };
  }

  private async post(src: YarosOrderSource, status: YarosStatus): Promise<YarosOrderResult> {
    const body = yarosOrderBody(src, status, this.opts);
    const r = await this.call('POST', '/orders', { orders: [body] });
    return parseYarosOrderResponse(r.status, r.body, body.id);
  }

  private async patch(src: YarosOrderSource, status: YarosStatus): Promise<YarosOrderResult> {
    const body = yarosStatusBody(src, status, this.opts);
    const r = await this.call('PATCH', '/orders', { orders: [body] });
    return parseYarosOrderResponse(r.status, r.body, body.id);
  }

  /** Создать заказ в 1С. Повтор с тем же номером даёт exist — это тоже успех. */
  private async createOrder(orderId: string) {
    const { src, status } = await this.source(orderId);
    const r = await this.post(src, createStatus(status));
    if (!r.ok) throw new Error(r.message || `1С: ${r.status}`);
    return yarosOrderId(src.number, this.opts);
  }

  /** Сменить статус. Если заказа в 1С нет: для «Выполнен» создаём его сразу выполненным, отмену считаем сделанной. */
  private async setStatus(orderId: string, status: YarosStatus) {
    const { src } = await this.source(orderId);
    const r = await this.patch(src, status);
    if (r.ok) return yarosOrderId(src.number, this.opts);
    if (r.status === 'absent') {
      // отменять нечего
      if (status === 'rejected') return yarosOrderId(src.number, this.opts);
      const c = await this.post(src, status);
      if (c.ok) return yarosOrderId(src.number, this.opts);
      throw new Error(c.message || `1С: ${c.status}`);
    }
    throw new Error(r.message || `1С: ${r.status}`);
  }

  /** Заказ уже создан в 1С (документ CUSTOMER_ORDER принят) — только тогда шлём смену статуса. */
  private async orderInOneC(orderId: string) {
    return !!(await this.prisma.oneCDocument.findFirst({ where: { orderId, type: 'CUSTOMER_ORDER', status: 'SENT' } }));
  }

  private async handle(d: OneCDocument): Promise<string | null> {
    if (d.type === 'PRODUCTION') return this.handleProduction(d);
    if (!d.orderId) return '—';
    if (d.type === 'CUSTOMER_ORDER') return this.createOrder(d.orderId);
    // реализацию и отмену шлём только после того, как сам заказ попал в 1С
    if (!(await this.orderInOneC(d.orderId))) return null;
    return this.setStatus(d.orderId, d.type === 'SALE' ? 'completed' : 'rejected');
  }

  /** Сводная накладная: заказы из неё в 1С становятся «Готовится». Отдельного документа производства в yarosDataGate нет. */
  private async handleProduction(d: OneCDocument): Promise<string> {
    if (!d.productionSheetId) return '—';
    const orders = await this.prisma.order.findMany({
      where: {
        productionSheetId: d.productionSheetId,
        channel: 'PARTNER',
        // уже отгруженные не возвращаем назад в «Готовится»
        status: { in: ['IN_PRODUCTION', 'READY'] },
      },
      select: { id: true },
    });
    const done: string[] = [];
    for (const o of orders) {
      // заказ ещё не в 1С — его создаст CUSTOMER_ORDER, сразу со статусом «Готовится»
      if (!(await this.orderInOneC(o.id))) continue;
      done.push(await this.setStatus(o.id, 'processing'));
    }
    const list = done.join(', ');
    return !done.length ? '—' : list.length <= 40 ? list : `${done[0]} и ещё ${done.length - 1}`;
  }

  /** Отправляет очередь по одному документу, по порядку. Пока 1С недоступна — ждёт, не тратя попыток. */
  async pushDocuments() {
    if (!this.configured || this.busy) return { sent: 0, failed: 0, waiting: 0 };
    this.busy = true;
    let sent = 0;
    let failed = 0;
    let waiting = 0;
    try {
      const docs = await this.prisma.oneCDocument.findMany({
        where: {
          status: { in: ['PENDING', 'ERROR'] },
          attempts: { lt: MAX_ATTEMPTS },
          // «Выпуск продукции» в yarosDataGate не принимается — он уходит через Excel или режим «1С забирает сама»
          type: { not: 'OUTPUT' },
          // брони кофейни остаются для Excel, пока ONEC_SEND_CAFE не включён
          ...(this.sendCafe ? {} : { OR: [{ orderId: null }, { order: { channel: 'PARTNER' as const } }] }),
        },
        orderBy: { createdAt: 'asc' },
        take: 30,
      });
      for (const d of docs) {
        try {
          const number = await this.handle(d);
          if (number === null) {
            waiting++;
            continue;
          }
          await this.onec.ack(d.id, true, number);
          sent++;
        } catch (e) {
          if (e instanceof OneCUnreachable) throw e;
          await this.onec.ack(d.id, false, undefined, (e as Error).message);
          failed++;
        }
      }
      await this.noteReachable(null);
    } catch (e) {
      await this.noteReachable(e);
      if (!(e instanceof OneCUnreachable)) throw e;
      return { sent, failed, waiting, error: e.message };
    } finally {
      this.busy = false;
    }
    return { sent, failed, waiting };
  }

  // ---------- каталог ----------

  /** Все товары постранично: ?amount=100, затем ?prodID=<последний>&amount=100. */
  private async allGoods(): Promise<YarosGood[]> {
    const out: YarosGood[] = [];
    let after: string | null = null;
    for (let page = 0; page < 500; page++) {
      const q: string = after ? `?prodID=${encodeURIComponent(after)}&amount=${PAGE}` : `?amount=${PAGE}`;
      const chunk: YarosGood[] = await this.list<YarosGood>(`/goods${q}`, 'goods');
      const fresh = chunk.filter((g: YarosGood) => g && g.ID && !out.some((x) => x.ID === g.ID));
      out.push(...fresh);
      if (chunk.length < PAGE || !fresh.length) return out;
      after = chunk[chunk.length - 1].ID;
    }
    return out;
  }

  /**
   * Каталог партнёров из 1С: группы → категории, товары, оптовые цены.
   * Фото, описания и видимость ведутся в BULO: 1С их не затирает (описание берём, только если своего нет).
   * Меню кофейни (категории с разделом) не трогаем.
   */
  async syncCatalog() {
    if (!this.configured || this.catalogBusy) return null;
    this.catalogBusy = true;
    try {
      const [cats, goods] = await Promise.all([this.list<YarosCategory>('/categories', 'categories'), this.allGoods()]);
      // по умолчанию — только справочник и привязка GUID: каталог, цены и видимость в BULO не трогаем.
      // full — полный импорт каталога партнёров из 1С (когда Ярос настроит выгрузку опта)
      const result = process.env.ONEC_CATALOG_MODE === 'full' ? await this.importCatalog(cats, goods) : await this.linkCatalog(goods);
      await this.prisma.oneCSyncLog.create({
        data: { direction: 'IN', entity: 'catalog', ok: true, count: goods.length, message: JSON.stringify(result).slice(0, 1000) },
      });
      await this.noteReachable(null);
      return result;
    } catch (e) {
      await this.noteReachable(e);
      await this.prisma.oneCSyncLog.create({ data: { direction: 'IN', entity: 'catalog', ok: false, count: 0, message: (e as Error).message } });
      throw e;
    } finally {
      this.catalogBusy = false;
    }
  }

  /**
   * Режим «привязка»: сохраняем справочник товаров 1С и привязываем к ним товары BULO по точному названию.
   * Остальное админ сопоставляет вручную (экран «Товары ↔ 1С»). Каталог, цены и видимость не меняются.
   */
  private async linkCatalog(goods: YarosGood[]) {
    const live = goods.filter((g) => g.ID && g.TITLE && normName(g.CATEGORY_NAME ?? '') !== 'удаленные');
    for (const g of live) {
      const data = {
        title: g.TITLE.trim(),
        category: g.CATEGORY_NAME?.trim() || null,
        measure: g.MEASURE?.trim() || null,
        price: parseYarosPrice(g.PRICE),
      };
      await this.prisma.oneCProduct.upsert({ where: { oneCId: g.ID }, create: { oneCId: g.ID, ...data }, update: data });
    }
    const ids = new Set(live.map((g) => g.ID));
    await this.prisma.oneCProduct.deleteMany({ where: { oneCId: { notIn: [...ids] } } });

    const byName = new Map<string, string>();
    for (const g of live) if (!byName.has(normName(g.TITLE))) byName.set(normName(g.TITLE), g.ID);
    const products = await this.prisma.product.findMany({ select: { id: true, name: true, oneCId: true, category: { select: { section: true } } } });
    const taken = new Set(products.map((p) => p.oneCId).filter(Boolean) as string[]);
    let linked = 0;
    for (const p of products) {
      if (p.oneCId && !p.oneCId.startsWith('demo-')) continue;
      const id = byName.get(normName(p.name));
      if (!id || taken.has(id)) continue;
      await this.prisma.product.update({ where: { id: p.id }, data: { oneCId: id } });
      taken.add(id);
      linked++;
    }
    const partner = products.filter((p) => p.category.section === null);
    const fresh = await this.prisma.product.findMany({
      where: { id: { in: partner.map((p) => p.id) }, visible: true },
      select: { name: true, oneCId: true },
    });
    const unlinked = fresh.filter((p) => !p.oneCId || p.oneCId.startsWith('demo-') || !ids.has(p.oneCId)).map((p) => p.name);
    return { mode: 'link', goods: live.length, linkedNow: linked, withoutOneCCode: unlinked };
  }

  private async importCatalog(cats: YarosCategory[], goods: YarosGood[]) {
    // категории: только группы, в которых есть товары (родительские группы в BULO не нужны)
    const used = new Set(goods.map((g) => g.CATEGORY_ID).filter(Boolean) as string[]);
    const catId = new Map<string, string>();
    for (const c of cats) {
      if (!used.has(c.ID)) continue;
      const existing = await this.prisma.category.findUnique({ where: { oneCId: c.ID } });
      if (existing) {
        if (existing.section === null) await this.prisma.category.update({ where: { id: existing.id }, data: { name: c.TITLE } });
        catId.set(c.ID, existing.id);
        continue;
      }
      // категория из КП с тем же названием — привязываем, а не создаём дубль
      const twin = (await this.prisma.category.findMany({ where: { section: null, oneCId: null } })).find((x) => normName(x.name) === normName(c.TITLE));
      const cat = twin
        ? await this.prisma.category.update({ where: { id: twin.id }, data: { oneCId: c.ID } })
        : await this.prisma.category.create({
            data: { oneCId: c.ID, name: c.TITLE, sortOrder: c.SORT_PRIORITY ?? 0, visible: c.ACTIVITY !== false },
          });
      catId.set(c.ID, cat.id);
    }
    // группа есть у товара, но её нет в /categories — заводим по CATEGORY_NAME
    for (const g of goods) {
      if (!g.CATEGORY_ID || catId.has(g.CATEGORY_ID)) continue;
      const cat = await this.prisma.category.upsert({
        where: { oneCId: g.CATEGORY_ID },
        create: { oneCId: g.CATEGORY_ID, name: g.CATEGORY_NAME || 'Без группы' },
        update: {},
      });
      catId.set(g.CATEGORY_ID, cat.id);
    }

    // оптовые типы цен BULO; розничные и цены филиалов кофейни не трогаем
    const priceTypes = await this.prisma.priceType.findMany({ where: { isRetail: false, branch: null } });
    const partnerProducts = await this.prisma.product.findMany({
      where: { category: { section: null } },
      select: { id: true, name: true, oneCId: true, description: true },
    });
    const isDemo = (id: string | null) => !!id && id.startsWith('demo-');
    const linked = new Set<string>();
    let created = 0;
    let updated = 0;
    let hidden = 0;
    const noPrice: string[] = [];
    const typesMatched = new Set<string>();

    for (const g of goods) {
      if (!g.ID || !g.TITLE) continue;
      const categoryId = g.CATEGORY_ID ? catId.get(g.CATEGORY_ID) : undefined;
      let product = await this.prisma.product.findUnique({ where: { oneCId: g.ID }, include: { category: true } });
      if (product?.category.section) continue; // товар меню кофейни — ведётся отдельно
      if (!product) {
        // товар из КП или демо без кода 1С — привязываем по названию
        const twin = partnerProducts.find((p) => (!p.oneCId || isDemo(p.oneCId)) && !linked.has(p.id) && normName(p.name) === normName(g.TITLE));
        if (twin) product = await this.prisma.product.update({ where: { id: twin.id }, data: { oneCId: g.ID }, include: { category: true } });
      }
      const fields = {
        name: g.TITLE.trim(),
        unit: g.MEASURE?.trim() || 'шт',
        weight: yarosWeight(g.GRAMMAGE || g.WEIGHT),
        ...(categoryId ? { categoryId } : {}),
      };
      if (product) {
        await this.prisma.product.update({
          where: { id: product.id },
          data: {
            ...fields,
            weight: fields.weight ?? product.weight,
            description: product.description || g.DESCRIPTION?.trim() || null,
            // выключили в 1С — прячем (только если ONEC_RESPECT_ACTIVITY=true: на стенде Яроса все товары «неактивны»)
            ...(g.ACTIVITY === false && process.env.ONEC_RESPECT_ACTIVITY === 'true' ? { visible: false } : {}),
          },
        });
        updated++;
      } else {
        if (!categoryId) continue;
        product = await this.prisma.product.create({
          data: {
            ...fields,
            categoryId,
            oneCId: g.ID,
            description: g.DESCRIPTION?.trim() || null,
            sortOrder: g.SORT_PRIORITY ?? 0,
            visible: g.ACTIVITY !== false || process.env.ONEC_RESPECT_ACTIVITY !== 'true',
          },
          include: { category: true },
        });
        created++;
      }
      linked.add(product.id);

      // цены: тип BULO ↔ тип 1С по названию; тип по умолчанию без пары берёт PRICE (тип пользователя приложения)
      const byName = new Map((g.PRICES ?? []).map((p) => [normName(p.TYPE ?? ''), parseYarosPrice(p.PRICE)]));
      let any = false;
      for (const t of priceTypes) {
        let price = byName.get(normName(t.name)) ?? null;
        if (price !== null) typesMatched.add(t.name);
        // PRICE — цена типа, настроенного у пользователя 1С; берём, только если это точно оптовая (ONEC_USER_PRICE_IS_WHOLESALE=true)
        if (price === null && t.isDefault && process.env.ONEC_USER_PRICE_IS_WHOLESALE === 'true') price = parseYarosPrice(g.PRICE);
        if (price === null) continue;
        any = true;
        await this.prisma.price.upsert({
          where: { productId_priceTypeId: { productId: product.id, priceTypeId: t.id } },
          create: { productId: product.id, priceTypeId: t.id, price },
          update: { price },
        });
      }
      if (!any) noPrice.push(g.TITLE);
    }

    // товары, которые убрали из выгрузки 1С, партнёрам больше не показываем
    const ids = new Set(goods.map((g) => g.ID));
    const gone = partnerProducts.filter((p) => p.oneCId && !isDemo(p.oneCId) && !ids.has(p.oneCId) && !linked.has(p.id));
    if (goods.length && gone.length) {
      hidden = (await this.prisma.product.updateMany({ where: { id: { in: gone.map((p) => p.id) }, visible: true }, data: { visible: false } })).count;
    }
    const withoutCode = await this.prisma.product.findMany({
      where: { visible: true, oneCId: null, category: { section: null } },
      select: { name: true },
      take: 50,
    });
    return {
      categories: catId.size,
      goods: goods.length,
      created,
      updated,
      hidden,
      priceTypesFrom1C: [...typesMatched],
      priceTypesWithout1C: priceTypes.filter((t) => !typesMatched.has(t.name) && !t.isDefault).map((t) => t.name),
      noPrice: noPrice.slice(0, 50),
      /** Видны партнёрам, но в 1С их нет: такой заказ 1С не примет */
      withoutOneCCode: withoutCode.map((p) => p.name),
    };
  }

  /** Остатки — только если Ярос опубликует отдельный метод (ONEC_STOCK_PATH). В yarosDataGate его нет. */
  async pullStock() {
    const path = process.env.ONEC_STOCK_PATH;
    if (!this.configured || !path) return null;
    const r = await this.call('GET', path);
    const dto = r.body as StockImportDto;
    if (r.status !== 200 || !dto || !Array.isArray(dto.items)) return null;
    return this.onec.importStock(dto);
  }

  async syncNow() {
    if (!this.configured) {
      return { configured: false, message: 'Адрес и логин 1С ещё не заданы (ONEC_URL, ONEC_LOGIN, ONEC_PASSWORD, ONEC_INFOSYSTEM)' };
    }
    const check = await this.check();
    if (!check.ok) return { configured: true, check };
    let catalog: unknown;
    try {
      catalog = await this.syncCatalog();
    } catch (e) {
      catalog = (e as Error).message;
    }
    const docs = await this.pushDocuments();
    let stock: unknown = null;
    try {
      stock = await this.pullStock();
    } catch (e) {
      stock = (e as Error).message;
    }
    return { configured: true, check, catalog, docs, stock };
  }
}
