/** Форматирование и разбор текста для Telegram-бота (без побочных эффектов). */

/** Экранирование для parse_mode: HTML. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatMoney(value: unknown): string {
  const number = value == null ? 0 : Number(value);
  if (!Number.isFinite(number)) return '—';
  return `${number.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
}

/** Дата в формате ДД.ММ.ГГГГ (UTC-полночь в БД). */
export function formatDate(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = value instanceof Date ? value : new Date(String(value));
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

/** «1 250,50 ₽» / «1.250,50» / «1250.5» → 1250.5. */
export function parseMoneyInput(text: string | null | undefined): number | null {
  const normalized = (text ?? '')
    .trim()
    .replace(/[₽\s\u00a0]/g, '')
    .replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return null;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/** Сумма может быть нулём (например, сброс дохода: «0»). */
export function parseNonNegativeMoneyInput(text: string | null | undefined): number | null {
  const trimmed = (text ?? '').trim();
  if (trimmed === '' || trimmed === '0') return 0;
  return parseMoneyInput(trimmed);
}

/**
 * Дата из «ДД.ММ.ГГГГ», «ДД.ММ.ГГ», «ДД/ММ/ГГГГ» или «ГГГГ-ММ-ДД».
 * Возвращает UTC-полночь — в таком виде даты хранит сервер.
 */
export function parseDateInput(text: string | null | undefined): Date | null {
  const trimmed = (text ?? '').trim();
  let match = /^(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})$/.exec(trimmed);
  let year: number;
  let month: number;
  let day: number;

  if (match) {
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
    if (year < 100) year += 2000;
  } else {
    match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!match) return null;
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })}%`;
}

/** «3, 2, 1, 0» — дни до платежа для напоминаний. */
export function formatLeadDays(days: number[] | null | undefined): string {
  if (!days || days.length === 0) return 'не настроены';
  return [...days].sort((a, b) => b - a).join(', ');
}

export function pluralMonths(n: number): string {
  const mod10 = Math.abs(n) % 10;
  const mod100 = Math.abs(n) % 100;
  if (mod10 === 1 && mod100 !== 11) return 'месяц';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'месяца';
  return 'месяцев';
}
