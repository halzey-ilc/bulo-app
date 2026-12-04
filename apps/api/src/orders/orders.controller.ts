import { Body, Controller, Get, Param, Patch, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { OrderChannel, OrderStatus } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { CurrentUser, Public, Roles } from '../common/decorators';
import { SettingsService } from '../common/settings.service';
import { photoUpload, publicUrl } from '../common/upload';
import { ConfirmDto, CreateOrderDto, FreeDeliveryDto, ShortageDto, PaymentDto, StatusDto, UpdateItemsDto, RejectPaymentDto, PaymentMethodDto } from './order-dto';
import { earliestDeliveryDate, isLateOrder } from './order-rules';
import { OrdersService } from './orders.service';

@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly settings: SettingsService,
  ) {}

  /** Правила оформления для корзины: ближайшая дата, отсечка, минимальная сумма. */
  @Get('rules')
  @Public()
  async rules() {
    const s = await this.settings.get();
    return {
      cutoffTime: s.cutoffTime,
      minOrderSum: Number(s.minOrderSum),
      earliestDeliveryDate: earliestDeliveryDate(s.cutoffTime),
      /** сейчас после отсечки: новый заказ ждёт решения менеджера */
      late: isLateOrder(s.cutoffTime),
      paymentDeadline: s.paymentDeadline,
      promo: { enabled: s.promoEnabled, every: s.promoEvery },
      payment: { qr: !!s.qrPayload, bank: !!(s.bankAccount || s.bankName) },
      delivery: { fee: Number(s.deliveryFee), freeFrom: Number(s.freeDeliveryFrom) },
    };
  }

  /** Долг партнёра (дебиторка): партнёр — свой, сотрудники — по partnerId. */
  @Get('debt')
  @Roles('PARTNER', 'ADMIN', 'MANAGER', 'ACCOUNTANT', 'COURIER')
  debt(@CurrentUser() user: AuthUser, @Query('partnerId') partnerId?: string) {
    return this.orders.debtFor(user, partnerId);
  }

  /** Кабинет партнёра: долг, покупки по месяцам, топ товаров, ближайшие поставки. */
  @Get('summary')
  @Roles('PARTNER', 'CLIENT', 'ADMIN', 'MANAGER', 'ACCOUNTANT')
  summary(@CurrentUser() user: AuthUser, @Query('partnerId') partnerId?: string) {
    return this.orders.partnerSummary(user, partnerId);
  }

  @Post()
  @Roles('PARTNER', 'GUEST', 'CLIENT')
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateOrderDto) {
    return this.orders.create(user, dto);
  }

  /** Карта гостя «7-й кофе бесплатно». */
  @Get('loyalty')
  @Roles('PARTNER', 'GUEST', 'CLIENT')
  loyalty(@CurrentUser() user: AuthUser) {
    return this.orders.loyalty(user);
  }

  /**
   * Список заказов. Партнёр видит свои, сотрудники — по своей роли.
   * status можно передать через запятую: status=READY,SHIPPED; paid=true|false — по оплате;
   * channel=CAFE|PARTNER; awaiting=true — ждут подтверждения.
   */
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query('status') status?: string,
    @Query('partnerId') partnerId?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('search') search?: string,
    @Query('paid') paid?: string,
    @Query('channel') channel?: string,
    @Query('branchId') branchId?: string,
    @Query('awaiting') awaiting?: string,
  ) {
    const statuses = status?.split(',').filter(Boolean) as OrderStatus[] | undefined;
    return this.orders.list(user, {
      status: statuses && statuses.length > 1 ? statuses : statuses?.[0],
      partnerId,
      dateFrom,
      dateTo,
      search,
      paid: paid === 'true' ? true : paid === 'false' ? false : undefined,
      channel: channel === 'CAFE' || channel === 'PARTNER' ? (channel as OrderChannel) : undefined,
      branchId,
      awaiting: awaiting === 'true',
    });
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.orders.get(user, id);
  }

  /** Как оплатить: QR с суммой и реквизиты расчётного счёта. */
  @Get(':id/payment')
  payment(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.orders.payment(user, id);
  }

  /** «Я оплатил» — по желанию с фото чека (multipart, поле file). */
  @Post(':id/paid')
  @Roles('PARTNER', 'GUEST', 'CLIENT')
  @UseInterceptors(photoUpload)
  claimPaid(@CurrentUser() user: AuthUser, @Param('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    return this.orders.claimPaid(user, id, file ? publicUrl(file.filename) : undefined);
  }

  /** Подтвердить заказ после оплаты: дальше цех и списание в 1С. */
  @Post(':id/confirm')
  @Roles('ADMIN', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  confirm(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ConfirmDto) {
    return this.orders.confirm(user, id, dto);
  }

  @Patch(':id/items')
  @Roles('ADMIN', 'MANAGER')
  updateItems(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateItemsDto) {
    return this.orders.updateItems(user, id, dto.items, dto.comment);
  }

  @Post(':id/status')
  changeStatus(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: StatusDto) {
    return this.orders.changeStatus(user, id, dto);
  }

  /** Покупатель выбирает другой способ оплаты (до оплаты). */
  @Post(':id/payment-method')
  @Roles('PARTNER', 'GUEST', 'CLIENT')
  changePaymentMethod(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: PaymentMethodDto) {
    return this.orders.changePaymentMethod(user, id, dto.paymentMethod);
  }

  /** Заказ после 20:00: менеджер принимает — товар резервируется (если его ещё не разобрали). */
  @Post(':id/accept')
  @Roles('ADMIN', 'MANAGER')
  accept(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.orders.accept(user, id);
  }

  /** Менеджер делает доставку бесплатной (или возвращает платную по правилу 3000 сом). */
  @Post(':id/free-delivery')
  @Roles('ADMIN', 'MANAGER')
  setFreeDelivery(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: FreeDeliveryDto) {
    return this.orders.setFreeDelivery(user, id, dto.free);
  }

  /** Нехватка в цеху: менеджер уменьшает или убирает позицию в принятом заказе. */
  @Post(':id/shortage')
  @Roles('ADMIN', 'MANAGER')
  shortage(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ShortageDto) {
    return this.orders.shortage(user, id, dto.productId, dto.qty, dto.reason);
  }

  /** Оплата по чеку не найдена: заказ снова ждёт оплаты, покупатель видит причину. */
  @Post(':id/payment/reject')
  @Roles('ADMIN', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  rejectPayment(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: RejectPaymentDto) {
    return this.orders.rejectPayment(user, id, dto.reason);
  }

  /** Деньги получены (наличные при доставке/выдаче, запоздалый перевод). */
  @Post(':id/payment')
  @Roles('ADMIN', 'MANAGER', 'ACCOUNTANT', 'CASHIER')
  markPaid(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: PaymentDto) {
    return this.orders.markPaid(user, id, dto.paymentMethod, dto.comment, dto.amount);
  }
}
