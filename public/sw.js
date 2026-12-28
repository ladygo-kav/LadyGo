const CACHE='ladygo-app-shell-v18';
const SHELL=['/','/index.html','/manifest.webmanifest','/favicon.svg','/icon.png','/download.html','/privacy.html'];

async function fetchWithDeadline(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(key => key !== CACHE).map(key => caches.delete(key))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/supabase/') || url.pathname.startsWith('/rest/')
    || url.pathname.startsWith('/functions/')) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetchWithDeadline(request, 9000);
        if (response.ok) {
          await cache.put('/index.html', response.clone()).catch(() => undefined);
        }
        return response;
      } catch {
        const cached = await cache.match('/index.html') || await cache.match('/');
        return cached || new Response('LadyGo временно недоступен. Проверьте подключение и повторите попытку.', {
          status: 504,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
        });
      }
    })());
    return;
  }

  if (['script', 'style', 'image', 'font'].includes(request.destination)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(request);
      // Expo asset filenames contain content hashes, so a cached copy is immutable.
      if (cached) return cached;
      try {
        const response = await fetchWithDeadline(request, 10000);
        if (response.ok) await cache.put(request, response.clone()).catch(() => undefined);
        return response;
      } catch {
        const stale = await cache.match(request);
        return stale || new Response('LadyGo asset is temporarily unavailable', {
          status: 504,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
        });
      }
    })());
  }
});

self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; }
  catch (_) { payload = { body: event.data?.text?.() || '' }; }
  event.waitUntil(self.registration.showNotification(payload.title || 'LadyGo', {
    body: payload.body || 'Появилось обновление по вашей поездке.',
    icon: '/icon.png',
    badge: '/icon.png',
    data: payload.data || {}
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => {
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    return existing ? existing.focus() : clients.openWindow('/');
  }));
});
