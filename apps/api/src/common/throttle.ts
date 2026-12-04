import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Простое ограничение частоты в памяти процесса: не больше `limit` событий за `windowMs` на ключ.
 * Для одного сервера этого достаточно; при нескольких экземплярах API нужен общий счётчик (Redis).
 */
export class Throttle {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly message: string,
  ) {}

  private recent(key: string, now: number) {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Бросает 429, если лимит исчерпан. Само событие не записывает. */
  check(key: string, now = Date.now()) {
    if (this.recent(key, now).length >= this.limit) {
      throw new HttpException(this.message, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  hit(key: string, now = Date.now()) {
    const list = this.recent(key, now);
    list.push(now);
    this.hits.set(key, list);
    // защита памяти от потока случайных ключей
    if (this.hits.size > 20_000) this.hits.clear();
  }

  /** Проверить и записать одно событие. */
  take(key: string, now = Date.now()) {
    this.check(key, now);
    this.hit(key, now);
  }

  reset(key: string) {
    this.hits.delete(key);
  }
}
