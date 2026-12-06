-- Дополнительные поля Telegram-бота поверх базовой привязки из
-- 20261127090000_add_telegram_bot: username, дата привязки, одноразовый
-- код для deep-link и переключатель уведомлений.
ALTER TABLE "User"
  ADD COLUMN "telegramUsername" TEXT,
  ADD COLUMN "telegramLinkedAt" TIMESTAMP(3),
  ADD COLUMN "telegramLinkCode" TEXT,
  ADD COLUMN "telegramLinkCodeExpiresAt" TIMESTAMP(3),
  ADD COLUMN "telegramNotificationsEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE UNIQUE INDEX "User_telegramLinkCode_key" ON "User"("telegramLinkCode");
