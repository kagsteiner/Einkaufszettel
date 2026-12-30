/// <reference lib="webworker" />

export {};

declare const offlineVersion: string;
declare const offlineFiles: string[];

const worker = self as unknown as ServiceWorkerGlobalScope;
const scope = new URL(worker.registration.scope);
const prefix = `zettel:${scope.pathname}:`;
const shellCache = `${prefix}shell:${offlineVersion}`;
const imageCache = `${prefix}product-images`;
const shellUrl = new URL("./", scope).href;
const assets = new Set(offlineFiles.map((file) => new URL(file, scope).pathname));

worker.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(shellCache);
      await cache.addAll(
        [shellUrl, ...assets].map((url) => new Request(new URL(url, scope), { cache: "reload" })),
      );
      await worker.skipWaiting();
    })(),
  );
});

worker.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(`${prefix}shell:`) && name !== shellCache)
          .map((name) => caches.delete(name)),
      );
      await worker.clients.claim();
    })(),
  );
});

worker.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (
    request.method !== "GET" ||
    url.origin !== scope.origin ||
    !url.pathname.startsWith(scope.pathname)
  )
    return;
  const path = url.pathname.slice(scope.pathname.length);
  if (path.startsWith("api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request, { signal: AbortSignal.timeout(4_000) });
          if (response.status < 500) return response;
        } catch {
          // The last installed app shell opens without a network connection.
        }
        return (await (await caches.open(shellCache)).match(shellUrl)) ?? Response.error();
      })(),
    );
  } else if (path.startsWith("images/products/") || path === "images/product-images.json") {
    event.respondWith(productImage(request, url));
  } else if (assets.has(url.pathname)) {
    event.respondWith(
      (async () => (await (await caches.open(shellCache)).match(request)) ?? fetch(request))(),
    );
  }
});

async function productImage(request: Request, url: URL): Promise<Response> {
  const cache = await caches.open(imageCache);
  const key = new URL(url.pathname, url);
  const stored = await cache.match(key);
  const catalog = url.pathname.endsWith("/product-images.json");
  const cachedAt = Date.parse(stored?.headers.get("Date") ?? "");
  const fresh = Date.now() - cachedAt < 86_400_000;
  if (stored && fresh && request.cache !== "reload" && !url.search && !catalog) return stored;
  try {
    const response = await fetch(request, { signal: AbortSignal.timeout(4_000) });
    if (response.ok) {
      await cache.put(key, response.clone()).catch(() => undefined);
      return response;
    }
  } catch {
    // Product images are optional when opening a saved shopping list offline.
  }
  return stored ?? (await (await caches.open(shellCache)).match(key)) ?? Response.error();
}
