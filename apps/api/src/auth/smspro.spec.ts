import {
  parseSmsProInfo,
  parseSmsProSend,
  smsProMessageBody,
  smsProMessageId,
  smsProOptionsFromEnv,
  smsProPhone,
} from './smspro';

const env = { SMSPRO_LOGIN: 'bulo', SMSPRO_PASSWORD: 'p<&>ss', SMSPRO_SENDER: 'BULO' };

describe('SMSPRO', () => {
  it('настройки из env: без логина, пароля или отправителя — ошибка', () => {
    expect(() => smsProOptionsFromEnv({})).toThrow(/SMSPRO_LOGIN/);
    const o = smsProOptionsFromEnv({ ...env, SMSPRO_TEST: 'true' });
    expect(o).toMatchObject({ login: 'bulo', sender: 'BULO', test: true, baseUrl: 'https://smspro.nikita.kg/api' });
  });

  it('номер приводится к 996XXXXXXXXX', () => {
    expect(smsProPhone('+996 (555) 12-34-56')).toBe('996555123456');
    expect(smsProPhone('0555123456')).toBe('996555123456');
    expect(smsProPhone('555123456')).toBe('996555123456');
    expect(() => smsProPhone('+7 999 123 45 67')).toThrow(/кыргызский/);
  });

  it('id отправки: до 12 латинских букв и цифр, разный для разных отправок', () => {
    const a = smsProMessageId(1795438424514, () => 0.1);
    const b = smsProMessageId(1795438424514, () => 0.2);
    expect(a).toMatch(/^[A-Z0-9]{1,12}$/);
    expect(a).not.toBe(b);
  });

  it('XML запроса: спецсимволы экранируются, тестовый режим добавляет <test>1</test>', () => {
    const live = smsProMessageBody(smsProOptionsFromEnv(env), 'ID1', '996555123456', 'BULO: код 1234 <ok>');
    expect(live).toContain('<pwd>p&lt;&amp;&gt;ss</pwd>');
    expect(live).toContain('<text>BULO: код 1234 &lt;ok&gt;</text>');
    expect(live).toContain('<phones><phone>996555123456</phone></phones>');
    expect(live).not.toContain('<test>');
    const test = smsProMessageBody(smsProOptionsFromEnv({ ...env, SMSPRO_TEST: 'true' }), 'ID1', '996555123456', 'x');
    expect(test).toContain('<test>1</test>');
  });

  it('ответ на отправку: 0 и 11 — успех, остальное — понятная ошибка', () => {
    const r = (status: number, extra = '') =>
      `<?xml version="1.0" encoding="UTF-8"?><response><id>ID1</id><status>${status}</status><phones>1</phones><smscnt>1</smscnt>${extra}</response>`;
    expect(parseSmsProSend(r(0))).toEqual({ ok: true, status: 0, parts: 1 });
    expect(parseSmsProSend(r(11)).ok).toBe(true);
    expect(parseSmsProSend(r(4))).toMatchObject({ ok: false, status: 4, error: 'на счету SMSPRO недостаточно денег' });
    expect(parseSmsProSend(r(7, '<message>bad 123</message>')).error).toBe('неверный номер телефона (bad 123)');
    expect(parseSmsProSend('<html>502</html>')).toMatchObject({ ok: false, status: -1 });
  });

  it('ответ /api/info: баланс и цена', () => {
    const body =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><response xmlns="http://Giper.mobi/schema/Info"><status>0</status><state>0</state><account>150.50</account><smsprice>1.58</smsprice></response>';
    expect(parseSmsProInfo(body)).toEqual({ ok: true, status: 0, active: true, balance: 150.5, smsPrice: 1.58 });
    expect(parseSmsProInfo('<response><status>2</status></response>')).toEqual({ ok: false, status: 2 });
  });
});
