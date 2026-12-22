import crypto from 'node:crypto';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { AppError } from '../../middlewares/errorHandler';
import { createCreditSchema } from '../credits/credits.schemas';
import { creditsService } from '../credits/credits.service';
import { paymentsService } from '../payments/payments.service';
import {
  getBotUsername,
  isTelegramConfigured,
  telegramApi,
  type InlineKeyboardMarkup,
  type ReplyMarkup,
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
import {
  backBtn,
  btn,
  grid,
  homeRow,
  SECTION_BUTTONS,
} from './telegram.keyboards';
import {
  escapeHtml,
  formatDate,
  formatLeadDays,
  formatMoney,
  formatPercent,
  parseCommand,
  parseDateInput,
  parseMoneyInput,
  parseNonNegativeMoneyInput,
  pluralMonths,
  remainingAmount,
  truncate,
} from './telegram.format';
import {
  clearWizardState,
  readWizardState,
  writeWizardState,
  type SettingsField,
  type WizardField,
  type WizardState,
} from './telegram.state';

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

function errorMessage(error: unknown, fallback = 'Что-то пошло не так. Попробуйте ещё раз.'): string {
  return error instanceof AppError ? error.message : fallback;
}

function appBaseUrl(): string | null {
  const base = env.APP_URL ?? env.PUBLIC_BASE_URL ?? process.env.RENDER_EXTERNAL_URL;
  return base ? base.replace(/\/+$/, '') : null;
}

async function reply(chatId: number | string, text: string): Promise<void> {
  try {
    await sendBotMessage(chatId, text);
  } catch (error) {
    console.error('[telegram] Не удалось отправить сообщение:', (error as Error).message);
  }
}

const LINKED_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  timezone: true,
  reminderHour: true,
  leadDaysList: true,
  motivationEnabled: true,
  motivationTime: true,
  motivationPerDay: true,
  monthlyIncome: true,
  telegramUsername: true,
  telegramLinkedAt: true,
  telegramNotificationsEnabled: true,
} as const;

async function getLinkedUser(chatId: number | string) {
  return prisma.user.findUnique({
    where: { telegramChatId: chatKey(chatId) },
    select: LINKED_USER_SELECT,
  });
}

type LinkedUser = NonNullable<Awaited<ReturnType<typeof getLinkedUser>>>;

/**
 * Отправить/заменить экран. В callback-сценарии сохраняем сообщение, на кнопку
 * которого нажали, и правим его на месте — в чате остаётся один экран.
 */
function removeInlineCallbackButton(
  markup: InlineKeyboardMarkup | undefined,
  callbackData: string,
): InlineKeyboardMarkup {
  return {
    inline_keyboard: (markup?.inline_keyboard ?? [])
      .map((row) => row.filter((button) => button.callback_data !== callbackData))
      .filter((row) => row.length > 0),
  };
}

async function render(
  chatId: number | string,
  messageId: number | undefined,
  text: string,
  keyboard?: ReplyMarkup,
): Promise<void> {
  const normalizedKeyboard: ReplyMarkup | undefined = keyboard && 'inline_keyboard' in keyboard
    ? {
        inline_keyboard: [
          ...keyboard.inline_keyboard,
          [btn('💠 Обзор', 'nav:home'), btn('🏦 Задолженности', 'nav:debts')],
          [btn('📅 Платежи', 'nav:payments'), btn('🎯 Свобода', 'nav:freedom')],
          [btn('➕ Новый долг', 'nav:new'), btn('⚙️ Настройки', 'nav:settings')],
        ],
      }
    : keyboard;
  const options = normalizedKeyboard ? { reply_markup: normalizedKeyboard } : {};
  if (messageId != null) {
    await clearBotChat(chatId, messageId);
    await editOrSendBotMessage(chatId, messageId, text, options);
    return;
  }
  await sendBotMessage(chatId, text, options);
}

/* ----------------------------- подписи и виды ----------------------------- */

const CREDIT_TYPE_LABEL: Record<string, string> = {
  CREDIT_CARD: '💳 Кредитная карта',
  CONSUMER: '🏦 Потребкредит',
  MORTGAGE: '🏠 Ипотека',
  INSTALLMENT: '🧾 Рассрочка',
  MICROLOAN: '⚡ Микрозайм',
  LOAN: '🤝 Частный заём',
};

const PAYMENT_TYPE_LABEL: Record<string, string> = {
  ANNUITY: 'аннуитет',
  DIFFERENTIAL: 'дифференцированный',
  MIN_PAYMENT: 'минимальный платёж',
};

function progressBar(percent: number, width = 8): string {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return `${'▰'.repeat(filled)}${'▱'.repeat(width - filled)}`;
}

function debtPercent(principal: number, outstanding: number): number {
  if (!Number.isFinite(principal) || principal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((principal - outstanding) / principal) * 100)));
}

function nextOpen(schedule: Array<Record<string, any>>): Record<string, any> | null {
  return (
    schedule.find((item) => item.status === 'PENDING' || item.status === 'PARTIALLY_PAID') ?? null
  );
}

function helpText(): string {
  return [
    '<b>Credit Tracker</b> — личный помощник по долгам 💸',
    '',
    'Разделы — на клавиатуре ниже:',
    '💠 Обзор — сводка и прогресс',
    '🏦 Задолженности — карточки кредитов и действия',
    '📅 Платежи — оплата и отмена',
    '🎯 Свобода — дата свободы и ускорение',
    '⚙️ Настройки — напоминания, мотивация, доход',
    '➕ Новый долг — добавить кредит за пару шагов',
    '',
    '<b>Команды:</b>',
    '/menu — открыть главное меню',
    '/status — сводка',
    '/debts — кредиты',
    '/payments — платежи',
    '/on • /off — уведомления',
    '/cancel — отменить ввод',
    '/stop — отвязать Telegram',
    '/help — эта справка',
    '',
    'Привязать аккаунт: приложение → Настройки → Telegram.',
  ].join('\n');
}

/* --------------------------------- экраны --------------------------------- */

async function homeScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
): Promise<void> {
  let summary: any = null;
  try {
    summary = await creditsService.summary(user.id);
  } catch (error) {
    console.error('[telegram] Не удалось построить сводку:', (error as Error).message);
  }

  const lines: string[] = ['<b>💠 Обзор</b>', ''];
  lines.push(`👤 ${escapeHtml(user.name || user.email)}`);

  if (summary) {
    const percent = debtPercent(Number(summary.principalSum), Number(summary.outstandingSum));
    lines.push(
      '',
      `💳 Активных: <b>${summary.activeCount}</b> · закрыто: ${summary.closedCount}`,
      `💰 Остаток: <b>${formatMoney(summary.outstandingSum)}</b>`,
      `${progressBar(percent)} ${percent}% пути пройдено`,
      `✅ Выплачено: ${formatMoney(summary.totalPaidSum)}`,
    );
    if (summary.debtFreeDate) {
      lines.push(`🏁 Свобода: <b>${formatDate(summary.debtFreeDate)}</b>`);
    }
    if (summary.monthlyPayments > 0) {
      lines.push(`📅 Нагрузка в этом месяце: <b>${formatMoney(summary.monthlyPayments)}</b>`);
    }
    if (summary.freeMoney !== null && summary.freeMoney !== undefined) {
      lines.push(`🤑 Свободно после платежей: <b>${formatMoney(summary.freeMoney)}</b>`);
    }
  } else {
    lines.push('', 'Пока нет данных по кредитам. Самое время добавить первый 💪');
  }

  lines.push('', 'Выбирай раздел на клавиатуре ниже или жми кнопки 👇');

  const appUrl = appBaseUrl();
  const keyboard: ReplyMarkup = {
    inline_keyboard: appUrl ? [[{ text: '📱 Открыть приложение', web_app: { url: appUrl } }]] : [],
  };

  await render(chatId, messageId, lines.join('\n'), keyboard);
}

async function debtsScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
): Promise<void> {
  const credits = (await creditsService.list(user.id)) ?? [];
  const active = credits.filter((credit) => credit.status === 'ACTIVE');
  const closedList = credits.filter((credit) => credit.status !== 'ACTIVE');
  const closed = closedList.length;

  if (active.length === 0) {
    const text = [
      '<b>🏦 Задолженности</b>',
      '',
      closed > 0
        ? `Закрыто кредитов: <b>${closed}</b>. Новых активных нет 🎉`
        : 'Активных кредитов пока нет. Добавим первый?',
      '',
      'Нажми «➕ Новый долг», чтобы начать.',
    ].join('\n');
    await render(chatId, messageId, text, {
      inline_keyboard: [
        ...grid(
          closedList.map((credit) => btn(`🗂 ${truncate(credit.name, 20)}`, `card:${credit.id}`)),
          1,
        ),
        [btn('➕ Новый долг', 'nav:new')],
        homeRow(),
      ],
    });
    return;
  }

  const total = active.reduce((sum, credit) => sum + Number(credit.outstanding), 0);
  const buttons = active.map((credit) => {
    const left = Number(credit.outstanding);
    return btn(
      `${truncate(credit.name, 20)} · ${formatMoney(left)}`,
      `card:${credit.id}`,
    );
  });
  const closedButtons = closedList.map((credit) =>
    btn(`🗂 ${truncate(credit.name, 20)} · закрыт`, `card:${credit.id}`),
  );

  const lines = [
    `<b>🏦 Задолженности</b> · активных ${active.length}`,
    '',
    ...active.map((credit) => {
      const next = credit.nextPayment;
      const nextLine = next
        ? `\n   📅 ${formatMoney(remainingAmount(Number(next.amount), Number(next.paidAmount ?? 0)))} до ${formatDate(next.dueDate)}`
        : '';
      return `• <b>${escapeHtml(credit.name)}</b> — ${formatMoney(credit.outstanding)}${nextLine}`;
    }),
    '',
    `💰 Итого: <b>${formatMoney(total)}</b>`,
    closed > 0 ? `🗂 Закрыто: ${closed}` : '',
    '',
    'Жми на кредит — там все действия 👇',
  ].filter(Boolean);

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      ...grid(buttons, 1),
      ...(closedButtons.length > 0 ? grid(closedButtons, 1) : []),
      [btn('➕ Новый долг', 'nav:new')],
      homeRow(),
    ],
  });
}

