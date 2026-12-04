import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fromDbDate, toDbDate } from './dates';
import { PrismaService } from './prisma.service';
import { SettingsService } from './settings.service';

/** Клиент Prisma внутри транзакции или обычный. */
type Db = Prisma.TransactionClient | PrismaService;

export interface StockLine {
  /** выпуск цеха на дату */
  output: number;
  /** зарезервировано заказами партнёров на эту дату */
  reserved: number;
  /** свободно: выпуск − резерв (не меньше нуля) */
  left: number;
}

/** Сколько не хватает по каждой строке; пусто — товара хватает. */
export function shortages(
  want: { productId: string; name: string; qty: number }[],
  stock: Map<string, StockLine>,
): { productId: string; name: string; want: number; left: number }[] {
  return want
    .filter((w) => w.qty > (stock.get(w.productId)?.left ?? 0) + 1e-9)
    .map((w) => ({ productId: w.productId, name: w.name, want: w.qty, left: stock.get(w.productId)?.left ?? 0 }));
}

export function shortageMessage(short: ReturnType<typeof shortages>) {
  return short
    .map((s) => (s.left > 0 ? `«${s.name}» — осталось только ${s.left}` : `«${s.name}» — закончился`))
    .join('; ');
}

/**
 * Остаток для партнёров: что выпустил цех на дату минус резервы заказов на эту дату.
 * Резерв — заказ с reservedAt, не отменён и не отклонён. Кто раньше оформил — тот и забрал:
 * резервирование идёт под блокировкой даты, поэтому двое одновременно не возьмут один и тот же товар.
 */
@Injectable()
export class PartnerStockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Ограничивать ли заказы партнёров выпуском цеха (настройка «partnerStockLimit»).
   * Выключено (по умолчанию): партнёр заказывает всё из ассортимента, цех печёт под заказы.
   */
  async limited(): Promise<boolean> {
    return (await this.settings.get()).partnerStockLimit;
  }

  async forDate(date: string, productIds?: string[], db: Db = this.prisma, exceptOrderId?: string): Promise<Map<string, StockLine>> {
    const day = toDbDate(date);
    const [outputs, reserved] = await Promise.all([
      db.productionOutput.findMany({ where: { date: day, ...(productIds ? { productId: { in: productIds } } : {}) } }),
      db.orderItem.groupBy({
        by: ['productId'],
        _sum: { qty: true },
        where: {
          ...(productIds ? { productId: { in: productIds } } : {}),
          order: {
            channel: 'PARTNER',
            deliveryDate: day,
            reservedAt: { not: null },
            status: { notIn: ['REJECTED', 'CANCELLED'] },
            ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}),
          },
        },
      }),
    ]);
    const out = new Map<string, StockLine>();
    for (const o of outputs) out.set(o.productId, { output: Number(o.qty), reserved: 0, left: Number(o.qty) });
    for (const r of reserved) {
      const line = out.get(r.productId) ?? { output: 0, reserved: 0, left: 0 };
      line.reserved = Number(r._sum.qty ?? 0);
      line.left = Math.max(0, line.output - line.reserved);
      out.set(r.productId, line);
    }
    if (productIds) for (const id of productIds) if (!out.has(id)) out.set(id, { output: 0, reserved: 0, left: 0 });
    return out;
  }

  /** Блокировка даты до конца транзакции: резервы на одну дату проверяются и пишутся строго по очереди. */
  async lockDate(tx: Prisma.TransactionClient, date: string | Date) {
    const key = typeof date === 'string' ? date : fromDbDate(date);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'partner-stock:' + key}))`;
  }

  /**
   * Внутри транзакции: заблокировать дату и проверить, что товара хватает.
   * Бросает 400 с понятным текстом, если кто-то успел раньше.
   */
  async assertAvailable(
    tx: Prisma.TransactionClient,
    date: string,
    lines: { productId: string; name: string; qty: number }[],
    exceptOrderId?: string,
  ) {
    if (!(await this.limited())) return;
    await this.lockDate(tx, date);
    const stock = await this.forDate(date, lines.map((l) => l.productId), tx, exceptOrderId);
    const short = shortages(lines, stock);
    if (short.length) {
      throw new BadRequestException(`Не хватает на ${date.split('-').reverse().join('.')}: ${shortageMessage(short)}. Обновите каталог и уменьшите количество`);
    }
  }
}
