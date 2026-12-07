import crypto from 'node:crypto';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { AppError } from '../../middlewares/errorHandler';
import { creditsService } from '../credits/credits.service';
import { paymentsService } from '../payments/payments.service';
import {
  getBotUsername,
  isTelegramConfigured,
  telegramApi,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
} from './telegram.api';
import {
  clearBotChat,
  deleteUserMessage,
  editOrSendBotMessage,
  sendBotMessage,
} from './telegram.chat';
import { escapeHtml, formatDate, formatMoney, parseCommand, remainingAmount } from './telegram.format';

/** Срок жизни кода привязки. */
const LINK_CODE_TTL_MS = 15 * 60 * 1000;

/**
 * Секрет webhook. Если TELEGRAM_WEBHOOK_SECRET не задан, выводим его из токена
 * бота: это позволяет боту работать, когда в окружении есть только токен.
 * Знание токена и так даёт полный контроль над ботом, поэтому отдельного
 * секрета это не раскрывает.
 */
function resolveWebhookSecret(): string | null {
  if (env.TELEGRAM_WEBHOOK_SECRET) return env.TELEGRAM_WEBHOOK_SECRET;
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  return crypto.createHash('sha256').update(`telegram-webhook:${env.TELEGRAM_BOT_TOKEN}`).digest('hex');
}

