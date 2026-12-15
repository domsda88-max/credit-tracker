import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { AppError } from '../../middlewares/errorHandler';
import type { LoginDto, RegisterDto, UpdateSettingsDto } from './auth.schemas';
import { parseTelegramInitData } from '../telegram/telegram.webapp';

const publicUserSelect = {
  id: true,
  email: true,
  name: true,
  timezone: true,
  reminderHour: true,
  leadDaysList: true,
  motivationEnabled: true,
  motivationDay: true,
  motivationTime: true,
  motivationPerDay: true,
  monthlyIncome: true,
  telegramUsername: true,
  telegramLinkedAt: true,
  telegramNotificationsEnabled: true,
} as const;

function cryptoRandom(): string {
  return crypto.randomBytes(24).toString('hex');
}

function signToken(userId: string, email: string): string {
  return jwt.sign({ email }, env.JWT_SECRET, {
    subject: userId,
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

export const authService = {
  async register(dto: RegisterDto) {
    const existing = await prisma.user.findUnique({ where: { email: dto.email } });
    if (existing) throw new AppError(409, 'Пользователь с таким email уже существует');

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const user = await prisma.user.create({
      data: { email: dto.email, passwordHash, name: dto.name },
      select: publicUserSelect,
    });

    return { user, token: signToken(user.id, user.email) };
  },

  async login(dto: LoginDto) {
    const user = await prisma.user.findUnique({ where: { email: dto.email } });
    if (!user || !(await bcrypt.compare(dto.password, user.passwordHash))) {
      throw new AppError(401, 'Неверный email или пароль');
    }

    const { passwordHash: _passwordHash, ...publicUser } = user;
    return { user: publicUser, token: signToken(user.id, user.email) };
  },

  async getMe(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: publicUserSelect });
    if (!user) throw new AppError(404, 'Пользователь не найден');
    return user;
  },

  /** Обновление настроек напоминаний (часовой пояс, час дайджеста, за сколько дней предупреждать). */

  /**
   * Вход из Telegram Mini App: проверяем initData, находим пользователя по chat_id.
   * Если аккаунт ещё не привязан — создаём новый, чтобы мини-приложение работало сразу.
   */
  async loginWithTelegram(initData: string) {
    const { user: tg } = parseTelegramInitData(initData);
    const chatId = String(tg.id);
    const telegramUsername = tg.username ?? null;
    const name =
      [tg.first_name, tg.last_name].filter(Boolean).join(' ') || tg.username || 'Пользователь Telegram';

    let user = await prisma.user.findUnique({
      where: { telegramChatId: chatId },
      select: publicUserSelect,
    });

    if (!user) {
      const email = `tg_${chatId}@telegram.local`;
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        user = await prisma.user.update({
          where: { id: existing.id },
          data: { telegramChatId: chatId, telegramUsername, telegramLinkedAt: new Date() },
          select: publicUserSelect,
        });
      } else {
        const passwordHash = await bcrypt.hash(cryptoRandom(), 10);
        user = await prisma.user.create({
          data: {
            email,
            passwordHash,
            name,
            telegramChatId: chatId,
            telegramUsername,
            telegramLinkedAt: new Date(),
            telegramNotificationsEnabled: true,
          },
          select: publicUserSelect,
        });
      }
    } else if (telegramUsername && user.telegramUsername !== telegramUsername) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { telegramUsername },
        select: publicUserSelect,
      });
    }

    return { user, token: signToken(user.id, user.email) };
  },
  async updateSettings(userId: string, dto: UpdateSettingsDto) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        timezone: dto.timezone,
        reminderHour: dto.reminderHour,
        leadDaysList: dto.leadDaysList,
        ...(dto.motivationEnabled !== undefined ? { motivationEnabled: dto.motivationEnabled } : {}),
        ...(dto.motivationTime !== undefined ? { motivationTime: dto.motivationTime } : {}),
        ...(dto.motivationPerDay !== undefined ? { motivationPerDay: dto.motivationPerDay } : {}),
        ...(dto.monthlyIncome !== undefined ? { monthlyIncome: dto.monthlyIncome } : {}),
      },
      select: publicUserSelect,
    });
    return user;
  },
};
