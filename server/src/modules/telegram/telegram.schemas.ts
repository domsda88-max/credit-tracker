import { z } from 'zod';

export const telegramNotificationsSchema = z.object({
  enabled: z.boolean(),
});

export const telegramWebAppAuthSchema = z.object({
  initData: z.string().min(1).max(8192),
});

export type TelegramNotificationsDto = z.infer<typeof telegramNotificationsSchema>;
export type TelegramWebAppAuthDto = z.infer<typeof telegramWebAppAuthSchema>;
