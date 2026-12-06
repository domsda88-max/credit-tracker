import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Клиент Telegram Bot API проверяем на локальном mock-сервере: это настоящие
 * HTTP-запросы, но без внешней сети. Токен в тесте вымышленный.
 */

const { TEST_TOKEN, handlers } = vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost/test';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'x'.repeat(32);
  process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'public-key';
  process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'private-key';
  process.env.TELEGRAM_BOT_TOKEN = '123456:test-token-value';
  process.env.TELEGRAM_BOT_USERNAME = '';

  return {
    TEST_TOKEN: '123456:test-token-value',
    handlers: {
      getMe: { ok: true, result: { id: 1, is_bot: true, first_name: 'Bot', username: 'credit_tracker_bot' } },
      setWebhook: { ok: true, result: true },
      sendMessage: { ok: true, result: { message_id: 7, chat: { id: 1, type: 'private' } } },
      editMessageText: { ok: true, result: { message_id: 7, chat: { id: 1, type: 'private' } } },
      answerCallbackQuery: { ok: true, result: true },
      broken: { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
    } as Record<string, unknown>,
  } as const;
});

interface Captured {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const captured: Captured[] = [];
let server: http.Server;
let telegramApi: typeof import('./telegram.api').telegramApi;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      raw += chunk;
    });
    req.on('end', () => {
      const url = req.url ?? '';
      const method = url.split('/').pop() ?? '';
      captured.push({
        url,
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(handlers[method as keyof typeof handlers] ?? { ok: false, error_code: 404, description: 'Not Found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${port}`;

  ({ telegramApi } = await import('./telegram.api'));
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

describe('Telegram Bot API (локальный mock)', () => {
  it('getMe возвращает данные бота', async () => {
    const me = await telegramApi.getMe();
    expect(me.username).toBe('credit_tracker_bot');
    expect(me.is_bot).toBe(true);
  });

  it('токен уходит только в путь запроса', async () => {
    const last = captured.at(-1);
    expect(last?.url).toBe(`/bot${TEST_TOKEN}/getMe`);
  });

  it('setWebhook передаёт url, секрет и список обновлений', async () => {
    await telegramApi.setWebhook({ url: 'https://example.com/api/telegram/webhook', secretToken: 's3cret' });
    const last = captured.at(-1);
    expect(last?.url).toBe(`/bot${TEST_TOKEN}/setWebhook`);
    expect(last?.body).toMatchObject({
      url: 'https://example.com/api/telegram/webhook',
      secret_token: 's3cret',
      allowed_updates: ['message', 'callback_query'],
    });
  });

  it('sendMessage по умолчанию включает HTML и отключает превью ссылок', async () => {
    await telegramApi.sendMessage(42, '<b>привет</b>');
    const last = captured.at(-1);
    expect(last?.body).toMatchObject({
      chat_id: 42,
      text: '<b>привет</b>',
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  });

  it('ошибка Telegram становится Error без токена в тексте', async () => {
    handlers.getMe = handlers.broken as never;
    try {
      const error = await telegramApi.getMe().then(
        () => null,
        (e: Error) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toContain('getMe');
      expect(error?.message).toContain('Bad Request: chat not found');
      expect(error?.message).not.toContain(TEST_TOKEN);
    } finally {
      (handlers as { getMe: unknown }).getMe = {
        ok: true,
        result: { id: 1, is_bot: true, first_name: 'Bot', username: 'credit_tracker_bot' },
      };
    }
  });
});
