import { createHash, randomInt } from 'node:crypto';
import { BadRequestException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { OtpPurpose } from '@prisma/client';
import { jwtSecret } from '../common/secrets';
import { PrismaService } from '../common/prisma.service';
import { SmsService } from './sms.service';

const TTL_MS = 5 * 60_000;
const RESEND_MS = 60_000;
const MAX_ATTEMPTS = 5;

@Injectable()
export class OtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sms: SmsService,
  ) {}

  private hash(phone: string, code: string) {
    return createHash('sha256')
      .update(`${phone}:${code}:${jwtSecret()}`)
      .digest('hex');
  }

  /** Отправляет код. В режиме разработки (DEV_RETURN_OTP=true) возвращает его, чтобы тестировать без СМС. */
  async send(phone: string, purpose: OtpPurpose): Promise<{ devCode?: string }> {
    const last = await this.prisma.otpCode.findFirst({
      where: { phone, purpose },
      orderBy: { createdAt: 'desc' },
    });
    if (last && Date.now() - last.createdAt.getTime() < RESEND_MS) {
      throw new HttpException('Код уже отправлен, повторите через минуту', HttpStatus.TOO_MANY_REQUESTS);
    }
    // подбор кода: даже с разных адресов — не больше 5 кодов в час и 10 в сутки на номер
    const [hour, day] = await Promise.all([
      this.prisma.otpCode.count({ where: { phone, createdAt: { gte: new Date(Date.now() - 60 * 60_000) } } }),
      this.prisma.otpCode.count({ where: { phone, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60_000) } } }),
    ]);
    if (hour >= 5 || day >= 10) {
      throw new HttpException('Слишком много кодов на этот номер. Попробуйте позже', HttpStatus.TOO_MANY_REQUESTS);
    }
    const code = String(randomInt(1000, 10000));
    const otp = await this.prisma.otpCode.create({
      data: { phone, purpose, codeHash: this.hash(phone, code), expiresAt: new Date(Date.now() + TTL_MS) },
    });
    try {
      await this.sms.send(phone, `BULO: код подтверждения ${code}`);
    } catch (e) {
      // СМС не ушла — код не считаем выданным, чтобы можно было сразу запросить снова
      await this.prisma.otpCode.delete({ where: { id: otp.id } }).catch(() => undefined);
      throw e;
    }
    return process.env.DEV_RETURN_OTP === 'true' ? { devCode: code } : {};
  }

  /** Проверяет и «гасит» код. Бросает 400 при неверном или просроченном коде. */
  async verify(phone: string, purpose: OtpPurpose, code: string): Promise<void> {
    const otp = await this.prisma.otpCode.findFirst({
      where: { phone, purpose, usedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp || otp.expiresAt < new Date() || otp.attempts >= MAX_ATTEMPTS) {
      throw new BadRequestException('Код устарел — запросите новый');
    }
    if (otp.codeHash !== this.hash(phone, code)) {
      await this.prisma.otpCode.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
      throw new BadRequestException('Неверный код');
    }
    // атомарно: один код — один вход, даже если два запроса пришли одновременно
    const used = await this.prisma.otpCode.updateMany({ where: { id: otp.id, usedAt: null }, data: { usedAt: new Date() } });
    if (used.count !== 1) throw new BadRequestException('Код уже использован — запросите новый');
  }
}
