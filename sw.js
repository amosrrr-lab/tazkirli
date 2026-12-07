'use strict';
const cacheName = 'tazkirli-shell-v1';
const root = new URL(self.registration.scope);
const files = ['index.html','app.js','style.css','config.js','manifest.webmanifest','icon-192.png','icon-512.png'];
const urls = new Set(files.map(path => new URL(path,root).href));
self.addEventListener('install',event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(files.map(path =>
    new Request(new URL(path,root),{cache:'reload'})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate',event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith('tazkirli-shell-') && key !== cacheName)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch',event => {
  const target = new URL(event.request.url);
  if (event.request.method !== 'GET' || target.origin !== root.origin) return;
  target.search = '';
  const navigation = event.request.mode === 'navigate' &&
    (target.href === root.href || target.href === new URL('index.html',root).href);
  if (!navigation && !urls.has(target.href)) return;
  const key = navigation ? new URL('index.html',root).href : target.href;
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request,{cache:'no-cache'});
      if (response.ok) {
        try { await (await caches.open(cacheName)).put(key,response.clone()); }
        catch { /* A storage quota error does not block the network response. */ }
      }
      return response;
    } catch {
      return (await caches.match(key,{cacheName})) || Response.error();
    }
  })());
});
