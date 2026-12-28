/* Overlap service worker: makes Overlap installable and lets it open without a connection.
   Registered by index.html as ./sw.js with scope ./, so on max-koppelman.com it controls /overlap/ only.

   - The app (index.html, manifest and icons) is cached on install.
   - Pages: network first, falling back to the cached copy when offline or after 4 s.
   - Other files under this folder: from the cache, refreshed from the network for next time.
   - Google Fonts: cached the first time they load, then served from the cache.
   - Never touched: /api (event data always comes from the network, and index.html keeps its own
     offline copy of the events you have opened) and anything outside this folder, such as the other
     apps on the same site.

   Bump VERSION on every release: open copies then show "A new version of Overlap is ready" with a Reload button.
   Cache names all start with "overlap-", so they never collide with the other apps on the same origin. */
'use strict';
const VERSION = '2026-12-27.2';
const SHELL = 'overlap-shell-' + VERSION;
const FONTS = 'overlap-fonts-v1';
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
const SCOPE = new URL(self.registration.scope);
const INDEX = new URL('./', SCOPE).href;
const PRECACHE = ['./', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-32.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png'].map((p) => new URL(p, SCOPE).href);
const NAV_TIMEOUT = 4000;

const inScope = (u) => u.origin === SCOPE.origin && u.pathname.startsWith(SCOPE.pathname);
const isSelf = (u) => u.origin === SCOPE.origin && u.pathname === new URL(self.location.href).pathname;
const isIndex = (u) => u.origin === SCOPE.origin && (u.pathname === SCOPE.pathname || u.pathname === SCOPE.pathname + 'index.html');
const cacheable = (r) => !!r && r.ok && r.status === 200 && (r.type === 'basic' || r.type === 'cors');

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // index.html is required to work offline; the rest are nice to have
    const res = await fetch(INDEX, { cache: 'no-cache' });
    if (!cacheable(res)) throw new Error('Overlap: the page could not be cached (' + res.status + ')');
    await cache.put(INDEX, res);
    await Promise.all(PRECACHE.filter((u) => u !== INDEX).map((u) => fetch(u, { cache: 'no-cache' }).then((r) => (cacheable(r) ? cache.put(u, r) : null)).catch(() => null)));
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('overlap-') && k !== SHELL && k !== FONTS) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'skip-waiting') self.skipWaiting();
  else if (d.type === 'version' && e.ports[0]) e.ports[0].postMessage(VERSION);
  else if (d.type === 'warm' && Array.isArray(d.urls)) e.waitUntil(warm(d.urls.slice(0, 40)));
});

/** Caches the fonts the page loaded before this worker controlled it (on the very first visit). */
async function warm(urls) {
  const cache = await caches.open(FONTS);
  for (const s of urls) {
    let u; try { u = new URL(s); } catch { continue; }
    if (!FONT_HOSTS.includes(u.hostname) || (await cache.match(u.href, { ignoreVary: true }))) continue;
    try { const r = await fetch(new Request(u.href, { mode: 'cors', credentials: 'omit' })); if (cacheable(r)) await cache.put(u.href, r); } catch { /* offline: next time */ }
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  let u; try { u = new URL(req.url); } catch { return; }
  if (u.origin === SCOPE.origin) {
    if (!inScope(u) || isSelf(u)) return;
    if (req.mode === 'navigate' || isIndex(u)) e.respondWith(page(e, req, u));
    else e.respondWith(asset(e, req));
  } else if (FONT_HOSTS.includes(u.hostname)) e.respondWith(font(e, req));
});

/** Pages: network first, so a new deploy shows up at once; the cached copy if that fails or is slow.
    The address after # never reaches the worker, and the query (?sw=1) doesn't change the page. */
async function page(e, req, u) {
  const cache = await caches.open(SHELL);
  const key = isIndex(u) ? INDEX : u.origin + u.pathname;
  const have = (await cache.match(key, { ignoreVary: true })) || (req.mode === 'navigate' ? await cache.match(INDEX, { ignoreVary: true }) : undefined);
  const net = fetch(req).then((r) => {
    if (req.mode === 'navigate' && isIndex(u) && cacheable(r) && !r.redirected) return cache.put(INDEX, r.clone()).then(() => r, () => r);
    return r;
  });
  e.waitUntil(net.then(() => {}, () => {}));
  try {
    if (!have) return await net;
    return await Promise.race([net, new Promise((ok) => setTimeout(() => ok(have), NAV_TIMEOUT))]);
  } catch (err) {
    if (have) return have;
    throw err;
  }
}

/** Manifest and icons: from the cache at once, refreshed from the network for next time. */
async function asset(e, req) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(req, { ignoreVary: true });
  const net = fetch(req).then((r) => (cacheable(r) ? cache.put(req, r.clone()).then(() => r, () => r) : r));
  if (hit) { e.waitUntil(net.then(() => {}, () => {})); return hit; }
  return net;
}

/** Fonts: from the cache if they have loaded before, else from the network (then cached).
    The page's stylesheet request is no-cors, so it is made again as CORS to get a response that can be checked. */
async function font(e, req) {
  const cache = await caches.open(FONTS);
  const hit = await cache.match(req.url, { ignoreVary: true });
  if (hit) return hit;
  let r = null;
  try { r = await fetch(req.mode === 'no-cors' ? new Request(req.url, { mode: 'cors', credentials: 'omit' }) : req); } catch { r = null; }
  if (cacheable(r)) { const copy = r.clone(); e.waitUntil(cache.put(req.url, copy).catch(() => {})); return r; }
  return r && r.status ? r : fetch(req);
}
