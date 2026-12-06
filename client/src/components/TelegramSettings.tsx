import { Check, Link2, RefreshCw, Send, Unlink } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage } from '../api/client';
import { telegramApi, type TelegramLinkCode, type TelegramStatus } from '../api/telegram';
import { useToast } from './useToast';

function formatLinkedAt(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/**
 * Привязка Telegram-бота к аккаунту Credit Tracker.
 * Одноразовый код живёт 15 минут; после привязки здесь же можно
 * выключить уведомления, проверить связь и отвязать аккаунт.
 */
export function TelegramSettings() {
  const toast = useToast();
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [link, setLink] = useState<TelegramLinkCode | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await telegramApi.status();
      setStatus(next);
      if (next.linked) setLink(null);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      setLink(await telegramApi.linkCode());
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const copyCode = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.code);
      toast.show('Код скопирован');
    } catch {
      toast.show('Не удалось скопировать — выделите код вручную');
    }
  };

  const unlink = async () => {
    if (!window.confirm('Отвязать Telegram? Уведомления в Telegram перестанут приходить.')) return;
    setBusy(true);
    setError(null);
    try {
      await telegramApi.unlink();
      setLink(null);
      await load();
      toast.show('Telegram отвязан');
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleNotifications = async () => {
    if (!status) return;
    setBusy(true);
    setError(null);
    try {
      const next = await telegramApi.setNotifications(!status.notificationsEnabled);
      setStatus({ ...status, ...next });
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setError(null);
    try {
      await telegramApi.sendTest();
      toast.show('Сообщение отправлено в Telegram');
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <p className="p-4 text-xs text-t3">Проверяем подключение…</p>;
  }

  if (!status?.configured) {
    return (
      <div className="p-4">
        <p className="text-xs text-t3">
          Telegram-бот не настроен на сервере. Добавьте <code>TELEGRAM_BOT_TOKEN</code> в переменные
          окружения и перезапустите API.
        </p>
      </div>
    );
  }

  if (status.linked) {
    const linkedAt = formatLinkedAt(status.linkedAt);
    return (
      <div className="space-y-3 p-4">
        <div className="flex items-start gap-2">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
            <Check size={17} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-t1">Telegram подключён</p>
            <p className="break-all text-xs text-t3">
              {status.username ? `@${status.username}` : 'Аккаунт привязан'}
              {linkedAt ? ` · ${linkedAt}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
          <div className="min-w-0">
            <p className="text-sm text-t1">Уведомления в Telegram</p>
            <p className="text-xs text-t3">Платежи, просрочка и мотивация</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={status.notificationsEnabled}
            aria-label="Уведомления в Telegram"
            onClick={() => void toggleNotifications()}
            disabled={busy}
            className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
              status.notificationsEnabled ? 'bg-primary' : 'bg-line'
            }`}
          >
            <span
              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                status.notificationsEnabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>

        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          <button type="button" onClick={() => void sendTest()} disabled={busy} className="btn btn-secondary text-sm disabled:opacity-50">
            <Send size={15} aria-hidden="true" /> Проверить
          </button>
          <button type="button" onClick={() => void load()} disabled={busy} className="btn btn-secondary text-sm disabled:opacity-50">
            <RefreshCw size={15} aria-hidden="true" /> Обновить
          </button>
          <button type="button" onClick={() => void unlink()} disabled={busy} className="btn btn-danger text-sm disabled:opacity-50">
            <Unlink size={15} aria-hidden="true" /> Отвязать
          </button>
        </div>

        {error && <p className="text-xs text-danger-fg">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-3 p-4">
      <p className="text-xs text-t3">
        Получайте сводку платежей и отмечайте оплату прямо в Telegram. Код действует 15 минут.
      </p>

      {!link && (
        <button type="button" onClick={() => void connect()} disabled={busy} className="btn btn-primary w-full text-sm disabled:opacity-50">
          <Link2 size={16} aria-hidden="true" /> Подключить Telegram
        </button>
      )}

      {link && (
        <div className="space-y-3 rounded-control border border-line bg-surface2/40 p-3">
          <div>
            <p className="text-xs text-t2">Код привязки</p>
            <button
              type="button"
              onClick={() => void copyCode()}
              className="mt-1 w-full rounded-control border border-dashed border-primary/40 bg-surface px-3 py-2 text-center font-mono text-xl tracking-[0.25em] text-t1"
              title="Скопировать код"
            >
              {link.code}
            </button>
          </div>

          {link.deepLink ? (
            <a href={link.deepLink} target="_blank" rel="noreferrer" className="btn btn-primary w-full text-sm">
              Открыть Telegram и привязать
            </a>
          ) : (
            <p className="text-xs text-t3">
              Откройте бота в Telegram и отправьте <code>/start {link.code}</code>.
            </p>
          )}

          <button type="button" onClick={() => void load()} disabled={busy} className="btn btn-secondary w-full text-sm disabled:opacity-50">
            <RefreshCw size={15} aria-hidden="true" /> Я привязал — проверить
          </button>
        </div>
      )}

      {error && <p className="text-xs text-danger-fg">{error}</p>}
    </div>
  );
}
