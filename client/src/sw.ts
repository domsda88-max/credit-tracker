/// <reference lib="webworker" />
import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';
import { NetworkFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { registerRoute } from 'workbox-routing';

declare let self: ServiceWorkerGlobalScope;

// Precache статики (Vite подставит список файлов на этапе сборки)
precacheAndRoute(
  self.__WB_MANIFEST.filter((entry) => {
    const url = typeof entry === 'string' ? entry : entry.url;
    return !url.endsWith('index.html') && url !== '/' && url !== 'index.html';
  }),
);
cleanupOutdatedCaches();

// Навигации — network-first, чтобы новые версии приезжали без ручной очистки кэша.
registerRoute(
  ({ request }) => request.mode === 'navigate',
  new NetworkFirst({ cacheName: 'pages', networkTimeoutSeconds: 3 }),
);

// Финансовые GET-ответы НЕ кэшируем: даже network-first показывал устаревший
// остаток при нестабильной сети. Свежие данные только с сервера.

// Ассеты (иконки, картинки) — кэшируем по мере использования.
registerRoute(
  ({ request }) => request.destination === 'image',
  new StaleWhileRevalidate({ cacheName: 'images-cache' }),
);

interface PushData {
  title?: string;
  body?: string;
  url?: string;
  tag?: string;
}

/** Push от сервера (дайджест, заморозка, milestone). */
self.addEventListener('push', (event: PushEvent) => {
  const data: PushData = (() => {
    try {
      return (event.data?.json() as PushData) ?? {};
    } catch {
      return { body: event.data?.text() };
    }
  })();

  // У мотивационных пушей заголовка нет — показываем только текст.
  const title = data.title?.trim() ?? '';
  const options: NotificationOptions = {
    body: data.body ?? 'Напоминание о платеже',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: data.tag,
    data: { url: data.url ?? '/' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

/** Клик по уведомлению: фокусируем открытую вкладку или открываем новую. */
self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const targetUrl = (event.notification.data as { url?: string } | undefined)?.url ?? '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            void client.navigate(targetUrl);
            return client.focus();
          }
        }
        return self.clients.openWindow(targetUrl);
      }),
  );
});

// Автообновление: при появлении новой версии сразу активируем её и перезагружаем страницы.
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  // Удаляем ответы финансовых API из старых версий SW.
  event.waitUntil(Promise.all([self.clients.claim(), caches.delete('api-cache')]));
});

// При сообщении от клиента - принудительный skipWaiting
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});
