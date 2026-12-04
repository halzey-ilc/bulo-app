/**
 * SMSPRO (Никита, Бишкек) — XML API https://smspro.nikita.kg/api/message (документ «XML-протокол взаимодействия
 * клиентских систем с платформой smspro.nikita.kg»). Здесь — чистые функции: запрос, номер, разбор ответа.
 */

export interface SmsProOptions {
  login: string;
  password: string;
  /** Имя отправителя, согласованное с операторами (до 11 латинских букв, цифр, точки и тире) */
  sender: string;
  /** true — SMSPRO обрабатывает запрос, но не отправляет и не списывает деньги (<test>1</test>) */
  test: boolean;
  baseUrl: string;
}

export function smsProOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): SmsProOptions {
  const login = env.SMSPRO_LOGIN?.trim() ?? '';
  const password = env.SMSPRO_PASSWORD ?? '';
  const sender = env.SMSPRO_SENDER?.trim() ?? '';
  if (!login || !password || !sender) {
    throw new Error('SMSPRO не настроен: нужны SMSPRO_LOGIN, SMSPRO_PASSWORD и SMSPRO_SENDER');
  }
  return {
    login,
    password,
    sender,
    test: env.SMSPRO_TEST === 'true',
    baseUrl: (env.SMSPRO_URL?.trim() || 'https://smspro.nikita.kg/api').replace(/\/+$/, ''),
  };
}

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Номер для SMSPRO: 996XXXXXXXXX. Принимает +996…, 996…, 0555…, 555… с пробелами и скобками. */
export function smsProPhone(phone: string): string {
  let d = phone.replace(/\D/g, '');
  if (d.length === 10 && d.startsWith('0')) d = '996' + d.slice(1);
  else if (d.length === 9) d = '996' + d;
  if (!/^996\d{9}$/.test(d)) throw new Error(`Номер ${phone} не похож на кыргызский (+996 XXX XXX XXX)`);
  return d;
}

/** id отправки: латиница и цифры, до 12 знаков, уникальный (по нему SMSPRO блокирует повторы) */
export function smsProMessageId(now = Date.now(), rand = Math.random): string {
  const t = now.toString(36).slice(-8);
  const r = Math.floor(rand() * 36 ** 4)
    .toString(36)
    .padStart(4, '0');
  return (t + r).toUpperCase();
}

export function smsProMessageBody(o: SmsProOptions, id: string, phone: string, text: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<message>',
    `<login>${xml(o.login)}</login>`,
    `<pwd>${xml(o.password)}</pwd>`,
    `<id>${xml(id)}</id>`,
    `<sender>${xml(o.sender)}</sender>`,
    `<text>${xml(text)}</text>`,
    `<phones><phone>${xml(phone)}</phone></phones>`,
    o.test ? '<test>1</test>' : '',
    '</message>',
  ].join('');
}

export function smsProInfoBody(o: SmsProOptions): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><info xmlns="http://Giper.mobi/schema/Info"><login>${xml(o.login)}</login><pwd>${xml(o.password)}</pwd></info>`;
}

const SEND_ERRORS: Record<number, string> = {
  1: 'ошибка в формате запроса',
  2: 'неверный логин или пароль SMSPRO',
  3: 'IP-адрес сервера не разрешён в настройках API SMSPRO',
  4: 'на счету SMSPRO недостаточно денег',
  5: 'имя отправителя не согласовано в SMSPRO',
  6: 'текст заблокирован по стоп-словам',
  7: 'неверный номер телефона',
  8: 'неверное время отправки',
  9: 'SMSPRO перегружен, повторите через 10 секунд',
  10: 'повтор того же id отправки',
};

const tag = (body: string, name: string) => body.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]?.trim();

/** Разбирает ответ на отправку. status 0 — принято, 11 — тестовый режим (не отправлено, но запрос верный). */
export function parseSmsProSend(body: string): { ok: boolean; status: number; error?: string; parts?: number } {
  const raw = tag(body, 'status');
  const status = raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(status)) return { ok: false, status: -1, error: 'непонятный ответ SMSPRO' };
  if (status === 0 || status === 11) return { ok: true, status, parts: Number(tag(body, 'smscnt') ?? 1) || 1 };
  const detail = tag(body, 'message');
  return { ok: false, status, error: (SEND_ERRORS[status] ?? `код ${status}`) + (detail ? ` (${detail})` : '') };
}

/** Разбирает ответ /api/info: баланс, цена SMS, активен ли аккаунт */
export function parseSmsProInfo(body: string): { ok: boolean; status: number; active?: boolean; balance?: number; smsPrice?: number } {
  const status = Number(tag(body, 'status') ?? NaN);
  if (status !== 0) return { ok: false, status: Number.isFinite(status) ? status : -1 };
  return { ok: true, status, active: tag(body, 'state') === '0', balance: Number(tag(body, 'account')), smsPrice: Number(tag(body, 'smsprice')) };
}
