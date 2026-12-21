const CACHE_PREFIX = 'naranhi-shell-';
const CACHE = CACHE_PREFIX + 'v6';
const SHELL = ['/', '/app.js', '/recurrence.mjs', '/style.css', '/app.webmanifest', '/icon.png', '/icon-512.png', '/home-lavender.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || !SHELL.includes(url.pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(url.pathname, response.clone()).catch(() => {});
      return response;
    } catch {
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      return Response.error();
    }
  })());
});

self.addEventListener('push', event => {
  let message;
  try { message = event.data?.json(); } catch {}
  event.waitUntil(self.registration.showNotification(message?.title || '나란히', {
    body: message?.body || '공유 공간에 새 소식이 있어요.',
    icon: '/icon.png',
    tag: message?.tag || ''
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(window => new URL(window.url).origin === self.location.origin);
    const days = event.notification.tag?.startsWith('days-');
    if (app) {
      await app.focus();
      if (days) app.postMessage('open-days');
    } else await self.clients.openWindow(days ? '/#days' : '/');
  })());
});