async function cardScreen(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  let credit: any;
  try {
    credit = await creditsService.getById(user.id, creditId);
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Кредит не найден'))}`, {
      inline_keyboard: [homeRow()],
    });
    return;
  }

  const principal = Number(credit.principal);
  const outstanding = Number(credit.outstanding);
  const percent = debtPercent(principal, outstanding);
  const rows = credit.schedule ?? [];
  const next = nextOpen(rows);
  const paidRows = rows.filter((row: any) => row.status === 'PAID').length;
  const totalRows = rows.length;
  const isClosed = credit.status === 'CLOSED';
  const earlyAllowed =
    !isClosed &&
    !['LOAN', 'CREDIT_CARD', 'MICROLOAN'].includes(credit.type) &&
    Number(credit.termMonths) > 0;

  const lines = [
    `<b>${escapeHtml(credit.name)}</b>`,
    `${CREDIT_TYPE_LABEL[credit.type] ?? credit.type} · ${PAYMENT_TYPE_LABEL[credit.paymentType] ?? credit.paymentType}`,
    `${isClosed ? '🟢 закрыт' : '🔵 активен'}${credit.frozen ? ' · 🧊 заморожен' : ''}`,
    '',
    `${progressBar(percent)} <b>${percent}%</b>`,
    `💰 Остаток: <b>${formatMoney(outstanding)}</b>`,
    `🎯 Тело: ${formatMoney(principal)} · ставка ${formatPercent(Number(credit.annualRate))}`,
    `✅ Выплачено: ${formatMoney(credit.totalPaid)}`,
    next
      ? `📅 Ближайший платёж: <b>${formatMoney(remainingAmount(Number(next.amount), Number(next.paidAmount ?? 0)))}</b> до ${formatDate(next.dueDate)}`
      : isClosed
        ? '🎉 Кредит закрыт. Красота!'
        : 'Ближайших платежей нет',
    totalRows > 0 ? `🗓 График: ${paidRows} из ${totalRows} внесено` : '',
    credit.minPayment ? `💳 Мин. платёж: ${formatMoney(credit.minPayment)}` : '',
    credit.nextFreezeCheckAt
      ? `🧊 Следующий цикл: ${formatDate(credit.nextFreezeCheckAt)}`
      : '',
  ].filter(Boolean);

  const actionButtons: ReturnType<typeof btn>[] = [];
  // «Оплатить» открывает конкретный ближайший платёж (id строки графика).
  if (next) actionButtons.push(btn('💸 Оплатить', `pay:${next.id}`));
  if (earlyAllowed) actionButtons.push(btn('⚡ Досрочно', `early:${credit.id}`));
  if (!isClosed) {
    actionButtons.push(
      btn(credit.frozen ? '🔥 Разморозить' : '🧊 Заморозить', `frz:${credit.id}`),
    );
  }
  if (credit.frozen && credit.freezeCycleDays && credit.type === 'CREDIT_CARD') {
    actionButtons.push(btn('♻️ Продлить цикл', `ren:${credit.id}`));
  }
  if (totalRows > 0) actionButtons.push(btn('📅 График', `sched:${credit.id}`));
  if ((credit.events ?? []).length > 0) {
    actionButtons.push(btn('🕘 История', `hist:${credit.id}`));
  }
  actionButtons.push(btn('✏️ Изменить', `edt:${credit.id}`));
  actionButtons.push(btn('🗑 Удалить', `del:${credit.id}`));

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [...grid(actionButtons, 2), [backBtn('debts', '← К долгам')], homeRow()],
  });
}

async function scheduleScreen(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  let credit: any;
  try {
    credit = await creditsService.getById(user.id, creditId);
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Кредит не найден'))}`, {
      inline_keyboard: [homeRow()],
    });
    return;
  }

  const rows: any[] = credit.schedule ?? [];
  if (rows.length === 0) {
    await render(chatId, messageId, '📅 График пуст — по кредиту нет запланированных платежей.', {
      inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
    });
    return;
  }

  const pending = rows.filter((row) => row.status === 'PENDING' || row.status === 'PARTIALLY_PAID');
  const paid = rows.filter((row) => row.status === 'PAID');

  const lines = [
    `<b>📅 График · ${escapeHtml(credit.name)}</b>`,
    '',
    `✅ Внесено: ${paid.length} · ⏳ Осталось: ${pending.length}`,
    '',
    ...pending.slice(0, 15).map((row, index) => {
      const left = remainingAmount(Number(row.amount), Number(row.paidAmount ?? 0));
      const status = row.status === 'PARTIALLY_PAID' ? ' · частично' : '';
      return `${index + 1}. ${formatDate(row.dueDate)} — <b>${formatMoney(left)}</b>${status}`;
    }),
    pending.length > 15 ? `\n…и ещё ${pending.length - 15}` : '',
  ].filter(Boolean);

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      ...(pending[0] ? [[btn('💸 Оплатить ближайший', `pay:${pending[0].id}`)]] : []),
      [btn('← К карточке', `card:${creditId}`)],
      homeRow(),
    ],
  });
}

const EVENT_KIND_LABEL: Record<string, string> = {
  SCHEDULED: '📅 Платёж по графику',
  EARLY_PARTIAL: '⚡ Досрочное погашение',
  EARLY_FULL: '🎉 Полное погашение',
  MIN_PAYMENT: '💳 Минимальный платёж',
  OVERPAYMENT: '➕ Переплата',
};

async function historyScreen(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  let credit: any;
  try {
    credit = await creditsService.getById(user.id, creditId);
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Кредит не найден'))}`, {
      inline_keyboard: [homeRow()],
    });
    return;
  }

  const events: any[] = credit.events ?? [];
  if (events.length === 0) {
    await render(chatId, messageId, '🕘 История пуста — платежей ещё не было.', {
      inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
    });
    return;
  }

  const total = events.reduce(
    (sum, event) => sum + (event.cancelledAt ? 0 : Number(event.amount)),
    0,
  );

  const lines = [
    `<b>🕘 История · ${escapeHtml(credit.name)}</b>`,
    '',
    ...events.slice(0, 12).map((event) => {
      const kind = EVENT_KIND_LABEL[event.kind] ?? event.kind;
      const cancelled = event.cancelledAt ? ' <i>(отменён)</i>' : '';
      return `${formatDate(event.paidAt)} · ${kind}${cancelled}\n   <b>${formatMoney(event.amount)}</b>${event.note ? ` · ${escapeHtml(event.note)}` : ''}`;
    }),
    events.length > 12 ? `\n…и ещё ${events.length - 12}` : '',
    '',
    `Σ без отменённых: <b>${formatMoney(total)}</b>`,
  ].filter(Boolean);

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
  });
}

async function paymentsScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
  mode: 'upcoming' | 'paid' = 'upcoming',
): Promise<void> {
  const rows = await prisma.paymentSchedule.findMany({
    where: {
      credit: { userId: user.id, status: 'ACTIVE' },
      ...(mode === 'paid' ? { status: 'PAID' } : { status: { in: ['PENDING', 'PARTIALLY_PAID'] } }),
    },
    include: { credit: { select: { name: true } } },
    orderBy: { dueDate: mode === 'paid' ? 'desc' : 'asc' },
    take: mode === 'paid' ? 8 : 10,
  });

  const tabs = [
    mode === 'upcoming'
      ? btn('• Предстоящие •', 'nav:payments')
      : btn('📅 Предстоящие', 'pays:upcoming'),
    mode === 'paid'
      ? btn('• Оплаченные •', 'pays:paid')
      : btn('✅ Оплаченные', 'pays:paid'),
  ];

  if (rows.length === 0) {
    const text =
      mode === 'paid'
        ? '✅ Оплаченных платежей пока нет.'
        : '🎉 Ближайших платежей нет — красота!';
    await render(chatId, messageId, `<b>📅 Платежи</b>\n\n${text}`, {
      inline_keyboard: [tabs, homeRow()],
    });
    return;
  }

  const buttons = rows.map((item) => {
    const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
    const label =
      mode === 'paid'
        ? `↩️ ${truncate(item.credit.name, 18)} · ${formatMoney(item.paidAmount ?? item.amount)}`
        : `💸 ${truncate(item.credit.name, 18)} · ${formatMoney(left)}`;
    return btn(label, mode === 'paid' ? `can:${item.id}` : `pay:${item.id}`);
  });

  const lines = [
    mode === 'paid' ? '<b>✅ Оплаченные</b>' : '<b>📅 Ближайшие платежи</b>',
    '',
    ...rows.map((item) => {
      if (mode === 'paid') {
        return `• <b>${escapeHtml(item.credit.name)}</b> — ${formatMoney(item.paidAmount ?? item.amount)} · ${formatDate(item.paidAt ?? item.dueDate)}`;
      }
      const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
      return `• <b>${escapeHtml(item.credit.name)}</b> — ${formatMoney(left)} до ${formatDate(item.dueDate)}`;
    }),
    '',
    mode === 'paid' ? 'Нажми, чтобы отменить платёж.' : 'Нажми на платёж, чтобы оплатить или изменить сумму.',
  ];

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [tabs, ...grid(buttons, 1), homeRow()],
  });
}

async function payScreen(
  chatId: number | string,
  user: LinkedUser,
  installmentId: string,
  messageId?: number,
): Promise<void> {
  const item = await prisma.paymentSchedule.findUnique({
    where: { id: installmentId },
    include: { credit: { select: { id: true, name: true, userId: true } } },
  });

  if (!item || item.credit.userId !== user.id) {
    await render(chatId, messageId, '❌ Платёж не найден.', { inline_keyboard: [homeRow()] });
    return;
  }
  if (item.status === 'PAID') {
    await render(chatId, messageId, '✅ Этот платёж уже отмечен оплаченным.', {
      inline_keyboard: [[btn('📅 К платежам', 'nav:payments')], homeRow()],
    });
    return;
  }

  const state = await readWizardState(String(chatId));
  const override = state?.kind === 'pay' && state.scheduleId === installmentId ? state : null;
  // Один nonce на экран оплаты: двойной клик по «Оплатить» не создаст второй платёж,
  // а после отмены и повторной оплаты nonce будет новым.
  const nonce = override?.nonce ?? crypto.randomBytes(6).toString('hex');
  await writeWizardState(String(chatId), {
    kind: 'pay',
    scheduleId: installmentId,
    nonce,
    ...(override?.amount !== undefined ? { amount: override.amount } : {}),
    ...(override?.paidAt ? { paidAt: override.paidAt } : {}),
  });

  const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
  const amount = override?.amount ?? left;
  const paidAt = override?.paidAt ? new Date(override.paidAt) : new Date();
  const changed = Boolean(override?.amount || override?.paidAt);

  const lines = [
    '<b>💸 Оплата</b>',
    '',
    `💳 ${escapeHtml(item.credit.name)}`,
    `💰 К оплате: <b>${formatMoney(amount)}</b>`,
    `📅 Дата: <b>${formatDate(paidAt)}</b>`,
    `🎯 По графику: ${formatMoney(left)} до ${formatDate(item.dueDate)}`,
    '',
    changed ? 'Можно поправить сумму и дату ниже.' : 'Оплатим полностью или изменим сумму/дату?',
  ];

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      [btn(`✅ Оплатить ${formatMoney(amount)}`, `payok:${installmentId}`)],
      [
        btn('✏️ Сумма', `paya:${installmentId}`),
        btn('📅 Дата', `payd:${installmentId}`),
      ],
      [btn('← К платежам', 'nav:payments')],
      homeRow(),
    ],
  });
}

