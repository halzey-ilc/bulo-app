import {
  bishkekDateToUnix,
  parseYarosOrderResponse,
  parseYarosPrice,
  yarosItems,
  yarosOptionsFromEnv,
  yarosOrderBody,
  YarosOrderSource,
  yarosStatusBody,
  yarosWeight,
} from './yaros';

const opts = yarosOptionsFromEnv({ ONEC_INFOSYSTEM: 'BULO' });

const order = (over: Partial<YarosOrderSource> = {}): YarosOrderSource => ({
  number: 123,
  channel: 'PARTNER',
  createdAt: new Date('2026-11-12T03:00:00Z'),
  deliveryDate: '2026-11-13',
  pickupAt: null,
  deliveryAddress: 'г. Бишкек, ул. Токтогула, 100',
  comment: 'Привезти до 8:00',
  paymentMethod: 'BANK',
  paidAt: null,
  total: 2400,
  buyer: { name: 'Асель', nameOrg: 'ОсОО «Кофейня на Чуй»', phone: '+996700123456', address: 'г. Бишкек, ул. Токтогула, 100' },
  items: [{ productOneCId: 'guid-1', name: 'Синнабон', qty: 20, price: 120, freeQty: 0 }],
  ...over,
});

describe('yarosDataGate: тело заказа', () => {
  it('создание: обязательные поля и доставка без платы', () => {
    const b = yarosOrderBody(order(), 'accepted', opts);
    expect(b).toMatchObject({
      id: 'BULO-123',
      type: 'delivery',
      infosystem: 'BULO',
      status: 'accepted',
      date: 1794452400,
      delivery_type: 'delivery',
      delivery_fee: 0,
      pay_method: 'visa',
      payment_status: 'pending',
      total: 2400,
      user: { nameOrg: 'ОсОО «Кофейня на Чуй»', phone: '+996700123456' },
      items: [{ product_id: 'guid-1', quantity: 20, price: 120, amount: 2400 }],
    });
    // дата доставки — полночь по Бишкеку
    expect(b.pickup_time).toBe(bishkekDateToUnix('2026-11-13'));
    expect(new Date(b.pickup_time! * 1000).toISOString()).toBe('2026-11-12T18:00:00.000Z');
  });

  it('смена статуса: всегда date и pay_method, без состава', () => {
    const b = yarosStatusBody(order({ paymentMethod: 'CASH', paidAt: new Date() }), 'completed', opts);
    expect(b).toEqual({
      id: 'BULO-123',
      type: 'delivery',
      infosystem: 'BULO',
      status: 'completed',
      date: 1794452400,
      pay_method: 'cash',
      payment_status: 'paid',
    });
  });

  it('QR — «Элкарт», способ можно поменять в .env', () => {
    expect(yarosOrderBody(order({ paymentMethod: 'QR' }), 'accepted', opts).pay_method).toBe('elcart');
    const o2 = yarosOptionsFromEnv({ ONEC_INFOSYSTEM: 'X', ONEC_PAY_QR: 'o_money', ONEC_PAY_BANK: 'мусор' });
    expect(yarosOrderBody(order({ paymentMethod: 'QR' }), 'accepted', o2).pay_method).toBe('o_money');
    expect(yarosOrderBody(order({ paymentMethod: 'BANK' }), 'accepted', o2).pay_method).toBe('visa');
  });

  it('бронь кофейни — самовывоз ко времени брони', () => {
    const pickupAt = new Date('2026-11-13T05:30:00Z');
    const b = yarosOrderBody(order({ channel: 'CAFE', pickupAt }), 'accepted', opts);
    expect(b.delivery_type).toBe('pickup');
    expect(b.pickup_time).toBe(pickupAt.getTime() / 1000);
  });

  it('без кода приложения или телефона — понятная ошибка', () => {
    expect(() => yarosOrderBody(order(), 'accepted', yarosOptionsFromEnv({}))).toThrow(/ONEC_INFOSYSTEM/);
    expect(() => yarosOrderBody(order({ buyer: { ...order().buyer, phone: null } }), 'accepted', opts)).toThrow(/телефон/);
  });
});

describe('yarosDataGate: строки', () => {
  it('подарок по акции — отдельной строкой за 0, сумма сходится', () => {
    const items = yarosItems([{ productOneCId: 'latte', name: 'Латте', qty: 3, price: 200, freeQty: 1 }]);
    expect(items).toEqual([
      { product_id: 'latte', quantity: 2, price: 200, amount: 400 },
      { product_id: 'latte', quantity: 1, price: 0, amount: 0 },
    ]);
  });

  it('всё в подарок — одна нулевая строка', () => {
    expect(yarosItems([{ productOneCId: 'a', name: 'А', qty: 1, price: 150, freeQty: 1 }])).toEqual([
      { product_id: 'a', quantity: 1, price: 0, amount: 0 },
    ]);
  });

  it('товар без кода 1С — ошибка с названием', () => {
    expect(() => yarosItems([{ productOneCId: null, name: 'Круассан', qty: 1, price: 1, freeQty: 0 }])).toThrow(/Круассан/);
  });
});

describe('yarosDataGate: ответы', () => {
  it('создан и уже есть — успех', () => {
    const ok = { status: 'complete', orders: [{ id: 'BULO-1', status: 'created', message: 'ok' }] };
    expect(parseYarosOrderResponse(200, ok, 'BULO-1')).toMatchObject({ ok: true, status: 'created' });
    const exist = { status: 'complete', orders: [{ id: 'BULO-1', status: 'exist' }] };
    expect(parseYarosOrderResponse(200, exist, 'BULO-1').ok).toBe(true);
    const upd = { status: 'complete', orders: [{ id: 'BULO-1', status: 'updated' }] };
    expect(parseYarosOrderResponse(200, upd, 'BULO-1').ok).toBe(true);
  });

  it('absent и error — неуспех с текстом', () => {
    const absent = { status: 'complete', orders: [{ id: 'BULO-1', status: 'absent' }] };
    expect(parseYarosOrderResponse(200, absent, 'BULO-1')).toMatchObject({ ok: false, status: 'absent' });
    expect(parseYarosOrderResponse(500, { id: 'BULO-1', status: 'error', message: 'Товар не найден' }, 'BULO-1')).toEqual({
      ok: false,
      status: 'error',
      message: 'Товар не найден',
    });
    expect(parseYarosOrderResponse(400, 'не JSON', 'BULO-1')).toMatchObject({ ok: false, status: 'error' });
  });
});

describe('yarosDataGate: каталог', () => {
  it('цены и вес', () => {
    expect(parseYarosPrice('120')).toBe(120);
    expect(parseYarosPrice('162.50')).toBe(162.5);
    expect(parseYarosPrice('1 200,5')).toBe(1200.5);
    expect(parseYarosPrice('0')).toBeNull();
    expect(parseYarosPrice('')).toBeNull();
    expect(yarosWeight('0.150')).toBe('150 г');
    expect(yarosWeight('1.200')).toBe('1.2 кг');
    expect(yarosWeight('0.000')).toBeUndefined();
  });
});
