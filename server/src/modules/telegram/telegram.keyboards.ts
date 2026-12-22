import type { InlineKeyboardButton, ReplyKeyboardMarkup } from './telegram.api';

/**
 * Клавиатуры бота.
 *
 * Снизу — постоянная reply-клавиатура с разделами (она не исчезает при
 * редактировании сообщений). Внутри экранов — inline-кнопки действий.
 */

export const BTN_HOME = '💠 Обзор';
export const BTN_DEBTS = '🏦 Задолженности';
export const BTN_PAYMENTS = '📅 Платежи';
export const BTN_FREEDOM = '🎯 Свобода';
export const BTN_SETTINGS = '⚙️ Настройки';
export const BTN_NEW = '➕ Новый долг';

export type Section = 'home' | 'debts' | 'payments' | 'freedom' | 'settings' | 'new';

export const SECTION_BUTTONS: Record<string, Section> = {
  [BTN_HOME]: 'home',
  [BTN_DEBTS]: 'debts',
  [BTN_PAYMENTS]: 'payments',
  [BTN_FREEDOM]: 'freedom',
  [BTN_SETTINGS]: 'settings',
  [BTN_NEW]: 'new',
};

/** Постоянная навигация. Компактная: 2 колонки, 3 ряда. */
export const mainKeyboard: ReplyKeyboardMarkup = {
  keyboard: [
    [{ text: BTN_HOME }, { text: BTN_DEBTS }],
    [{ text: BTN_PAYMENTS }, { text: BTN_FREEDOM }],
    [{ text: BTN_SETTINGS }, { text: BTN_NEW }],
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Выбери раздел или напиши команду',
};

export function btn(text: string, callbackData: string): InlineKeyboardButton {
  return { text, callback_data: callbackData };
}

/** Кнопка «назад» на указанный экран. */
export function backBtn(target = 'home', text = '← Назад'): InlineKeyboardButton {
  return btn(text, `nav:${target}`);
}

export function homeRow(): InlineKeyboardButton[] {
  return [btn('🏠 На главную', 'nav:home')];
}

/** Сетка из кнопок: по две в ряд. */
export function grid(buttons: InlineKeyboardButton[], perRow = 2): InlineKeyboardButton[][] {
  const rows: InlineKeyboardButton[][] = [];
  for (let index = 0; index < buttons.length; index += perRow) {
    rows.push(buttons.slice(index, index + perRow));
  }
  return rows;
}