async function cancelPayScreen(
  chatId: number | string,
  user: LinkedUser,
  installmentId: string,
  messageId?: number,
): Promise<void> {
  const item = await prisma.paymentSchedule.findUnique({
    where: { id: installmentId },
    include: { credit: { select: { name: true, userId: true } } },
  });
  if (!item || item.credit.userId !== user.id) {
    await render(chatId, messageId, '❌ Платёж не найден.', { inline_keyboard: [homeRow()] });
    return;
  }
  if (item.status !== 'PAID' && item.status !== 'PARTIALLY_PAID') {
    await render(chatId, messageId, 'ℹ️ Этот платёж ещё не оплачен — отменять нечего.', {
      inline_keyboard: [[btn('📅 К платежам', 'pays:paid')]],
    });
    return;
  }

  const lines = [
    '<b>↩️ Отменить оплату?</b>',
    '',
    `💳 ${escapeHtml(item.credit.name)}`,
    `💰 Сумма: <b>${formatMoney(item.paidAmount ?? item.amount)}</b>`,
    `📅 Оплачен: ${formatDate(item.paidAt ?? item.dueDate)}`,
    '',
    'Платёж вернётся в статус «ожидает», остаток долга увеличится обратно.',
  ];

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      [btn('↩️ Да, отменить', `canok:${installmentId}`)],
      [btn('← Назад', 'pays:paid')],
      homeRow(),
    ],
  });
}

async function freedomScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
  extraPerMonth = 10000,
): Promise<void> {
  let summary: any = null;
  try {
    summary = await creditsService.summary(user.id, extraPerMonth);
  } catch (error) {
    console.error('[telegram] Не удалось посчитать свободу:', (error as Error).message);
  }

  if (!summary || summary.activeCount === 0) {
    await render(
      chatId,
      messageId,
      '<b>🎯 Свобода</b>\n\nАктивных долгов нет — ты уже свободен! 🎉',
      { inline_keyboard: [homeRow()] },
    );
    return;
  }

  const acc = summary.accelerator;
  const lines = [
    '<b>🎯 Свобода от долгов</b>',
    '',
    summary.debtFreeDate
      ? `🏁 Дата свободы: <b>${formatDate(summary.debtFreeDate)}</b>`
      : '🏁 Дата свободы пока не определена',
    `💰 Остаток: <b>${formatMoney(summary.outstandingSum)}</b>`,
    `📅 Нагрузка в этом месяце: ${formatMoney(summary.monthlyPayments)}`,
    summary.freeMoney !== null && summary.freeMoney !== undefined
      ? `🤑 Свободно после платежей: <b>${formatMoney(summary.freeMoney)}</b>`
      : '',
    '',
    `<b>⚡ Ускорение +${formatMoney(extraPerMonth)}/мес</b>`,
    acc
      ? [
          `🎯 Цель: ${escapeHtml(acc.targetName)}`,
          `⏳ Свобода примерно через ${Math.ceil(acc.acceleratedMonths)} ${pluralMonths(Math.ceil(acc.acceleratedMonths))}`,
          `🔥 Экономия: ${Math.max(0, Math.ceil(acc.savedMonths))} ${pluralMonths(Math.max(0, Math.ceil(acc.savedMonths)))}`,
        ].join('\n')
      : 'Пока нечего ускорять — нет активных долгов.',
  ].filter(Boolean);

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      [
        btn('+5 000', 'free:5000'),
        btn('+10 000', 'free:10000'),
        btn('+20 000', 'free:20000'),
      ],
      [btn('💳 К долгам', 'nav:debts')],
      homeRow(),
    ],
  });
}

async function settingsScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
): Promise<void> {
  const income = user.monthlyIncome === null ? null : Number(user.monthlyIncome);
  const lines = [
    '<b>⚙️ Настройки</b>',
    '',
    `👤 ${escapeHtml(user.email)}`,
    `🔔 Уведомления: <b>${user.telegramNotificationsEnabled ? 'включены' : 'выключены'}</b>`,
    `⏰ Напоминания: <b>${String(user.reminderHour).padStart(2, '0')}:00</b> · ${escapeHtml(user.timezone)}`,
    `📬 Предупреждать за <b>${formatLeadDays(user.leadDaysList)}</b> дн. до платежа`,
    `🔥 Мотивация: <b>${user.motivationEnabled ? 'вкл' : 'выкл'}</b> · ${user.motivationTime ?? '09:30'}, ${user.motivationPerDay ?? 1}/день`,
    `💵 Доход: <b>${income === null ? 'не указан' : `${formatMoney(income)}/мес`}</b>`,
    '',
    'Что подкрутим? 👇',
  ];

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      [
        btn(
          user.telegramNotificationsEnabled ? '🔕 Выключить уведомления' : '🔔 Включить уведомления',
          'set:notif',
        ),
      ],
      [btn('⏰ Час напоминания', 'set:hour'), btn('📬 Дни до платежа', 'set:leads')],
      [btn('🌍 Часовой пояс', 'set:tz'), btn('🔥 Мотивация', 'set:mot')],
      [btn('🕘 Время мотивации', 'set:mottime'), btn('📈 Частота', 'set:perday')],
      [btn('💵 Доход', 'set:income'), btn('📊 Отчёт', 'rep')],
      [btn('🔗 Отвязать Telegram', 'set:unlink')],
      homeRow(),
    ],
  });
}

const MOTIVATION_FREQUENCIES = [1, 2, 3, 4, 6, 8, 12, 24] as const;

async function motivationFrequencyScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
): Promise<void> {
  const current = user.motivationPerDay ?? 1;
  const labels: Record<number, string> = {
    1: '1 раз в день',
    2: '2 раза в день',
    3: '3 раза в день',
    4: '4 раза в день',
    6: '6 раз в день',
    8: '8 раз в день',
    12: '12 раз в день',
    24: 'Каждый час',
  };

  const buttons = MOTIVATION_FREQUENCIES.map((value) =>
    btn(value === current ? `• ${labels[value]} •` : labels[value], `pd:${value}`),
  );

  await render(
    chatId,
    messageId,
    [
      '<b>📈 Частота мотивации</b>',
      '',
      `Сейчас: <b>${labels[current] ?? `${current}/день`}</b>`,
      `Время начала: ${user.motivationTime ?? '09:30'}`,
      '',
      'Сколько раз в день присылать мотивашку? 👇',
    ].join('\n'),
    {
      inline_keyboard: [...grid(buttons, 2), [btn('← К настройкам', 'nav:settings')], homeRow()],
    },
  );
}

async function reportScreen(
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
): Promise<void> {
  let summary: any = null;
  let credits: any[] = [];
  try {
    summary = await creditsService.summary(user.id);
    credits = (await creditsService.list(user.id)) ?? [];
  } catch (error) {
    console.error('[telegram] Не удалось собрать отчёт:', (error as Error).message);
  }

  if (!summary) {
    await render(chatId, messageId, '📊 Пока нечего показать — добавь первый кредит.', {
      inline_keyboard: [homeRow()],
    });
    return;
  }

  const active = credits.filter((credit) => credit.status === 'ACTIVE');
  const top = [...active]
    .sort((a, b) => Number(b.outstanding) - Number(a.outstanding))
    .slice(0, 5);
  const acc = summary.accelerator;

  const lines = [
    `<b>📊 Отчёт · ${formatDate(new Date())}</b>`,
    '',
    `💳 Активных: ${summary.activeCount} · закрыто: ${summary.closedCount}`,
    `💰 Остаток: <b>${formatMoney(summary.outstandingSum)}</b>`,
    `✅ Всего выплачено: ${formatMoney(summary.totalPaidSum)}`,
    `📈 Переплата по графику: ${formatMoney(summary.overpay)}`,
    `🕐 За 12 месяцев: <b>${formatMoney(summary.paidLast12Months)}</b>`,
    summary.debtFreeDate ? `🏁 Свобода: ${formatDate(summary.debtFreeDate)}` : '',
    '',
    top.length > 0 ? '<b>Крупнейшие долги</b>' : '',
    ...top.map(
      (credit, index) =>
        `${index + 1}. ${escapeHtml(credit.name)} — ${formatMoney(credit.outstanding)}`,
    ),
    acc
      ? `\n⚡ +${formatMoney(acc.extraPerMonth)}/мес → экономия ${Math.max(0, Math.ceil(acc.savedMonths))} ${pluralMonths(Math.max(0, Math.ceil(acc.savedMonths)))}`
      : '',
  ].filter(Boolean);

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [[btn('⚙️ К настройкам', 'nav:settings')], homeRow()],
  });
}

async function newCreditScreen(
  chatId: number | string,
  messageId?: number,
): Promise<void> {
  const types: Array<[string, string]> = [
    ['CREDIT_CARD', '💳 Карта'],
    ['CONSUMER', '🏦 Потребкредит'],
    ['MORTGAGE', '🏠 Ипотека'],
    ['INSTALLMENT', '🧾 Рассрочка'],
    ['MICROLOAN', '⚡ Микрозайм'],
    ['LOAN', '🤝 Частный заём'],
  ];
  await render(
    chatId,
    messageId,
    [
      '<b>➕ Новый долг</b>',
      '',
      'Выбери тип — проведу по шагам и всё сохраню.',
      'В любой момент можно нажать /cancel или раздел на клавиатуре.',
    ].join('\n'),
    {
      inline_keyboard: [
        ...grid(
          types.map(([type, label]) => btn(label, `new:${type}`)),
          2,
        ),
        homeRow(),
      ],
    },
  );
}

/* ------------------------------- действия -------------------------------- */

async function toggleFreeze(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  try {
    const credit: any = await creditsService.getById(user.id, creditId);
    await creditsService.toggleFreeze(user.id, creditId, { frozen: !credit.frozen });
    await cardScreen(chatId, user, creditId, messageId);
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error))}`, {
      inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
    });
  }
}

async function renewFreeze(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  try {
    await creditsService.renewFreezeCycle(user.id, creditId);
    await cardScreen(chatId, user, creditId, messageId);
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error))}`, {
      inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
    });
  }
}

