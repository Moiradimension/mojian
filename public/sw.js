// Offline-first app shell Service Worker for 墨笺 v2.1.0
const CACHE_NAME = 'mojian-shell-v45';
const SHELL_FILES = [
  '/',
  '/index.html',
  '/styles.css',
  '/icon.svg',
  '/manifest.webmanifest',
  '/js/qr.js',
  '/js/diff.js',
  '/js/epub.js',
  '/js/docx.js',
  '/js/proofread.js',
  '/js/utils.js',
  '/js/storage.js',
  '/js/sync.js',
  '/js/constants.js',
  '/js/covers.js',
  '/js/cover-editor.js',
  '/js/punct-editor.js',
  '/js/diag.js',
  '/js/stats.js',
  '/js/modals.js',
  '/js/undo.js',
  '/js/updater.js',
  '/js/dialogs-library.js',
  '/js/dialogs-settings.js',
  '/js/views-shelf-book.js',
  '/js/views-editor.js',
  '/js/views-sync.js',
  '/js/views-ideas-search.js',
  '/js/app.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/download/')) return;
  if (url.origin !== self.location.origin) return;
  // Never cache or serve cached URLs carrying pairing tokens (?pair=...)
  if (url.searchParams.has('pair')) return;

  const isNav = req.mode === 'navigate' || req.destination === 'document';
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => {
        if (hit) return hit;
        if (isNav) return caches.match('/index.html');
        return new Response('', { status: 503, statusText: 'Offline' });
      }))
  );
});