/** Алфавит без похожих символов (0/O, 1/I/L) — код легко продиктовать. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(length = 10): string {
  const bytes = crypto.randomBytes(length);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
}

function chatKey(id: number | string): string {
  return String(id);
}

async function reply(chatId: number | string, text: string): Promise<void> {
  try {
    await sendBotMessage(chatId, text);
  } catch (error) {
    console.error('[telegram] Не удалось отправить сообщение:', (error as Error).message);
  }
}

async function getLinkedUser(chatId: number | string) {
  return prisma.user.findUnique({
    where: { telegramChatId: chatKey(chatId) },
    select: {
      id: true,
      email: true,
      name: true,
      timezone: true,
      telegramUsername: true,
      telegramLinkedAt: true,
      telegramNotificationsEnabled: true,
    },
  });
}

function helpText(): string {
  return [
    '<b>Credit Tracker</b> — команды:',
    '',
    '/status — статус привязки и сводка',
    '/debts — список кредитов и остатки',
    '/payments — ближайшие платежи с кнопкой «Оплатить»',
    '/on и /off — включить или выключить уведомления',
    '/stop — отвязать Telegram от аккаунта',
    '/help — эта справка',
    '',
    'Привязать аккаунт: откройте приложение → Настройки → Telegram.',
  ].join('\n');
}

async function startMessage(chatId: number | string): Promise<void> {
  const user = await getLinkedUser(chatId);
  if (!user) {
    await reply(
      chatId,
      [
        '👋 Привет! Это бот <b>Credit Tracker</b>.',
        '',
        'Чтобы получать напоминания и управлять платежами, привяжите аккаунт:',
        '1. Откройте Credit Tracker → Настройки → Telegram.',
        '2. Нажмите «Подключить» и перейдите по ссылке.',
        '',
        'Или отправьте команду <code>/start КОД</code> с кодом из приложения.',
        '',
        helpText(),
      ].join('\n'),
    );
    return;
  }

  await reply(
    chatId,
    [
      `✅ Аккаунт привязан: <b>${escapeHtml(user.email)}</b>`,
      user.telegramLinkedAt ? `📅 С ${formatDate(user.telegramLinkedAt)}` : '',
      user.telegramNotificationsEnabled ? '🔔 Уведомления включены' : '🔕 Уведомления выключены',
      '',
      'Что дальше:',
      '/status — сводка по долгам',
      '/payments — ближайшие платежи',
      '/help — все команды',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

async function startWithCode(
  chatId: number | string,
  username: string | undefined,
  code: string,
): Promise<void> {
  const normalized = code.trim().toUpperCase();
  const candidate = await prisma.user.findFirst({
    where: {
      telegramLinkCode: normalized,
      telegramLinkCodeExpiresAt: { gt: new Date() },
    },
    select: { id: true, email: true },
  });

  if (!candidate) {
    await reply(
      chatId,
      '❌ Код не найден или истёк. Откройте Настройки → Telegram и получите новый код.',
    );
    return;
  }

  // Один Telegram-аккаунт = один пользователь: если чат уже был привязан
  // к другому аккаунту, снимаем старую привязку.
  await prisma.$transaction([
    prisma.user.updateMany({
      where: { telegramChatId: chatKey(chatId), NOT: { id: candidate.id } },
      data: { telegramChatId: null, telegramUsername: null, telegramLinkedAt: null },
    }),
    prisma.user.update({
      where: { id: candidate.id },
      data: {
        telegramChatId: chatKey(chatId),
        telegramUsername: username ?? null,
        telegramLinkedAt: new Date(),
        telegramNotificationsEnabled: true,
        telegramLinkCode: null,
        telegramLinkCodeExpiresAt: null,
      },
    }),
  ]);

  await reply(
    chatId,
    [
      '✅ Готово! Telegram привязан к аккаунту.',
      `👤 <b>${escapeHtml(candidate.email)}</b>`,
      '',
      'Теперь сюда будут приходить напоминания о платежах.',
      'Посмотреть долги: /status, ближайшие платежи: /payments.',
    ].join('\n'),
  );
}

async function statusMessage(chatId: number | string, userId: string, email: string): Promise<void> {
  let summaryLine = '';
  try {
    const summary = await creditsService.summary(userId);
    summaryLine = [
      `💳 Активных кредитов: <b>${summary.activeCount}</b>`,
      `💰 Общий остаток: <b>${formatMoney(summary.outstandingSum)}</b>`,
      summary.debtFreeDate ? `🏁 Свобода от долгов: <b>${formatDate(summary.debtFreeDate)}</b>` : '',
    ]
      .filter(Boolean)
      .join('\n');
  } catch (error) {
    console.error('[telegram] Не удалось построить сводку:', (error as Error).message);
  }

  const user = await getLinkedUser(chatId);
  const notifications = user?.telegramNotificationsEnabled
    ? '🔔 Уведомления включены'
    : '🔕 Уведомления выключены (/on — включить)';

  await reply(
    chatId,
    [
      `👤 Аккаунт: <b>${escapeHtml(email)}</b>`,
      user?.telegramLinkedAt ? `📅 Привязан: ${formatDate(user.telegramLinkedAt)}` : '',
      notifications,
      '',
      summaryLine || 'Пока нет данных по кредитам.',
      '',
      '/debts — список, /payments — ближайшие платежи',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

async function debtsMessage(chatId: number | string, userId: string): Promise<void> {
  const credits = (await creditsService.list(userId)).filter((credit) => credit.status === 'ACTIVE');

  if (credits.length === 0) {
    await reply(chatId, '🎉 Активных кредитов нет. Отличная работа!');
    return;
  }

  let total = 0;
  const lines = credits.map((credit) => {
    const outstanding = Number(credit.outstanding);
    total += outstanding;
    const next = credit.nextPayment
      ? `\n   ближайший: ${formatMoney(remainingAmount(Number(credit.nextPayment.amount), Number(credit.nextPayment.paidAmount ?? 0)))} до ${formatDate(credit.nextPayment.dueDate)}`
      : '';
    return `• <b>${escapeHtml(credit.name)}</b> — ${formatMoney(outstanding)}${next}`;
  });

  await reply(
    chatId,
    [`💳 <b>Активные кредиты (${credits.length})</b>`, '', ...lines, '', `💰 Итого: <b>${formatMoney(total)}</b>`].join('\n'),
  );
}

async function paymentsMessage(chatId: number | string, userId: string): Promise<void> {
  const items = await prisma.paymentSchedule.findMany({
    where: {
      status: { in: ['PENDING', 'PARTIALLY_PAID'] },
      credit: { userId, status: 'ACTIVE' },
    },
    include: { credit: { select: { name: true } } },
    orderBy: { dueDate: 'asc' },
    take: 5,
  });

  if (items.length === 0) {
    await reply(chatId, '🎉 Ближайших платежей нет.');
    return;
  }

  const lines = items.map((item) => {
    const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
    return `• <b>${escapeHtml(item.credit.name)}</b> — ${formatMoney(left)} до <b>${formatDate(item.dueDate)}</b>`;
  });

  const keyboard = items.map((item) => {
    const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
    const label = `✅ ${item.credit.name.slice(0, 24)} — ${left.toLocaleString('ru-RU')} ₽`;
    return [{ text: label, callback_data: `pay:ask:${item.id}` }];
  });

  try {
    await sendBotMessage(
      chatId,
      [`📅 <b>Ближайшие платежи</b>`, '', ...lines, '', 'Нажмите кнопку, чтобы отметить платёж оплаченным.'].join('\n'),
      { reply_markup: { inline_keyboard: keyboard } },
    );
  } catch (error) {
    console.error('[telegram] Не удалось показать платежи:', (error as Error).message);
  }
}

async function askPay(
  chatId: number | string,
  userId: string,
  installmentId: string,
  messageId?: number,
): Promise<void> {
  const item = await prisma.paymentSchedule.findUnique({
    where: { id: installmentId },
    include: { credit: { select: { name: true, userId: true } } },
  });

  if (!item || item.credit.userId !== userId) {
    await reply(chatId, '❌ Платёж не найден.');
    return;
  }
  if (item.status === 'PAID') {
    await reply(chatId, '✅ Этот платёж уже отмечен оплаченным.');
    return;
  }

  const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
  const text = [
    'Подтвердите оплату:',
    '',
    `💳 <b>${escapeHtml(item.credit.name)}</b>`,
    `💰 Сумма: <b>${formatMoney(left)}</b>`,
    `📅 Срок: ${formatDate(item.dueDate)}`,
    '',
    'После подтверждения платёж будет отмечен как оплаченный в Credit Tracker.',
  ].join('\n');

  const keyboard = {
    inline_keyboard: [
      [{ text: '✅ Да, оплачено', callback_data: `pay:ok:${item.id}` }],
      [{ text: '↩️ Отмена', callback_data: 'pay:no' }],
    ],
  };

  if (messageId) {
    await editOrSendBotMessage(chatId, messageId, text, { reply_markup: keyboard });
    return;
  }
  await sendBotMessage(chatId, text, { reply_markup: keyboard });
}

async function confirmPay(
  chatId: number | string,
  userId: string,
  installmentId: string,
  messageId?: number,
): Promise<{ ok: boolean; text: string }> {
  try {
    const item = await prisma.paymentSchedule.findUnique({
      where: { id: installmentId },
      include: { credit: { select: { userId: true } } },
    });
    if (!item || item.credit.userId !== userId) {
      throw new AppError(404, 'Платёж не найден');
    }

    // Для частично оплаченной строки вносим только остаток, а не полную сумму.
    const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
    if (left <= 0) throw new AppError(409, 'Этот платёж уже оплачен');

    await paymentsService.payInstallment(
      userId,
      installmentId,
      { amount: left },
      `telegram:${installmentId}`,
    );
    const text = '✅ Платёж отмечен как оплаченный. Данные в Credit Tracker обновлены.';
    if (messageId) {
      await editOrSendBotMessage(chatId, messageId, text);
    } else {
      await reply(chatId, text);
    }
    return { ok: true, text };
  } catch (error) {
    const text =
      error instanceof AppError ? error.message : 'Не удалось отметить платёж. Попробуйте в приложении.';
    await reply(chatId, `❌ ${escapeHtml(text)}`);
    return { ok: false, text };
  }
}

async function handleMessage(message: TelegramMessage): Promise<void> {
  const chatId = message.chat.id;
  // Чистим прошлые ответы и саму команду: в чате остаётся только актуальный ответ.
  await clearBotChat(chatId);
  await deleteUserMessage(chatId, message.message_id, message.chat.type);

  const username = message.from?.username;
  const text = message.text ?? '';
  const { command, args } = parseCommand(text);

  if (command === '/start') {
    if (args[0]) {
      await startWithCode(chatId, username, args[0]);
    } else {
      await startMessage(chatId);
    }
    return;
  }

  if (command === '/help' || command === '/помощь' || command === '') {
    await reply(chatId, helpText());
    return;
  }

  const user = await getLinkedUser(chatId);
  if (!user) {
    await reply(
      chatId,
      '🔗 Аккаунт не привязан. Откройте Credit Tracker → Настройки → Telegram и нажмите «Подключить».',
    );
    return;
  }

  switch (command) {
    case '/status':
    case '/статус':
      await statusMessage(chatId, user.id, user.email);
      return;

    case '/debts':
    case '/долги':
      await debtsMessage(chatId, user.id);
      return;

    case '/payments':
    case '/платежи':
      await paymentsMessage(chatId, user.id);
      return;

    case '/on':
    case '/вкл':
      await prisma.user.update({
        where: { id: user.id },
        data: { telegramNotificationsEnabled: true },
      });
      await reply(chatId, '🔔 Уведомления включены.');
      return;

    case '/off':
    case '/выкл':
      await prisma.user.update({
        where: { id: user.id },
        data: { telegramNotificationsEnabled: false },
      });
      await reply(chatId, '🔕 Уведомления выключены. Включить обратно: /on');
      return;

    case '/stop':
    case '/unlink':
    case '/отвязать':
      await prisma.user.update({
        where: { id: user.id },
        data: {
          telegramChatId: null,
          telegramUsername: null,
          telegramLinkedAt: null,
          telegramLinkCode: null,
          telegramLinkCodeExpiresAt: null,
        },
      });
      await reply(chatId, '👋 Telegram отвязан от аккаунта. Привязать снова можно в настройках приложения.');
      return;

    case '/pay':
      if (args[0] && /^[0-9a-f-]{36}$/i.test(args[0])) {
        await askPay(chatId, user.id, args[0]);
        return;
      }
      await reply(chatId, 'Используйте /payments и кнопку «Оплатить».');
      return;

    default:
      await reply(chatId, `Неизвестная команда.\n\n${helpText()}`);
  }
}

async function handleCallback(query: TelegramCallbackQuery): Promise<void> {
  const chatId = query.message?.chat.id ?? query.from.id;
  const userId = chatKey(query.from.id);
  const data = query.data ?? '';
  const parts = data.split(':');
  const messageId = query.message?.message_id;

  const user = await getLinkedUser(chatId);
  if (!user) {
    await telegramApi.answerCallbackQuery(query.id, 'Аккаунт не привязан').catch(() => undefined);
    await clearBotChat(chatId);
    await reply(chatId, '🔗 Аккаунт не привязан. Откройте Настройки → Telegram в приложении.');
    return;
  }

  if (parts[0] === 'pay' && parts[1] === 'ask' && parts[2]) {
    await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
    // Оставляем только сообщение, на кнопку которого нажали, — его и правим.
    await clearBotChat(chatId, messageId);
    await askPay(chatId, user.id, parts[2], messageId);
    return;
  }

  if (parts[0] === 'pay' && parts[1] === 'ok' && parts[2]) {
    await clearBotChat(chatId, messageId);
    const result = await confirmPay(chatId, user.id, parts[2], messageId);
    await telegramApi
      .answerCallbackQuery(query.id, result.ok ? 'Оплата отмечена ✅' : result.text)
      .catch(() => undefined);
    return;
  }

  if (parts[0] === 'pay' && parts[1] === 'no') {
    await telegramApi.answerCallbackQuery(query.id, 'Отменено').catch(() => undefined);
    await clearBotChat(chatId, messageId);
    if (messageId) {
      await editOrSendBotMessage(chatId, messageId, '↩️ Оплата отменена.');
    } else {
      await reply(chatId, '↩️ Оплата отменена.');
    }
    return;
  }

  await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
  await clearBotChat(chatId);
  await reply(chatId, 'Кнопка устарела. Откройте /payments заново.');
}

/** Единая точка входа для webhook. Ошибки логируем, но не пробрасываем. */
export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  try {
    if (update.message) {
      await handleMessage(update.message);
      return;
    }
    if (update.callback_query) {
      await handleCallback(update.callback_query);
    }
  } catch (error) {
    console.error('[telegram] Ошибка обработки update:', (error as Error).message);
  }
}

