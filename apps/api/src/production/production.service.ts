import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { fromDbDate, isIsoDate, localNow, toDbDate } from '../common/dates';
import { NotificationsService } from '../common/notifications.service';
import { SettingsService } from '../common/settings.service';
import { ExcelService, ExcelSheet } from '../common/excel.service';
import { PrismaService } from '../common/prisma.service';
import { OutboxService } from '../onec/outbox.service';
import { AWAITING_PRODUCTION } from '../orders/order-rules';
import { OrdersService } from '../orders/orders.service';
import { aggregateForProduction, AggregateLine } from './aggregate';

const lineInclude = {
  partner: true,
  items: { include: { product: { include: { category: true } } } },
} satisfies Prisma.OrderInclude;
type OrderWithLines = Prisma.OrderGetPayload<{ include: typeof lineInclude }>;

/** Статусы, по которым печатаются накладные на отгрузку. */
const SHIPPABLE: OrderStatus[] = ['PAID', 'IN_PRODUCTION', 'READY', 'SHIPPED', 'DELIVERED'];

function toLines(orders: OrderWithLines[]): AggregateLine[] {
  return orders.flatMap((o) =>
    o.items.map((i) => ({
      productId: i.productId,
      productOneCId: i.product.oneCId,
      name: i.name,
      unit: i.unit,
      qty: Number(i.qty),
      category: i.product.category.name,
      categorySort: i.product.category.sortOrder,
      workshopArea: i.product.category.workshopArea,
    })),
  );
}

function orderBrief(o: OrderWithLines) {
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    partner: o.partner?.name ?? 'Гость',
    total: Number(o.total),
    deliveryAddress: o.deliveryAddress,
  };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

