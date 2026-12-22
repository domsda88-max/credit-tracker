import http from 'node:http';
import https from 'node:https';
import { env } from '../../config/env';
import { AppError } from '../../middlewares/errorHandler';

/**
 * Минимальный клиент Telegram Bot API.
 * Работает без сторонних библиотек: один HTTPS-запрос на метод.
 */

interface TelegramEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string; username?: string; first_name?: string };
  from?: { id: number; username?: string; first_name?: string };
  text?: string;
  reply_markup?: InlineKeyboardMarkup;
}

export interface TelegramCallbackQuery {
  id: string;
  from: { id: number; username?: string; first_name?: string };
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineKeyboardButton {
  text: string;
  url?: string;
  callback_data?: string;
  web_app?: { url: string };
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface ReplyKeyboardButton {
  text: string;
  web_app?: { url: string };
}

/** Постоянная клавиатура разделов под полем ввода. */
export interface ReplyKeyboardMarkup {
  keyboard: ReplyKeyboardButton[][];
  resize_keyboard?: boolean;
  is_persistent?: boolean;
  input_field_placeholder?: string;
}

export type ReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup;

export interface SendMessageOptions {
  parse_mode?: 'HTML' | 'MarkdownV2';
  disable_web_page_preview?: boolean;
  reply_markup?: ReplyMarkup;
}

export function isTelegramConfigured(): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN);
}

function request<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return Promise.reject(new AppError(503, 'Telegram-бот не настроен'));
  }

  const base = env.TELEGRAM_API_BASE.replace(/\/+$/, '');
  const url = new URL(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`);
  const body = JSON.stringify(payload);
  const transport = url.protocol === 'http:' ? http : https;

  return new Promise<T>((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed: TelegramEnvelope<T>;
          try {
            parsed = JSON.parse(raw) as TelegramEnvelope<T>;
          } catch {
            reject(new Error(`Telegram API: некорректный ответ (${res.statusCode ?? '?'})`));
            return;
          }
          if (!parsed.ok) {
            reject(
              new Error(
                `Telegram API ${method}: ${parsed.error_code ?? res.statusCode ?? '?'} ${parsed.description ?? 'ошибка'}`,
              ),
            );
            return;
          }
          resolve(parsed.result as T);
        });
      },
    );

    req.setTimeout(20_000, () => {
      req.destroy(new Error(`Telegram API ${method}: таймаут`));
    });
    req.on('error', (error) => reject(error));
    req.write(body);
    req.end();
  });
}

export const telegramApi = {
  getMe(): Promise<TelegramUser> {
    return request<TelegramUser>('getMe', {});
  },

  sendMessage(chatId: number | string, text: string, options: SendMessageOptions = {}) {
    return request<TelegramMessage>('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: options.parse_mode ?? 'HTML',
      disable_web_page_preview: options.disable_web_page_preview ?? true,
      ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
    });
  },

  editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    options: SendMessageOptions = {},
  ) {
    return request<TelegramMessage>('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: options.parse_mode ?? 'HTML',
      disable_web_page_preview: options.disable_web_page_preview ?? true,
      ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
    });
  },

  deleteMessage(chatId: number | string, messageId: number) {
    return request<boolean>('deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    });
  },

  answerCallbackQuery(callbackQueryId: string, text?: string) {
    return request<boolean>('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    });
  },

  setWebhook(input: { url: string; secretToken?: string }) {
    return request<boolean>('setWebhook', {
      url: input.url,
      ...(input.secretToken ? { secret_token: input.secretToken } : {}),
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    });
  },

  deleteWebhook() {
    return request<boolean>('deleteWebhook', { drop_pending_updates: true });
  },

  /** Кнопка меню чата (слева от поля ввода) — открывает Mini App. */
  setChatMenuButton(
    input: { type: 'web_app'; text: string; web_app: { url: string } } | { type: 'default' },
  ) {
    return request<boolean>('setChatMenuButton', { menu_button: input });
  },
};

/** Username бота нужен для deep-link `t.me/<username>?start=<code>`. */
let cachedUsername: string | null = null;

export async function getBotUsername(): Promise<string> {
  if (env.TELEGRAM_BOT_USERNAME) return env.TELEGRAM_BOT_USERNAME.replace(/^@/, '');
  if (cachedUsername) return cachedUsername;
  const me = await telegramApi.getMe();
  if (!me.username) throw new Error('У бота нет username — задайте TELEGRAM_BOT_USERNAME');
  cachedUsername = me.username;
  return cachedUsername;
}
