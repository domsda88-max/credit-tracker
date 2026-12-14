import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import { isTelegramConfigured, type ReplyMarkup } from './telegram.api';
import { clearBotNotifications, sendBotMessage } from './telegram.chat';
import { escapeHtml } from './telegram.format';

export interface TelegramPayload {
  /** Необязателен: у мотивационных сообщений заголовка нет. */
  title?: string;
  body: string;
  /** Путь внутри приложения, например `/` или `/credits/<id>`. */
  url?: string;
}

function appButton(url?: string): ReplyMarkup | undefined {
  const base = env.APP_URL ?? env.PUBLIC_BASE_URL ?? process.env.RENDER_EXTERNAL_URL;
  if (!base || !url) return undefined;
  const normalized = base.replace(/\/+$/, '');
  return {
    inline_keyboard: [[{ text: '📱 Открыть Credit Tracker', url: `${normalized}${url}` }]],
  };
}

/**
 * Отправка уведомления в Telegram конкретному пользователю.
 *
 * Полностью независима от Web Push: если Telegram не настроен или аккаунт
 * не привязан — просто возвращаем false. Ошибки отправки не должны валить
 * cron-джобу или платёжную операцию.
 */
export async function sendTelegramToUser(
  userId: string,
  payload: TelegramPayload,
): Promise<boolean> {
  if (!isTelegramConfigured()) return false;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { telegramChatId: true, telegramNotificationsEnabled: true },
  });

  if (!user?.telegramChatId || !user.telegramNotificationsEnabled) return false;

  const safeBody =
    payload.body.length > 3500 ? `${payload.body.slice(0, 3499).trimEnd()}…` : payload.body;
  const title = payload.title?.trim();
  // Если заголовка нет — отправляем только текст, без пустой жирной строки.
  const text = title
    ? `<b>${escapeHtml(title)}</b>\n${escapeHtml(safeBody)}`
    : escapeHtml(safeBody);

  try {
    // Прошлое уведомление стираем, чтобы бот не заваливал чат напоминаниями.
    await clearBotNotifications(user.telegramChatId);
    await sendBotMessage(
      user.telegramChatId,
      text,
      { reply_markup: appButton(payload.url) },
      'notification',
    );
    return true;
  } catch (error) {
    console.error('[telegram] Ошибка отправки уведомления:', (error as Error).message);
    return false;
  }
}
