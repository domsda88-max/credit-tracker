import crypto from 'node:crypto';
import { env } from '../../config/env';
import { AppError } from '../../middlewares/errorHandler';

/**
 * Проверка initData из Telegram Mini App.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export interface TelegramWebAppUser {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export function parseTelegramInitData(initData: string): { user: TelegramWebAppUser; authDate: number } {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new AppError(503, 'Telegram-бот не настроен');
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  const authDateRaw = params.get('auth_date');
  const userRaw = params.get('user');
  if (!hash || !authDateRaw || !userRaw) {
    throw new AppError(401, 'Некорректные данные Telegram');
  }

  const authDate = Number(authDateRaw);
  if (!Number.isFinite(authDate)) {
    throw new AppError(401, 'Некорректные данные Telegram');
  }

  // Защита от повторного использования старых данных (24 часа).
  const ageSeconds = Math.floor(Date.now() / 1000) - authDate;
  if (ageSeconds < -60 || ageSeconds > 24 * 60 * 60) {
    throw new AppError(401, 'Данные Telegram устарели');
  }

  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(env.TELEGRAM_BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const hashBuf = Buffer.from(hash, 'hex');
  const computedBuf = Buffer.from(computed, 'hex');
  if (hashBuf.length !== computedBuf.length || !crypto.timingSafeEqual(hashBuf, computedBuf)) {
    throw new AppError(401, 'Подпись Telegram не прошла проверку');
  }

  let user: TelegramWebAppUser;
  try {
    user = JSON.parse(userRaw) as TelegramWebAppUser;
  } catch {
    throw new AppError(401, 'Некорректные данные Telegram');
  }

  if (!user?.id || !Number.isFinite(Number(user.id))) {
    throw new AppError(401, 'Некорректные данные Telegram');
  }

  return { user, authDate };
}
