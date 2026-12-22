import { useEffect, useState, type ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuthStore } from '../store/auth';
import { authApi } from '../api/auth';

type TelegramWebApp = {
  initData?: string;
  ready?: () => void;
  expand?: () => void;
};

function getTelegramWebApp(): TelegramWebApp | undefined {
  return (window as Window & { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp;
}

function isTelegramMiniApp(): boolean {
  return Boolean(getTelegramWebApp()?.initData);
}

/** Не пускает неавторизованных; проверяет токен через /auth/me. */
export function ProtectedRoute({ children }: { children: ReactNode }) {
  const token = useAuthStore((state) => state.token);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const restoreSession = useAuthStore((state) => state.restoreSession);
  const [checked, setChecked] = useState(!token && !isTelegramMiniApp());
  const [tgTried, setTgTried] = useState(false);

  useEffect(() => {
    let active = true;

    const run = async () => {
      // Telegram Mini App: если есть initData, но нет сессии — логиним автоматически.
      const tg = getTelegramWebApp();
      if (!token && tg?.initData && !tgTried) {
        try {
          tg.ready?.();
          tg.expand?.();
          const { user, token: newToken } = await authApi.telegramWebApp(tg.initData);
          if (!active) return;
          useAuthStore.setState({ user, token: newToken, isAuthenticated: true });
          setTgTried(true);
          setChecked(true);
          return;
        } catch {
          // если не вышло — покажем обычный логин
          if (active) {
            setTgTried(true);
            setChecked(true);
          }
          return;
        }
      }

      if (!token) {
        if (active) setChecked(true);
        return;
      }

      await restoreSession().finally(() => {
        if (active) setChecked(true);
      });
    };

    void run();
    return () => {
      active = false;
    };
  }, [token, restoreSession, tgTried]);

  if (!token) {
    // пока пробуем авто-вход из Telegram Mini App — не редиректим
    if (isTelegramMiniApp() && !tgTried) return <div className="page-stack" aria-busy="true" />;
    return <Navigate to="/login" replace />;
  }

  if (!checked) return <div className="page-stack" aria-busy="true" />;

  if (!isAuthenticated) return <Navigate to="/login" replace />;
  return <>{children}</>;
}
