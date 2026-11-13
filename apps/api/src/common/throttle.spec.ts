import { Throttle } from './throttle';

describe('Throttle', () => {
  it('пропускает до лимита, потом 429, после окна снова пускает', () => {
    const t = new Throttle(2, 1000, 'стоп');
    t.take('a', 0);
    t.take('a', 10);
    expect(() => t.take('a', 20)).toThrow('стоп');
    expect(() => t.take('b', 20)).not.toThrow();
    expect(() => t.take('a', 1011)).not.toThrow();
  });

  it('check не записывает, reset очищает', () => {
    const t = new Throttle(1, 1000, 'стоп');
    t.check('a', 0);
    t.check('a', 0);
    t.hit('a', 0);
    expect(() => t.check('a', 1)).toThrow();
    t.reset('a');
    expect(() => t.check('a', 2)).not.toThrow();
  });
});
