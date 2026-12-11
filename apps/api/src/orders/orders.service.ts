import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { OrderChannel, OrderStatus, Prisma } from '@prisma/client';
import * as QRCode from 'qrcode';
import { ORDER_STATUS_LABELS } from '@bulo/shared';
import { AuditService } from '../common/audit.service';
import { AuthUser, canOrder, isStaff } from '../common/auth-user';
import { addDays, fromDbDate, isIsoDate, localNow, toDbDate } from '../common/dates';
import { buildPaymentQr } from '../common/elqr';
import { NotificationsService } from '../common/notifications.service';
import { PrismaService } from '../common/prisma.service';
import { SettingsService } from '../common/settings.service';
import { PartnerStockService } from '../common/partner-stock';
import { StockService } from '../common/stock.service';
import { OutboxService } from '../onec/outbox.service';
import { buyerName, ConfirmDto, CreateOrderDto, OrderItemInput, orderInclude, serializeOrder, StatusDto } from './order-dto';
import {
  allowedTransitions,
  AWAITING_PRODUCTION,
  canConfirm,
  canTransition,
  checkDeliveryDate,
  CONFIRMED_STATUSES,
  deliveryFeeFor,
  PREPAID_METHODS,
  isLateOrder,
  checkMultiplicity,
  EDITABLE_STATUSES,
  paymentAllowed,
  PaymentMethod,
  round2,
} from './order-rules';
import { checkPickup, hoursOn, localToDate } from './pickup';
import { applyCoffeePromo, loyaltyCard } from './promo';

export interface OrderFilter {
  status?: OrderStatus | OrderStatus[];
  partnerId?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  /** true — только оплаченные, false — только неоплаченные */
  paid?: boolean;
  channel?: OrderChannel;
  branchId?: string;
  /** Ждут подтверждения админа/менеджера */
  awaiting?: boolean;
}

/** Статусы, в которых курьер видит заказ. */
const COURIER_STATUSES: OrderStatus[] = ['READY', 'SHIPPED', 'DELIVERED'];
/** Статусы, в которых цех видит заказ: подтверждённое и ещё не отгруженное. */
const WORKSHOP_STATUSES: OrderStatus[] = [...AWAITING_PRODUCTION, 'IN_PRODUCTION', 'READY'];

export const PAYMENT_LABELS: Record<PaymentMethod, string> = {
  QR: 'QR-код',
  PARTIAL: 'Частичная оплата',
  CASH: 'Наличные',
  CREDIT: 'В кредит',
  BANK: 'Расчётный счёт',
};

