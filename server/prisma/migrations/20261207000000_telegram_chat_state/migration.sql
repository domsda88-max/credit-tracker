-- Состояние чата с Telegram-ботом: id отправленных сообщений, чтобы бот
-- удалял прошлые ответы и уведомления, а не копил их в чате.
CREATE TABLE "TelegramChatState" (
  "chatId" TEXT NOT NULL,
  "messageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "notificationIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TelegramChatState_pkey" PRIMARY KEY ("chatId")
);
