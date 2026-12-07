import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Логика бота без сети и базы: Prisma, Telegram API и сервисы платежей/кредитов
 * подменены. Проверяем привязку, список платежей, кнопку «Оплатить» и секрет.
 */

const mocks = vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost/test';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'x'.repeat(32);
  process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'public-key';
  process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'private-key';
  process.env.TELEGRAM_WEBHOOK_SECRET = 'test-secret';

  return {
    userFindUnique: vi.fn(),
    userFindFirst: vi.fn(),
    userUpdate: vi.fn(),
    userUpdateMany: vi.fn(),
    scheduleFindUnique: vi.fn(),
    scheduleFindMany: vi.fn(),
    transaction: vi.fn(),
    sendMessage: vi.fn(),
    editMessageText: vi.fn(),
    answerCallbackQuery: vi.fn(),
    clearChat: vi.fn(),
    clearNotifications: vi.fn(),
    deleteUserMessage: vi.fn(),
    getBotUsername: vi.fn(),
    creditList: vi.fn(),
    creditSummary: vi.fn(),
    payInstallment: vi.fn(),
  };
});

vi.mock('../../config/prisma', () => ({
  prisma: {
    user: {
      findUnique: mocks.userFindUnique,
      findFirst: mocks.userFindFirst,
      update: mocks.userUpdate,
      updateMany: mocks.userUpdateMany,
    },
    paymentSchedule: {
      findUnique: mocks.scheduleFindUnique,
      findMany: mocks.scheduleFindMany,
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock('./telegram.api', () => ({
  isTelegramConfigured: () => true,
  getBotUsername: mocks.getBotUsername,
  telegramApi: {
    sendMessage: mocks.sendMessage,
    editMessageText: mocks.editMessageText,
    answerCallbackQuery: mocks.answerCallbackQuery,
    getMe: vi.fn(),
    setWebhook: vi.fn(),
    deleteWebhook: vi.fn(),
  },
}));

vi.mock('./telegram.chat', () => ({
  sendBotMessage: mocks.sendMessage,
  editOrSendBotMessage: mocks.editMessageText,
  clearBotChat: mocks.clearChat,
  clearBotNotifications: mocks.clearNotifications,
  deleteUserMessage: mocks.deleteUserMessage,
}));

vi.mock('../credits/credits.service', () => ({
  creditsService: { list: mocks.creditList, summary: mocks.creditSummary },
}));

vi.mock('../payments/payments.service', () => ({
  paymentsService: { payInstallment: mocks.payInstallment },
}));

import { handleTelegramUpdate, telegramService } from './telegram.service';

const CHAT_ID = 555;

const linkedUser = {
  id: 'user-1',
  email: 'user@example.com',
  name: 'Пользователь',
  timezone: 'Europe/Moscow',
  telegramUsername: 'tester',
  telegramLinkedAt: new Date(Date.UTC(2026, 11, 6)),
  telegramNotificationsEnabled: true,
};

function message(text: string, chatId = CHAT_ID) {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, username: 'tester', first_name: 'Test' },
      text,
    },
  } as never;
}

function callback(data: string, chatId = CHAT_ID) {
  return {
    update_id: 2,
    callback_query: {
      id: 'cb-1',
      from: { id: chatId, username: 'tester', first_name: 'Test' },
      message: { message_id: 10, chat: { id: chatId, type: 'private' } },
      data,
    },
  } as never;
}

describe('Telegram-бот: сценарии', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendMessage.mockResolvedValue({});
    mocks.editMessageText.mockResolvedValue({});
    mocks.answerCallbackQuery.mockResolvedValue(true);
    mocks.transaction.mockResolvedValue([]);
  });

  it('/start с кодом привязывает chat_id к пользователю', async () => {
    mocks.userFindFirst.mockResolvedValue({ id: 'user-1', email: 'user@example.com' });

    await handleTelegramUpdate(message('/start ABC123'));

    expect(mocks.userFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ telegramLinkCode: 'ABC123' }),
      }),
    );
    expect(mocks.userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({
          telegramChatId: String(CHAT_ID),
          telegramUsername: 'tester',
          telegramLinkCode: null,
        }),
      }),
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith(CHAT_ID, expect.stringContaining('Готово'));
    expect(mocks.clearChat).toHaveBeenCalledWith(CHAT_ID);
    expect(mocks.deleteUserMessage).toHaveBeenCalledWith(CHAT_ID, 1, 'private');
  });

  it('/start с неверным кодом не привязывает аккаунт', async () => {
    mocks.userFindFirst.mockResolvedValue(null);

    await handleTelegramUpdate(message('/start WRONG'));

    expect(mocks.userUpdate).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith(CHAT_ID, expect.stringContaining('Код не найден'));
  });

  it('непривязанному пользователю напоминает про настройки', async () => {
    mocks.userFindUnique.mockResolvedValue(null);

    await handleTelegramUpdate(message('/status'));

    expect(mocks.sendMessage).toHaveBeenCalledWith(CHAT_ID, expect.stringContaining('не привязан'));
  });

  it('/payments показывает ближайшие платежи с кнопкой оплаты', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.scheduleFindMany.mockResolvedValue([
      {
        id: 's-1',
        amount: 1000,
        paidAmount: null,
        dueDate: new Date(Date.UTC(2026, 11, 10)),
        status: 'PENDING',
        credit: { name: 'Кредитная карта' },
      },
    ]);

    await handleTelegramUpdate(message('/payments'));

    const call = mocks.sendMessage.mock.calls.at(-1);
    expect(call?.[0]).toBe(CHAT_ID);
    expect(call?.[2]?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe('pay:ask:s-1');
  });

  it('кнопка «Оплатить» вносит остаток по частично оплаченной строке', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.scheduleFindUnique.mockResolvedValue({
      id: 's-1',
      amount: 1000,
      paidAmount: 250,
      dueDate: new Date(Date.UTC(2026, 11, 10)),
      status: 'PARTIALLY_PAID',
      credit: { userId: 'user-1' },
    });
    mocks.payInstallment.mockResolvedValue({});

    await handleTelegramUpdate(callback('pay:ok:s-1'));

    expect(mocks.payInstallment).toHaveBeenCalledWith(
      'user-1',
      's-1',
      { amount: 750 },
      'telegram:s-1',
    );
    expect(mocks.answerCallbackQuery).toHaveBeenCalledWith('cb-1', 'Оплата отмечена ✅');
    expect(mocks.clearChat).toHaveBeenCalledWith(CHAT_ID, 10);
  });

  it('чужий платёж нельзя оплатить через callback', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.scheduleFindUnique.mockResolvedValue({
      id: 's-1',
      amount: 1000,
      paidAmount: null,
      dueDate: new Date(),
      status: 'PENDING',
      credit: { userId: 'other-user' },
    });

    await handleTelegramUpdate(callback('pay:ok:s-1'));

    expect(mocks.payInstallment).not.toHaveBeenCalled();
  });

  it('проверяет секрет webhook', () => {
    expect(telegramService.verifyWebhookSecret('test-secret')).toBe(true);
    expect(telegramService.verifyWebhookSecret('wrong')).toBe(false);
    expect(telegramService.verifyWebhookSecret(undefined)).toBe(false);
  });
});
