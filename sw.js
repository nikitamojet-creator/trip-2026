// Офлайн-режим: страница, библиотеки, файлы поездки и карта хранятся на устройстве.
// Свои файлы: сначала сеть (чтобы обновления приходили сразу), без сети или при долгом ответе берём из кэша.
// Динамический manifest.webmanifest?t=<id>&n=<название>: иконка на экране «Домой» всегда открывает нужную поездку.
// Библиотеки с CDN (версии зафиксированы): сначала кэш. Тайлы карты: кэш, не больше 800 штук.
const V = 'v2', SHELL = 'shell-' + V;
const CORE = ['./', './index.html', './config.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const LIB = /(^|\.)(gstatic\.com|unpkg\.com|telegram\.org|jsdelivr\.net)$/;
const TILE = /(^|\.)tile\.openstreetmap\.org$/;
const TRIP_RE = /^[A-Za-z0-9_-]{16,64}$/;

self.addEventListener('install', e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(CORE)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('shell-') && k !== SHELL).map(k => caches.delete(k)))).then(() => self.clients.claim())));

async function trim(c, max) { const ks = await c.keys(); for (let i = 0; i < ks.length - max; i++) await c.delete(ks[i]); }

self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    if (u.pathname.includes('/__f/') || u.pathname.includes('/__m/')) return;
    // Динамический манифест для конкретной поездки (?t=<id>): работает как серверный manifest на iOS и Android
    if (u.pathname.endsWith('/manifest.webmanifest') && u.searchParams.has('t')) {
      const t = u.searchParams.get('t') || '';
      if (TRIP_RE.test(t)) {
        const title = (u.searchParams.get('n') || 'Поездка').slice(0, 60);
        const abs = x => new URL(x, location.href).href;
        const man = {
          name: title,
          short_name: title.slice(0, 24),
          start_url: abs('./?t=' + encodeURIComponent(t)),
          scope: abs('./'),
          display: 'standalone',
          background_color: '#121117',
          theme_color: '#ff7a59',
          icons: [
            { src: abs('icon-192.png'), sizes: '192x192', type: 'image/png' },
            { src: abs('icon-512.png'), sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
          ]
        };
        e.respondWith(new Response(JSON.stringify(man), {
          headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-store' }
        }));
        return;
      }
    }
    const key = r.mode === 'navigate' ? new URL('./index.html', location.href).href : u.origin + u.pathname;
    e.respondWith((async () => {
      const c = await caches.open(SHELL), cached = await c.match(key);
      const net = fetch(r).then(res => { if (res.ok) c.put(key, res.clone()); return res; });
      if (!cached) return net.catch(() => new Response('Нет сети', { status: 503 }));
      // есть копия: ждём сеть не дольше 2.5 секунд
      return Promise.race([net.catch(() => cached), new Promise(ok => setTimeout(() => ok(cached), 2500))]);
    })());
    return;
  }
  if (LIB.test(u.hostname) || TILE.test(u.hostname)) {
    const name = TILE.test(u.hostname) ? 'tiles' : 'lib';
    e.respondWith((async () => {
      const c = await caches.open(name), m = await c.match(r, { ignoreVary: true }) || await c.match(r.url, { ignoreVary: true });
      if (m) return m;
      try {
        const res = await fetch(r);
        if (res.ok || res.type === 'opaque') { c.put(r.url, res.clone()); if (name === 'tiles') trim(c, 800); }
        return res;
      } catch { return new Response('', { status: 504 }); }
    })());
  }
});
