import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { addDays, isIsoDate, localNow, toDbDate } from '../common/dates';
import { AuditService } from '../common/audit.service';
import { PartnerStockService } from '../common/partner-stock';
import { PrismaService } from '../common/prisma.service';
import { OutboxService } from '../onec/outbox.service';

/**
 * Выпуск цеха: на каждую дату цех вносит, сколько выпустит каждого товара.
 * Это и есть остаток для партнёров (минус их резервы). «Провести выпуск» — документ в 1С
 * «Выпуск продукции» на разницу с прошлым проведением.
 */
@Injectable()
export class OutputService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: PartnerStockService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  private checkDate(date: string) {
    if (!isIsoDate(date)) throw new BadRequestException('Некорректная дата');
    const today = localNow().date;
    if (date < today) throw new BadRequestException('Выпуск за прошедшие дни менять нельзя');
    if (date > addDays(today, 60)) throw new BadRequestException('Не дальше 60 дней');
  }

  /** Все товары каталога партнёров с выпуском, резервом и остатком на дату. */
  async list(date: string) {
    if (!isIsoDate(date)) throw new BadRequestException('Некорректная дата');
    const products = await this.prisma.product.findMany({
      where: { visible: true, category: { section: null, visible: true } },
      include: { category: true, outputs: { where: { date: toDbDate(date) } } },
      orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
    const stock = await this.stock.forDate(date, products.map((p) => p.id));
    const items = products.map((p) => {
      const s = stock.get(p.id)!;
      const out = p.outputs[0];
      return {
        productId: p.id,
        name: p.name,
        unit: p.unit,
        multiplicity: Number(p.multiplicity),
        category: p.category.name,
        photoUrl: p.photoUrl,
        output: s.output,
        reserved: s.reserved,
        left: s.left,
        /** выпущено, но ещё не проведено в 1С */
        unposted: out ? Number(out.qty) - Number(out.postedQty) : 0,
      };
    });
    return {
      date,
      items,
      totals: {
        output: items.reduce((a, i) => a + i.output, 0),
        reserved: items.reduce((a, i) => a + i.reserved, 0),
        left: items.reduce((a, i) => a + i.left, 0),
        unposted: items.filter((i) => i.unposted !== 0).length,
      },
    };
  }

  /** Цех вносит выпуск. Меньше уже зарезервированного поставить нельзя — эти заказы уже чьи-то. */
  async set(user: AuthUser, date: string, productId: string, qty: number) {
    this.checkDate(date);
    if (!(qty >= 0)) throw new BadRequestException('Количество не может быть отрицательным');
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Товар не найден');
    await this.prisma.$transaction(async (tx) => {
      await this.stock.lockDate(tx, date);
      const s = (await this.stock.forDate(date, [productId], tx)).get(productId)!;
      if (qty < s.reserved) {
        throw new BadRequestException(`«${product.name}»: партнёры уже зарезервировали ${s.reserved} — меньше поставить нельзя`);
      }
      await tx.productionOutput.upsert({
        where: { date_productId: { date: toDbDate(date), productId } },
        create: { date: toDbDate(date), productId, qty, updatedById: user.id },
        update: { qty, updatedById: user.id },
      });
    });
    await this.audit.log(user.id, 'output.set', 'Product', productId, { date, qty });
    return (await this.stock.forDate(date, [productId])).get(productId);
  }

  /** «Провести выпуск»: документ «Выпуск продукции» в 1С на всё, что изменилось с прошлого проведения. */
  async post(user: AuthUser, date: string) {
    if (!isIsoDate(date)) throw new BadRequestException('Некорректная дата');
    const rows = await this.prisma.productionOutput.findMany({ where: { date: toDbDate(date) }, include: { product: true } });
    const lines = rows
      .map((r) => ({ r, delta: Number(r.qty) - Number(r.postedQty) }))
      .filter((x) => Math.abs(x.delta) > 1e-9);
    if (!lines.length) throw new BadRequestException('Нечего проводить: всё уже передано в 1С');
    await this.prisma.$transaction(
      lines.map(({ r }) => this.prisma.productionOutput.update({ where: { id: r.id }, data: { postedQty: r.qty } })),
    );
    const doc = await this.outbox.enqueueOutput(
      date,
      lines.map(({ r, delta }) => ({ productOneCId: r.product.oneCId, name: r.product.name, unit: r.product.unit, qty: delta })),
      user.name,
    );
    await this.audit.log(user.id, 'output.post', 'OneCDocument', doc.id, { date, lines: lines.length } as Prisma.InputJsonValue);
    return { posted: lines.length, documentId: doc.id };
  }
}
