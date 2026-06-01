/* Service Worker — Navigator IDF
   Cache l'app shell + tuiles OSM + librairies pour fonctionnement 100% offline. */

const CACHE_NAME = 'navigator-idf-v2';
const APP_SHELL = [
  './',
  './index.html',
  './app.js',
  './style.css',
  './manifest.json',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(APP_SHELL).catch(err => {
        console.warn('Cache addAll partial fail:', err);
        // On essaie un par un pour ne pas bloquer
        return Promise.all(
          APP_SHELL.map(url => cache.add(url).catch(() => null))
        );
      });
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Tuiles OSM : ne pas intercepter (gérées par IndexedDB depuis app.js)
  if (url.hostname.includes('tile.openstreetmap.org')) {
    return;
  }

  // API DEM : ne pas intercepter (réseau requis pour le téléchargement initial)
  if (url.hostname.includes('open-elevation.com')) {
    return;
  }

  // Stratégie : cache-first pour l'app shell, network-first sinon
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        // Cache les ressources statiques utiles
        if (resp.ok && event.request.method === 'GET') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then(c => c.put(event.request, clone));
        }
        return resp;
      }).catch(() => cached);
    })
  );
});
