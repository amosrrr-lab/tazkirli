'use strict';
const cacheName = 'tazkirli-shell-v13';
const root = new URL(self.registration.scope);
const shell = new URL('index.html',root);
const share = new URL('share',root);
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
async function openSharedMessage(request) {
  const form = await request.formData().catch(() => null);
  const text = [form?.get('text'),form?.get('title')].find(value =>
    typeof value === 'string' && value.trim());
  if (!text) return Response.redirect(new URL('?mode=control',root),303);

  const page = await (await caches.open(cacheName)).match(shell) || await fetch(shell);
  // Build the draft in the local response without placing the SMS in a URL or network request.
  const data = encodeURIComponent(text.slice(0,2000).toWellFormed());
  const html = (await page.text()).replace('</head>',() =>
    '<meta id="shared-message" content="' + data + '">\n</head>');
  return new Response(html,{headers:{
    'Content-Type':'text/html; charset=utf-8',
    'Cache-Control':'no-store'
  }});
}
self.addEventListener('fetch',event => {
  const target = new URL(event.request.url);
  if (event.request.method === 'POST' && target.href === share.href) {
    event.respondWith(openSharedMessage(event.request));
    return;
  }
  if (event.request.method !== 'GET' || target.origin !== root.origin) return;
  target.search = '';
  const navigation = event.request.mode === 'navigate' &&
    (target.href === root.href || target.href === shell.href);
  if (!navigation && !urls.has(target.href)) return;
  const key = navigation ? shell.href : target.href;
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