async function deleteScreen(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  const credit: any = await creditsService.getById(user.id, creditId).catch(() => null);
  if (!credit) {
    await render(chatId, messageId, '❌ Кредит не найден.', { inline_keyboard: [homeRow()] });
    return;
  }
  await render(
    chatId,
    messageId,
    [
      '<b>🗑 Удалить кредит?</b>',
      '',
      `💳 ${escapeHtml(credit.name)}`,
      `💰 Остаток: ${formatMoney(credit.outstanding)}`,
      '',
      'Удалятся график и вся история платежей. Это нельзя отменить.',
    ].join('\n'),
    {
      inline_keyboard: [
        [btn('🗑 Да, удалить', `delok:${creditId}`)],
        [btn('← Назад', `card:${creditId}`)],
        homeRow(),
      ],
    },
  );
}

async function editMenu(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  const credit: any = await creditsService.getById(user.id, creditId).catch(() => null);
  if (!credit) {
    await render(chatId, messageId, '❌ Кредит не найден.', { inline_keyboard: [homeRow()] });
    return;
  }

  const termLabel =
    credit.type === 'MICROLOAN' ? '📆 Срок, дней' : '📆 Срок, мес';
  const termField = credit.type === 'MICROLOAN' ? 'termDays' : 'termMonths';

  const buttons = [
    btn('✏️ Название', `edtf:${creditId}:name`),
    btn('💵 Сумма', `edtf:${creditId}:principal`),
    btn('📈 Ставка %', `edtf:${creditId}:annualRate`),
    btn(termLabel, `edtf:${creditId}:${termField}`),
    btn('📅 День платежа', `edtf:${creditId}:paymentDay`),
    btn('💳 Мин. платёж', `edtf:${creditId}:minPayment`),
    btn('🧊 Цикл заморозки', `edtf:${creditId}:freezeCycleDays`),
    btn('📅 Дата выдачи', `edtf:${creditId}:startDate`),
    btn('💰 Остаток', `edtf:${creditId}:outstanding`),
  ];

  await render(
    chatId,
    messageId,
    [
      '<b>✏️ Изменить кредит</b>',
      '',
      `💳 ${escapeHtml(credit.name)}`,
      'Выбери, что меняем. После ввода график пересчитается автоматически.',
    ].join('\n'),
    {
      inline_keyboard: [
        ...grid(buttons, 2),
        ...(credit.status === 'ACTIVE'
          ? [[btn('✅ Прошедшее оплачено', `mpap:${creditId}`)]]
          : []),
        [btn('← К карточке', `card:${creditId}`)],
        homeRow(),
      ],
    },
  );
}

/** Подтверждение «отметить прошедшие платежи оплаченными» (как галочка в форме редактирования). */
async function markPastScreen(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  const credit: any = await creditsService.getById(user.id, creditId).catch(() => null);
  if (!credit) {
    await render(chatId, messageId, '❌ Кредит не найден.', { inline_keyboard: [homeRow()] });
    return;
  }

  const now = Date.now();
  const past = (credit.schedule ?? []).filter(
    (row: any) => row.status !== 'PAID' && new Date(row.dueDate).getTime() < now,
  );

  await render(
    chatId,
    messageId,
    [
      '<b>✅ Отметить прошедшее оплаченным?</b>',
      '',
      `💳 ${escapeHtml(credit.name)}`,
      past.length > 0
        ? `Платежей с прошедшей датой: <b>${past.length}</b>`
        : 'Платежей с прошедшей датой нет.',
      '',
      'Полезно, если кредит уже платился раньше, а график только добавили:',
      'прошедшие платежи станут оплаченными, а остаток уменьшится.',
    ].join('\n'),
    {
      inline_keyboard: [
        [btn('✅ Да, отметить', `mpapok:${creditId}`)],
        [btn('← Назад', `edt:${creditId}`)],
        homeRow(),
      ],
    },
  );
}

/* -------------------------------- мастера -------------------------------- */

function cancelRow(target: string, text = '✖️ Отмена'): InlineKeyboardMarkup {
  return { inline_keyboard: [[btn(text, target)]] };
}

async function askWizard(
  chatId: number | string,
  messageId: number | undefined,
  state: WizardState,
  text: string,
  target: string,
): Promise<void> {
  await writeWizardState(String(chatId), state);
  await render(chatId, messageId, text, cancelRow(target));
}

async function askPayAmount(
  chatId: number | string,
  user: LinkedUser,
  installmentId: string,
  messageId?: number,
): Promise<void> {
  const item = await prisma.paymentSchedule.findUnique({
    where: { id: installmentId },
    include: { credit: { select: { name: true, userId: true } } },
  });
  if (!item || item.credit.userId !== user.id) {
    await render(chatId, messageId, '❌ Платёж не найден.', { inline_keyboard: [homeRow()] });
    return;
  }
  const existing = await readWizardState(String(chatId));
  const previous = existing?.kind === 'pay' && existing.scheduleId === installmentId ? existing : null;
  const left = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
  await askWizard(
    chatId,
    messageId,
    {
      ...(previous ?? {}),
      kind: 'pay',
      scheduleId: installmentId,
      field: 'amount',
      nonce: previous?.nonce ?? crypto.randomBytes(6).toString('hex'),
    },
    [
      '<b>✏️ Сумма оплаты</b>',
      '',
      `💳 ${escapeHtml(item.credit.name)}`,
      `К оплате по графику: ${formatMoney(left)}`,
      '',
      'Введи сумму числом, например <code>5000</code> или <code>5000,50</code>.',
    ].join('\n'),
    `pay:${installmentId}`,
  );
}

async function askPayDate(
  chatId: number | string,
  user: LinkedUser,
  installmentId: string,
  messageId?: number,
): Promise<void> {
  const item = await prisma.paymentSchedule.findUnique({
    where: { id: installmentId },
    include: { credit: { select: { name: true, userId: true } } },
  });
  if (!item || item.credit.userId !== user.id) {
    await render(chatId, messageId, '❌ Платёж не найден.', { inline_keyboard: [homeRow()] });
    return;
  }
  const existing = await readWizardState(String(chatId));
  const previous = existing?.kind === 'pay' && existing.scheduleId === installmentId ? existing : null;
  await askWizard(
    chatId,
    messageId,
    {
      ...(previous ?? {}),
      kind: 'pay',
      scheduleId: installmentId,
      field: 'date',
      nonce: previous?.nonce ?? crypto.randomBytes(6).toString('hex'),
    },
    [
      '<b>📅 Дата оплаты</b>',
      '',
      `💳 ${escapeHtml(item.credit.name)}`,
      '',
      'Введи дату в формате <code>ДД.ММ.ГГГГ</code>, например <code>12.12.2026</code>.',
    ].join('\n'),
    `pay:${installmentId}`,
  );
}

async function askEarlyAmount(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  const credit: any = await creditsService.getById(user.id, creditId).catch(() => null);
  if (!credit) {
    await render(chatId, messageId, '❌ Кредит не найден.', { inline_keyboard: [homeRow()] });
    return;
  }
  const existing = await readWizardState(String(chatId));
  const previous = existing?.kind === 'early' && existing.creditId === creditId ? existing : null;
  await askWizard(
    chatId,
    messageId,
    {
      ...(previous ?? {}),
      kind: 'early',
      creditId,
      field: 'amount',
      nonce: previous?.nonce ?? crypto.randomBytes(6).toString('hex'),
    },
    [
      '<b>⚡ Досрочное погашение</b>',
      '',
      `💳 ${escapeHtml(credit.name)}`,
      `💰 Остаток: <b>${formatMoney(credit.outstanding)}</b>`,
      '',
      'Введи сумму досрочки числом. Сначала покажу прогноз — ничего не спишется без подтверждения.',
    ].join('\n'),
    `card:${creditId}`,
  );
}

async function earlyPreviewScreen(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  amount: number,
  date: string | undefined,
  messageId?: number,
): Promise<void> {
  let preview: any;
  try {
    preview = await paymentsService.previewEarlyRepayment(user.id, creditId, {
      amount,
      ...(date ? { date: new Date(date) } : {}),
    });
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось посчитать прогноз'))}`, {
      inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
    });
    return;
  }

  const lines = [
    '<b>⚡ Прогноз досрочки</b>',
    '',
    `💰 Сумма: <b>${formatMoney(amount)}</b>`,
    `📅 Дата: ${formatDate(date ? new Date(date) : new Date())}`,
    `🧮 В тело долга: ${formatMoney(preview.principalToBalance)}`,
    `📈 Начисленные проценты: ${formatMoney(preview.accruedInterest)}`,
    preview.overpayment > 0 ? `↩️ Переплата: ${formatMoney(preview.overpayment)}` : '',
    '',
    preview.isFull
      ? '🎉 Это полное погашение — кредит закроется!'
      : [
          `💰 Остаток после: <b>${formatMoney(preview.newOutstanding)}</b>`,
          `📉 Экономия процентов: <b>${formatMoney(preview.interestSaved)}</b>`,
          `⏳ Минус ${preview.monthSaved} ${pluralMonths(preview.monthSaved)}`,
          `📅 Новый платёж: ${formatMoney(preview.paymentAfter)}`,
        ].join('\n'),
    !preview.coversInterest
      ? `\n⚠️ Сумма не покрывает проценты (минимум ${formatMoney(preview.minAmount)}).`
      : '',
  ].filter(Boolean);

  await render(chatId, messageId, lines.join('\n'), {
    inline_keyboard: [
      ...(preview.coversInterest ? [[btn('✅ Подтвердить досрочку', `earlyok:${creditId}`)]] : []),
      [btn('✏️ Другая сумма', `early:${creditId}`), btn('📅 Дата', `earlyd:${creditId}`)],
      [btn('← К карточке', `card:${creditId}`)],
      homeRow(),
    ],
  });
}

async function askEarlyDate(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  const existing = await readWizardState(String(chatId));
  const previous = existing?.kind === 'early' && existing.creditId === creditId ? existing : null;
  if (!previous?.amount) {
    await askEarlyAmount(chatId, user, creditId, messageId);
    return;
  }
  await askWizard(
    chatId,
    messageId,
    { ...previous, kind: 'early', field: 'date' },
    [
      '<b>📅 Дата досрочки</b>',
      '',
      'Введи дату в формате <code>ДД.ММ.ГГГГ</code>. По умолчанию — сегодня.',
    ].join('\n'),
    `card:${creditId}`,
  );
}

