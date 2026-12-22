// Offline support: the app shell is cached on install and served from cache.
// Each request also refreshes its cache entry in the background, so a new
// version shows up the next time the app is opened while online.

const CACHE = 'workout-v4';
const SHELL = [
  './',
  'index.html',
  'styles.css',
  'dashboard.css',
  'manifest.webmanifest',
  'icon.svg',
  'icon-180.png',
  'icon-192.png',
  'icon-512.png',
  'src/accounts.js',
  'src/app.js',
  'src/charts.js',
  'src/dashboard.js',
  'src/dom.js',
  'src/idb.js',
  'src/logic.js',
  'src/routines.js',
  'src/stats.js',
  'src/store.js',
  'src/sync.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  // The backend's sign-in and sync routes always go to the network.
  const path = url.pathname.slice(new URL(self.registration.scope).pathname.length);
  if (path.startsWith('api/') || path.startsWith('auth/')) return;

  const answer = caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(request, { ignoreSearch: true });
    const fresh = fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response.ok) cache.put(request, response.clone());
        return response;
      })
      .catch((err) => {
        if (cached) return cached;
        throw err;
      });
    event.waitUntil(fresh.catch(() => {}));
    return cached ?? fresh;
  });
  event.respondWith(answer);
});
