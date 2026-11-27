'use strict';

// Makes CardArena installable and lets the home screen open without a connection.
// Network first, always: a deploy is picked up on the next load. Live game traffic
// (Socket.IO) and the account API are never touched.
const CACHE = 'cardarena-shell-v1';
const SHELL = ['/', '/css/main.css', '/js/client.js', '/js/account.js', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/socket.io') || url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && SHELL.includes(url.pathname)) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        // Invite links (/t/CODE) and other pages fall back to the app shell.
        if (event.request.mode === 'navigate') return caches.match('/');
        return Response.error();
      }),
  );
});
