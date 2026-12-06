import { z } from 'zod';

export const telegramNotificationsSchema = z.object({
  enabled: z.boolean(),
});

export type TelegramNotificationsDto = z.infer<typeof telegramNotificationsSchema>;
