-- Состояние многошаговых диалогов бота (оплата, досрочка, создание/редактирование).
ALTER TABLE "TelegramChatState" ADD COLUMN IF NOT EXISTS "state" JSONB;