@Injectable()
export class ProductionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Production');
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly outbox: OutboxService,
    private readonly excel: ExcelService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  private date(d: string) {
    if (!d || !isIsoDate(d)) throw new BadRequestException('Укажите дату в формате ГГГГ-ММ-ДД');
    return toDbDate(d);
  }

  /** Что войдёт в накладную (принятые, ещё не в цеху) и какие накладные уже сформированы на дату. */
  async summary(date: string) {
    const day = this.date(date);
    const [pending, sheets] = await Promise.all([
      this.prisma.order.findMany({
        where: { channel: 'PARTNER', deliveryDate: day, status: { in: AWAITING_PRODUCTION }, productionSheetId: null },
        include: lineInclude,
        orderBy: { number: 'asc' },
      }),
      this.prisma.productionSheet.findMany({
        where: { date: day },
        orderBy: { number: 'asc' },
        include: { _count: { select: { orders: true } } },
      }),
    ]);
    const [awaitingPayment, inWork] = await Promise.all([
      this.prisma.order.count({
        where: { channel: 'PARTNER', deliveryDate: day, status: 'NEW', confirmedAt: null },
      }),
      this.prisma.order.findMany({
        where: { channel: 'PARTNER', deliveryDate: day, status: { in: [...AWAITING_PRODUCTION, 'IN_PRODUCTION', 'READY'] } },
        include: lineInclude,
      }),
    ]);
    return {
      date,
      awaitingPayment,
      pending: { orders: pending.map(orderBrief), groups: aggregateForProduction(toLines(pending)) },
      /** Всё, что печётся на дату: и ещё не переданное в цех, и уже по накладным */
      total: { orders: inWork.length, groups: aggregateForProduction(toLines(inWork)) },
      sheets: sheets.map((s) => ({ ...s, date: fromDbDate(s.date), ordersCount: s._count.orders })),
    };
  }

  /**
   * Формирует сводную накладную по принятым заказам на дату и переводит их в производство.
   * Если на дату уже есть накладная — новая помечается как дозаказ.
   */
  async createSheet(user: AuthUser | null, date: string) {
    const day = this.date(date);
    const orders = await this.prisma.order.findMany({
      where: { channel: 'PARTNER', deliveryDate: day, status: { in: AWAITING_PRODUCTION }, productionSheetId: null },
      include: lineInclude,
    });
    if (!orders.length) throw new BadRequestException('Нет новых заказов, которые ещё не переданы в цех');

    const existing = await this.prisma.productionSheet.count({ where: { date: day } });
    const sheet = await this.prisma.productionSheet.create({
      data: { date: day, isSupplement: existing > 0, createdById: user?.id ?? null },
    });
    for (const o of orders) {
      await this.orders.transition(o.id, 'IN_PRODUCTION', user, {
        productionSheetId: sheet.id,
        comment: `Сводная накладная №${sheet.number}${sheet.isSupplement ? ' (дозаказ)' : ''}`,
      });
    }
    const items = aggregateForProduction(toLines(orders)).flatMap((g) =>
      g.items.map(({ productOneCId, name, unit, qty }) => ({ productOneCId, name, unit, qty })),
    );
    await this.outbox.enqueueProduction(sheet.id, items);
    const total = items.reduce((s, i) => s + i.qty, 0);
    await this.notifications.toRoles(['WORKSHOP'], {
      title: `${sheet.isSupplement ? 'Дозаказ' : 'Новая накладная'} №${sheet.number} на ${date.split('-').reverse().join('.')}`,
      body: `${orders.length} ${orders.length === 1 ? 'заказ' : 'заказов'}, ${items.length} позиций (${round3(total)} шт.). Откройте «Цех» — что испечь`,
    });
    if (!user) {
      await this.notifications.toRoles(['ADMIN', 'MANAGER'], {
        title: `Накладная №${sheet.number} ушла в цех автоматически`,
        body: `${orders.length} заказов на ${date.split('-').reverse().join('.')}${sheet.isSupplement ? ' (дозаказ)' : ''}`,
      });
    }
    return this.sheet(sheet.id);
  }

  /**
   * Автонакладная: заказ партнёра оплачен/одобрен — в течение минуты он сам уходит в цех накладной.
   * Первая накладная на дату — основная, следующие — дозаказ. Менеджеру и бухгалтеру ничего писать не нужно.
   */
  async autoSheets(now = new Date()) {
    const s = await this.settings.get();
    if (!s.autoSheet) return [];
    const { date: today } = localNow(now);
    const rows = await this.prisma.order.findMany({
      where: { channel: 'PARTNER', deliveryDate: { gte: toDbDate(today) }, status: { in: AWAITING_PRODUCTION }, productionSheetId: null },
      select: { deliveryDate: true },
      distinct: ['deliveryDate'],
    });
    const dates = rows.map((r) => fromDbDate(r.deliveryDate)).sort();
    const made: number[] = [];
    for (const d of dates) {
      try {
        made.push((await this.createSheet(null, d)).number);
      } catch (e) {
        this.logger.warn(`Автонакладная на ${d}: ${(e as Error).message}`);
      }
    }
    if (made.length) this.logger.log(`Автонакладные: №${made.join(', №')}`);
    return made;
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.autoSheets().catch((e) => this.logger.warn((e as Error).message)), 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /* ───────── Нехватка ингредиентов ───────── */

  /** Заказы партнёров на дату, где есть этот товар и которые ещё можно поправить (до отгрузки). */
  private affectedOrders(day: Date, productId: string) {
    return this.prisma.order.findMany({
      where: {
        channel: 'PARTNER',
        deliveryDate: day,
        status: { notIn: ['SHIPPED', 'DELIVERED', 'REJECTED', 'CANCELLED'] },
        items: { some: { productId } },
      },
      include: { partner: true, items: { where: { productId } } },
      orderBy: { number: 'asc' },
    });
  }

  /** Сообщения цеха «не хватает» на дату + какие заказы затронуты. */
  async issues(date: string) {
    const day = this.date(date);
    const list = await this.prisma.productionIssue.findMany({
      where: { date: day },
      include: { product: true },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(
      list.map(async (i) => {
        const orders = await this.affectedOrders(day, i.productId);
        const items = orders.map((o) => ({
          id: o.id,
          number: o.number,
          partner: o.partner?.name ?? '—',
          status: o.status,
          qty: Number(o.items[0]?.qty ?? 0),
          unit: o.items[0]?.unit ?? i.product.unit,
        }));
        return {
          id: i.id,
          date: fromDbDate(i.date),
          productId: i.productId,
          product: i.product.name,
          unit: i.product.unit,
          note: i.note,
          canMake: i.canMake == null ? null : Number(i.canMake),
          createdBy: i.createdBy,
          createdAt: i.createdAt,
          resolvedAt: i.resolvedAt,
          resolution: i.resolution,
          ordered: round3(items.reduce((s, o) => s + o.qty, 0)),
          orders: items,
        };
      }),
    );
  }

  /** Цех: «не хватает ингредиента» — сразу уведомление менеджеру и админу. */
  async reportIssue(user: AuthUser, dto: { date: string; productId: string; note: string; canMake?: number | null }) {
    const day = this.date(dto.date);
    const product = await this.prisma.product.findUnique({ where: { id: dto.productId } });
    if (!product) throw new NotFoundException('Товар не найден');
    const note = dto.note.trim();
    if (!note) throw new BadRequestException('Напишите, чего не хватает');
    const issue = await this.prisma.productionIssue.create({
      data: {
        date: day,
        productId: product.id,
        note,
        canMake: dto.canMake ?? null,
        createdById: user.id,
        createdBy: user.name,
      },
    });
    const orders = await this.affectedOrders(day, product.id);
    const ordered = round3(orders.reduce((s, o) => s + Number(o.items[0]?.qty ?? 0), 0));
    await this.notifications.toRoles(['ADMIN', 'MANAGER'], {
      title: `Цех: не хватает на «${product.name}»`,
      body: `${note}. Заказано ${ordered} ${product.unit} в ${orders.length} заказах${
        dto.canMake != null ? `, испечь смогут ${dto.canMake}` : ''
      }. Решите по заказам в разделе «Цех»`,
    });
    return issue;
  }

  /** Менеджер закрыл вопрос: что решили (докупили, уменьшили заказы, заменили). */
  async resolveIssue(user: AuthUser, id: string, resolution: string) {
    const issue = await this.prisma.productionIssue.findUnique({ where: { id }, include: { product: true } });
    if (!issue) throw new NotFoundException('Сообщение не найдено');
    const text = resolution.trim() || 'Решено';
    const done = await this.prisma.productionIssue.update({
      where: { id },
      data: { resolvedAt: new Date(), resolvedById: user.id, resolution: text },
    });
    await this.notifications.toRoles(['WORKSHOP'], {
      title: `«${issue.product.name}»: менеджер решил`,
      body: text,
    });
    return done;
  }

  async sheets(dateFrom?: string, dateTo?: string) {
    const list = await this.prisma.productionSheet.findMany({
      where: {
        date: {
          gte: dateFrom && isIsoDate(dateFrom) ? toDbDate(dateFrom) : undefined,
          lte: dateTo && isIsoDate(dateTo) ? toDbDate(dateTo) : undefined,
        },
      },
      orderBy: [{ date: 'desc' }, { number: 'desc' }],
      include: { _count: { select: { orders: true } } },
      take: 100,
    });
    return list.map((s) => ({ ...s, date: fromDbDate(s.date), ordersCount: s._count.orders }));
  }

  async sheet(id: string) {
    const sheet = await this.prisma.productionSheet.findUnique({
      where: { id },
      include: { orders: { include: lineInclude, orderBy: { number: 'asc' } } },
    });
    if (!sheet) throw new NotFoundException('Накладная не найдена');
    const { orders, ...rest } = sheet;
    return {
      ...rest,
      date: fromDbDate(sheet.date),
      orders: orders.map(orderBrief),
      groups: aggregateForProduction(toLines(orders)),
    };
  }

  async sheetXlsx(id: string) {
    const s = await this.sheet(id);
    const title = `Сводная накладная №${s.number}${s.isSupplement ? ' — ДОЗАКАЗ' : ''}`;
    const sheet: ExcelSheet = {
      name: `Накладная ${s.number}`,
      heading: [
        title,
        `Дата производства: ${s.date}`,
        `Заказы: ${s.orders.map((o) => `№${o.number}`).join(', ')}`,
      ],
      columns: [
        { header: 'Участок', key: 'area', width: 22 },
        { header: 'Продукция', key: 'name', width: 40 },
        { header: 'Ед.', key: 'unit', width: 8 },
        { header: 'Количество', key: 'qty', width: 14, kind: 'qty' },
      ],
      rows: s.groups.flatMap((g) => g.items.map((i) => ({ area: g.area, ...i }))),
    };
    return { filename: `bulo-production-${s.date}-${s.number}.xlsx`, buffer: await this.excel.build([sheet]) };
  }

  /** Накладные на отгрузку: по одной на заказ контрагента, отсортированы по адресу доставки. */
  async invoices(date: string) {
    const day = this.date(date);
    const orders = await this.prisma.order.findMany({
      where: { channel: 'PARTNER', deliveryDate: day, status: { in: SHIPPABLE } },
      include: lineInclude,
    });
    return orders
      .sort((a, b) => a.deliveryAddress.localeCompare(b.deliveryAddress, 'ru') || a.number - b.number)
      .map((o) => ({
        orderId: o.id,
        number: o.number,
        status: o.status,
        date,
        partner: {
          name: o.partner?.name ?? 'Гость',
          inn: o.partner?.inn ?? null,
          contactName: o.partner?.contactName ?? null,
          phone: o.partner?.phone ?? null,
          oneCId: o.partner?.oneCId ?? null,
        },
        deliveryAddress: o.deliveryAddress,
        comment: o.comment,
        items: o.items.map((i) => ({
          name: i.name,
          unit: i.unit,
          qty: Number(i.qty),
          price: Number(i.price),
          sum: Number(i.sum),
        })),
        total: Number(o.total),
      }));
  }

  async invoicesXlsx(date: string) {
    const list = await this.invoices(date);
    if (!list.length) throw new BadRequestException('На эту дату нет заказов к отгрузке');
    const sheets: ExcelSheet[] = list.map((inv) => ({
      name: `№${inv.number} ${inv.partner.name}`,
      heading: [
        `Накладная на отгрузку №${inv.number} от ${inv.date}`,
        'Поставщик: BULO',
        `Покупатель: ${inv.partner.name}${inv.partner.inn ? `, ИНН ${inv.partner.inn}` : ''}`,
        `Адрес доставки: ${inv.deliveryAddress}`,
        `Контакт: ${inv.partner.contactName}, ${inv.partner.phone}`,
      ],
      columns: [
        { header: '№', key: 'n', width: 5 },
        { header: 'Товар', key: 'name', width: 40 },
        { header: 'Ед.', key: 'unit', width: 8 },
        { header: 'Кол-во', key: 'qty', width: 10, kind: 'qty' },
        { header: 'Цена', key: 'price', width: 12, kind: 'money' },
        { header: 'Сумма', key: 'sum', width: 14, kind: 'money' },
      ],
      rows: inv.items.map((i, n) => ({ n: n + 1, ...i })),
      totals: { name: 'Итого', sum: inv.total },
    }));
    return { filename: `bulo-invoices-${date}.xlsx`, buffer: await this.excel.build(sheets) };
  }
}
