self.addEventListener('push', event => {
  let message;
  try { message = event.data?.json(); } catch {}
  event.waitUntil(self.registration.showNotification(message?.title || '나란히', {
    body: message?.body || '공유 공간에 새 소식이 있어요.',
    icon: '/icon.png'
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(window => new URL(window.url).origin === self.location.origin);
    if (app) await app.focus();
    else await self.clients.openWindow('/');
  })());
});