async function askEditField(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  field: WizardField,
  messageId?: number,
): Promise<void> {
  const credit: any = await creditsService.getById(user.id, creditId).catch(() => null);
  if (!credit) {
    await render(chatId, messageId, '❌ Кредит не найден.', { inline_keyboard: [homeRow()] });
    return;
  }

  const prompts: Record<WizardField, string> = {
    name: `Текущее название: <b>${escapeHtml(credit.name)}</b>\n\nВведи новое название.`,
    principal: `Сейчас тело долга: <b>${formatMoney(credit.principal)}</b>\n\nВведи новую сумму. График пересчитается.`,
    annualRate: `Сейчас ставка: <b>${formatPercent(Number(credit.annualRate))}</b>\n\nВведи ставку в % годовых, например <code>18,5</code>.`,
    termMonths: `Сейчас срок: <b>${credit.termMonths} мес</b>\n\nВведи новый срок в месяцах.`,
    termDays: `Сейчас срок: <b>${Math.round(Number(credit.termMonths) * 30)} дн</b>\n\nВведи новый срок в днях (1–365).`,
    paymentDay: `Сейчас день платежа: <b>${credit.paymentDay ?? '—'}</b>\n\nВведи день месяца (1–31).`,
    minPayment: `Сейчас минимальный платёж: <b>${credit.minPayment ? formatMoney(credit.minPayment) : '—'}</b>\n\nВведи сумму или <code>-</code>, чтобы убрать.`,
    freezeCycleDays: `Сейчас цикл заморозки: <b>${credit.freezeCycleDays ?? '—'} дн</b>\n\nВведи длину цикла в днях (1–365) или <code>-</code>, чтобы убрать.`,
    startDate: `Сейчас дата выдачи: <b>${formatDate(credit.startDate)}</b>\n\nВведи новую дату в формате <code>ДД.ММ.ГГГГ</code>.`,
    outstanding: `Сейчас остаток долга: <b>${formatMoney(credit.outstanding)}</b>\n\nВведи фактический остаток или <code>-</code>, чтобы считался по графику.`,
  };

  await askWizard(
    chatId,
    messageId,
    { kind: 'edit', creditId, field },
    ['<b>✏️ Изменение</b>', '', prompts[field], '', 'Или нажми /cancel.'].join('\n'),
    `card:${creditId}`,
  );
}

const SETTINGS_PROMPTS: Record<SettingsField, (user: LinkedUser) => string> = {
  hour: (user) =>
    [
      '<b>⏰ Час напоминания</b>',
      '',
      `Сейчас: <b>${String(user.reminderHour).padStart(2, '0')}:00</b> (${user.timezone})`,
      '',
      'Введи час от <code>0</code> до <code>23</code>. Например, <code>10</code>.',
    ].join('\n'),
  leads: (user) =>
    [
      '<b>📬 За сколько дней предупреждать</b>',
      '',
      `Сейчас: <b>${formatLeadDays(user.leadDaysList)}</b>`,
      '',
      'Введи дни через запятую, от <code>0</code> (в день платежа) до <code>14</code>.',
      'Например: <code>3,1,0</code>',
    ].join('\n'),
  timezone: (user) =>
    [
      '<b>🌍 Часовой пояс</b>',
      '',
      `Сейчас: <b>${escapeHtml(user.timezone)}</b>`,
      '',
      'Выбери из списка ниже.',
    ].join('\n'),
  income: (user) =>
    [
      '<b>💵 Доход в месяц</b>',
      '',
      `Сейчас: <b>${user.monthlyIncome === null ? 'не указан' : formatMoney(Number(user.monthlyIncome))}</b>`,
      '',
      'Введи сумму числом. <code>0</code> — сбросить доход.',
    ].join('\n'),
  motivationTime: (user) =>
    [
      '<b>🕘 Время мотивации</b>',
      '',
      `Сейчас: <b>${user.motivationTime ?? '09:30'}</b>`,
      '',
      'Введи время в формате <code>ЧЧ:ММ</code>, например <code>09:30</code>.',
    ].join('\n'),
};

const TIMEZONES: Array<[string, string]> = [
  ['Europe/Kaliningrad', 'Калининград'],
  ['Europe/Moscow', 'Москва'],
  ['Europe/Samara', 'Самара'],
  ['Asia/Yekaterinburg', 'Екатеринбург'],
  ['Asia/Omsk', 'Омск'],
  ['Asia/Novosibirsk', 'Новосибирск'],
  ['Asia/Krasnoyarsk', 'Красноярск'],
  ['Asia/Irkutsk', 'Иркутск'],
  ['Asia/Yakutsk', 'Якутск'],
  ['Asia/Vladivostok', 'Владивосток'],
  ['Asia/Magadan', 'Магадан'],
  ['Asia/Kamchatka', 'Камчатка'],
];

async function askSettings(
  chatId: number | string,
  user: LinkedUser,
  field: SettingsField,
  messageId?: number,
): Promise<void> {
  if (field === 'timezone') {
    await render(
      chatId,
      messageId,
      SETTINGS_PROMPTS.timezone(user),
      {
        inline_keyboard: [
          ...grid(
            TIMEZONES.map(([zone, label]) =>
              btn(user.timezone === zone ? `• ${label} •` : label, `tz:${zone}`),
            ),
            2,
          ),
          [btn('← К настройкам', 'nav:settings')],
          homeRow(),
        ],
      },
    );
    return;
  }

  await askWizard(
    chatId,
    messageId,
    { kind: 'settings', field },
    SETTINGS_PROMPTS[field](user),
    'nav:settings',
  );
}

/* ------------------------- создание кредита (мастер) ---------------------- */

interface CreateStep {
  key: string;
  prompt: (data: Record<string, unknown>) => string;
}

function createSteps(type: string): CreateStep[] {
  const name: CreateStep = {
    key: 'name',
    prompt: () =>
      '<b>📝 Шаг 1 · Название</b>\n\nКак назвать кредит? Например: <i>Карта Тинькофф</i> или <i>Ипотека</i>.',
  };
  const principal: CreateStep = {
    key: 'principal',
    prompt: () =>
      '<b>💵 Шаг 2 · Сумма</b>\n\nВведи сумму долга числом, например <code>150000</code>.',
  };
  const rate: CreateStep = {
    key: 'annualRate',
    prompt: () =>
      '<b>📈 Шаг · Ставка</b>\n\nВведи % годовых, например <code>18,5</code>. Если 0 — введи <code>0</code>.',
  };
  const paymentDay: CreateStep = {
    key: 'paymentDay',
    prompt: () =>
      '<b>📅 Шаг · День платежа</b>\n\nВведи день месяца для платежа (1–31), например <code>15</code>.',
  };
  const startDate: CreateStep = {
    key: 'startDate',
    prompt: () =>
      '<b>📅 Шаг · Дата выдачи</b>\n\nВведи дату в формате <code>ДД.ММ.ГГГГ</code> или <code>-</code>, если это сегодня.',
  };
  const termMonths = (hint: string): CreateStep => ({
    key: 'termMonths',
    prompt: () =>
      `<b>📆 Шаг · Срок</b>\n\nВведи срок в месяцах${hint}, например <code>24</code>.`,
  });

  switch (type) {
    case 'CREDIT_CARD':
      return [
        name,
        principal,
        rate,
        {
          key: 'minPayment',
          prompt: () =>
            '<b>💳 Шаг · Минимальный платёж</b>\n\nВведи минимальный платёж в месяц или <code>-</code>, чтобы пропустить.',
        },
        paymentDay,
        {
          key: 'freezeCycleDays',
          prompt: () =>
            '<b>🧊 Шаг · Цикл заморозки</b>\n\nСколько дней длится льготный цикл? Введи число или <code>-</code>, чтобы пропустить.',
        },
      ];
    case 'CONSUMER':
    case 'MORTGAGE':
      return [
        name,
        principal,
        rate,
        startDate,
        termMonths(''),
        paymentDay,
        {
          key: 'paymentType',
          prompt: () =>
            '<b>🧮 Шаг · Тип платежа</b>\n\n<code>1</code> — аннуитетный (равные платежи)\n<code>2</code> — дифференцированный (уменьшается)',
        },
      ];
    case 'INSTALLMENT':
      return [
        name,
        principal,
        startDate,
        termMonths(' (например, 6 или 12)'),
        paymentDay,
        {
          key: 'annualRate',
          prompt: () =>
            '<b>📈 Шаг · Ставка</b>\n\nВведи % годовых или <code>0</code>, если рассрочка без процентов.',
        },
      ];
    case 'MICROLOAN':
      return [
        name,
        principal,
        rate,
        {
          key: 'termDays',
          prompt: () =>
            '<b>📆 Шаг · Срок</b>\n\nВведи срок в днях (1–365), например <code>30</code>.',
        },
        paymentDay,
      ];
    case 'LOAN':
    default:
      return [
        name,
        principal,
        {
          key: 'outstanding',
          prompt: () =>
            '<b>💰 Шаг · Остаток</b>\n\nСколько осталось вернуть? Введи сумму или <code>-</code>, если равен изначальной.',
        },
      ];
  }
}

async function startCreate(
  chatId: number | string,
  messageId: number | undefined,
  type: string,
): Promise<void> {
  const steps = createSteps(type);
  const state: WizardState = {
    kind: 'create',
    creditType: type,
    step: 0,
    data: {},
    steps: steps.map((step) => step.key),
  };
  await writeWizardState(String(chatId), state);
  const prompt = steps[0].prompt(state.data);
  await render(
    chatId,
    messageId,
    [`${CREDIT_TYPE_LABEL[type] ?? type}`, '', prompt].join('\n'),
    cancelRow('nav:new'),
  );
}

