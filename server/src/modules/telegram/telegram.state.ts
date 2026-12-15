import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';

/**
 * Состояние диалога (мастера ввода) хранится в TelegramChatState.state.
 * Отдельно от messageIds/notificationIds, чтобы автоочистка чата его не трогала.
 */

export type WizardField =
  | 'name'
  | 'principal'
  | 'annualRate'
  | 'termMonths'
  | 'termDays'
  | 'paymentDay'
  | 'minPayment'
  | 'freezeCycleDays'
  | 'startDate'
  | 'outstanding';

export type SettingsField = 'hour' | 'leads' | 'timezone' | 'income' | 'motivationTime';

export type WizardState =
  | { kind: 'pay'; scheduleId: string; field?: 'amount' | 'date'; amount?: number; paidAt?: string; nonce?: string }
  | {
      kind: 'early';
      creditId: string;
      field?: 'amount' | 'date';
      amount?: number;
      date?: string;
      nonce?: string;
    }
  | { kind: 'edit'; creditId: string; field: WizardField }
  | { kind: 'settings'; field: SettingsField }
  | {
      kind: 'create';
      creditType: string;
      step: number;
      data: Record<string, unknown>;
      steps: string[];
    };

export async function readWizardState(chatId: string): Promise<WizardState | null> {
  try {
    const row = await prisma.telegramChatState.findUnique({
      where: { chatId },
      select: { state: true },
    });
    if (!row?.state) return null;
    return row.state as unknown as WizardState;
  } catch (error) {
    console.warn('[telegram] Не удалось прочитать состояние диалога:', (error as Error).message);
    return null;
  }
}

export async function writeWizardState(chatId: string, state: WizardState): Promise<void> {
  const value = state as unknown as Prisma.InputJsonValue;
  await prisma.telegramChatState.upsert({
    where: { chatId },
    create: { chatId, state: value },
    update: { state: value },
  });
}

export async function clearWizardState(chatId: string): Promise<void> {
  try {
    await prisma.telegramChatState.updateMany({
      where: { chatId },
      data: { state: Prisma.DbNull },
    });
  } catch (error) {
    console.warn('[telegram] Не удалось сбросить состояние диалога:', (error as Error).message);
  }
}
