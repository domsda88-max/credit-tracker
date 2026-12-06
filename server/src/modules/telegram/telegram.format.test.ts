import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  formatDate,
  formatMoney,
  parseCommand,
  pluralDays,
  remainingAmount,
  truncate,
} from './telegram.format';

describe('Telegram: форматирование', () => {
  it('экранирует HTML', () => {
    expect(escapeHtml('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d');
  });

  it('форматирует деньги в рублях', () => {
    expect(formatMoney(1234.5)).toContain('1');
    expect(formatMoney(1234.5)).toContain('₽');
    expect(formatMoney(null)).toBe('0 ₽');
    expect(formatMoney('не число')).toBe('—');
  });

  it('форматирует дату из UTC-полуночи', () => {
    expect(formatDate(new Date(Date.UTC(2026, 11, 6)))).toBe('06.12.2026');
    expect(formatDate(null)).toBe('—');
  });

  it('считает остаток с учётом частичной оплаты', () => {
    expect(remainingAmount(1000, 250)).toBe(750);
    expect(remainingAmount(1000, null)).toBe(1000);
    expect(remainingAmount(1000, 1500)).toBe(0);
  });

  it('склоняет дни', () => {
    expect(pluralDays(1)).toBe('день');
    expect(pluralDays(3)).toBe('дня');
    expect(pluralDays(11)).toBe('дней');
    expect(pluralDays(22)).toBe('дня');
  });

  it('обрезает длинный текст', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
    expect(truncate('abc', 10)).toBe('abc');
  });
});

describe('Telegram: разбор команд', () => {
  it('снимает @username бота', () => {
    expect(parseCommand('/payments@credit_tracker_bot')).toEqual({
      command: '/payments',
      args: [],
    });
  });

  it('разбирает аргументы и приводит команду к нижнему регистру', () => {
    expect(parseCommand('/START ABC123')).toEqual({ command: '/start', args: ['ABC123'] });
  });

  it('обычный текст — не команда', () => {
    expect(parseCommand('привет')).toEqual({ command: '', args: [] });
    expect(parseCommand(null)).toEqual({ command: '', args: [] });
  });
});
