import { api } from './client';

export interface TelegramStatus {
  /** На сервере задан TELEGRAM_BOT_TOKEN. */
  configured: boolean;
  linked: boolean;
  username: string | null;
  linkedAt: string | null;
  notificationsEnabled: boolean;
}

export interface TelegramLinkCode {
  code: string;
  expiresAt: string;
  botUsername: string | null;
  deepLink: string | null;
}

export const telegramApi = {
  async status(): Promise<TelegramStatus> {
    const { data } = await api.get<TelegramStatus>('/telegram/status');
    return data;
  },

  async linkCode(): Promise<TelegramLinkCode> {
    const { data } = await api.post<TelegramLinkCode>('/telegram/link-code');
    return data;
  },

  async unlink(): Promise<void> {
    await api.delete('/telegram/link');
  },

  async setNotifications(enabled: boolean): Promise<{ linked: boolean; notificationsEnabled: boolean }> {
    const { data } = await api.put<{ linked: boolean; notificationsEnabled: boolean }>(
      '/telegram/notifications',
      { enabled },
    );
    return data;
  },

  async sendTest(): Promise<void> {
    await api.post('/telegram/test');
  },
};
