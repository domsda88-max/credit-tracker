import 'dotenv/config';
import { z } from 'zod';

/**
 * Валидация переменных окружения на старте.
 * Если чего-то не хватает — сервер падает сразу с понятной ошибкой,
 * а не в рантайме на первом запросе.
 */
/**
 * Необязательная строка: пустое значение из .env (`KEY=""`) считаем отсутствием,
 * иначе zod ругался бы на min(1) у незаполненной переменной.
 */
const optionalString = (min = 1) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().min(min).optional(),
  );

const optionalUrl = () =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().url().optional(),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL обязателен'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET должен быть не короче 16 символов'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  VAPID_PUBLIC_KEY: z.string().min(1, 'VAPID_PUBLIC_KEY обязателен (npm run vapid:gen)'),
  VAPID_PRIVATE_KEY: z.string().min(1, 'VAPID_PRIVATE_KEY обязателен (npm run vapid:gen)'),
  VAPID_SUBJECT: z.string().default('mailto:admin@example.com'),
  CLIENT_ORIGIN: z.string().default('*'),
  // ——— Telegram-бот (необязательно: без токена бот просто выключен) ———
  TELEGRAM_BOT_TOKEN: optionalString(),
  TELEGRAM_BOT_USERNAME: optionalString(),
  /** Секрет из setWebhook: Telegram присылает его в X-Telegram-Bot-Api-Secret-Token. */
  TELEGRAM_WEBHOOK_SECRET: optionalString(8),
  /** Для локальных тестов можно подменить на mock-сервер. */
  TELEGRAM_API_BASE: z.string().url().default('https://api.telegram.org'),
  /** Публичный адрес приложения — для кнопки «Открыть приложение» в сообщениях. */
  APP_URL: optionalUrl(),
  /** Прежнее имя APP_URL (совместимость с уже настроенным Render). */
  PUBLIC_BASE_URL: optionalUrl(),
  /** Явный адрес webhook; иначе собирается из APP_URL/PUBLIC_BASE_URL/RENDER_EXTERNAL_URL. */
  TELEGRAM_WEBHOOK_URL: optionalUrl(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  • ${i.path.join('.')}: ${i.message}`).join('\n');
  console.error(`❌ Ошибка конфигурации .env:\n${issues}`);
  process.exit(1);
}

export const env = parsed.data;
