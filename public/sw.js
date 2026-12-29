// Folio's offline cache. The app is versioned as a whole: the entry point and the page shell are
// precached at install, and every other asset (Vite's hashed JS/CSS chunks, fonts, textures, …) is
// cached as it is first fetched — so after one successful load the shelf and reader work offline.
const VERSION = 'folio-spa-2';
const CACHE = 'folio-' + VERSION;
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(CORE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('folio-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Cache first, falling back to the network for anything new (and to the shell when offline).
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // API responses are dynamic and per-user (auth, books, settings): never answer
  // them from the offline cache. A cached /api/books list or /api/settings would
  // go stale and the bookshelf would read back empty or foreign data after a
  // reload (DO-788 regression caught in rd_test). Let these reach the network
  // every time — the browser handles them as plain, uncached requests.
  if (url.pathname.startsWith('/api')) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req)
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => (req.mode === 'navigate' ? caches.match('./') : Response.error()));
    }),
  );
});
