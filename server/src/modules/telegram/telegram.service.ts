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
  type SendMessageOptions,
} from './telegram.api';
import {
  deleteUserMessage,
  renderMainScreen,
} from './telegram.chat';
import { earlyRepaymentPresets, escapeHtml, formatDate, formatMoney, parseCommand, remainingAmount, utcMonthRange } from './telegram.format';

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

async function reply(chatId: number | string, text: string, options: SendMessageOptions = {}): Promise<void> {
  try {
    await renderMainScreen(chatId, text, options);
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
    '/payments — платежи текущего месяца',
    '/early — досрочное погашение',
    '/on и /off — включить или выключить уведомления',
    '/stop — отвязать Telegram от аккаунта',
    '/help — эта справка',
    '',
    'Привязать аккаунт: откройте приложение → Настройки → Telegram.',
  ].join('\n');
}


function mainKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '💳 Мои долги', callback_data: 'nav:debts' }],
      [{ text: '📅 Платежи в этом месяце', callback_data: 'nav:payments' }],
      [{ text: '⚡ Досрочное погашение', callback_data: 'nav:early' }],
    ],
  };
}

async function dashboardMessage(chatId: number | string, userId: string): Promise<void> {
  const summary = await creditsService.summary(userId);
  const lines = [
    '<b>Credit Tracker</b>',
    '',
    `💳 Активных долгов: <b>${summary.activeCount}</b>`,
    `💰 Остаток долга: <b>${formatMoney(summary.outstandingSum)}</b>`,
    `📆 Плановые платежи в этом месяце: <b>${formatMoney(summary.monthlyPayments)}</b>`,
    summary.monthlyIncome === null
      ? 'Доход не указан — свободные деньги не рассчитаны.'
      : `🟢 Свободно: <b>${formatMoney(summary.freeMoney)}</b>`,
    summary.graceReplenishTotal > 0
      ? `ℹ️ Пополнение грейса отдельно: <b>${formatMoney(summary.graceReplenishTotal)}</b>`
      : '',
    summary.debtFreeDate ? `🏁 Последний платёж по графику: ${formatDate(summary.debtFreeDate)}` : '',
  ].filter(Boolean);
  await reply(chatId, lines.join('\n'), { reply_markup: mainKeyboard() });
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

  await dashboardMessage(chatId, user.id);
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
    ]
      .filter(Boolean)
      .join('\n'),
    { reply_markup: mainKeyboard() },
  );
}

async function debtsMessage(chatId: number | string, userId: string): Promise<void> {
  const credits = (await creditsService.list(userId)).filter((credit) => credit.status === 'ACTIVE');

  if (credits.length === 0) {
    await reply(chatId, '🎉 Активных кредитов нет. Отличная работа!', { reply_markup: mainKeyboard() });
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
    { reply_markup: mainKeyboard() },
  );
}

