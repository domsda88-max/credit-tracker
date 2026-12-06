import type { Request, Response } from 'express';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { AppError } from '../../middlewares/errorHandler';
import type { TelegramUpdate } from './telegram.api';
import { sendTelegramToUser } from './telegram.notify';
import { telegramService } from './telegram.service';
import type { TelegramNotificationsDto } from './telegram.schemas';

export const telegramController = {
  /**
   * Приём обновлений от Telegram. Публичный маршрут — защищён секретным
   * заголовком из setWebhook. Всегда отвечаем 200, чтобы Telegram не
   * устраивал шторм повторных доставок; ошибки уже залогированы.
   */
  async webhook(req: Request, res: Response) {
    if (!telegramService.verifyWebhookSecret(req.headers['x-telegram-bot-api-secret-token'])) {
      res.status(401).json({ error: 'Неверный секрет webhook' });
      return;
    }

    await telegramService.handleUpdate(req.body as TelegramUpdate);
    res.json({ ok: true });
  },

  async status(req: Request, res: Response) {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.sub },
      select: {
        telegramChatId: true,
        telegramUsername: true,
        telegramLinkedAt: true,
        telegramNotificationsEnabled: true,
      },
    });
    if (!user) throw new AppError(404, 'Пользователь не найден');

    res.json({
      configured: telegramService.isConfigured(),
      linked: Boolean(user.telegramChatId),
      username: user.telegramUsername,
      linkedAt: user.telegramLinkedAt,
      notificationsEnabled: user.telegramNotificationsEnabled,
    });
  },

  /** Одноразовый код + deep-link на бота. */
  async linkCode(req: Request, res: Response) {
    if (!telegramService.isConfigured()) {
      throw new AppError(503, 'Telegram-бот не настроен на сервере');
    }
    const result = await telegramService.createLinkCode(req.user!.sub);
    res.status(201).json(result);
  },

  async unlink(req: Request, res: Response) {
    await telegramService.unlink(req.user!.sub);
    res.status(204).send();
  },

  async setNotifications(req: Request, res: Response) {
    const dto = req.body as TelegramNotificationsDto;
    res.json(await telegramService.setNotifications(req.user!.sub, dto.enabled));
  },

  /** Проверка: отправить тестовое сообщение в привязанный чат. */
  async sendTest(req: Request, res: Response) {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.sub },
      select: { telegramChatId: true },
    });
    if (!user?.telegramChatId) throw new AppError(409, 'Telegram не привязан');

    const sent = await sendTelegramToUser(req.user!.sub, {
      title: 'Проверка связи ✅',
      body: 'Telegram подключён к Credit Tracker. Сюда будут приходить напоминания и сводки.',
      url: env.APP_URL ? '/' : undefined,
    });

    if (!sent) throw new AppError(502, 'Не удалось отправить сообщение в Telegram');
    res.json({ sent: true });
  },
};
