import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  sendMessage: vi.fn(),
  editMessageText: vi.fn(),
  deleteMessage: vi.fn(),
}));

vi.mock('../../config/prisma', () => ({
  prisma: {
    telegramChatState: {
      findUnique: mocks.findUnique,
      upsert: mocks.upsert,
    },
  },
}));

vi.mock('./telegram.api', () => ({
  telegramApi: {
    sendMessage: mocks.sendMessage,
    editMessageText: mocks.editMessageText,
    deleteMessage: mocks.deleteMessage,
  },
}));

import {
  clearBotChat,
  clearBotNotifications,
  deleteUserMessage,
  editOrSendBotMessage,
  sendBotMessage,
} from './telegram.chat';

const CHAT = 777;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findUnique.mockResolvedValue(null);
  mocks.upsert.mockResolvedValue({});
  mocks.sendMessage.mockResolvedValue({ message_id: 42 });
  mocks.editMessageText.mockResolvedValue({ message_id: 10 });
  mocks.deleteMessage.mockResolvedValue(true);
});

describe('Чистка чата с Telegram-ботом', () => {
  it('запоминает отправленное сообщение', async () => {
    await sendBotMessage(CHAT, 'привет');

    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { chatId: String(CHAT) },
        create: expect.objectContaining({ messageIds: ['42'] }),
      }),
    );
  });

  it('перед новым ответом удаляет прошлые ответы и уведомления', async () => {
    mocks.findUnique.mockResolvedValue({
      messageIds: ['1', '2'],
      notificationIds: ['3'],
    });

    await clearBotChat(CHAT);

    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 1);
    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 2);
    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 3);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { messageIds: [], notificationIds: [] },
      }),
    );
  });

  it('при нажатии кнопки оставляет текущее сообщение для правки', async () => {
    mocks.findUnique.mockResolvedValue({
      messageIds: ['10', '11'],
      notificationIds: ['12'],
    });

    await clearBotChat(CHAT, 10);

    expect(mocks.deleteMessage).not.toHaveBeenCalledWith(CHAT, 10);
    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 11);
    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 12);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { messageIds: ['10'], notificationIds: [] },
      }),
    );
  });

  it('новое уведомление заменяет прошлое, не трогая ответы', async () => {
    mocks.findUnique.mockResolvedValue({
      messageIds: ['20'],
      notificationIds: ['21'],
    });

    await clearBotNotifications(CHAT);

    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 21);
    expect(mocks.deleteMessage).not.toHaveBeenCalledWith(CHAT, 20);
  });

  it('удаляет команду пользователя только в личном чате', async () => {
    await deleteUserMessage(CHAT, 5, 'private');
    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 5);

    mocks.deleteMessage.mockClear();
    await deleteUserMessage(CHAT, 6, 'group');
    expect(mocks.deleteMessage).not.toHaveBeenCalled();
  });

  it('если правка не удалась — удаляет старое и отправляет новое', async () => {
    mocks.editMessageText.mockRejectedValue(new Error('message to edit not found'));
    mocks.findUnique.mockResolvedValue({ messageIds: ['10'], notificationIds: [] });

    await editOrSendBotMessage(CHAT, 10, 'новый текст');

    expect(mocks.deleteMessage).toHaveBeenCalledWith(CHAT, 10);
    expect(mocks.sendMessage).toHaveBeenCalledWith(CHAT, 'новый текст', {});
  });
});