async function paymentsMessage(chatId: number | string, userId: string): Promise<void> {
  const { start: monthStart, end: nextMonthStart } = utcMonthRange();
  const items = await prisma.paymentSchedule.findMany({
    where: {
      status: { in: ['PENDING', 'PARTIALLY_PAID'] },
      dueDate: { gte: monthStart, lt: nextMonthStart },
      credit: { userId, status: 'ACTIVE' },
    },
    include: { credit: { select: { name: true, type: true, graceReplenishSum: true, frozen: true } } },
    orderBy: { dueDate: 'asc' },
  });

  const isGraceReplenishment = (item: (typeof items)[number]) =>
    item.credit.type === 'CREDIT_CARD' &&
    Number(item.interestPart) === 0 &&
    Number(item.amount) === Number(item.credit.graceReplenishSum ?? -1);
  const visibleItems = items.filter((item) =>
    !(item.credit.type === 'CREDIT_CARD' && item.credit.frozen) || isGraceReplenishment(item),
  );
  const regularItems = visibleItems.filter((item) => !isGraceReplenishment(item));
  const graceItems = visibleItems.filter(isGraceReplenishment);

  if (visibleItems.length === 0) {
    await reply(chatId, '🎉 В этом месяце открытых платежей по графику нет.', { reply_markup: {
      inline_keyboard: [[{ text: '↩️ На главную', callback_data: 'nav:home' }]],
    }});
    return;
  }

  const lines = [
    ...(regularItems.length ? ['<b>Обязательные платежи</b>', ...regularItems.map((item) => {
      const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
      return `• <b>${escapeHtml(item.credit.name)}</b> — ${formatMoney(left)} до <b>${formatDate(item.dueDate)}</b>`;
    })] : ['Обязательных платежей в этом месяце нет.']),
    ...(graceItems.length ? ['', '<b>Пополнение грейс-периода (отдельно, не входит в обязательства)</b>', ...graceItems.map((item) => {
      const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
      return `• ${escapeHtml(item.credit.name)} — ${formatMoney(left)} до ${formatDate(item.dueDate)}`;
    })] : []),
  ];

  const keyboard = regularItems.map((item) => {
    const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
    const label = `✅ ${item.credit.name.slice(0, 20)} — ${Math.round(left).toLocaleString('ru-RU')} ₽`;
    return [{ text: label.slice(0, 60), callback_data: `pay:ask:${item.id}` }];
  });
  keyboard.push([{ text: '↩️ На главную', callback_data: 'nav:home' }]);

  await reply(chatId,
    [`📅 <b>Платежи за текущий месяц</b>`, '', ...lines,
      '', regularItems.length ? 'Для отметки обязательного платежа выберите его ниже.' : ''].filter(Boolean).join('\n'),
    { reply_markup: { inline_keyboard: keyboard } },
  );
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

  await reply(chatId, text, { reply_markup: keyboard });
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
    await dashboardMessage(chatId, userId);
    return { ok: true, text };
  } catch (error) {
    const text =
      error instanceof AppError ? error.message : 'Не удалось отметить платёж. Попробуйте в приложении.';
    await reply(chatId, `❌ ${escapeHtml(text)}`);
    return { ok: false, text };
  }
}


async function earlyMessage(chatId: number | string): Promise<void> {
  await reply(chatId, '<b>⚡ Досрочное погашение</b>\n\nВыберите стратегию:', {
    reply_markup: { inline_keyboard: [
      [{ text: '🏔 Лавина — сначала высокая ставка', callback_data: 'early:mode:avalanche' }],
      [{ text: '⛄ Снежный ком — сначала меньший долг', callback_data: 'early:mode:snowball' }],
      [{ text: '↩️ На главную', callback_data: 'nav:home' }],
    ] },
  });
}

