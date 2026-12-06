/** Web app manifest and service worker: make the dashboard an installable iPhone app with push notifications. */

export const MANIFEST = {
  name: 'trencher',
  short_name: 'trencher',
  description: 'Autonomous Solana meme-coin trader with layered rug-pull filters',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait',
  background_color: '#0b0b0b',
  theme_color: '#0b0b0b',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
  ],
};

/** Bump to make installed apps pick up a new shell immediately. */
const SHELL_VERSION = 'v3';

export const SERVICE_WORKER = `
const CACHE = 'trencher-${SHELL_VERSION}';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// App shell: network first (always fresh when online), cache as the offline fallback. The API is never cached.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(url.pathname === '/' ? '/' : e.request, copy)); } // one copy of the app, whatever the query
    return res;
  }).catch(() => caches.match(e.request).then((hit) => hit || caches.match('/'))));
});

// iOS requires every push to show a notification, so always show one.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'trencher', {
    body: d.body || '', tag: d.tag || undefined, icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/' },
  }).then(() => self.registration.getNotifications())
    // Home Screen icon badge = notifications not yet looked at (cleared when the app opens).
    .then((list) => (self.navigator.setAppBadge ? self.navigator.setAppBadge(list.length) : undefined))
    .catch(() => {}));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) { if ('navigate' in c && target !== '/') c.navigate(target).catch(() => {}); return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
`;
