// Loro's service worker — the doorman between the app and the network.
// Once installed, every request Loro makes knocks here first.
//
// Strategy (two rules, worth memorizing):
//   1. The PAGE ITSELF (navigations): network-first, cache fallback.
//      → online you always get the newest build; offline you get the cached one.
//   2. EVERYTHING ELSE on our origin (JS, CSS, WASM, icons): cache-first,
//      and anything fetched gets copied into the cache on the way through.
//      → Vite fingerprints assets (index-Cget9Jah.js), so a cached asset can
//        never be stale — a new build means new filenames.
// Cross-origin requests (the one-time HuggingFace voice download) pass by
// untouched — the voice lives in OPFS, which needs no doorman.

const CACHE = 'loro-v1';   // bump to force a clean slate on old installs
const SHELL = ['/', '/manifest.webmanifest', '/icons/loro-192.png'];

// First-visit subtlety: the page's JS/CSS were requested BEFORE this worker
// took its post, so runtime caching never saw them. At install we read the
// guest list ourselves — fetch the page, find its fingerprinted assets,
// cache them too. (Dynamic pieces — the TTS engine chunks, WASM — arrive
// later through rule 2, on the first read-aloud.)
async function precache() {
  const c = await caches.open(CACHE);
  await c.addAll(SHELL);
  const html = await (await fetch('/')).text();
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
    .map((m) => m[1]);
  await c.addAll(assets);
}

self.addEventListener('install', (e) => {
  e.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;   // rule 0: not ours, not our business

  if (e.request.mode === 'navigate') {
    // rule 1: page loads — freshest wins, cache saves the flight
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // rule 2: assets — cache-first, learn on the way through
  e.respondWith(
    caches.match(e.request).then(
      (hit) => hit ||
        fetch(e.request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy));
          }
          return res;
        })
    )
  );
});
