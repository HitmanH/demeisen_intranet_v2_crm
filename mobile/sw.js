/* Demeisen CRM mobile: service worker. Caches only the app's own files (the "shell") so it opens instantly and
   can show a proper offline message. It never caches CRM data, sign-in or settings: /api/, /oauth2/, /config.js
   and anything outside this app's folder always go straight to the network. Bump VERSION on every release. */
const VERSION = 'crm-m-v0.1.0';
const SHELL = ['./', 'index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'vendor/demeisen-auth.js',
  'ui/demeisen.css', 'ui/assets/logo-mark.png', 'ui/assets/favicon.png',
  'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const scope = new URL(self.registration.scope);
  // Only GETs for this app's own files. Everything else (API, sign-in, config.js) is not touched.
  if (e.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  if (url.search.includes('code=')) return;   // the sign-in return: always from the network

  // The page itself: network first (so a new release shows up), the cached copy when offline.
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then(r => {
      const copy = r.clone(); if (r.ok) caches.open(VERSION).then(c => c.put(scope.pathname, copy));
      return r;
    }).catch(() => caches.match(scope.pathname)));
    return;
  }
  // Scripts, styles, icons: from the cache for this release, else the network.
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
});
