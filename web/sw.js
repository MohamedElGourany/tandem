/**
 * Keeps the page itself in the browser, so that it opens without a network. The
 * build puts in the list of files and a version that changes when any of them does.
 */

const CACHE = "tandem-__VERSION__";
const FILES = __FILES__;

self.addEventListener("install", (event) => {
  const fill = async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(FILES.map((file) => new Request(file, { cache: "reload" })));
    await self.skipWaiting();
  };
  event.waitUntil(fill());
});

self.addEventListener("activate", (event) => {
  const clean = async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  };
  event.waitUntil(clean());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  const answer = async () => {
    // A new version of the page is loaded in the background and used the next time.
    const cached = await caches.match(request.mode === "navigate" ? "/" : request);
    return cached ?? fetch(request);
  };
  event.respondWith(answer());
});
