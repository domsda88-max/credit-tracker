import { prisma } from '../../config/prisma';
import { telegramApi, type SendMessageOptions, type TelegramMessage } from './telegram.api';

/**
 * Чистка чата с ботом.
 *
 * Telegram не умеет «удалить через N минут», поэтому бот сам стирает свои
 * прошлые сообщения: перед ответом на новую команду и перед новым
 * уведомлением. Список отправленных message_id храним в БД, чтобы сообщения
 * не копились даже после перезапуска Render (free-инстанс часто засыпает).
 */

/** Сколько последних сообщений помним. Больше в чате и так не должно быть. */
const MAX_TRACKED = 20;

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

async function deleteQuietly(
  chatId: number | string,
  messageId: string | number,
): Promise<void> {
  try {
    await telegramApi.deleteMessage(chatId, Number(messageId));
  } catch {
    // Сообщение старше 48 часов, уже удалено или нет прав — не мешаем работе.
  }
}

async function remember(chatId: string, kind: MessageKind, messageId: number): Promise<void> {
  try {
    const state = await readState(chatId);
    const key = kind === 'notification' ? 'notificationIds' : 'messageIds';
    const ids = state[key].filter((id) => id !== String(messageId));
    ids.push(String(messageId));
    state[key] = ids.slice(-MAX_TRACKED);
    await writeState(chatId, state);
  } catch (error) {
    console.warn('[telegram] Не удалось запомнить сообщение для чистки:', (error as Error).message);
  }
}

async function forget(chatId: string, kind: MessageKind, messageId: number): Promise<void> {
  try {
    const state = await readState(chatId);
    const key = kind === 'notification' ? 'notificationIds' : 'messageIds';
    state[key] = state[key].filter((id) => id !== String(messageId));
    await writeState(chatId, state);
  } catch {
    // Не критично: запись всё равно перезапишется при следующей отправке.
  }
}

/** Отправить сообщение и запомнить его для последующей чистки. */
export async function sendBotMessage(
  chatId: number | string,
  text: string,
  options: SendMessageOptions = {},
  kind: MessageKind = 'reply',
): Promise<TelegramMessage> {
  const message = await telegramApi.sendMessage(chatId, text, options);
  if (message?.message_id != null) {
    await remember(String(chatId), kind, message.message_id);
  }
  return message;
}

/**
 * Заменить сообщение (правка на месте). Если правка не удалась — удаляем
 * старое и отправляем новое, чтобы в чате не оставалось дублей.
 */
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
 * Стереть прошлые ответы и уведомления. `keepMessageId` оставляет сообщение,
 * на кнопку которого только что нажали: его бот отредактирует на месте.
 */
export async function clearBotChat(
  chatId: number | string,
  keepMessageId?: number,
): Promise<void> {
  try {
    const key = String(chatId);
    const state = await readState(key);
    const keep = keepMessageId != null ? [String(keepMessageId)] : [];
    const toDelete = [
      ...state.messageIds.filter((id) => !keep.includes(id)),
      ...state.notificationIds,
    ];
    for (const id of toDelete) {
      await deleteQuietly(chatId, id);
    }
    await writeState(key, { messageIds: keep, notificationIds: [] });
  } catch (error) {
    console.warn('[telegram] Не удалось очистить чат:', (error as Error).message);
  }
}

/** Стереть только прошлые уведомления, не трогая ответы на команды. */
export async function clearBotNotifications(chatId: number | string): Promise<void> {
  try {
    const key = String(chatId);
    const state = await readState(key);
    for (const id of state.notificationIds) {
      await deleteQuietly(chatId, id);
    }
    await writeState(key, { ...state, notificationIds: [] });
  } catch (error) {
    console.warn('[telegram] Не удалось очистить уведомления:', (error as Error).message);
  }
}

/** Удалить команду пользователя (боты могут делать это в личных чатах). */
export async function deleteUserMessage(
  chatId: number | string,
  messageId: number,
  chatType: string | undefined,
): Promise<void> {
  if (chatType !== 'private') return;
  await deleteQuietly(chatId, messageId);
}
