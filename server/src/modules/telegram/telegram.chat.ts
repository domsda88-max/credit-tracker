import { prisma } from '../../config/prisma';
import { telegramApi, type SendMessageOptions, type TelegramMessage } from './telegram.api';

/** Сообщения интерфейса и уведомления хранятся раздельно. */
type MessageKind = 'reply' | 'notification';

interface ChatState {
  messageIds: string[];
  notificationIds: string[];
}

function emptyState(): ChatState {
  return { messageIds: [], notificationIds: [] };
}

async function readState(chatId: string): Promise<ChatState> {
  const state = await prisma.telegramChatState.findUnique({
    where: { chatId },
    select: { messageIds: true, notificationIds: true },
  });
  if (!state) return emptyState();
  return {
    messageIds: state.messageIds ?? [],
    notificationIds: state.notificationIds ?? [],
  };
}

async function writeState(chatId: string, state: ChatState): Promise<void> {
  await prisma.telegramChatState.upsert({
    where: { chatId },
    create: { chatId, ...state },
    update: state,
  });
}

async function deleteQuietly(chatId: number | string, messageId: string | number): Promise<void> {
  try {
    await telegramApi.deleteMessage(chatId, Number(messageId));
  } catch {
    // Уже удалено, слишком старое сообщение или нет прав.
  }
}

async function remember(chatId: string, kind: MessageKind, messageId: number): Promise<void> {
  try {
    const id = String(messageId);
    await prisma.telegramChatState.upsert({
      where: { chatId },
      create: {
        chatId,
        messageIds: kind === 'reply' ? [id] : [],
        notificationIds: kind === 'notification' ? [id] : [],
      },
      update: kind === 'notification'
        ? { notificationIds: { push: id } }
        : { messageIds: { set: [id] } },
    });
  } catch (error) {
    console.warn('[telegram] Не удалось запомнить сообщение для чистки:', (error as Error).message);
  }
}

async function forget(chatId: string, kind: MessageKind, messageId: number): Promise<void> {
  try {
    const state = await readState(chatId);
    const key = kind === 'notification' ? 'notificationIds' : 'messageIds';
    await prisma.telegramChatState.upsert({
      where: { chatId },
      create: { chatId, ...emptyState() },
      update: { [key]: { set: state[key].filter((id) => id !== String(messageId)) } },
    });
  } catch {
    // Не критично.
  }
}

export async function sendBotMessage(
  chatId: number | string,
  text: string,
  options: SendMessageOptions = {},
  kind: MessageKind = 'reply',
): Promise<TelegramMessage> {
  const message = await telegramApi.sendMessage(chatId, text, options);
  if (message?.message_id != null) await remember(String(chatId), kind, message.message_id);
  return message;
}

/** Совместимый edit-or-send для отдельных операций. */
export async function editOrSendBotMessage(
  chatId: number | string,
  messageId: number | undefined,
  text: string,
  options: SendMessageOptions = {},
): Promise<TelegramMessage> {
  if (messageId != null) {
    try {
      const message = await telegramApi.editMessageText(chatId, messageId, text, options);
      await remember(String(chatId), 'reply', messageId);
      return message;
    } catch {
      await forget(String(chatId), 'reply', messageId);
      await deleteQuietly(chatId, messageId);
    }
  }
  return sendBotMessage(chatId, text, options);
}

/**
 * Единый экран: правим последнее интерфейсное сообщение, старые ответы удаляем.
 * notificationIds намеренно сохраняются и никогда не затрагиваются этим путём.
 */
export async function renderMainScreen(
  chatId: number | string,
  text: string,
  options: SendMessageOptions = {},
): Promise<TelegramMessage> {
  const key = String(chatId);
  const state = await readState(key);
  const currentId = state.messageIds[state.messageIds.length - 1];
  let message: TelegramMessage | null = null;

  if (currentId) {
    try {
      message = await telegramApi.editMessageText(chatId, Number(currentId), text, {
        ...options,
        reply_markup: options.reply_markup ?? { inline_keyboard: [] },
      });
    } catch {
      await deleteQuietly(chatId, currentId);
    }
  }

  if (!message) {
    message = await telegramApi.sendMessage(chatId, text, {
      ...options,
      reply_markup: options.reply_markup ?? { inline_keyboard: [] },
    });
  }

  const latest = await readState(key);
  const keepId = String(message.message_id);
  for (const id of latest.messageIds) {
    if (id !== keepId) await deleteQuietly(chatId, id);
  }
  await prisma.telegramChatState.upsert({
    where: { chatId: key },
    create: { chatId: key, messageIds: [keepId], notificationIds: [] },
    update: { messageIds: { set: [keepId] } },
  });
  return message;
}

/** Удаляет только интерфейсные сообщения, сохраняя отдельные уведомления. */
export async function clearBotChat(chatId: number | string, keepMessageId?: number): Promise<void> {
  try {
    const key = String(chatId);
    const state = await readState(key);
    const keep = keepMessageId == null ? [] : [String(keepMessageId)];
    for (const id of state.messageIds) {
      if (!keep.includes(id)) await deleteQuietly(chatId, id);
    }
    await prisma.telegramChatState.upsert({
      where: { chatId: key },
      create: { chatId: key, messageIds: keep, notificationIds: [] },
      update: { messageIds: { set: keep } },
    });
  } catch (error) {
    console.warn('[telegram] Не удалось очистить интерфейсные сообщения:', (error as Error).message);
  }
}

/** Уведомления чистятся только собственным жизненным циклом уведомлений. */
export async function clearBotNotifications(chatId: number | string): Promise<void> {
  try {
    const key = String(chatId);
    const state = await readState(key);
    for (const id of state.notificationIds) await deleteQuietly(chatId, id);
    await prisma.telegramChatState.upsert({
      where: { chatId: key },
      create: { chatId: key, messageIds: [], notificationIds: [] },
      update: { notificationIds: { set: [] } },
    });
  } catch (error) {
    console.warn('[telegram] Не удалось очистить уведомления:', (error as Error).message);
  }
}

export async function deleteUserMessage(
  chatId: number | string,
  messageId: number,
  chatType: string | undefined,
): Promise<void> {
  if (chatType !== 'private') return;
  await deleteQuietly(chatId, messageId);
}