export const telegramService = {
  isConfigured: isTelegramConfigured,

  /** Одноразовый код + deep-link для привязки аккаунта из приложения. */
  async createLinkCode(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new AppError(404, 'Пользователь не найден');

    const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS);
    let code = '';

    // Коллизия по уникальному индексу маловероятна, но обрабатываем её явно.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      code = randomCode();
      try {
        await prisma.user.update({
          where: { id: userId },
          data: { telegramLinkCode: code, telegramLinkCodeExpiresAt: expiresAt },
        });
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2002' || attempt === 2) throw error;
      }
    }

    let botUsername: string | null = null;
    try {
      botUsername = await getBotUsername();
    } catch (error) {
      console.warn('[telegram] Не удалось определить username бота:', (error as Error).message);
    }

    return {
      code,
      expiresAt: expiresAt.toISOString(),
      botUsername,
      deepLink: botUsername ? `https://t.me/${botUsername}?start=${code}` : null,
    };
  },

  async unlink(userId: string) {
    await prisma.user.update({
      where: { id: userId },
      data: {
        telegramChatId: null,
        telegramUsername: null,
        telegramLinkedAt: null,
        telegramLinkCode: null,
        telegramLinkCodeExpiresAt: null,
      },
    });
  },

  async setNotifications(userId: string, enabled: boolean) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { telegramNotificationsEnabled: enabled },
      select: { telegramChatId: true, telegramNotificationsEnabled: true },
    });
    return { linked: Boolean(user.telegramChatId), notificationsEnabled: user.telegramNotificationsEnabled };
  },

  handleUpdate: handleTelegramUpdate,

  /** Проверка секрета webhook (Telegram присылает его в заголовке). */
  verifyWebhookSecret(header: string | string[] | undefined): boolean {
    const secret = resolveWebhookSecret();
    // Без токена бот выключен — входящие update'ы не принимаем.
    if (!secret) return false;
    if (typeof header !== 'string' || header.length !== secret.length) return false;
    return crypto.timingSafeEqual(Buffer.from(header), Buffer.from(secret));
  },
};

/** Раз в старте: сообщить Telegram адрес webhook. */
export async function configureTelegramWebhook(): Promise<void> {
  if (!isTelegramConfigured()) return;

  const base = env.APP_URL ?? env.PUBLIC_BASE_URL ?? process.env.RENDER_EXTERNAL_URL;
  const url = env.TELEGRAM_WEBHOOK_URL ?? (base ? `${base.replace(/\/+$/, '')}/api/telegram/webhook` : null);

  if (!url) {
    console.warn('[telegram] Не задан APP_URL/TELEGRAM_WEBHOOK_URL — webhook не установлен');
    return;
  }
  const secret = resolveWebhookSecret();
  if (!secret) {
    console.warn('[telegram] Нет токена/секрета — webhook не установлен');
    return;
  }

  await telegramApi.setWebhook({ url, secretToken: secret });
  console.log(`[telegram] Webhook установлен: ${url}`);
}
