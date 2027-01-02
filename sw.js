// Service worker: la app, los sitios y las zonas descargadas funcionan sin conexión.
const APP = 'vivac-app-v12';
const DATOS = 'vivac-datos-v1';
const TESELAS = 'vivac-teselas-v1';
const MAX_TESELAS = 30000;
const PRECARGA = [
  './', 'index.html', 'app.js', 'core.js', 'sitios.js', 'rules.json', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo-64.png',
  'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.js',
  'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP).then((c) => c.addAll(PRECARGA)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => ![APP, DATOS, TESELAS].includes(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

let guardadas = 0;
async function recortar() {
  const c = await caches.open(TESELAS);
  const ks = await c.keys();
  for (let i = 0; i < ks.length - MAX_TESELAS; i++) await c.delete(ks[i]);
}

// Primero lo guardado (rápido y sin conexión); si hay red, se actualiza en segundo plano.
async function guardadoYActualiza(e, nombre) {
  const c = await caches.open(nombre);
  const hit = await c.match(e.request);
  const red = fetch(e.request, { cache: 'no-cache' }).then((res) => { if (res.ok) c.put(e.request, res.clone()); return res; });
  if (hit) { e.waitUntil(red.catch(() => {})); return hit; }
  return red;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const esTesela = /openfreemap\.org$/.test(url.hostname) || url.pathname.includes('/elevation-tiles-prod/');
  const esDatos = url.origin === location.origin && url.pathname.includes('/data/');
  const esApp = url.origin === location.origin || ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname);

  if (esTesela) {
    e.respondWith(caches.open(TESELAS).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) { c.put(req, res.clone()); if (++guardadas % 300 === 0) recortar(); }
      return res;
    }));
  } else if (esDatos) {
    e.respondWith(guardadoYActualiza(e, DATOS));
  } else if (esApp) {
    // Red primero (para recibir cambios); caché si no hay conexión.
    const red = req.mode === 'navigate' ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(req, { cache: 'no-cache' });
    e.respondWith(red.then((res) => {
      if (res.ok) caches.open(APP).then((c) => c.put(req, res.clone()));
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true })));
  }
});