@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Orders');
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly stock: StockService,
    private readonly partnerStock: PartnerStockService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    // каждые 10 минут снимаем неоплаченные брони, которые так и не забрали
    this.timer = setInterval(() => {
      void this.expireReservations().catch((e) => this.logger.warn(e.message));
      void this.expireUnpaidPartner().catch((e) => this.logger.warn(e.message));
    }, 5 * 60_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Считает позиции по типу цен, проверяет кратность и остатки, отмечает кофе по акции. */
  private async priceItems(priceTypeId: string, items: OrderItemInput[], warehouseId: string | null) {
    const merged = new Map<string, number>();
    for (const i of items) merged.set(i.productId, (merged.get(i.productId) ?? 0) + i.qty);

    const products = await this.prisma.product.findMany({
      where: { id: { in: [...merged.keys()] } },
      include: { prices: { where: { priceTypeId } }, category: true },
    });
    const stock = await this.stock.available([...merged.keys()], warehouseId);
    const lines = [...merged].map(([productId, qty]) => {
      const p = products.find((x) => x.id === productId);
      if (!p || !p.visible) throw new BadRequestException('Товар больше недоступен — обновите корзину');
      const multiplicity = Number(p.multiplicity);
      if (!checkMultiplicity(qty, multiplicity)) {
        throw new BadRequestException(`«${p.name}»: количество должно быть кратно ${multiplicity} ${p.unit}`);
      }
      const price = p.prices[0]?.price;
      if (price == null) throw new BadRequestException(`«${p.name}» сейчас нет в продаже`);
      const left = stock.get(productId);
      if (left !== undefined && qty > left) {
        throw new BadRequestException(left > 0 ? `«${p.name}»: осталось только ${left} ${p.unit}` : `«${p.name}» закончился`);
      }
      return {
        productId,
        name: p.name,
        unit: p.unit,
        qty,
        price: Number(price),
        sum: round2(qty * Number(price)),
        promo: p.category.promoCoffee,
        freeQty: 0,
      };
    });
    const total = round2(lines.reduce((s, l) => s + l.sum, 0));
    return { lines, total };
  }

  private async defaultPriceTypeId(partnerPriceTypeId: string | null) {
    const id =
      partnerPriceTypeId ?? (await this.prisma.priceType.findFirst({ where: { isDefault: true } }))?.id;
    if (!id) throw new BadRequestException('Не настроен тип цен — обратитесь к администратору');
    return id;
  }

  /**
   * Сколько кофе гость уже купил (для карты «7-й бесплатно»).
   * Считаем только подтверждённые брони: иначе можно накрутить подарок, создавая и отменяя брони.
   */
  async coffeeCount(userId: string, exceptOrderId?: string) {
    const r = await this.prisma.orderItem.aggregate({
      _sum: { qty: true },
      where: {
        promo: true,
        order: {
          createdById: userId,
          channel: 'CAFE',
          confirmedAt: { not: null },
          status: { notIn: ['REJECTED', 'CANCELLED'] },
          ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}),
        },
      },
    });
    return Math.floor(Number(r._sum.qty ?? 0));
  }

  /**
   * Пересчитать подарок по акции для брони (при подтверждении или правке состава):
   * карта гостя могла измениться с момента оформления.
   */
  private async repromo(orderId: string) {
    const o = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    if (o.channel !== 'CAFE') return;
    const s = await this.settings.get();
    const lines = o.items.map((i) => ({ productId: i.productId, price: Number(i.price), qty: Number(i.qty), promo: i.promo }));
    const promo = s.promoEnabled
      ? applyCoffeePromo(lines, await this.coffeeCount(o.createdById, o.id), s.promoEvery)
      : { free: new Map<string, number>(), freeCount: 0, discount: 0 };
    if (promo.freeCount === o.freeCoffees && promo.discount === Number(o.discount)) return;
    const gross = round2(o.items.reduce((sum, i) => sum + Number(i.sum), 0));
    await this.prisma.$transaction([
      ...o.items.map((i) => this.prisma.orderItem.update({ where: { id: i.id }, data: { freeQty: promo.free.get(i.productId) ?? 0 } })),
      this.prisma.order.update({
        where: { id: orderId },
        data: { discount: promo.discount, freeCoffees: promo.freeCount, total: round2(gross - promo.discount) },
      }),
    ]);
  }

  /** Перед подтверждением: хватает ли товара на складе (остатки могли уйти, пока бронь ждала). */
  private async checkStockFor(orderId: string) {
    const o = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    const wh = await this.stock.warehouseFor(o);
    const left = await this.stock.available(o.items.map((i) => i.productId), wh);
    const short = o.items.filter((i) => left.has(i.productId) && Number(i.qty) > left.get(i.productId)!);
    if (short.length) {
      throw new BadRequestException(
        `Не хватает на складе: ${short.map((i) => `«${i.name}» — осталось ${left.get(i.productId)}`).join(', ')}. Поправьте состав или отклоните`,
      );
    }
  }

  async loyalty(user: AuthUser) {
    const s = await this.settings.get();
    const total = await this.coffeeCount(user.id);
    return { enabled: s.promoEnabled, ...loyaltyCard(total, s.promoEvery) };
  }

  /**
   * Повторное нажатие «Оформить» или повтор запроса при плохой связи не должен создать второй заказ:
   * такой же заказ того же покупателя за последние 30 секунд возвращаем вместо нового.
   */
  private async recentTwin(userId: string, total: number, lines: { productId: string; qty: number }[]) {
    const recent = await this.prisma.order.findMany({
      where: { createdById: userId, status: 'NEW', createdAt: { gte: new Date(Date.now() - 30_000) } },
      include: orderInclude,
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    const key = (l: { productId: string; qty: unknown }[]) =>
      l.map((i) => `${i.productId}:${Number(i.qty)}`).sort().join('|');
    const want = key(lines);
    return recent.find((o) => Number(o.total) === total && key(o.items) === want) ?? null;
  }

  async create(user: AuthUser, dto: CreateOrderDto) {
    if (!canOrder(user)) throw new ForbiddenException('Оформление заказов для вашей учётной записи не открыто');
    // гость кофейни: без партнёра, бронь в филиале
    if (!user.partnerId) return this.createReservation(user, dto);

    const partnerId = user.partnerId;
    const settings = await this.settings.get();
    if (!dto.deliveryDate || !isIsoDate(dto.deliveryDate)) throw new BadRequestException('Некорректная дата доставки');
    const dateError = checkDeliveryDate(dto.deliveryDate, settings.cutoffTime);
    if (dateError) throw new BadRequestException(dateError);
    const method = dto.paymentMethod ?? 'BANK';
    if (!paymentAllowed(method, 'PARTNER')) throw new BadRequestException('Выберите способ оплаты');

    const address = dto.addressId
      ? await this.prisma.address.findFirst({ where: { id: dto.addressId, partnerId } })
      : await this.prisma.address.findFirst({ where: { partnerId }, orderBy: { isDefault: 'desc' } });
    if (!address) throw new BadRequestException('Добавьте адрес доставки');

    const priceTypeId = await this.defaultPriceTypeId(user.partner?.priceTypeId ?? null);
    const { lines, total: itemsTotal } = await this.priceItems(priceTypeId, dto.items, null);
    const minSum = Number(settings.minOrderSum);
    if (itemsTotal < minSum) {
      throw new BadRequestException(`Минимальная сумма заказа — ${minSum} сом, у вас ${itemsTotal} сом`);
    }
    // доставка: меньше 3000 сом за товары — платная (250 сом), от 3000 — бесплатно
    const deliveryFee = deliveryFeeFor(itemsTotal, settings);
    const total = round2(itemsTotal + deliveryFee);
    const feeNote = deliveryFee > 0 ? `. Доставка ${deliveryFee} сом` : '';
    const twin = await this.recentTwin(user.id, total, lines);
    if (twin) return serializeOrder(twin);

    // до отсечки (20:00) товар резервируется сразу — кто раньше, того и товар; после — ждёт менеджера
    const late = isLateOrder(settings.cutoffTime);
    const order = await this.prisma.$transaction(async (tx) => {
      if (!late) await this.partnerStock.assertAvailable(tx, dto.deliveryDate!, lines);
      return tx.order.create({
      data: {
        late,
        reservedAt: late ? null : new Date(),
        channel: 'PARTNER',
        partnerId,
        createdById: user.id,
        deliveryDate: toDbDate(dto.deliveryDate!),
        deliveryAddress: address.address,
        deliveryLat: address.lat,
        deliveryLng: address.lng,
        deliveryEntrance: address.entrance,
        comment: dto.comment,
        paymentMethod: method,
        total,
        deliveryFee,
        items: { create: lines },
        history: {
          create: {
            to: 'NEW',
            userId: user.id,
            comment: late
              ? `После ${settings.cutoffTime}: ждёт решения менеджера. Оплата: ${PAYMENT_LABELS[method]}${feeNote}`
              : `Товар зарезервирован. Оплата: ${PAYMENT_LABELS[method]}${feeNote}`,
          },
        },
      },
      include: orderInclude,
      });
    });
    if (late) {
      await this.notifications.toRoles(['ADMIN', 'MANAGER'], {
        title: `Заказ №${order.number} после ${settings.cutoffTime} — примите или отклоните`,
        body: `${order.partner!.name} — ${total} сом на ${dto.deliveryDate}. Товар не зарезервирован, пока вы не примете`,
        orderId: order.id,
      });
    } else if (method === 'CASH' || method === 'CREDIT') {
      // наличные и кредит — без денег вперёд: заказ идёт дальше только после одобрения менеджера или админа
      await this.notifications.toRoles(['ADMIN', 'MANAGER'], {
        title: `Заказ №${order.number}: ${method === 'CASH' ? 'наличными' : 'в кредит'} — одобрите`,
        body: `${order.partner!.name} — ${total} сом на ${dto.deliveryDate}. Без одобрения заказ не уйдёт в цех. Резерв снимется в ${settings.paymentDeadline}`,
        orderId: order.id,
      });
    } else {
      // в цех и в 1С заказ уйдёт после подтверждения оплаты
      await this.notifications.toRoles(['ADMIN', 'MANAGER', 'ACCOUNTANT'], {
        title: `Заказ №${order.number} ждёт оплаты`,
        body: `${order.partner!.name} — ${total} сом на ${dto.deliveryDate}, ${PAYMENT_LABELS[method].toLowerCase()}. Неоплаченный резерв снимется в ${settings.paymentDeadline}`,
        orderId: order.id,
      });
    }
    return serializeOrder(order);
  }

  /** Бронь гостя кофейни: самовывоз сегодня или завтра, акция на кофе. */
  private async createReservation(user: AuthUser, dto: CreateOrderDto) {
    const branch = dto.branchId
      ? await this.prisma.branch.findFirst({ where: { id: dto.branchId, active: true } })
      : await this.prisma.branch.findFirst({ where: { active: true }, orderBy: { sortOrder: 'asc' } });
    if (!branch) throw new BadRequestException('Выберите филиал');
    const pickupAt = new Date(dto.pickupAt ?? '');
    const pickupError = checkPickup(pickupAt, branch);
    if (pickupError) throw new BadRequestException(pickupError);
    const method = dto.paymentMethod ?? 'CASH';
    if (!paymentAllowed(method, 'CAFE')) throw new BadRequestException('В кофейне можно оплатить по QR или наличными');

    const settings = await this.settings.get();
    const { lines, total: gross } = await this.priceItems(branch.priceTypeId, dto.items, branch.oneCWarehouseId);

    let discount = 0;
    let freeCoffees = 0;
    if (settings.promoEnabled) {
      const promo = applyCoffeePromo(lines, await this.coffeeCount(user.id), settings.promoEvery);
      discount = promo.discount;
      freeCoffees = promo.freeCount;
      for (const l of lines) l.freeQty = promo.free.get(l.productId) ?? 0;
    }
    const total = round2(gross - discount);
    const day = localNow(pickupAt).date;
    const twin = await this.recentTwin(user.id, total, lines);
    if (twin) return serializeOrder(twin);

    const order = await this.prisma.order.create({
      data: {
        channel: 'CAFE',
        branchId: branch.id,
        createdById: user.id,
        pickupAt,
        deliveryDate: toDbDate(day),
        deliveryAddress: `Самовывоз: ${branch.name}${branch.address ? `, ${branch.address}` : ''}`,
        deliveryLat: branch.lat,
        deliveryLng: branch.lng,
        comment: dto.comment,
        paymentMethod: method,
        total,
        discount,
        freeCoffees,
        items: { create: lines },
        history: {
          create: {
            to: 'NEW',
            userId: user.id,
            comment: `Бронь на ${localNow(pickupAt).time}, оплата: ${PAYMENT_LABELS[method]}${freeCoffees ? `, кофе в подарок: ${freeCoffees}` : ''}`,
          },
        },
      },
      include: orderInclude,
    });
    if (user.branchId !== branch.id) {
      await this.prisma.user.update({ where: { id: user.id }, data: { branchId: branch.id } });
    }
    await this.notifications.toRoles(['ADMIN', 'MANAGER', 'CASHIER'], {
      title: `Бронь №${order.number} — ${branch.name}`,
      body: `${user.name} заберёт в ${localNow(pickupAt).time}: ${total} сом, ${PAYMENT_LABELS[method].toLowerCase()}`,
      orderId: order.id,
    });
    return serializeOrder(order);
  }

  /** Заказы с учётом роли: партнёр — свои, цех и курьер — только «свои» статусы. */
  async list(user: AuthUser, f: OrderFilter) {
    const where: Prisma.OrderWhereInput = {
      status: Array.isArray(f.status) ? { in: f.status } : f.status,
      partnerId: f.partnerId,
      channel: f.channel,
      branchId: f.branchId,
      deliveryDate:
        f.dateFrom || f.dateTo
          ? {
              gte: f.dateFrom && isIsoDate(f.dateFrom) ? toDbDate(f.dateFrom) : undefined,
              lte: f.dateTo && isIsoDate(f.dateTo) ? toDbDate(f.dateTo) : undefined,
            }
          : undefined,
    };
    if (f.paid !== undefined) where.paidAt = f.paid ? { not: null } : null;
    if (f.awaiting) {
      where.status = 'NEW';
      where.confirmedAt = null;
    }
    if (f.search) {
      const n = Number(f.search);
      where.OR = [
        { partner: { name: { contains: f.search, mode: 'insensitive' } } },
        { createdBy: { name: { contains: f.search, mode: 'insensitive' } } },
        { createdBy: { phone: { contains: f.search } } },
        ...(Number.isInteger(n) ? [{ number: n }] : []),
      ];
    }
    const scoped = this.scope(user, where);
    const orders = await this.prisma.order.findMany({
      where: scoped,
      include: orderInclude,
      orderBy: [{ deliveryDate: 'desc' }, { number: 'desc' }],
      take: 300,
    });
    return orders.map(serializeOrder);
  }

  private scope(user: AuthUser, where: Prisma.OrderWhereInput): Prisma.OrderWhereInput {
    switch (user.role) {
      case 'ADMIN':
      case 'MANAGER':
      case 'ACCOUNTANT':
        return where;
      case 'CASHIER':
        return { AND: [where, { channel: 'CAFE' }] };
      case 'WORKSHOP':
        return { AND: [where, { channel: 'PARTNER', status: { in: WORKSHOP_STATUSES } }] };
      case 'COURIER':
        return { AND: [where, { channel: 'PARTNER', status: { in: COURIER_STATUSES } }] };
      default:
        if (user.partnerId) return { AND: [where, { partnerId: user.partnerId }] };
        return { AND: [where, { createdById: user.id }] };
    }
  }

  async get(user: AuthUser, id: string) {
    const order = await this.prisma.order.findFirst({
      where: this.scope(user, { id }),
      include: orderInclude,
    });
    if (!order) throw new NotFoundException('Заказ не найден');
    // кассиру и менеджеру — карта гостя: сколько штампов и что в подарок
    let guestLoyalty: ReturnType<typeof loyaltyCard> | null = null;
    if (order.channel === 'CAFE' && isStaff(user)) {
      const s = await this.settings.get();
      if (s.promoEnabled) guestLoyalty = loyaltyCard(await this.coffeeCount(order.createdById), s.promoEvery);
    }
    // долг партнёра по прошлым заказам (без этого): видят партнёр, менеджер, бухгалтер и курьер
    const partnerDebt = order.partnerId ? await this.debt(order.partnerId, order.id) : null;
    return {
      ...serializeOrder(order),
      guestLoyalty,
      partnerDebt,
      canSetFreeDelivery:
        order.channel === 'PARTNER' && !order.paidAt && !['REJECTED', 'CANCELLED', 'DELIVERED'].includes(order.status) && ['ADMIN', 'MANAGER'].includes(user.role),
      actions: allowedTransitions(order.status, user.role, order.channel),
      canConfirm: order.status === 'NEW' && !order.confirmedAt && canConfirm(user.role, order.channel),
      canMarkPaid:
        !order.paidAt &&
        !['REJECTED', 'CANCELLED', 'NEW'].includes(order.status) &&
        canConfirm(user.role, order.channel),
    };
  }

  /** Как оплатить: QR с суммой, реквизиты счёта. Видит покупатель и сотрудники. */
  async payment(user: AuthUser, id: string) {
    const order = await this.prisma.order.findFirst({ where: this.scope(user, { id }) });
    if (!order) throw new NotFoundException('Заказ не найден');
    const s = await this.settings.get();
    // к оплате — остаток (при частичной оплате часть уже пришла)
    const amount = round2(Number(order.total) - Number(order.paidAmount));
    // «QR с фиксированной суммой» — сумма заказа уже в QR; «частичный платёж» — простой QR, сумму вводит покупатель
    // сумма всегда вшита в QR: в MBank, О!Деньги и др. остаётся только нажать «Оплатить»
    const withAmount = order.paymentMethod !== 'PARTIAL';
    let qr: string | null = null;
    let qrImage: string | null = null;
    if (s.qrPayload) {
      try {
        qr = buildPaymentQr(s.qrPayload, amount, withAmount);
        qrImage = await QRCode.toDataURL(qr, { margin: 1, width: 640, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#FFFFFF' } });
      } catch (e) {
        this.logger.warn(`QR не собран: ${(e as Error).message}`);
      }
    }
    return {
      orderId: order.id,
      number: order.number,
      amount,
      method: order.paymentMethod,
      paidAt: order.paidAt,
      claimedAt: order.paymentClaimedAt,
      receiptUrl: order.receiptUrl,
      qr: qr ? { value: qr, image: qrImage, withAmount, recipient: s.companyName } : null,
      bank:
        s.bankAccount || s.bankName
          ? {
              name: s.bankName,
              recipient: s.bankRecipient ?? s.companyName,
              account: s.bankAccount,
              bik: s.bankBik,
              inn: s.bankInn,
              purpose: `Оплата заказа №${order.number}`,
            }
          : null,
    };
  }

  /** Покупатель меняет способ оплаты, пока не оплатил и не отправил чек. */
  async changePaymentMethod(user: AuthUser, id: string, method: string) {
    const order = await this.prisma.order.findFirst({ where: this.scope(user, { id }) });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (!paymentAllowed(method, order.channel)) throw new BadRequestException('Этот способ оплаты здесь не принимается');
    if (order.paidAt || order.confirmedAt) throw new BadRequestException('Заказ уже оплачен или подтверждён');
    if (order.paymentClaimedAt) throw new BadRequestException('Чек уже на проверке — дождитесь ответа');
    if (order.status === 'REJECTED' || order.status === 'CANCELLED') throw new BadRequestException('Заказ отменён');
    if (order.paymentMethod === method) return serializeOrder(await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude }));
    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        paymentMethod: method,
        history: { create: { from: order.status, to: order.status, userId: user.id, comment: `Способ оплаты: ${PAYMENT_LABELS[method as PaymentMethod]}` } },
      },
      include: orderInclude,
    });
    return serializeOrder(updated);
  }

  /** Покупатель сообщает, что оплатил по QR или переводом (можно с фото чека). */
  async claimPaid(user: AuthUser, id: string, receiptUrl?: string) {
    const order = await this.prisma.order.findFirst({ where: this.scope(user, { id }), include: { partner: true, createdBy: true } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (order.paidAt) throw new BadRequestException('Оплата уже подтверждена');
    if (order.status === 'REJECTED' || order.status === 'CANCELLED') throw new BadRequestException('Заказ отменён');
    // наличные и кредит: по QR можно погасить долг — когда кредит одобрен или заказ уже доставлен без оплаты
    const debtRepay =
      order.channel === 'PARTNER' &&
      ((order.paymentMethod === 'CREDIT' && !!order.confirmedAt) || (order.paymentMethod === 'CASH' && order.status === 'DELIVERED'));
    if (order.paymentMethod === 'CASH' && !debtRepay) throw new BadRequestException('Этот заказ оплачивается наличными при получении');
    if (order.paymentMethod === 'CREDIT' && !debtRepay) throw new BadRequestException('Кредит ещё не одобрен менеджером — оплачивать пока не нужно');
    // строго: без чека или скриншота перевода сотрудник не может сверить оплату
    if (!receiptUrl) throw new BadRequestException('Приложите чек или скриншот перевода из приложения банка');
    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        paymentClaimedAt: new Date(),
        receiptUrl,
        paymentIssue: null,
        history: {
          create: {
            from: order.status,
            to: order.status,
            userId: user.id,
            comment: order.paymentClaimedAt ? 'Покупатель заменил чек' : 'Покупатель оплатил и приложил чек',
          },
        },
      },
      include: orderInclude,
    });
    await this.notifications.toRoles(order.channel === 'CAFE' ? ['ADMIN', 'MANAGER', 'CASHIER'] : ['ADMIN', 'MANAGER', 'ACCOUNTANT'], {
      title: `Оплата по №${order.number} — проверьте`,
      body:
        order.paymentMethod === 'PARTIAL'
          ? `${buyerName(order)} оплатил часть заказа на ${Number(order.total)} сом, чек приложен. Сверьте сумму и подтвердите — остаток уйдёт в долг`
          : `${buyerName(order)} оплатил ${Number(order.total)} сом, чек приложен. Сверьте поступление и подтвердите заказ`,
      orderId: id,
    });
    return serializeOrder(updated);
  }

  /**
   * Админ/менеджер подтверждает заказ после оплаты (или принимает заказ «за наличные»).
   * После подтверждения: партнёрский заказ видит цех, товар списывается в 1С.
   */
  async confirm(user: AuthUser, id: string, dto: ConfirmDto = {}) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (!canConfirm(user.role, order.channel)) throw new ForbiddenException('Подтверждать заказы может админ или менеджер');
    if (order.status !== 'NEW' || order.confirmedAt) throw new BadRequestException('Заказ уже подтверждён или закрыт');

    const method = (dto.paymentMethod ?? order.paymentMethod ?? 'CASH') as PaymentMethod;
    if (!paymentAllowed(method, order.channel)) throw new BadRequestException('Этот способ оплаты здесь не принимается');
    // QR и перевод подтверждаем, когда деньги пришли; наличные — когда отдадут при выдаче/доставке;
    // частичная оплата — пришла часть (amount), остаток в долг; в кредит — вся сумма в долг
    const total = Number(order.total);
    const part = method === 'PARTIAL' && dto.amount != null ? round2(Math.min(Math.max(dto.amount, 0), total)) : null;
    const paidNow = dto.paid ?? (PREPAID_METHODS.includes(method) || (part != null && part >= total));
    // заказ после 20:00 ещё без резерва — подтверждение его принимает (если товар не разобрали)
    if (order.channel === 'PARTNER' && !order.reservedAt) await this.reserve(id, user);
    // товар мог закончиться, а подарок по акции — уже не положен (карта изменилась), пока бронь ждала
    await this.checkStockFor(id);
    await this.repromo(id);
    const now = new Date();
    // атомарно: двойное нажатие или два сотрудника сразу не создадут два списания в 1С
    const claimed = await this.prisma.order.updateMany({
      where: { id, status: 'NEW', confirmedAt: null },
      data: {
        status: 'PAID',
        confirmedAt: now,
        confirmedById: user.id,
        paymentMethod: method,
        paymentIssue: null,
        ...(paidNow ? { paidAt: now, paidById: user.id, paidAmount: total } : part != null ? { paidAmount: part } : {}),
      },
    });
    if (claimed.count !== 1) throw new BadRequestException('Заказ уже подтвердил другой сотрудник');
    const waitNote: Record<string, string> = {
      CASH: 'Подтверждён, оплата наличными при получении',
      CREDIT: `Подтверждён в кредит — ${total} сом в долг партнёра`,
      PARTIAL: part != null ? `Получено ${part} сом, остаток ${round2(total - part)} сом — в долг` : 'Подтверждён, частичная оплата — остаток в долг',
    };
    await this.prisma.orderStatusHistory.create({
      data: {
        orderId: id,
        from: 'NEW',
        to: 'PAID',
        userId: user.id,
        comment: dto.comment ?? (paidNow ? `Оплата получена: ${PAYMENT_LABELS[method]}` : (waitNote[method] ?? 'Подтверждён, ждём оплату')),
      },
    });
    const updated = await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude });
    await this.audit.log(user.id, 'order.confirm', 'Order', id, { paymentMethod: method, paid: paidNow });
    // списание в 1С
    await this.outbox.enqueueOrder(id, 'CUSTOMER_ORDER');

    if (order.channel === 'PARTNER') {
      await this.notifications.toUsers([order.createdById], {
        title: `Заказ №${order.number} подтверждён`,
        body: paidNow
          ? 'Оплата получена — заказ передан в цех'
          : method === 'CASH'
            ? 'Заказ передан в цех, оплата наличными при доставке'
            : 'Заказ передан в цех. Неоплаченная сумма записана в ваш долг',
        orderId: id,
      });
      await this.notifications.toRoles(['WORKSHOP'], {
        title: `Новый заказ №${order.number} в цех`,
        body: `${updated.partner?.name ?? ''} — на ${updated.deliveryDate.toISOString().slice(0, 10)}`,
        orderId: id,
      });
    } else {
      const at = order.pickupAt ? localNow(order.pickupAt).time : '';
      await this.notifications.toUsers([order.createdById], {
        title: `Бронь №${order.number} подтверждена`,
        body: `Ждём вас${at ? ` в ${at}` : ''} — ${updated.branch?.name ?? 'в кофейне'}`,
        orderId: id,
      });
    }
    return serializeOrder(updated);
  }

  /** Менеджер правит состав заказа по согласованию с клиентом. */
  async updateItems(user: AuthUser, id: string, items: OrderItemInput[], comment?: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: { items: true, partner: true, branch: true } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (!EDITABLE_STATUSES.includes(order.status)) {
      throw new BadRequestException('Состав можно менять только до начала производства');
    }
    if (order.confirmedAt) throw new BadRequestException('Заказ уже подтверждён и передан в 1С — состав менять нельзя');
    const priceTypeId =
      order.channel === 'CAFE' && order.branch
        ? order.branch.priceTypeId
        : await this.defaultPriceTypeId(order.partner?.priceTypeId ?? null);
    const priced = await this.priceItems(priceTypeId, items, await this.stock.warehouseFor(order));
    const lines = priced.lines;
    // доставка пересчитывается по новой сумме товаров (если менеджер не сделал её бесплатной)
    const deliveryFee = order.channel === 'PARTNER' ? deliveryFeeFor(priced.total, await this.settings.get(), order.freeDelivery) : 0;
    const total = round2(priced.total + deliveryFee);
    const updated = await this.prisma.$transaction(async (tx) => {
      // резерв пересчитывается: новый состав должен уместиться в остаток (без учёта этого же заказа)
      if (order.channel === 'PARTNER' && order.reservedAt) {
        await this.partnerStock.assertAvailable(tx, fromDbDate(order.deliveryDate), lines, id);
      }
      await tx.orderItem.deleteMany({ where: { orderId: id } });
      return tx.order.update({
        where: { id },
        data: {
          total,
          deliveryFee,
          discount: 0,
          freeCoffees: 0,
          items: { create: lines },
          history: {
            create: {
              from: order.status,
              to: order.status,
              userId: user.id,
              comment: comment ?? 'Состав заказа изменён',
            },
          },
        },
        include: orderInclude,
      });
    });
    // бронь кофейни: подарок по акции не теряем — пересчитываем по новому составу
    if (order.channel === 'CAFE') {
      await this.repromo(id);
      const fresh = await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude });
      Object.assign(updated, fresh);
    }
    await this.audit.log(user.id, 'order.edit_items', 'Order', id, {
      before: order.items.map((i) => ({ productId: i.productId, qty: Number(i.qty) })),
      after: lines.map((l) => ({ productId: l.productId, qty: l.qty })),
    });
    await this.notifications.toUsers([order.createdById], {
      title: `Заказ №${order.number} изменён`,
      body: `Менеджер скорректировал состав. Новая сумма: ${total} сом`,
      orderId: id,
    });
    return serializeOrder(updated);
  }

  /**
   * Нехватка в цеху (нет ингредиента): менеджер уменьшает позицию в уже принятом заказе или убирает её.
   * Работает и после подтверждения — до отгрузки. Сумма и доставка пересчитываются, партнёр получает уведомление.
   * В 1С изменённый состав уйдёт документом реализации при отгрузке.
   */
  async shortage(user: AuthUser, id: string, productId: string, qty: number, reason?: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: { items: true } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (order.channel !== 'PARTNER') throw new BadRequestException('Только для заказов партнёров');
    if (['SHIPPED', 'DELIVERED', 'REJECTED', 'CANCELLED'].includes(order.status)) {
      throw new BadRequestException('Заказ уже отгружен или закрыт — состав менять нельзя');
    }
    const item = order.items.find((i) => i.productId === productId);
    if (!item) throw new BadRequestException('Этой позиции нет в заказе');
    const was = Number(item.qty);
    if (!(qty >= 0) || qty >= was) throw new BadRequestException(`Новое количество должно быть меньше ${was}`);
    if (qty === 0 && order.items.length === 1) {
      throw new BadRequestException('Это единственная позиция — отклоните заказ целиком');
    }
    const price = Number(item.price);
    const itemsTotal = round2(order.items.reduce((s, i) => s + (i.id === item.id ? qty * price : Number(i.sum)), 0));
    const deliveryFee = deliveryFeeFor(itemsTotal, await this.settings.get(), order.freeDelivery);
    const total = round2(itemsTotal + deliveryFee);
    const overpaid = order.paidAt ? round2(Number(order.paidAmount) - total) : 0;
    const why = reason?.trim() || 'нет ингредиента в цеху';
    const change = qty === 0 ? `«${item.name}» убран из заказа` : `«${item.name}»: ${was} → ${qty} ${item.unit}`;
    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        total,
        deliveryFee,
        items:
          qty === 0
            ? { delete: { id: item.id } }
            : { update: { where: { id: item.id }, data: { qty, sum: round2(qty * price) } } },
        history: {
          create: {
            from: order.status,
            to: order.status,
            userId: user.id,
            comment: `${change} (${why}). Новая сумма ${total} сом${overpaid > 0 ? `. Переплата ${overpaid} сом — вернуть или зачесть` : ''}`,
          },
        },
      },
      include: orderInclude,
    });
    await this.audit.log(user.id, 'order.shortage', 'Order', id, { productId, was, now: qty, reason: why });
    await this.notifications.toUsers([order.createdById], {
      title: `Заказ №${order.number}: изменение`,
      body: `${change} — ${why}. Новая сумма: ${total} сом${overpaid > 0 ? `. Переплату ${overpaid} сом вернём или зачтём` : ''}`,
      orderId: id,
    });
    return serializeOrder(updated);
  }

  async changeStatus(user: AuthUser, id: string, dto: StatusDto) {
    const order = await this.prisma.order.findFirst({ where: this.scope(user, { id }) });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (!canTransition(order.status, dto.status, user.role, order.channel)) {
      throw new ForbiddenException(
        `Нельзя перевести заказ из «${ORDER_STATUS_LABELS[order.status]}» в «${ORDER_STATUS_LABELS[dto.status]}»`,
      );
    }
    if ((dto.status === 'REJECTED' || (dto.status === 'CANCELLED' && isStaff(user))) && !dto.comment) {
      throw new BadRequestException('Укажите причину');
    }
    return this.transition(order.id, dto.status, user, dto);
  }

  /** Отметить, что деньги получены (наличные при доставке/выдаче или запоздалый перевод). */
  async markPaid(user: AuthUser, id: string, paymentMethod?: string, comment?: string, amount?: number) {
    const order = await this.prisma.order.findFirst({ where: this.scope(user, { id }) });
    if (!order) throw new NotFoundException('Заказ не найден');
    // кассир отмечает оплату только броней кофейни, оптовые заказы — админ, менеджер, бухгалтер
    if (!canConfirm(user.role, order.channel)) throw new ForbiddenException('Отмечать оплату может админ, менеджер или бухгалтер');
    if (order.status === 'REJECTED' || order.status === 'CANCELLED') {
      throw new BadRequestException('Заказ отменён — оплату отметить нельзя');
    }
    if (order.paidAt) throw new BadRequestException('Оплата уже отмечена');
    const method = paymentMethod && paymentAllowed(paymentMethod, order.channel) ? paymentMethod : undefined;
    const total = Number(order.total);
    const left = round2(total - Number(order.paidAmount));
    // пришла только часть долга по заказу: копим paidAmount, заказ остаётся неоплаченным
    const partial = amount != null && amount > 0 && amount < left;
    // неподтверждённый заказ — подтверждаем вместе с оплатой
    if (order.status === 'NEW' && !order.confirmedAt) {
      if (partial) return this.confirm(user, id, { paymentMethod: 'PARTIAL', amount: round2(Number(order.paidAmount) + amount), comment });
      return this.confirm(user, id, { paymentMethod: method as PaymentMethod | undefined, paid: true, comment });
    }
    if (partial) {
      const paidAmount = round2(Number(order.paidAmount) + amount);
      const claimed = await this.prisma.order.updateMany({
        where: { id, paidAt: null, paidAmount: order.paidAmount },
        data: { paidAmount, paymentIssue: null },
      });
      if (claimed.count !== 1) throw new BadRequestException('Оплату только что отметил другой сотрудник — обновите заказ');
      await this.prisma.orderStatusHistory.create({
        data: {
          orderId: id,
          from: order.status,
          to: order.status,
          userId: user.id,
          comment: comment || `Получено ${amount} сом, осталось ${round2(total - paidAmount)} сом`,
        },
      });
      await this.audit.log(user.id, 'order.paid_part', 'Order', id, { amount, paidAmount });
      await this.notifications.toUsers([order.createdById], {
        title: `Заказ №${order.number}`,
        body: `Получено ${amount} сом. Осталось оплатить ${round2(total - paidAmount)} сом`,
        orderId: id,
      });
      return serializeOrder(await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude }));
    }
    // атомарно: повторное нажатие не создаст вторую отметку
    const claimed = await this.prisma.order.updateMany({
      where: { id, paidAt: null },
      data: {
        paidAt: new Date(),
        paidById: user.id,
        paidAmount: total,
        paymentMethod: method ?? order.paymentMethod ?? 'CASH',
        paymentIssue: null,
      },
    });
    if (claimed.count !== 1) throw new BadRequestException('Оплата уже отмечена');
    await this.prisma.orderStatusHistory.create({
      data: { orderId: id, from: order.status, to: order.status, userId: user.id, comment: comment || 'Оплата получена' },
    });
    const updated = await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude });
    await this.audit.log(user.id, 'order.paid', 'Order', id, { paymentMethod: method ?? null });
    await this.notifications.toUsers([order.createdById], {
      title: `Заказ №${order.number}`,
      body: 'Оплата получена. Спасибо!',
      orderId: id,
    });
    return serializeOrder(updated);
  }

  /**
   * Долг партнёра (дебиторка): подтверждённые, но не оплаченные полностью заказы — остаток к оплате.
   * Сюда попадают «в кредит», недоплата при частичной оплате и наличные, которые ещё не получены.
   */
  async debt(partnerId: string, exceptOrderId?: string) {
    const rows = await this.prisma.order.findMany({
      where: {
        partnerId,
        status: { in: CONFIRMED_STATUSES },
        paidAt: null,
        ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}),
      },
      select: { id: true, number: true, total: true, paidAmount: true, deliveryDate: true, paymentMethod: true },
      orderBy: { deliveryDate: 'asc' },
    });
    const orders = rows
      .map((o) => ({
        id: o.id,
        number: o.number,
        deliveryDate: fromDbDate(o.deliveryDate),
        paymentMethod: o.paymentMethod,
        due: round2(Number(o.total) - Number(o.paidAmount)),
      }))
      .filter((o) => o.due > 0);
    return { total: round2(orders.reduce((s, o) => s + o.due, 0)), orders };
  }

  async debtFor(user: AuthUser, partnerId?: string) {
    if (user.partnerId && !isStaff(user)) return this.debt(user.partnerId);
    if (!partnerId) throw new BadRequestException('Укажите партнёра');
    return this.debt(partnerId);
  }

  /**
   * Кабинет партнёра: долг, покупки за месяц и за 6 месяцев, средний чек, топ товаров за 90 дней,
   * ближайшие поставки по дням. Партнёр — свой, сотрудники — по partnerId.
   */
  async partnerSummary(user: AuthUser, partnerId?: string) {
    const pid = user.partnerId && !isStaff(user) ? user.partnerId : partnerId;
    if (!pid) throw new BadRequestException('Укажите партнёра');
    const { date: today } = localNow();
    const monthKey = (d: string) => d.slice(0, 7);
    const months: string[] = [];
    {
      let y = Number(today.slice(0, 4));
      let m = Number(today.slice(5, 7));
      for (let i = 0; i < 6; i++) {
        months.unshift(`${y}-${String(m).padStart(2, '0')}`);
        m -= 1;
        if (m === 0) {
          m = 12;
          y -= 1;
        }
      }
    }
    const from = `${months[0]}-01`;
    const top90 = addDays(today, -90);
    const [done, active, debt, awaiting] = await Promise.all([
      this.prisma.order.findMany({
        where: { partnerId: pid, status: { in: CONFIRMED_STATUSES }, deliveryDate: { gte: toDbDate(from) } },
        select: {
          total: true,
          deliveryFee: true,
          deliveryDate: true,
          paidAt: true,
          items: { select: { productId: true, name: true, unit: true, qty: true, sum: true, product: { select: { photoUrl: true } } } },
        },
      }),
      this.prisma.order.findMany({
        where: { partnerId: pid, status: { in: ['NEW', 'APPROVED', 'PAID', 'IN_PRODUCTION', 'READY', 'SHIPPED'] }, deliveryDate: { gte: toDbDate(today) } },
        select: { id: true, number: true, status: true, total: true, deliveryDate: true, paidAt: true, paymentMethod: true },
        orderBy: [{ deliveryDate: 'asc' }, { number: 'asc' }],
      }),
      this.debt(pid),
      this.prisma.order.count({ where: { partnerId: pid, status: 'NEW', confirmedAt: null } }),
    ]);

    const byMonth = months.map((m) => {
      const list = done.filter((o) => monthKey(fromDbDate(o.deliveryDate)) === m);
      return { month: m, total: round2(list.reduce((s, o) => s + Number(o.total), 0)), orders: list.length };
    });
    const cur = byMonth[byMonth.length - 1];
    const prev = byMonth[byMonth.length - 2];
    const curList = done.filter((o) => monthKey(fromDbDate(o.deliveryDate)) === cur.month);
    const paidThisMonth = round2(curList.filter((o) => o.paidAt).reduce((s, o) => s + Number(o.total), 0));
    const deliveryThisMonth = round2(curList.reduce((s, o) => s + Number(o.deliveryFee), 0));

    const top = new Map<string, { productId: string; name: string; unit: string; qty: number; sum: number; photoUrl: string | null; orders: number }>();
    for (const o of done) {
      if (fromDbDate(o.deliveryDate) < top90) continue;
      for (const i of o.items) {
        const t = top.get(i.productId) ?? { productId: i.productId, name: i.name, unit: i.unit, qty: 0, sum: 0, photoUrl: i.product.photoUrl, orders: 0 };
        t.qty = Math.round((t.qty + Number(i.qty)) * 1000) / 1000;
        t.sum = round2(t.sum + Number(i.sum));
        t.orders += 1;
        top.set(i.productId, t);
      }
    }

    const days = new Map<string, { date: string; orders: number; total: number; items: { id: string; number: number; status: OrderStatus; total: number; paid: boolean; paymentMethod: string | null }[] }>();
    for (const o of active) {
      const d = fromDbDate(o.deliveryDate);
      const day = days.get(d) ?? { date: d, orders: 0, total: 0, items: [] };
      day.orders += 1;
      day.total = round2(day.total + Number(o.total));
      day.items.push({ id: o.id, number: o.number, status: o.status, total: Number(o.total), paid: !!o.paidAt, paymentMethod: o.paymentMethod });
      days.set(d, day);
    }

    return {
      today,
      debt,
      awaitingApproval: awaiting,
      month: {
        month: cur.month,
        total: cur.total,
        orders: cur.orders,
        avgCheck: cur.orders ? round2(cur.total / cur.orders) : 0,
        paid: paidThisMonth,
        delivery: deliveryThisMonth,
        prevTotal: prev.total,
        /** изменение к прошлому месяцу, % (null — в прошлом месяце не было покупок) */
        change: prev.total > 0 ? Math.round(((cur.total - prev.total) / prev.total) * 100) : null,
      },
      byMonth,
      topProducts: [...top.values()].sort((a, b) => b.sum - a.sum).slice(0, 8),
      upcoming: [...days.values()].slice(0, 7),
    };
  }

  /** Менеджер делает доставку бесплатной или возвращает правило «250 сом до 3000». */
  async setFreeDelivery(user: AuthUser, id: string, free: boolean) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: { items: true } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (order.channel !== 'PARTNER') throw new BadRequestException('Доставка есть только у заказов партнёров');
    if (order.paidAt) throw new BadRequestException('Заказ уже оплачен — сумму не изменить');
    if (['REJECTED', 'CANCELLED', 'DELIVERED'].includes(order.status)) throw new BadRequestException('Заказ уже закрыт');
    const itemsTotal = round2(order.items.reduce((s, i) => s + Number(i.sum), 0) - Number(order.discount));
    const deliveryFee = deliveryFeeFor(itemsTotal, await this.settings.get(), free);
    const total = round2(itemsTotal + deliveryFee);
    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        freeDelivery: free,
        deliveryFee,
        total,
        history: {
          create: {
            from: order.status,
            to: order.status,
            userId: user.id,
            comment: free ? 'Менеджер сделал доставку бесплатной' : deliveryFee > 0 ? `Доставка платная: ${deliveryFee} сом` : 'Доставка бесплатная по сумме заказа',
          },
        },
      },
      include: orderInclude,
    });
    await this.audit.log(user.id, 'order.free_delivery', 'Order', id, { free, deliveryFee });
    if (Number(order.deliveryFee) !== deliveryFee) {
      await this.notifications.toUsers([order.createdById], {
        title: `Заказ №${order.number}`,
        body: deliveryFee === 0 ? `Доставка бесплатно. Сумма заказа: ${total} сом` : `Доставка ${deliveryFee} сом. Сумма заказа: ${total} сом`,
        orderId: id,
      });
    }
    return serializeOrder(updated);
  }

  /** Резерв товара под заказ партнёра (под блокировкой даты). Кто-то успел раньше — понятная ошибка. */
  private async reserve(id: string, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const o = await tx.order.findUniqueOrThrow({ where: { id }, include: { items: true } });
      if (o.reservedAt) return;
      await this.partnerStock.assertAvailable(
        tx,
        fromDbDate(o.deliveryDate),
        o.items.map((i) => ({ productId: i.productId, name: i.name, qty: Number(i.qty) })),
        id,
      );
      await tx.order.update({
        where: { id },
        data: {
          reservedAt: new Date(),
          history: { create: { from: o.status, to: o.status, userId: user.id, comment: 'Заказ принят — товар зарезервирован' } },
        },
      });
    });
  }

  /** Менеджер принимает заказ, оформленный после 20:00: товар резервируется, партнёр может оплачивать. */
  async accept(user: AuthUser, id: string) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (order.channel !== 'PARTNER') throw new BadRequestException('Принимать так можно только заказы партнёров');
    if (order.status !== 'NEW') throw new BadRequestException('Заказ уже обработан');
    if (order.reservedAt) throw new BadRequestException('Заказ уже принят');
    await this.reserve(id, user);
    await this.audit.log(user.id, 'order.accept', 'Order', id);
    const s = await this.settings.get();
    await this.notifications.toUsers([order.createdById], {
      title: `Заказ №${order.number} принят`,
      body: order.paidAt ? 'Товар зарезервирован' : `Товар зарезервирован. Оплатите до ${s.paymentDeadline}, иначе резерв снимется`,
      orderId: id,
    });
    return serializeOrder(await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude }));
  }

  /**
   * Неоплаченный резерв партнёра не держим вечно: на завтра — снимаем в paymentDeadline (21:00),
   * на прошедшие даты — сразу. Заказ, по которому прислали чек, не трогаем — его проверяет сотрудник.
   * Заказы после 20:00, которые менеджер так и не принял до дня доставки, тоже снимаются.
   */
  async expireUnpaidPartner(now = new Date()) {
    const s = await this.settings.get();
    const local = localNow(now);
    const tomorrow = addDays(local.date, 1);
    const lastDay = local.time >= s.paymentDeadline ? tomorrow : local.date;
    const stale = await this.prisma.order.findMany({
      where: {
        channel: 'PARTNER',
        status: 'NEW',
        confirmedAt: null,
        paidAt: null,
        paymentClaimedAt: null,
        OR: [
          { reservedAt: { not: null }, deliveryDate: { lte: toDbDate(lastDay) } },
          { reservedAt: null, deliveryDate: { lte: toDbDate(local.date) } },
        ],
      },
      select: { id: true, reservedAt: true },
    });
    for (const o of stale) {
      await this.transition(o.id, 'CANCELLED', null, {
        comment: o.reservedAt ? `Не оплачен до ${s.paymentDeadline} — резерв снят, товар вернулся в продажу` : 'Заказ после отсечки не приняли вовремя',
      });
    }
    if (stale.length) this.logger.log(`Снято неоплаченных заказов партнёров: ${stale.length}`);
    return stale.length;
  }

  /**
   * Сотрудник не нашёл деньги по чеку: заказ снова ждёт оплаты, покупатель видит причину
   * и может приложить другой чек. Подтверждённые и оплаченные заказы так не откатываются.
   */
  async rejectPayment(user: AuthUser, id: string, reason: string) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException('Заказ не найден');
    if (!canConfirm(user.role, order.channel)) throw new ForbiddenException('Проверять оплату может админ, менеджер или бухгалтер');
    if (order.paidAt) throw new BadRequestException('Оплата уже отмечена');
    if (!order.paymentClaimedAt) throw new BadRequestException('Покупатель ещё не сообщал об оплате');
    const text = reason.trim();
    if (text.length < 3) throw new BadRequestException('Напишите, что не так с оплатой');
    const claimed = await this.prisma.order.updateMany({
      where: { id, paidAt: null, paymentClaimedAt: { not: null } },
      data: { paymentClaimedAt: null, paymentIssue: text },
    });
    if (claimed.count !== 1) throw new BadRequestException('Оплату уже проверил другой сотрудник');
    await this.prisma.orderStatusHistory.create({
      data: { orderId: id, from: order.status, to: order.status, userId: user.id, comment: `Оплата не найдена: ${text}` },
    });
    await this.audit.log(user.id, 'order.payment_rejected', 'Order', id, { reason: text });
    await this.notifications.toUsers([order.createdById], {
      title: `Оплата по №${order.number} не найдена`,
      body: `${text}. Проверьте перевод и приложите чек ещё раз`,
      orderId: id,
    });
    return serializeOrder(await this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude }));
  }

  /**
   * Применяет смену статуса со всеми последствиями: история, поля оплаты/доставки,
   * очередь в 1С, уведомления. Используется и сводной накладной.
   */
  async transition(
    orderId: string,
    to: OrderStatus,
    /** null — действие системы (например, автоотмена брони) */
    user: AuthUser | null,
    extra: { comment?: string; productionSheetId?: string; receivedBy?: string; cashReceived?: boolean } = {},
  ) {
    const now = new Date();
    const uid = user?.id ?? null;
    const before = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const data: Prisma.OrderUpdateInput = {
      status: to,
      history: { create: { from: before.status, to, userId: uid, comment: extra.comment } },
    };
    if (to === 'REJECTED' || to === 'CANCELLED') data.rejectReason = extra.comment;
    if (to === 'IN_PRODUCTION' && extra.productionSheetId) {
      data.productionSheet = { connect: { id: extra.productionSheetId } };
    }
    if (to === 'SHIPPED') {
      data.shippedAt = now;
      if (user?.role === 'COURIER') data.courier = { connect: { id: user.id } };
    }
    if (to === 'DELIVERED') {
      data.deliveredAt = now;
      if (extra.receivedBy) data.receivedBy = extra.receivedBy;
      // наличные: при выдаче гостю или доставке партнёру деньги получены
      if (!before.paidAt && before.paymentMethod === 'CASH' && (before.channel === 'CAFE' || extra.cashReceived)) {
        data.paidAt = now;
        data.paidById = uid;
      }
    }

    const order = await this.prisma.order.update({ where: { id: orderId }, data, include: orderInclude });
    await this.audit.log(uid, `order.${to.toLowerCase()}`, 'Order', orderId, {
      from: before.status,
      comment: extra.comment ?? null,
    });

    if (to === 'SHIPPED' || (to === 'DELIVERED' && order.channel === 'CAFE')) await this.outbox.enqueueOrder(orderId, 'SALE');
    // подтверждённый заказ уже списан в 1С — отменяем списание
    if ((to === 'CANCELLED' || to === 'REJECTED') && before.confirmedAt) await this.outbox.enqueueOrder(orderId, 'CANCEL');

    await this.notifyStatus(order, to, extra.comment);
    if (to === 'READY' && order.channel === 'PARTNER') {
      await this.notifications.toRoles(['COURIER'], {
        title: `Заказ №${order.number} готов`,
        body: `${buyerName(order)}: ${order.deliveryAddress}`,
        orderId,
      });
    }
    return serializeOrder(order);
  }

  private notifyStatus(order: { id: string; number: number; channel: OrderChannel; createdById: string; branch: { name: string } | null }, to: OrderStatus, comment?: string) {
    const cafe = order.channel === 'CAFE';
    const texts: Partial<Record<OrderStatus, string>> = {
      IN_PRODUCTION: 'Мы уже готовим ваш заказ',
      READY: cafe ? `Готово! Можно забирать${order.branch ? ` — ${order.branch.name}` : ''}` : 'Заказ готов к отгрузке',
      SHIPPED: 'Курьер уже в пути — следите на карте',
      DELIVERED: cafe ? 'Приятного аппетита! Будем рады видеть снова' : 'Заказ доставлен. Приятного аппетита!',
      REJECTED: `Заказ отклонён${comment ? `: ${comment}` : ''}`,
      CANCELLED: `Заказ отменён${comment ? `: ${comment}` : ''}`,
    };
    const body = texts[to];
    if (!body) return;
    return this.notifications.toUsers([order.createdById], {
      title: `${cafe ? 'Бронь' : 'Заказ'} №${order.number}`,
      body,
      orderId: order.id,
    });
  }

  /** Неоплаченные брони, которые не забрали до закрытия филиала, снимаем. Оплаченные оставляем — разберётся менеджер. */
  async expireReservations(now = new Date()) {
    const today = localNow(now);
    const stale = await this.prisma.order.findMany({
      where: {
        channel: 'CAFE',
        status: { in: ['NEW', 'PAID', 'READY'] },
        paidAt: null,
        // гость сообщил, что оплатил по QR, — такую бронь не снимаем, пусть проверит менеджер
        paymentClaimedAt: null,
        deliveryDate: { lte: toDbDate(today.date) },
      },
      include: { branch: true },
    });
    let n = 0;
    for (const o of stale) {
      const day = o.deliveryDate.toISOString().slice(0, 10);
      const closes = localToDate(day, o.branch ? hoursOn(o.branch, day).closesAt : '22:00');
      // через час после закрытия
      if (now.getTime() < closes.getTime() + 60 * 60_000) continue;
      // отменяет система, а не конкретный сотрудник
      await this.transition(o.id, 'CANCELLED', null, { comment: 'Бронь не забрали — снята автоматически после закрытия' });
      n++;
    }
    if (n) this.logger.log(`Снято броней, которые не забрали: ${n}`);
    return n;
  }
}
