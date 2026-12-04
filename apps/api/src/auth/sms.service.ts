import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import {
  parseSmsProInfo,
  parseSmsProSend,
  smsProInfoBody,
  smsProMessageBody,
  smsProMessageId,
  smsProOptionsFromEnv,
  smsProPhone,
} from './smspro';

/**
 * Отправка СМС по SMS_PROVIDER:
 *  - console — код пишется в лог сервера (разработка);
 *  - smspro — SMSPRO (Никита, Бишкек): SMSPRO_LOGIN, SMSPRO_PASSWORD, SMSPRO_SENDER, SMSPRO_TEST=true для пробы без списания.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger('SMS');

  async send(phone: string, text: string): Promise<void> {
    const provider = process.env.SMS_PROVIDER ?? 'console';
    switch (provider) {
      case 'console':
        this.logger.log(`→ ${phone}: ${text}`);
        return;
      case 'smspro':
        return this.sendSmsPro(phone, text);
      default:
        throw new Error(`СМС-провайдер «${provider}» ещё не подключён`);
    }
  }

  private async sendSmsPro(phone: string, text: string): Promise<void> {
    const o = smsProOptionsFromEnv();
    const to = smsProPhone(phone);
    const id = smsProMessageId();
    let body: string;
    try {
      const res = await fetch(`${o.baseUrl}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        body: smsProMessageBody(o, id, to, text),
        signal: AbortSignal.timeout(15_000),
      });
      body = await res.text();
    } catch (e) {
      this.logger.error(`SMSPRO недоступен: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Не удалось отправить СМС, попробуйте ещё раз через минуту');
    }
    const r = parseSmsProSend(body);
    if (!r.ok) {
      this.logger.error(`SMSPRO отказал (${to.slice(0, 6)}***): ${r.error}`);
      throw new ServiceUnavailableException('Не удалось отправить СМС, попробуйте позже');
    }
    this.logger.log(`SMSPRO ${o.test ? '[тест] ' : ''}принял ${id} → ${to.slice(0, 6)}***, частей: ${r.parts}`);
  }

  /** Баланс и состояние аккаунта SMSPRO (для проверки настроек) */
  async smsProInfo() {
    const o = smsProOptionsFromEnv();
    const res = await fetch(`${o.baseUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
      body: smsProInfoBody(o),
      signal: AbortSignal.timeout(15_000),
    });
    return parseSmsProInfo(await res.text());
  }
}
