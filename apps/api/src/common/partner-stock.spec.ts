import { shortageMessage, shortages, StockLine } from './partner-stock';

const stock = new Map<string, StockLine>([
  ['cin', { output: 100, reserved: 80, left: 20 }],
  ['cro', { output: 50, reserved: 50, left: 0 }],
]);

describe('остаток партнёров', () => {
  it('кто успел — тот забрал: больше остатка не дать', () => {
    expect(shortages([{ productId: 'cin', name: 'Синнабон', qty: 20 }], stock)).toEqual([]);
    expect(shortages([{ productId: 'cin', name: 'Синнабон', qty: 21 }], stock)).toEqual([{ productId: 'cin', name: 'Синнабон', want: 21, left: 20 }]);
  });

  it('закончился и нет выпуска — понятный текст', () => {
    const s = shortages(
      [
        { productId: 'cro', name: 'Круассан', qty: 6 },
        { productId: 'new', name: 'Новинка', qty: 1 },
      ],
      stock,
    );
    expect(shortageMessage(s)).toBe('«Круассан» — закончился; «Новинка» — закончился');
    expect(shortageMessage(shortages([{ productId: 'cin', name: 'Синнабон', qty: 30 }], stock))).toBe('«Синнабон» — осталось только 20');
  });
});
