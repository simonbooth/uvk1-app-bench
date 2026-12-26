// Offline copy of the bench: every file, served from the cache, refreshed when online.
const CACHE = 'uvk1bench-v32';
const FILES = ['./', 'index.html', 'style.css', 'ui.js', 'cpu.js', 'py32.js', 'k1board.js', 'bk4819.js', 'k1radio.js', 'flash.js', 'elf.js', 'air.js', 'audio.js', 'tones.js',
  'serial.js', 'services.js', 'extras.js', 'firmware.js', 'presets.js', 'apps.js', 'catinfo.js', 'manifest.json', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request).then((hit) => {
    const net = fetch(e.request).then((r) => { if (r.ok && new URL(e.request.url).origin === location.origin) caches.open(CACHE).then((c) => c.put(e.request, r.clone())); return r; }).catch(() => hit);
    return hit || net;
  }));
});