function parseWizardValue(
  key: string,
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const raw = text.trim();
  const optional = raw === '-' || raw.toLowerCase() === 'пропустить';

  switch (key) {
    case 'name': {
      if (!raw) return { ok: false, error: 'Название не может быть пустым.' };
      if (raw.length > 100) return { ok: false, error: 'Слишком длинное название (макс. 100).' };
      return { ok: true, value: raw };
    }
    case 'principal': {
      const value = parseMoneyInput(raw);
      if (value === null) return { ok: false, error: 'Введи сумму больше нуля, например 150000.' };
      return { ok: true, value };
    }
    case 'annualRate': {
      const normalized = raw.replace(',', '.');
      const value = Number(normalized);
      if (!Number.isFinite(value) || value < 0 || value > 100) {
        return { ok: false, error: 'Ставка должна быть от 0 до 100.' };
      }
      return { ok: true, value: Math.round(value * 100) / 100 };
    }
    case 'termMonths': {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1 || value > 600) {
        return { ok: false, error: 'Срок — целое число месяцев от 1 до 600.' };
      }
      return { ok: true, value };
    }
    case 'termDays': {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1 || value > 365) {
        return { ok: false, error: 'Срок — целое число дней от 1 до 365.' };
      }
      return { ok: true, value };
    }
    case 'paymentDay': {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1 || value > 31) {
        return { ok: false, error: 'День платежа — целое число от 1 до 31.' };
      }
      return { ok: true, value };
    }
    case 'minPayment': {
      if (optional) return { ok: true, value: null };
      const value = parseNonNegativeMoneyInput(raw);
      if (value === null) return { ok: false, error: 'Введи сумму или «-», чтобы пропустить.' };
      return { ok: true, value };
    }
    case 'freezeCycleDays': {
      if (optional) return { ok: true, value: null };
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1 || value > 365) {
        return { ok: false, error: 'Цикл — целое число дней от 1 до 365, или «-».' };
      }
      return { ok: true, value };
    }
    case 'startDate': {
      if (optional) return { ok: true, value: null };
      const date = parseDateInput(raw);
      if (!date) return { ok: false, error: 'Дата в формате ДД.ММ.ГГГГ, например 12.12.2026.' };
      return { ok: true, value: date.toISOString() };
    }
    case 'outstanding': {
      if (optional) return { ok: true, value: null };
      const value = parseNonNegativeMoneyInput(raw);
      if (value === null) return { ok: false, error: 'Введи сумму остатка или «-».' };
      return { ok: true, value };
    }
    case 'paymentType': {
      const normalized = raw.toLowerCase();
      if (['1', 'аннуитет', 'аннуитетный', 'a'].includes(normalized)) {
        return { ok: true, value: 'ANNUITY' };
      }
      if (['2', 'дифференцированный', 'дифф', 'd'].includes(normalized)) {
        return { ok: true, value: 'DIFFERENTIAL' };
      }
      return { ok: false, error: 'Введи 1 (аннуитет) или 2 (дифференцированный).' };
    }
    default:
      return { ok: false, error: 'Неизвестный шаг. Нажми /cancel и попробуй снова.' };
  }
}

function buildCreateDto(
  type: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const dto: Record<string, unknown> = {
    name: data.name,
    type,
    principal: data.principal,
  };

  if (type === 'CREDIT_CARD') {
    dto.paymentType = 'MIN_PAYMENT';
    dto.annualRate = data.annualRate ?? 0;
    dto.paymentDay = data.paymentDay;
    dto.minPayment = data.minPayment ?? null;
    dto.freezeCycleDays = data.freezeCycleDays ?? null;
    dto.startDate = new Date();
    return dto;
  }

  if (type === 'MICROLOAN') {
    dto.paymentType = 'ANNUITY';
    dto.annualRate = data.annualRate ?? 0;
    dto.termDays = data.termDays;
    dto.paymentDay = data.paymentDay;
    dto.startDate = new Date();
    return dto;
  }

  if (type === 'LOAN') {
    dto.paymentType = 'ANNUITY';
    dto.annualRate = 0;
    dto.outstanding = data.outstanding ?? data.principal;
    dto.startDate = new Date();
    return dto;
  }

  dto.paymentType = data.paymentType ?? 'ANNUITY';
  dto.annualRate = data.annualRate ?? 0;
  dto.startDate = data.startDate ? new Date(String(data.startDate)) : new Date();
  if (data.termMonths) dto.termMonths = data.termMonths;
  if (data.paymentDay) dto.paymentDay = data.paymentDay;
  return dto;
}

async function handleCreateInput(
  chatId: number | string,
  user: LinkedUser,
  state: Extract<WizardState, { kind: 'create' }>,
  text: string,
  messageId?: number,
): Promise<void> {
  const steps = createSteps(state.creditType);
  const current = steps[state.step];
  if (!current) {
    await clearWizardState(String(chatId));
    await newCreditScreen(chatId, messageId);
    return;
  }

  const parsed = parseWizardValue(current.key, text);
  if (!parsed.ok) {
    await render(chatId, messageId, `⚠️ ${escapeHtml(parsed.error)}\n\n${current.prompt(state.data)}`, cancelRow('nav:new'));
    return;
  }

  const data = { ...state.data, [current.key]: parsed.value };
  const nextStep = state.step + 1;

  if (nextStep < steps.length) {
    const nextState: WizardState = { ...state, data, step: nextStep };
    await writeWizardState(String(chatId), nextState);
    const prompt = steps[nextStep].prompt(data);
    await render(
      chatId,
      messageId,
      [
        `${CREDIT_TYPE_LABEL[state.creditType] ?? state.creditType}`,
        '',
        prompt,
        '',
        `Шаг ${nextStep + 1} из ${steps.length}`,
      ].join('\n'),
      cancelRow('nav:new'),
    );
    return;
  }

  // Всё собрано — валидируем той же схемой, что и API.
  const dto = buildCreateDto(state.creditType, data);
  const parsedDto = createCreditSchema.safeParse(dto);
  if (!parsedDto.success) {
    const issue = parsedDto.error.issues[0];
    await clearWizardState(String(chatId));
    await render(
      chatId,
      messageId,
      [
        '⚠️ Не получилось собрать кредит:',
        escapeHtml(issue?.message ?? 'проверь данные'),
        '',
        'Попробуй ещё раз — нажми «Новый долг».',
      ].join('\n'),
      { inline_keyboard: [[btn('➕ Новый долг', 'nav:new')], homeRow()] },
    );
    return;
  }

  try {
    const credit: any = await creditsService.create(user.id, parsedDto.data);
    await clearWizardState(String(chatId));
    await render(
      chatId,
      messageId,
      [
        '🎉 <b>Готово! Новый долг добавлен.</b>',
        '',
        `💳 ${escapeHtml(credit.name)}`,
        `💰 Сумма: ${formatMoney(credit.principal)}`,
        '',
        'График уже построен. Загляни в карточку — там платежи и досрочка.',
      ].join('\n'),
      {
        inline_keyboard: [
          [btn('👀 Открыть карточку', `card:${credit.id}`)],
          [btn('💳 К долгам', 'nav:debts')],
          homeRow(),
        ],
      },
    );
  } catch (error) {
    await clearWizardState(String(chatId));
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось создать кредит'))}`, {
      inline_keyboard: [[btn('➕ Попробовать снова', 'nav:new')], homeRow()],
    });
  }
}

/* ------------------------------ ввод мастера ------------------------------ */

async function handleWizardInput(
  chatId: number | string,
  user: LinkedUser,
  state: WizardState,
  text: string,
): Promise<void> {
  const chatKeyValue = String(chatId);

  if (state.kind === 'pay') {
    const item = await prisma.paymentSchedule.findUnique({
      where: { id: state.scheduleId },
      include: { credit: { select: { userId: true } } },
    }).catch(() => null);
    if (!item || item.credit.userId !== user.id) {
      await clearWizardState(chatKeyValue);
      await render(chatId, undefined, '❌ Платёж не найден.', { inline_keyboard: [homeRow()] });
      return;
    }

    // Какой шаг вводим, определяем по подсказке, которую показали.
    const wantsDate = state.field === 'date';
    if (wantsDate) {
      const date = parseDateInput(text);
      if (!date) {
        await render(
          chatId,
          undefined,
          '⚠️ Дата в формате ДД.ММ.ГГГГ, например <code>12.12.2026</code>.',
          cancelRow(`pay:${state.scheduleId}`),
        );
        return;
      }
      await writeWizardState(chatKeyValue, { ...state, paidAt: date.toISOString() });
      await payScreen(chatId, user, state.scheduleId);
      return;
    }

    const amount = parseMoneyInput(text);
    if (amount === null) {
      await render(
        chatId,
        undefined,
        '⚠️ Введи сумму больше нуля, например <code>5000</code> или <code>5000,50</code>.',
        cancelRow(`pay:${state.scheduleId}`),
      );
      return;
    }
    await writeWizardState(chatKeyValue, { ...state, amount });
    await payScreen(chatId, user, state.scheduleId);
    return;
  }

  if (state.kind === 'early') {
    if (state.field !== 'date') {
      const amount = parseMoneyInput(text);
      if (amount === null) {
        await render(
          chatId,
          undefined,
          '⚠️ Введи сумму больше нуля, например <code>50000</code>.',
          cancelRow(`early:${state.creditId}`),
        );
        return;
      }
      await writeWizardState(chatKeyValue, {
        ...state,
        amount,
        field: 'amount',
        nonce: state.nonce ?? crypto.randomBytes(6).toString('hex'),
      });
      await earlyPreviewScreen(chatId, user, state.creditId, amount, state.date);
      return;
    }

    const date = parseDateInput(text);
    if (!date) {
      await render(
        chatId,
        undefined,
        '⚠️ Дата в формате ДД.ММ.ГГГГ, например <code>12.12.2026</code>.',
        cancelRow(`early:${state.creditId}`),
      );
      return;
    }
    await writeWizardState(chatKeyValue, { ...state, date: date.toISOString() });
    await earlyPreviewScreen(chatId, user, state.creditId, state.amount ?? 0, date.toISOString());
    return;
  }

  if (state.kind === 'edit') {
    const parsed = parseWizardValue(state.field, text);
    if (!parsed.ok) {
      await render(chatId, undefined, `⚠️ ${escapeHtml(parsed.error)}`, cancelRow(`card:${state.creditId}`));
      return;
    }

    try {
      // Дата из JSON-состояния приходит строкой, сервис ждёт Date.
      const value =
        state.field === 'startDate' && typeof parsed.value === 'string'
          ? new Date(parsed.value)
          : parsed.value;
      const dto: Record<string, unknown> = { [state.field]: value };
      await creditsService.update(user.id, state.creditId, dto as any);
      await clearWizardState(chatKeyValue);
      await cardScreen(chatId, user, state.creditId);
    } catch (error) {
      await render(chatId, undefined, `❌ ${escapeHtml(errorMessage(error, 'Не удалось сохранить'))}`, {
        inline_keyboard: [[btn('← К карточке', `card:${state.creditId}`)], homeRow()],
      });
    }
    return;
  }

  if (state.kind === 'settings') {
    const raw = text.trim();
    if (state.field === 'hour') {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 23) {
        await render(chatId, undefined, '⚠️ Час — целое число от 0 до 23.', cancelRow('nav:settings'));
        return;
      }
      await updateUserSettings(user.id, { reminderHour: value });
    } else if (state.field === 'leads') {
      const parts = raw
        .split(/[,\s]+/)
        .filter(Boolean)
        .map(Number);
      if (parts.length === 0 || parts.some((value) => !Number.isInteger(value) || value < 0 || value > 14)) {
        await render(
          chatId,
          undefined,
          '⚠️ Введи дни через запятую от 0 до 14, например <code>3,1,0</code>.',
          cancelRow('nav:settings'),
        );
        return;
      }
      const leadDaysList = [...new Set(parts)].sort((a, b) => b - a);
      await updateUserSettings(user.id, { leadDaysList });
    } else if (state.field === 'income') {
      const value = parseNonNegativeMoneyInput(raw);
      if (value === null) {
        await render(chatId, undefined, '⚠️ Введи сумму числом или <code>0</code>, чтобы сбросить.', cancelRow('nav:settings'));
        return;
      }
      await updateUserSettings(user.id, { monthlyIncome: value === 0 ? null : value });
    } else if (state.field === 'motivationTime') {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
        await render(chatId, undefined, '⚠️ Время в формате ЧЧ:ММ, например <code>09:30</code>.', cancelRow('nav:settings'));
        return;
      }
      await updateUserSettings(user.id, { motivationTime: raw });
    }

    await clearWizardState(chatKeyValue);
    const fresh = (await getLinkedUser(chatId)) ?? user;
    await settingsScreen(chatId, fresh);
    return;
  }

  if (state.kind === 'create') {
    await handleCreateInput(chatId, user, state, text);
  }
}

