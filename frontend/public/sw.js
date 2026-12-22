// Service worker for doorbell notifications. It does no caching: the app
// itself always loads from the server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    // Browsers require a notification for every push, so show a generic one.
  }
  event.waitUntil(
    self.registration.showNotification(message.title || 'Ring Intercom Control', {
      body: message.body || '',
      tag: message.tag || 'ring-intercom',
      renotify: true,
      requireInteraction: true,
      icon: '/ring_intercom_logo.png'
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window' });
      // Leave guest pages open in this browser alone.
      const open = windows.find((client) => !new URL(client.url).pathname.startsWith('/guest'));
      if (open) {
        await open.focus();
      } else {
        await self.clients.openWindow('/');
      }
    })()
  );
});
