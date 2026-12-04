const WEAK = new Set(['', 'dev-secret', 'change-me', 'change-me-in-production']);

/**
 * Секрет подписи токенов. На сервере (NODE_ENV=production) без настоящего JWT_SECRET API не запустится:
 * со слабым секретом любой может выпустить себе токен администратора.
 */
export function jwtSecret(): string {
  const s = process.env.JWT_SECRET ?? '';
  if (process.env.NODE_ENV === 'production' && (WEAK.has(s) || s.length < 32)) {
    throw new Error('JWT_SECRET не задан или слишком простой (нужно 32+ символа): openssl rand -hex 32');
  }
  return s || 'dev-secret';
}
