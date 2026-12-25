// Service worker: caches every app file so the app opens with no signal.
// To ship an update, bump VERSION. Old caches are deleted on activate.
// Bump this number every time you push a change. Phones then show "Update available".
const VERSION = 'v57';
const CACHE = 'tracker-' + VERSION;

const ASSETS = [
  './',
  'index.html',
  'styles.css',
  'manifest.json',
  'app.js',
  'goalplan-core.js',
  'goalplan-print.js',
  'changelog.json',
  'icon-180.png',
  'icon-192.png',
  'icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    // cache: 'reload' skips the browser's own HTTP cache. GitHub Pages lets browsers keep files
    // for 10 minutes, so without this a new version could get cached with the old app.js inside.
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
  );
});

// The page asks for the switch when you tap "Update available".
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('tracker-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache first, fall back to network, and keep a copy of anything new.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  // The changelog is network first, so new entries show right away. The cached copy is for offline.
  if (new URL(req.url).pathname.endsWith('/changelog.json')) {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        // Only good answers are kept, so an error page never replaces a working copy.
        .then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('changelog.json', copy)); } return res; })
        .catch(() => caches.match('changelog.json'))
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req)
        .then((res) => {
          if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
          return res;
        })
        .catch(() => (req.mode === 'navigate' ? caches.match('index.html') : Response.error()));
    })
  );
});

// Tapping a notification opens the app (or brings it to the front) on the right screen.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || './', self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { if ('navigate' in c) c.navigate(url).catch(() => {}); return c.focus(); }
      }
      return self.clients.openWindow(url);
    })
  );
});

// Ready for real push from a server later. iOS requires every push to show a notification.
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.registration.showNotification(d.title || 'Tracker', {
    body: d.body || 'Open Tracker to log today.',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { url: d.url || './#/today' },
  }));
});