async function updateUserSettings(
  userId: string,
  data: Record<string, unknown>,
): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: data as any });
}

/* ------------------------------ маршрутизация ----------------------------- */

async function sectionScreen(
  section: string,
  chatId: number | string,
  user: LinkedUser,
  messageId?: number,
): Promise<void> {
  switch (section) {
    case 'debts':
      await debtsScreen(chatId, user, messageId);
      return;
    case 'payments':
      await paymentsScreen(chatId, user, messageId);
      return;
    case 'freedom':
      await freedomScreen(chatId, user, messageId);
      return;
    case 'settings':
      await settingsScreen(chatId, user, messageId);
      return;
    case 'new':
      await newCreditScreen(chatId, messageId);
      return;
    case 'home':
    default:
      await homeScreen(chatId, user, messageId);
  }
}

async function startMessage(chatId: number | string): Promise<void> {
  const user = await getLinkedUser(chatId);
  if (!user) {
    await reply(
      chatId,
      [
        '👋 Привет! Это бот <b>Credit Tracker</b> — твой помощник по долгам.',
        '',
        'Чтобы получать напоминания и управлять платежами, привяжи аккаунт:',
        '1. Открой Credit Tracker → Настройки → Telegram.',
        '2. Нажми «Подключить» и перейди по ссылке.',
        '',
        'Или отправь команду <code>/start КОД</code> с кодом из приложения.',
      ].join('\n'),
    );
    return;
  }

  await homeScreen(chatId, user);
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
      '❌ Код не найден или истёк. Открой Настройки → Telegram и получи новый код.',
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

  const user = await getLinkedUser(chatId);
  if (user) {
    await homeScreen(chatId, user);
  } else {
    await reply(chatId, '✅ Готово! Telegram привязан к аккаунту.');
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
  const state = await readWizardState(String(chatId));

  if (command === '/start') {
    await clearWizardState(String(chatId));
    if (args[0]) {
      await startWithCode(chatId, username, args[0]);
    } else {
      await startMessage(chatId);
    }
    return;
  }

  if (command === '/menu' || command === '/меню') {
    await clearWizardState(String(chatId));
    const user = await getLinkedUser(chatId);
    if (user) await homeScreen(chatId, user);
    else await reply(chatId, '🔗 Аккаунт не привязан. Открой Credit Tracker → Настройки → Telegram.');
    return;
  }

  if (command === '/help' || command === '/помощь') {
    await clearWizardState(String(chatId));
    await render(chatId, undefined, helpText(), { inline_keyboard: [] });
    return;
  }

  if (command === '/cancel' || command === '/отмена') {
    await clearWizardState(String(chatId));
    const user = await getLinkedUser(chatId);
    if (user) {
      await homeScreen(chatId, user);
    } else {
      await reply(chatId, 'Ок, отменил. Привяжи аккаунт через /start.');
    }
    return;
  }

  const section = SECTION_BUTTONS[text.trim()];
  if (section) {
    await clearWizardState(String(chatId));
  }

  const user = await getLinkedUser(chatId);
  if (!user) {
    await reply(
      chatId,
      '🔗 Аккаунт не привязан. Открой Credit Tracker → Настройки → Telegram и нажми «Подключить».',
    );
    return;
  }

  // Пользователь в мастере и прислал не команду/раздел — это ввод значения.
  if (state && !section && !text.trim().startsWith('/')) {
    await handleWizardInput(chatId, user, state, text);
    return;
  }

  if (section) {
    await sectionScreen(section, chatId, user);
    return;
  }

  switch (command) {
    case '/status':
    case '/статус':
      await homeScreen(chatId, user);
      return;

    case '/debts':
    case '/долги':
      await debtsScreen(chatId, user);
      return;

    case '/payments':
    case '/платежи':
      await paymentsScreen(chatId, user);
      return;

    case '/on':
    case '/вкл':
      await prisma.user.update({
        where: { id: user.id },
        data: { telegramNotificationsEnabled: true },
      });
      await settingsScreen(chatId, (await getLinkedUser(chatId)) ?? user);
      return;

    case '/off':
    case '/выкл':
      await prisma.user.update({
        where: { id: user.id },
        data: { telegramNotificationsEnabled: false },
      });
      await settingsScreen(chatId, (await getLinkedUser(chatId)) ?? user);
      return;

    case '/stop':
    case '/unlink':
    case '/отвязать':
      await clearWizardState(String(chatId));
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
      await reply(chatId, '👋 Telegram отвязан. Привязать снова можно в настройках приложения.');
      return;

    case '/pay':
      if (args[0] && /^[0-9a-f-]{36}$/i.test(args[0])) {
        await payScreen(chatId, user, args[0]);
        return;
      }
      await paymentsScreen(chatId, user);
      return;

    default:
      if (!command && text.trim()) {
        await homeScreen(chatId, user);
        return;
      }
      await render(chatId, undefined, helpText(), { inline_keyboard: [] });
  }
}

async function handleCallback(query: TelegramCallbackQuery): Promise<void> {
  const chatId = query.message?.chat.id ?? query.from.id;
  const data = query.data ?? '';
  const parts = data.split(':');
  const messageId = query.message?.message_id;

  await telegramApi.answerCallbackQuery(query.id).catch(() => undefined);

  const user = await getLinkedUser(chatId);
  if (!user) {
    await clearBotChat(chatId);
    await reply(chatId, '🔗 Аккаунт не привязан. Открой Настройки → Telegram в приложении.');
    return;
  }

  try {
    // Навигация по разделам.
    if (parts[0] === 'nav' && parts[1]) {
      await clearWizardState(String(chatId));
      await sectionScreen(parts[1], chatId, user, messageId);
      return;
    }

    if (parts[0] === 'pays' && (parts[1] === 'upcoming' || parts[1] === 'paid')) {
      await paymentsScreen(chatId, user, messageId, parts[1]);
      return;
    }

    if (parts[0] === 'card' && parts[1]) {
      await clearWizardState(String(chatId));
      await cardScreen(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'sched' && parts[1]) {
      await scheduleScreen(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'hist' && parts[1]) {
      await historyScreen(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'frz' && parts[1]) {
      await toggleFreeze(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'ren' && parts[1]) {
      await renewFreeze(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'del' && parts[1]) {
      await deleteScreen(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'delok' && parts[1]) {
      try {
        await creditsService.remove(user.id, parts[1]);
      } catch (error) {
        await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось удалить'))}`, {
          inline_keyboard: [[btn('← К карточке', `card:${parts[1]}`)], homeRow()],
        });
        return;
      }
      await clearWizardState(String(chatId));
      await debtsScreen(chatId, user, messageId);
      return;
    }

    if (parts[0] === 'edt' && parts[1]) {
      await editMenu(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'edtf' && parts[1] && parts[2]) {
      await askEditField(chatId, user, parts[1], parts[2] as WizardField, messageId);
      return;
    }

    if (parts[0] === 'mpap' && parts[1]) {
      await markPastScreen(chatId, user, parts[1], messageId);
      return;
    }

    if (parts[0] === 'mpapok' && parts[1]) {
      try {
        await creditsService.update(user.id, parts[1], { markPastAsPaid: true } as any);
        await clearWizardState(String(chatId));
        await cardScreen(chatId, user, parts[1], messageId);
      } catch (error) {
        await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось обновить график'))}`, {
          inline_keyboard: [[btn('← К кредиту', `card:${parts[1]}`)], homeRow()],
        });
      }
      return;
    }

    // Подтверждение фактической оплаты из напоминания.
    if (parts[0] === 'reminderpaid' && parts[1]) {
      const installment = await prisma.paymentSchedule.findUnique({
        where: { id: parts[1] },
        include: { credit: { select: { name: true, userId: true } } },
      });
      if (!installment || installment.credit.userId !== user.id) {
        await render(chatId, messageId, '❌ Платёж не найден или недоступен.', {
          inline_keyboard: [homeRow()],
        });
        return;
      }

      // Убираем только нажатую кнопку: остальные долги из этого же дайджеста
      // должны оставаться доступными для подтверждения.
      const callbackData = `reminderpaid:${installment.id}`;
      const keyboard = removeInlineCallbackButton(query.message?.reply_markup, callbackData);
      const currentText = query.message?.text ?? 'Напоминание о платежах';
      if (installment.status === 'PAID') {
        const alreadyMarked = `Оплачено: ${installment.credit.name} —`;
        const text = currentText.includes(alreadyMarked)
          ? currentText
          : `${currentText}\\n\\nℹ️ Платёж «${escapeHtml(installment.credit.name)}» уже отмечен оплаченным.`;
        await render(chatId, messageId, text, keyboard);
        return;
      }

      const amount = remainingAmount(Number(installment.amount), Number(installment.paidAmount ?? 0));
      if (amount <= 0) {
        await render(
          chatId,
          messageId,
          `${currentText}\\n\\nℹ️ По платежу «${escapeHtml(installment.credit.name)}» остаток уже равен нулю.`,
          keyboard,
        );
        return;
      }

      const paidAt = new Date();
      await paymentsService.payInstallment(
        user.id,
        installment.id,
        { amount, paidAt },
        `telegram-reminder:${installment.id}:${String(installment.paidAmount ?? 0)}`,
      );
      const paidLine = `Оплачено: ${installment.credit.name} — ${formatMoney(amount)}`;
      await render(
        chatId,
        messageId,
        `${currentText}\\n\\n✅ ${escapeHtml(paidLine)}\\n📅 ${formatDate(paidAt)}\\n\\nДанные Credit Tracker обновлены.`,
        keyboard,
      );
      return;
    }

    // Оплата.
    if (parts[0] === 'pay' && parts[1] === 'ask' && parts[2]) {
      await payScreen(chatId, user, parts[2], messageId);
      return;
    }
    if (parts[0] === 'pay' && parts[1] === 'no') {
      await paymentsScreen(chatId, user, messageId);
      return;
    }
    if (parts[0] === 'pay' && parts[1] === 'ok' && parts[2]) {
      // Совместимость со старыми кнопками: оплатить остаток сегодняшней датой.
      await confirmPay(chatId, user, parts[2], messageId, {});
      return;
    }
    if (parts[0] === 'pay' && parts[1]) {
      await payScreen(chatId, user, parts[1], messageId);
      return;
    }
    if (parts[0] === 'paya' && parts[1]) {
      await askPayAmount(chatId, user, parts[1], messageId);
      return;
    }
    if (parts[0] === 'payd' && parts[1]) {
      await askPayDate(chatId, user, parts[1], messageId);
      return;
    }
    if (parts[0] === 'payok' && parts[1]) {
      await confirmPay(chatId, user, parts[1], messageId, { fromState: true });
      return;
    }
    if (parts[0] === 'can' && parts[1]) {
      await cancelPayScreen(chatId, user, parts[1], messageId);
      return;
    }
    if (parts[0] === 'canok' && parts[1]) {
      await cancelPay(chatId, user, parts[1], messageId);
      return;
    }

    // Досрочка.
    if (parts[0] === 'early' && parts[1]) {
      await askEarlyAmount(chatId, user, parts[1], messageId);
      return;
    }
    if (parts[0] === 'earlyd' && parts[1]) {
      await askEarlyDate(chatId, user, parts[1], messageId);
      return;
    }
    if (parts[0] === 'earlyok' && parts[1]) {
      await confirmEarly(chatId, user, parts[1], messageId);
      return;
    }

    // Свобода.
    if (parts[0] === 'free' && parts[1]) {
      const extra = Number(parts[1]);
      await freedomScreen(chatId, user, messageId, Number.isFinite(extra) && extra > 0 ? extra : 10000);
      return;
    }

    // Настройки.
    if (parts[0] === 'set' && parts[1]) {
      if (parts[1] === 'notif') {
        await prisma.user.update({
          where: { id: user.id },
          data: { telegramNotificationsEnabled: !user.telegramNotificationsEnabled },
        });
        await settingsScreen(chatId, (await getLinkedUser(chatId)) ?? user, messageId);
        return;
      }
      if (parts[1] === 'mot') {
        await prisma.user.update({
          where: { id: user.id },
          data: { motivationEnabled: !user.motivationEnabled },
        });
        await settingsScreen(chatId, (await getLinkedUser(chatId)) ?? user, messageId);
        return;
      }
      if (parts[1] === 'unlink') {
        await render(
          chatId,
          messageId,
          [
            '<b>🔗 Отвязать Telegram?</b>',
            '',
            'Напоминания и уведомления перестанут приходить сюда.',
            'Привязать снова можно в приложении → Настройки → Telegram.',
          ].join('\n'),
          {
            inline_keyboard: [
              [btn('🔗 Да, отвязать', 'set:unlinkok')],
              [btn('← Назад', 'nav:settings')],
              homeRow(),
            ],
          },
        );
        return;
      }
      if (parts[1] === 'unlinkok') {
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
        await clearBotChat(chatId, messageId);
        await reply(chatId, '👋 Telegram отвязан. Привязать снова можно в настройках приложения.');
        return;
      }
      if (parts[1] === 'hour' || parts[1] === 'leads' || parts[1] === 'tz' || parts[1] === 'income') {
        await askSettings(chatId, user, parts[1] as SettingsField, messageId);
        return;
      }
      if (parts[1] === 'mottime') {
        await askSettings(chatId, user, 'motivationTime', messageId);
        return;
      }
      if (parts[1] === 'perday') {
        await motivationFrequencyScreen(chatId, user, messageId);
        return;
      }
    }

    if (parts[0] === 'pd' && parts[1]) {
      const value = Number(parts[1]);
      if (MOTIVATION_FREQUENCIES.includes(value as (typeof MOTIVATION_FREQUENCIES)[number])) {
        await updateUserSettings(user.id, { motivationPerDay: value });
      }
      await motivationFrequencyScreen(chatId, (await getLinkedUser(chatId)) ?? user, messageId);
      return;
    }

    if (parts[0] === 'tz' && parts[1]) {
      await updateUserSettings(user.id, { timezone: parts[1] });
      await settingsScreen(chatId, (await getLinkedUser(chatId)) ?? user, messageId);
      return;
    }

    if (parts[0] === 'rep') {
      await reportScreen(chatId, user, messageId);
      return;
    }

    // Новый кредит.
    if (parts[0] === 'new' && parts[1]) {
      await startCreate(chatId, messageId, parts[1]);
      return;
    }

    await render(chatId, messageId, 'Кнопка устарела. Открой раздел заново.', {
      inline_keyboard: [homeRow()],
    });
  } catch (error) {
    console.error('[telegram] Ошибка callback:', (error as Error).message);
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error))}`, {
      inline_keyboard: [homeRow()],
    });
  }
}

async function confirmPay(
  chatId: number | string,
  user: LinkedUser,
  installmentId: string,
  messageId?: number,
  options: { fromState?: boolean } = {},
): Promise<void> {
  const item = await prisma.paymentSchedule.findUnique({
    where: { id: installmentId },
    include: { credit: { select: { name: true, userId: true } } },
  });
  if (!item || item.credit.userId !== user.id) {
    await render(chatId, messageId, '❌ Платёж не найден.', { inline_keyboard: [homeRow()] });
    return;
  }

  let amount = remainingAmount(Number(item.amount), Number(item.paidAmount ?? 0));
  let paidAt: Date | undefined;
  let nonce: string | undefined;

  const state = await readWizardState(String(chatId));
  if (state?.kind === 'pay' && state.scheduleId === installmentId) {
    nonce = state.nonce;
    if (options.fromState) {
      if (state.amount) amount = state.amount;
      if (state.paidAt) paidAt = new Date(state.paidAt);
    }
  }

  if (amount <= 0) {
    await render(chatId, messageId, '✅ Этот платёж уже оплачен.', {
      inline_keyboard: [[btn('📅 К платежам', 'nav:payments')], homeRow()],
    });
    return;
  }

  try {
    await paymentsService.payInstallment(
      user.id,
      installmentId,
      { amount, ...(paidAt ? { paidAt } : {}) },
      // nonce одинаков для повторного клика по тому же экрану и новый — после отмены.
      `telegram:${installmentId}:${nonce ?? Date.now()}`,
    );
    await clearWizardState(String(chatId));
    await render(
      chatId,
      messageId,
      [
        '✅ <b>Платёж отмечен оплаченным</b>',
        '',
        `💳 ${escapeHtml(item.credit.name)}`,
        `💰 ${formatMoney(amount)}`,
        `📅 ${formatDate(paidAt ?? new Date())}`,
        '',
        'Данные в Credit Tracker уже обновлены.',
      ].join('\n'),
      {
        inline_keyboard: [
          [btn('💳 К долгам', 'nav:debts'), btn('📅 К платежам', 'nav:payments')],
          homeRow(),
        ],
      },
    );
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось отметить платёж'))}`, {
      inline_keyboard: [[btn('← Назад', `pay:${installmentId}`)], homeRow()],
    });
  }
}

