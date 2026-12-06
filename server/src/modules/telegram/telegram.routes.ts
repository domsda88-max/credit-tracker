import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth';
import { asyncHandler } from '../../middlewares/errorHandler';
import { validate } from '../../middlewares/validate';
import { telegramController } from './telegram.controller';
import { telegramNotificationsSchema } from './telegram.schemas';

export const telegramRouter = Router();

// Публичный webhook: подлинность проверяется секретным заголовком Telegram.
telegramRouter.post('/webhook', asyncHandler(telegramController.webhook));

telegramRouter.use(requireAuth);

telegramRouter.get('/status', asyncHandler(telegramController.status));
telegramRouter.post('/link-code', asyncHandler(telegramController.linkCode));
telegramRouter.delete('/link', asyncHandler(telegramController.unlink));
telegramRouter.put(
  '/notifications',
  validate(telegramNotificationsSchema),
  asyncHandler(telegramController.setNotifications),
);
telegramRouter.post('/test', asyncHandler(telegramController.sendTest));