async function earlyCreditsMessage(
  chatId: number | string, userId: string, mode: 'avalanche' | 'snowball',
): Promise<void> {
  const credits = await prisma.credit.findMany({
    where: {
      userId,
      status: 'ACTIVE',
      type: { notIn: ['LOAN', 'CREDIT_CARD', 'MICROLOAN'] },
      outstanding: { gt: 0 },
    },
    select: { id: true, name: true, outstanding: true, annualRate: true },
    orderBy: mode === 'avalanche'
      ? [{ annualRate: 'desc' }, { outstanding: 'desc' }]
      : [{ outstanding: 'asc' }, { annualRate: 'desc' }],
  });
  if (credits.length === 0) {
    await reply(chatId, 'Нет активных кредитов, для которых доступно досрочное погашение.', {
      reply_markup: { inline_keyboard: [[{ text: '↩️ К выбору стратегии', callback_data: 'nav:early' }]] },
    });
    return;
  }
  const strategyLabel = mode === 'avalanche' ? 'Лавина' : 'Снежный ком';
  const keyboard = credits.map((credit) => [{
    text: `${credit.name.slice(0, 28)} · ${formatMoney(Number(credit.outstanding))}`,
    callback_data: `early:credit:${credit.id}`,
  }]);
  keyboard.push([{ text: '↩️ К выбору стратегии', callback_data: 'nav:early' }]);
  await reply(chatId, `<b>⚡ Досрочное погашение · ${strategyLabel}</b>\n\nВыберите кредит. Суммы будут предложены с шагом 1 000 ₽.`, {
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function earlyAmountsMessage(chatId: number | string, userId: string, creditId: string): Promise<void> {
  const credit = await prisma.credit.findFirst({
    where: { id: creditId, userId, status: 'ACTIVE' },
    select: { id: true, name: true, type: true, outstanding: true },
  });
  if (!credit || ['LOAN', 'CREDIT_CARD', 'MICROLOAN'].includes(credit.type)) {
    await reply(chatId, '❌ Этот кредит не найден или досрочное погашение для него недоступно.', {
      reply_markup: { inline_keyboard: [[{ text: '↩️ К списку долгов', callback_data: 'nav:early' }]] },
    });
    return;
  }
  const amounts = earlyRepaymentPresets(Number(credit.outstanding));
  if (amounts.length === 0) {
    await reply(chatId, `По кредиту «${escapeHtml(credit.name)}» остаток меньше 1 000 ₽. Быстрые суммы доступны только кратно 1 000 ₽.`, {
      reply_markup: { inline_keyboard: [[{ text: '↩️ К списку долгов', callback_data: 'nav:early' }]] },
    });
    return;
  }
  const rows: { text: string; callback_data: string }[][] = [];
  for (let index = 0; index < amounts.length; index += 2) {
    rows.push(amounts.slice(index, index + 2).map((amount) => ({
      text: formatMoney(amount),
      callback_data: `early:select:${credit.id}:${amount}`,
    })));
  }
  rows.push([{ text: '↩️ К списку долгов', callback_data: 'nav:early' }]);
  await reply(chatId,
    `<b>${escapeHtml(credit.name)}</b>\nОстаток: <b>${formatMoney(Number(credit.outstanding))}</b>\n\nВыберите сумму досрочного погашения:`,
    { reply_markup: { inline_keyboard: rows } },
  );
}

async function confirmEarlyMessage(
  chatId: number | string, userId: string, creditId: string, amount: number,
): Promise<void> {
  const credit = await prisma.credit.findFirst({
    where: { id: creditId, userId, status: 'ACTIVE' },
    select: { id: true, name: true, type: true, outstanding: true },
  });
  if (!credit || ['LOAN', 'CREDIT_CARD', 'MICROLOAN'].includes(credit.type) ||
      !Number.isInteger(amount) || amount < 1000 || amount % 1000 !== 0 ||
      amount > Number(credit.outstanding)) {
    await reply(chatId, '❌ Кредит или сумма изменились. Обновите список и выберите сумму заново.', {
      reply_markup: { inline_keyboard: [[{ text: '↩️ К досрочному погашению', callback_data: 'nav:early' }]] },
    });
    return;
  }
  await reply(chatId,
    `Подтвердите досрочное погашение:\n\n<b>${escapeHtml(credit.name)}</b>\nСумма: <b>${formatMoney(amount)}</b>\nОстаток до операции: ${formatMoney(Number(credit.outstanding))}\n\nОперация изменит остаток долга, график и историю платежей.`,
    { reply_markup: { inline_keyboard: [
      [{ text: '✅ Подтвердить досрочное погашение', callback_data: `early:ok:${credit.id}:${amount}` }],
      [{ text: '↩️ Отмена', callback_data: 'nav:early' }],
    ] } },
  );
}

async function applyEarlyRepayment(
  chatId: number | string, userId: string, creditId: string, amount: number, confirmationMessageId: number,
): Promise<void> {
  try {
    const credit = await prisma.credit.findFirst({
      where: { id: creditId, userId, status: 'ACTIVE' },
      select: { id: true, name: true, type: true, outstanding: true },
    });
    if (!credit || ['LOAN', 'CREDIT_CARD', 'MICROLOAN'].includes(credit.type) ||
        !Number.isInteger(amount) || amount < 1000 || amount % 1000 !== 0 ||
        amount > Number(credit.outstanding)) {
      throw new AppError(409, 'Кредит или остаток изменились. Операция не выполнена.');
    }
    await paymentsService.earlyRepayment(
      userId,
      creditId,
      { amount, note: 'Досрочное погашение через Telegram' },
      `telegram:early:${creditId}:${amount}:${confirmationMessageId}`,
    );
    await dashboardMessage(chatId, userId);
  } catch (error) {
    const message = error instanceof AppError
      ? error.message
      : 'Не удалось выполнить досрочное погашение. Проверьте сумму и попробуйте ещё раз.';
    await reply(chatId, `❌ ${escapeHtml(message)}`, {
      reply_markup: { inline_keyboard: [
        [{ text: '↩️ К досрочному погашению', callback_data: 'nav:early' }],
        [{ text: '🏠 На главную', callback_data: 'nav:home' }],
      ] },
    });
  }
}

async function handleMessage(message: TelegramMessage): Promise<void> {
  const chatId = message.chat.id;
  // Команда пользователя удаляется в личном чате; интерфейсное сообщение редактируем на месте.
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

    case '/early':
    case '/досрочно':
      await earlyMessage(chatId);
      return;

    case '/on':
    case '/вкл':
      await prisma.user.update({
        where: { id: user.id },
        data: { telegramNotificationsEnabled: true },
      });
      await dashboardMessage(chatId, user.id);
      return;

    case '/off':
    case '/выкл':
      await prisma.user.update({
        where: { id: user.id },
        data: { telegramNotificationsEnabled: false },
      });
      await dashboardMessage(chatId, user.id);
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
  const data = query.data ?? '';
  const parts = data.split(':');
  const user = await getLinkedUser(chatId);

  if (!user || (query.message?.chat.type === 'private' && String(query.from.id) !== String(chatId))) {
    await telegramApi.answerCallbackQuery(query.id, 'Аккаунт не привязан').catch(() => undefined);
    await reply(chatId, '🔗 Аккаунт не привязан. Откройте Настройки → Telegram в приложении.');
    return;
  }

  try {
    if (parts[0] === 'nav') {
      await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
      if (parts[1] === 'home') await dashboardMessage(chatId, user.id);
      else if (parts[1] === 'debts') await debtsMessage(chatId, user.id);
      else if (parts[1] === 'payments') await paymentsMessage(chatId, user.id);
      else if (parts[1] === 'early') await earlyMessage(chatId);
      else await dashboardMessage(chatId, user.id);
      return;
    }

    if (parts[0] === 'early' && parts[1] === 'mode' &&
        (parts[2] === 'avalanche' || parts[2] === 'snowball')) {
      await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
      await earlyCreditsMessage(chatId, user.id, parts[2]);
      return;
    }

    if (parts[0] === 'early' && parts[1] === 'credit' && parts[2]) {
      await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
      await earlyAmountsMessage(chatId, user.id, parts[2]);
      return;
    }

    if (parts[0] === 'early' && parts[1] === 'select' && parts[2] && parts[3]) {
      const amount = Number(parts[3]);
      await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
      await confirmEarlyMessage(chatId, user.id, parts[2], amount);
      return;
    }

    if (parts[0] === 'early' && parts[1] === 'ok' && parts[2] && parts[3]) {
      const amount = Number(parts[3]);
      await telegramApi.answerCallbackQuery(query.id, 'Проверяю операцию…').catch(() => undefined);
      const confirmationMessageId = query.message?.message_id;
      if (!confirmationMessageId) {
        await telegramApi.answerCallbackQuery(query.id, 'Не удалось проверить экран подтверждения').catch(() => undefined);
        return;
      }
      await applyEarlyRepayment(chatId, user.id, parts[2], amount, confirmationMessageId);
      return;
    }

    if (parts[0] === 'pay' && parts[1] === 'ask' && parts[2]) {
      await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
      await askPay(chatId, user.id, parts[2]);
      return;
    }

    if (parts[0] === 'pay' && parts[1] === 'ok' && parts[2]) {
      await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);
      await confirmPay(chatId, user.id, parts[2]);
      return;
    }

    if (parts[0] === 'pay' && parts[1] === 'no') {
      await telegramApi.answerCallbackQuery(query.id, 'Отменено').catch(() => undefined);
      await dashboardMessage(chatId, user.id);
      return;
    }
  } catch (error) {
    console.error('[telegram] Ошибка callback:', (error as Error).message);
    await reply(chatId, '❌ Не удалось выполнить действие. Обновите экран и попробуйте снова.');
  }

  await telegramApi.answerCallbackQuery(query.id, 'Кнопка устарела').catch(() => undefined);
  await dashboardMessage(chatId, user.id);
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