async function cancelPay(
  chatId: number | string,
  user: LinkedUser,
  installmentId: string,
  messageId?: number,
): Promise<void> {
  try {
    await paymentsService.cancelPayment(user.id, installmentId);
    await clearWizardState(String(chatId));
    await render(
      chatId,
      messageId,
      '↩️ <b>Оплата отменена.</b>\n\nПлатёж снова ожидает внесения, остаток долга восстановлен.',
      {
        inline_keyboard: [
          [btn('📅 К платежам', 'pays:paid'), btn('💳 К долгам', 'nav:debts')],
          homeRow(),
        ],
      },
    );
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось отменить платёж'))}`, {
      inline_keyboard: [[btn('📅 К платежам', 'pays:paid')], homeRow()],
    });
  }
}

async function confirmEarly(
  chatId: number | string,
  user: LinkedUser,
  creditId: string,
  messageId?: number,
): Promise<void> {
  const state = await readWizardState(String(chatId));
  if (state?.kind !== 'early' || state.creditId !== creditId || !state.amount) {
    await askEarlyAmount(chatId, user, creditId, messageId);
    return;
  }

  try {
    await paymentsService.earlyRepayment(
      user.id,
      creditId,
      { amount: state.amount, ...(state.date ? { date: new Date(state.date) } : {}) },
      `telegram-early:${creditId}:${state.amount}:${state.date ?? 'today'}:${state.nonce ?? 'once'}`,
    );
    await clearWizardState(String(chatId));
    await render(
      chatId,
      messageId,
      [
        '⚡ <b>Досрочное погашение внесено!</b>',
        '',
        `💰 Сумма: ${formatMoney(state.amount)}`,
        '',
        'График пересчитан, прогресс обновлён. Так держать 💪',
      ].join('\n'),
      {
        inline_keyboard: [
          [btn('👀 Открыть карточку', `card:${creditId}`)],
          [btn('💳 К долгам', 'nav:debts')],
          homeRow(),
        ],
      },
    );
  } catch (error) {
    await render(chatId, messageId, `❌ ${escapeHtml(errorMessage(error, 'Не удалось внести досрочку'))}`, {
      inline_keyboard: [[btn('← К карточке', `card:${creditId}`)], homeRow()],
    });
  }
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

  const base = appBaseUrl();
  const url = env.TELEGRAM_WEBHOOK_URL ?? (base ? `${base}/api/telegram/webhook` : null);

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
  console.log(`[telegram] Webhook configured: ${url}`);

  // Mini App: кнопка меню чата открывает Credit Tracker внутри Telegram.
  if (base) {
    try {
      await telegramApi.setChatMenuButton({
        type: 'web_app',
        text: 'Открыть',
        web_app: { url: base },
      });
      console.log(`[telegram] Menu button (Mini App): ${base}`);
    } catch (error) {
      console.warn('[telegram] Не удалось настроить menu button:', (error as Error).message);
    }
  }
}
