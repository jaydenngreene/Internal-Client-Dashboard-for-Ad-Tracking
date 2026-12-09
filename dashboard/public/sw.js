// Kado service worker: caches ONLY static public assets (JS/CSS bundles,
// fonts, icons). Never caches pages, API responses (the API is a separate
// origin and is never intercepted) or anything user-specific, so nothing
// private is readable from the cache once logged out.
const CACHE = "kado-static-v1";
const STATIC_PREFIXES = ["/_next/static/", "/icons/"];
const STATIC_FILES = ["/kado-logo.png", "/favicon.ico", "/icon.png"];

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

function isStaticAsset(url) {
  return (
    url.origin === self.location.origin &&
    (STATIC_PREFIXES.some((p) => url.pathname.startsWith(p)) || STATIC_FILES.includes(url.pathname))
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Everything else (pages, API calls, other origins) goes straight to the
  // network untouched.
  if (!isStaticAsset(url)) return;

  // /_next/static files are content-hashed, so cache-first is always safe.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && res.type === "basic") cache.put(req, res.clone());
      return res;
    })()
  );
});
