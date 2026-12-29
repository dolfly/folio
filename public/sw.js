// Folio's offline cache. The app is versioned as a whole: the entry point and the page shell are
// precached at install, and every other asset (Vite's hashed JS/CSS chunks, fonts, textures, …) is
// cached as it is first fetched — so after one successful load the shelf and reader work offline.
//
// VERSION is a placeholder replaced at build time (scripts/sw-version.mjs) with a per-build id
// (e.g. the git short sha). Browsers only install a new service worker when its bytes change, so
// every build must produce a different version or old clients keep serving the stale cache.
const VERSION = '__FOLIO_SW_VERSION__';
const CACHE = 'folio-' + VERSION;
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.all(
          CORE.map((url) => {
            // `cache: 'reload'` bypasses the browser's HTTP cache, so a new worker
            // never precaches an old index.html the browser still holds (the page is
            // served without Cache-Control, so the heuristic HTTP cache can outlive a
            // deploy). A stale precached shell would otherwise keep the old bundle
            // running forever — DO-774.
            const request = new Request(url, { cache: 'reload' });
            return fetch(request).then((res) => {
              if (!res.ok) throw new Error(`precache ${url} failed: ${res.status}`);
              return cache.put(request, res);
            });
          }),
        ),
      )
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
