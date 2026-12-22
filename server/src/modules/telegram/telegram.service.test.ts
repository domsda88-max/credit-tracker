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
    chatStateFindUnique: vi.fn(),
    chatStateUpsert: vi.fn(),
    chatStateUpdateMany: vi.fn(),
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
    creditGetById: vi.fn(),
    creditCreate: vi.fn(),
    creditUpdate: vi.fn(),
    creditRemove: vi.fn(),
    creditToggleFreeze: vi.fn(),
    creditRenewFreeze: vi.fn(),
    payInstallment: vi.fn(),
    cancelPayment: vi.fn(),
    previewEarly: vi.fn(),
    earlyRepayment: vi.fn(),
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
    telegramChatState: {
      findUnique: mocks.chatStateFindUnique,
      upsert: mocks.chatStateUpsert,
      updateMany: mocks.chatStateUpdateMany,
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
  creditsService: {
    list: mocks.creditList,
    summary: mocks.creditSummary,
    getById: mocks.creditGetById,
    create: mocks.creditCreate,
    update: mocks.creditUpdate,
    remove: mocks.creditRemove,
    toggleFreeze: mocks.creditToggleFreeze,
    renewFreezeCycle: mocks.creditRenewFreeze,
  },
}));

vi.mock('../payments/payments.service', () => ({
  paymentsService: {
    payInstallment: mocks.payInstallment,
    cancelPayment: mocks.cancelPayment,
    previewEarlyRepayment: mocks.previewEarly,
    earlyRepayment: mocks.earlyRepayment,
  },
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
    mocks.chatStateFindUnique.mockResolvedValue(null);
    mocks.chatStateUpsert.mockResolvedValue({});
    mocks.chatStateUpdateMany.mockResolvedValue({ count: 1 });
    mocks.creditList.mockResolvedValue([]);
    mocks.creditSummary.mockResolvedValue({
      activeCount: 1,
      closedCount: 0,
      principalSum: 100000,
      outstandingSum: 60000,
      totalPaidSum: 40000,
      debtFreeDate: new Date(Date.UTC(2027, 5, 1)),
      monthlyPayments: 10000,
      freeMoney: 5000,
      accelerator: null,
    });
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
    const buttons = (call?.[2]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.some((button: any) => button.callback_data === 'pay:s-1')).toBe(true);
    expect(buttons.some((button: any) => button.callback_data === 'pays:paid')).toBe(true);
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
      expect.stringMatching(/^telegram:s-1:/),
    );
    expect(mocks.answerCallbackQuery).toHaveBeenCalledWith('cb-1');
    expect(mocks.clearChat).toHaveBeenCalledWith(CHAT_ID, 10);
  });

  it('кнопка из напоминания сохраняет остальные платежи в том же сообщении', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.scheduleFindUnique.mockResolvedValue({
      id: 's-1',
      amount: 1000,
      paidAmount: null,
      dueDate: new Date(Date.UTC(2026, 11, 22)),
      status: 'PENDING',
      credit: { name: 'Карта А', userId: 'user-1' },
    });
    mocks.payInstallment.mockResolvedValue({});

    const update: any = callback('reminderpaid:s-1');
    update.callback_query.message.text = 'Сегодня платежи: Карта А и Карта Б';
    update.callback_query.message.reply_markup = {
      inline_keyboard: [
        [{ text: 'Оплатил: Карта А', callback_data: 'reminderpaid:s-1' }],
        [{ text: 'Оплатил: Карта Б', callback_data: 'reminderpaid:s-2' }],
        [{ text: 'Открыть Credit Tracker', url: 'https://example.com' }],
      ],
    };

    await handleTelegramUpdate(update);

    const edit = mocks.editMessageText.mock.calls.at(-1);
    expect(edit?.[2]).toContain('Оплачено: Карта А');
    const buttons = (edit?.[3]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.some((button: any) => button.callback_data === 'reminderpaid:s-1')).toBe(false);
    expect(buttons.some((button: any) => button.callback_data === 'reminderpaid:s-2')).toBe(true);
    expect(buttons.some((button: any) => button.url === 'https://example.com')).toBe(true);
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

  it('/start у привязанного пользователя показывает главную с полной inline-навигацией', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);

    await handleTelegramUpdate(message('/start'));

    const call = mocks.sendMessage.mock.calls.at(-1);
    const buttons = call?.[2]?.reply_markup?.inline_keyboard?.flat() ?? [];
    expect(buttons.map((button: any) => button.callback_data)).toEqual(
      expect.arrayContaining(['nav:home', 'nav:debts', 'nav:payments', 'nav:freedom', 'nav:new', 'nav:settings']),
    );
  });

  it('/menu возвращает пользователя на главную с полной навигацией', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    await handleTelegramUpdate(message('/menu'));
    const call = mocks.sendMessage.mock.calls.at(-1);
    const buttons = call?.[2]?.reply_markup?.inline_keyboard?.flat() ?? [];
    expect(call?.[1]).toContain('Обзор');
    expect(buttons.some((button: any) => button.callback_data === 'nav:debts')).toBe(true);
    expect(buttons.some((button: any) => button.callback_data === 'nav:settings')).toBe(true);
  });

  it('каждый inline-экран содержит полную навигацию по разделам', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditList.mockResolvedValue([]);
    await handleTelegramUpdate(message('🏦 Задолженности'));
    const call = mocks.sendMessage.mock.calls.at(-1);
    const buttons = call?.[2]?.reply_markup?.inline_keyboard?.flat() ?? [];
    expect(buttons.map((button: any) => button.callback_data)).toEqual(
      expect.arrayContaining(['nav:home', 'nav:debts', 'nav:payments', 'nav:freedom', 'nav:new', 'nav:settings']),
    );
  });

  it('кнопка меню «Долги» открывает список кредитов', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditList.mockResolvedValue([
      {
        id: 'c-1',
        name: 'Карта',
        outstanding: 60000,
        status: 'ACTIVE',
        nextPayment: null,
      },
    ]);

    await handleTelegramUpdate(message('🏦 Задолженности'));

    const call = mocks.sendMessage.mock.calls.at(-1);
    const buttons = (call?.[2]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.some((button: any) => button.callback_data === 'card:c-1')).toBe(true);
  });

  it('добавление кредита: мастер ведёт по шагам и сохраняет', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    let stored: any = null;
    mocks.chatStateUpsert.mockImplementation(({ create }: any) => {
      stored = create.state;
      return Promise.resolve({});
    });
    mocks.chatStateFindUnique.mockImplementation(() =>
      Promise.resolve(stored ? { state: stored } : null),
    );
    mocks.creditCreate.mockResolvedValue({
      id: 'c-new',
      name: 'Новый кредит',
      principal: 100000,
    });

    // Тип кредита.
    await handleTelegramUpdate(callback('new:CONSUMER'));
    expect(stored).toMatchObject({ kind: 'create', creditType: 'CONSUMER', step: 0 });

    // Название.
    await handleTelegramUpdate(message('Новый кредит'));
    expect(stored).toMatchObject({ step: 1, data: { name: 'Новый кредит' } });

    // Сумма.
    await handleTelegramUpdate(message('100000'));
    expect(stored).toMatchObject({ step: 2, data: { principal: 100000 } });

    // Ставка.
    await handleTelegramUpdate(message('18,5'));
    expect(stored).toMatchObject({ step: 3, data: { annualRate: 18.5 } });

    // Дата выдачи.
    await handleTelegramUpdate(message('-'));
    // Срок.
    await handleTelegramUpdate(message('24'));
    // День платежа.
    await handleTelegramUpdate(message('15'));
    // Тип платежа → создание.
    await handleTelegramUpdate(message('1'));

    expect(mocks.creditCreate).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        name: 'Новый кредит',
        type: 'CONSUMER',
        principal: 100000,
        annualRate: 18.5,
        termMonths: 24,
        paymentDay: 15,
        paymentType: 'ANNUITY',
      }),
    );
    expect(mocks.sendMessage.mock.calls.at(-1)?.[1]).toContain('Новый долг добавлен');
  });

  it('оплата с другой суммой использует введённое значение', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.scheduleFindUnique.mockResolvedValue({
      id: 's-1',
      amount: 1000,
      paidAmount: null,
      dueDate: new Date(Date.UTC(2026, 11, 10)),
      status: 'PENDING',
      credit: { name: 'Карта', userId: 'user-1' },
    });
    mocks.payInstallment.mockResolvedValue({});

    let stored: any = null;
    mocks.chatStateUpsert.mockImplementation(({ create }: any) => {
      stored = create.state;
      return Promise.resolve({});
    });
    mocks.chatStateFindUnique.mockImplementation(() =>
      Promise.resolve(stored ? { state: stored } : null),
    );

    // Открыть ввод суммы.
    await handleTelegramUpdate(callback('paya:s-1'));
    expect(stored).toMatchObject({ kind: 'pay', scheduleId: 's-1', field: 'amount' });

    // Ввести частичную сумму.
    await handleTelegramUpdate(message('250'));
    expect(stored).toMatchObject({ amount: 250 });

    // Подтвердить.
    await handleTelegramUpdate(callback('payok:s-1'));

    expect(mocks.payInstallment).toHaveBeenCalledWith(
      'user-1',
      's-1',
      expect.objectContaining({ amount: 250 }),
      expect.stringMatching(/^telegram:s-1:/),
    );
  });

  it('настройки: переключатель уведомлений меняет состояние', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);

    await handleTelegramUpdate(callback('set:notif'));

    expect(mocks.userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: { telegramNotificationsEnabled: false },
      }),
    );
  });

  it('карточка кредита: кнопка оплаты открывает конкретный платёж графика', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditGetById.mockResolvedValue({
      id: 'c-1',
      name: 'Потребкредит',
      type: 'CONSUMER',
      paymentType: 'ANNUITY',
      status: 'ACTIVE',
      frozen: false,
      principal: 100000,
      outstanding: 80000,
      annualRate: 18,
      termMonths: 24,
      totalPaid: 20000,
      schedule: [
        {
          id: 's-9',
          amount: 5000,
          paidAmount: null,
          dueDate: new Date(Date.UTC(2027, 0, 10)),
          status: 'PENDING',
        },
      ],
      events: [],
    });

    await handleTelegramUpdate(callback('card:c-1'));

    const call = mocks.editMessageText.mock.calls.at(-1);
    const buttons = (call?.[3]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.some((button: any) => button.callback_data === 'pay:s-9')).toBe(true);
    expect(buttons.some((button: any) => button.callback_data === 'pay:c-1')).toBe(false);
  });

  it('история платежей открывается с карточки', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditGetById.mockResolvedValue({
      id: 'c-1',
      name: 'Карта',
      type: 'CREDIT_CARD',
      paymentType: 'MIN_PAYMENT',
      status: 'ACTIVE',
      frozen: false,
      principal: 50000,
      outstanding: 30000,
      annualRate: 25,
      termMonths: 1,
      totalPaid: 20000,
      schedule: [],
      events: [
        {
          id: 'e-1',
          kind: 'MIN_PAYMENT',
          amount: 3000,
          paidAt: new Date(Date.UTC(2026, 11, 1)),
          note: null,
          cancelledAt: null,
        },
      ],
    });

    await handleTelegramUpdate(callback('hist:c-1'));

    const call = mocks.editMessageText.mock.calls.at(-1);
    expect(call?.[2]).toContain('История');
    expect(call?.[2]).toContain('3');
  });

  it('в списке долгов показаны закрытые кредиты', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditList.mockResolvedValue([
      {
        id: 'c-closed',
        name: 'Старый кредит',
        outstanding: 0,
        status: 'CLOSED',
        nextPayment: null,
      },
    ]);

    await handleTelegramUpdate(message('🏦 Задолженности'));

    const call = mocks.sendMessage.mock.calls.at(-1);
    const buttons = (call?.[2]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.some((button: any) => button.callback_data === 'card:c-closed')).toBe(true);
  });

  it('частота мотивации сохраняется из настроек', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);

    await handleTelegramUpdate(callback('pd:3'));

    expect(mocks.userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: { motivationPerDay: 3 },
      }),
    );
  });

  it('досрочное погашение: прогноз и подтверждение', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditGetById.mockResolvedValue({
      id: 'c-1',
      name: 'Ипотека',
      type: 'MORTGAGE',
      paymentType: 'ANNUITY',
      status: 'ACTIVE',
      frozen: false,
      principal: 1000000,
      outstanding: 700000,
      annualRate: 10,
      termMonths: 120,
      totalPaid: 300000,
      schedule: [],
      events: [],
    });
    mocks.previewEarly.mockResolvedValue({
      isFull: false,
      amount: 50000,
      newOutstanding: 650000,
      monthSaved: 3,
      interestSaved: 45000,
      interestAfter: 0,
      totalAfter: 0,
      currentTotal: 0,
      paymentBefore: 0,
      paymentAfter: 12000,
      monthsAfter: 0,
      accruedInterest: 0,
      principalPart: 50000,
      principalToBalance: 50000,
      overpayment: 0,
      days: 1,
      coversInterest: true,
      minAmount: 100,
      effectiveDate: new Date(),
    });
    mocks.earlyRepayment.mockResolvedValue({});

    let stored: any = null;
    mocks.chatStateUpsert.mockImplementation(({ create }: any) => {
      stored = create.state;
      return Promise.resolve({});
    });
    mocks.chatStateFindUnique.mockImplementation(() =>
      Promise.resolve(stored ? { state: stored } : null),
    );

    await handleTelegramUpdate(callback('early:c-1'));
    expect(stored).toMatchObject({ kind: 'early', creditId: 'c-1' });

    await handleTelegramUpdate(message('50000'));
    expect(mocks.previewEarly).toHaveBeenCalledWith(
      'user-1',
      'c-1',
      expect.objectContaining({ amount: 50000 }),
    );
    expect(mocks.sendMessage.mock.calls.at(-1)?.[1]).toContain('Прогноз досрочки');

    await handleTelegramUpdate(callback('earlyok:c-1'));
    expect(mocks.earlyRepayment).toHaveBeenCalledWith(
      'user-1',
      'c-1',
      expect.objectContaining({ amount: 50000 }),
      expect.stringMatching(/^telegram-early:c-1:/),
    );
  });

  it('редактирование: доступны дата выдачи и остаток, прошедшее можно отметить оплаченным', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditGetById.mockResolvedValue({
      id: 'c-1',
      name: 'Потребкредит',
      type: 'CONSUMER',
      paymentType: 'ANNUITY',
      status: 'ACTIVE',
      frozen: false,
      principal: 100000,
      outstanding: 80000,
      annualRate: 18,
      termMonths: 24,
      startDate: new Date(Date.UTC(2025, 0, 10)),
      totalPaid: 20000,
      schedule: [
        {
          id: 's-1',
          amount: 5000,
          paidAmount: null,
          dueDate: new Date(Date.UTC(2025, 1, 10)),
          status: 'PENDING',
        },
      ],
      events: [],
    });

    await handleTelegramUpdate(callback('edt:c-1'));
    const menu = mocks.editMessageText.mock.calls.at(-1);
    const menuButtons = (menu?.[3]?.reply_markup?.inline_keyboard ?? []).flat();
    expect(menuButtons.some((b: any) => b.callback_data === 'edtf:c-1:startDate')).toBe(true);
    expect(menuButtons.some((b: any) => b.callback_data === 'edtf:c-1:outstanding')).toBe(true);
    expect(menuButtons.some((b: any) => b.callback_data === 'mpap:c-1')).toBe(true);

    mocks.creditUpdate.mockResolvedValue({});
    await handleTelegramUpdate(callback('mpapok:c-1'));
    expect(mocks.creditUpdate).toHaveBeenCalledWith('user-1', 'c-1', { markPastAsPaid: true });
  });

  it('редактирование даты выдачи передаёт Date, а не строку', async () => {
    mocks.userFindUnique.mockResolvedValue(linkedUser);
    mocks.creditGetById.mockResolvedValue({
      id: 'c-1',
      name: 'Потребкредит',
      type: 'CONSUMER',
      status: 'ACTIVE',
      principal: 100000,
      outstanding: 80000,
      annualRate: 18,
      termMonths: 24,
      startDate: new Date(Date.UTC(2025, 0, 10)),
      totalPaid: 20000,
      schedule: [],
      events: [],
    });
    mocks.creditUpdate.mockResolvedValue({});

    let stored: any = null;
    mocks.chatStateUpsert.mockImplementation(({ create }: any) => {
      stored = create.state;
      return Promise.resolve({});
    });
    mocks.chatStateFindUnique.mockImplementation(() =>
      Promise.resolve(stored ? { state: stored } : null),
    );

    await handleTelegramUpdate(callback('edtf:c-1:startDate'));
    await handleTelegramUpdate(message('01.02.2025'));

    expect(mocks.creditUpdate).toHaveBeenCalledWith(
      'user-1',
      'c-1',
      { startDate: new Date(Date.UTC(2025, 1, 1)) },
    );
  });
});
