/** Форматирование и разбор текста для Telegram-бота (без побочных эффектов). */

/** Экранирование для parse_mode: HTML. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatMoney(value: number | string | null | undefined): string {
  const number = typeof value === 'string' ? Number(value) : (value ?? 0);
  if (!Number.isFinite(number)) return '—';
  return `${number.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
}

/** Дата в формате ДД.ММ.ГГГГ (UTC-полночь в БД). */
export function formatDate(value: Date | string | null | undefined): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${day}.${month}.${date.getUTCFullYear()}`;
}

/** Остаток по строке графика с учётом частичной оплаты. */
export function remainingAmount(amount: number, paidAmount: number | null | undefined): number {
  return Math.max(0, Math.round((amount - (paidAmount ?? 0)) * 100) / 100);
}

export function pluralDays(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'день';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'дня';
  return 'дней';
}

export interface ParsedCommand {
  command: string;
  args: string[];
}

/**
 * «/pay@my_bot 123» → { command: '/pay', args: ['123'] }.
 * Обычный текст возвращает command = ''.
 */
export function parseCommand(text: string | null | undefined): ParsedCommand {
  const trimmed = (text ?? '').trim();
  if (!trimmed.startsWith('/')) return { command: '', args: [] };
  const [raw, ...args] = trimmed.split(/\s+/);
  return { command: raw.split('@')[0].toLowerCase(), args };
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}


/** Границы текущего UTC-календарного месяца: начало включительно, следующий месяц не включительно. */
export function utcMonthRange(date: Date = new Date()): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)),
    end: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)),
  };
}

/** Быстрые суммы досрочного погашения кратно 1 000, не выше остатка. */
export function earlyRepaymentPresets(balance: number): number[] {
  if (!Number.isFinite(balance) || balance < 1000) return [];
  const maxPreset = Math.floor(balance / 1000) * 1000;
  return [1000, 2000, 3000, 4000, 5000, 6000, maxPreset]
    .filter((amount, index, all) => amount <= maxPreset && all.indexOf(amount) === index);
}
