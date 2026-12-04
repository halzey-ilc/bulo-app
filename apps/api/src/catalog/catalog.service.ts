import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthUser, canSeePrices, isStaff } from '../common/auth-user';
import { PrismaService } from '../common/prisma.service';
import { isIsoDate } from '../common/dates';
import { PartnerStockService } from '../common/partner-stock';
import { SettingsService } from '../common/settings.service';
import { StockService } from '../common/stock.service';
import { earliestDeliveryDate } from '../orders/order-rules';

const productInclude = { category: true, prices: true } satisfies Prisma.ProductInclude;
type ProductWithPrices = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

/**
 * Чьими глазами смотрим каталог.
 * cafe — меню филиала с его ценами (видят все, даже без входа);
 * partner — оптовый каталог по типу цен партнёра (цены только одобренным).
 */
export interface CatalogView {
  mode: 'cafe' | 'partner';
  priceTypeId: string | null;
  branchId: string | null;
  warehouseId: string | null;
  showPrices: boolean;
  /** партнёрский каталог: остаток на эту дату доставки */
  date?: string;
}

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly partnerStock: PartnerStockService,
    private readonly settings: SettingsService,
  ) {}

  /** Тип цен партнёра: индивидуальный у контрагента или тип по умолчанию. */
  async priceTypeIdFor(user?: AuthUser | null): Promise<string | null> {
    if (user?.partner?.priceTypeId) return user.partner.priceTypeId;
    const def = await this.prisma.priceType.findFirst({ where: { isDefault: true } });
    return def?.id ?? null;
  }

  async view(user: AuthUser | undefined, branchId?: string): Promise<CatalogView> {
    const partnerView = !branchId && (!!user?.partnerId || (isStaff(user) && user?.role !== 'CASHIER'));
    if (partnerView) {
      return {
        mode: 'partner',
        priceTypeId: await this.priceTypeIdFor(user),
        branchId: null,
        warehouseId: null,
        showPrices: canSeePrices(user),
      };
    }
    const branch =
      (branchId && (await this.prisma.branch.findFirst({ where: { id: branchId } }))) ||
      (user?.branchId && (await this.prisma.branch.findFirst({ where: { id: user.branchId, active: true } }))) ||
      (await this.prisma.branch.findFirst({ where: { active: true }, orderBy: { sortOrder: 'asc' } }));
    return {
      mode: 'cafe',
      priceTypeId: branch?.priceTypeId ?? null,
      branchId: branch?.id ?? null,
      warehouseId: branch?.oneCWarehouseId ?? null,
      showPrices: true,
    };
  }

  /** Категории; для покупателя — только те, где есть товары с ценой в его каталоге. */
  async categories(includeHidden = false, view?: CatalogView) {
    const productWhere: Prisma.ProductWhereInput = includeHidden
      ? {}
      : { visible: true, ...(view?.priceTypeId ? { prices: { some: { priceTypeId: view.priceTypeId } } } : {}) };
    const cats = await this.prisma.category.findMany({
      where: includeHidden ? {} : { visible: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { products: { where: productWhere } } } },
    });
    return includeHidden ? cats : cats.filter((c) => c._count.products > 0);
  }

  async products(
    user: AuthUser | undefined,
    q: { categoryId?: string; search?: string; isNew?: boolean; branchId?: string; date?: string },
  ) {
    const view = await this.dated(await this.view(user, q.branchId), q.date);
    const items = await this.prisma.product.findMany({
      where: {
        visible: true,
        category: { visible: true },
        categoryId: q.categoryId || undefined,
        isNew: q.isNew || undefined,
        name: q.search ? { contains: q.search, mode: 'insensitive' } : undefined,
        // товар есть в этом каталоге, только если у него есть цена этого типа
        ...(view.priceTypeId ? { prices: { some: { priceTypeId: view.priceTypeId } } } : { id: '__none__' }),
      },
      include: productInclude,
      orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
    return this.withPrices(items, view);
  }

  /** Партнёрский каталог показывает остаток на дату доставки (по умолчанию — ближайшую, завтра). */
  private async dated(view: CatalogView, date?: string): Promise<CatalogView> {
    if (view.mode !== 'partner') return view;
    return { ...view, date: date && isIsoDate(date) ? date : earliestDeliveryDate((await this.settings.get()).cutoffTime) };
  }

  async product(user: AuthUser | undefined, id: string, branchId?: string, date?: string) {
    const p = await this.prisma.product.findFirst({
      where: { id, visible: true },
      include: productInclude,
    });
    if (!p) throw new NotFoundException('Товар не найден');
    return (await this.withPrices([p], await this.dated(await this.view(user, branchId), date)))[0];
  }

  /** Подставляет цену по типу цен и свободный остаток; анонимам в оптовом каталоге — price: null. */
  private async withPrices(items: ProductWithPrices[], view: CatalogView) {
    const ids = items.map((p) => p.id);
    let stock = new Map<string, number>();
    if (view.mode === 'cafe') stock = await this.stock.available(ids, view.warehouseId);
    else if (view.date && (await this.partnerStock.limited())) {
      // партнёры (если включено ограничение): выпуск цеха на дату минус резервы; нет выпуска — «нет в наличии».
      // По умолчанию ограничения нет — весь ассортимент доступен, цех печёт под заказы.
      for (const [id, s] of await this.partnerStock.forDate(view.date, ids)) stock.set(id, s.left);
    }
    return items.map(({ prices, ...p }) => {
      const price = view.showPrices ? prices.find((x) => x.priceTypeId === view.priceTypeId)?.price ?? null : null;
      return {
        ...p,
        multiplicity: Number(p.multiplicity),
        price: price == null ? null : Number(price),
        pricesHidden: !view.showPrices,
        promo: p.category.promoCoffee,
        /** Свободный остаток (кофейня — из 1С, партнёры — выпуск цеха минус резервы); null — не отслеживается */
        stock: stock.has(p.id) ? stock.get(p.id)! : null,
        /** на какую дату доставки посчитан остаток партнёра */
        stockDate: view.date ?? null,
        branchId: view.branchId,
      };
    });
  }
}
