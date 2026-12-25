// Keeps the site's unchanged files (scripts, styles, fonts, posters) in the browser between visits: GitHub
// Pages makes browsers ask for every file again after each publish, about 4 times a day.
//
// TO SWITCH IT OFF FOR EVERYBODY: set ON to false and publish. Browsers fetch this file from the network on
// every visit; the new copy deletes what was kept and removes itself. Don't delete this file instead:
// browsers would then go on using the copy they have.
const ON = true;

const CACHE = "52frames-files-1";
const MAX_FILES = 150; // about 50 movies' posters and the site's own files; the oldest go first
const MAX_BYTES = 300_000; // per file
const KINDS = /\.(js|css|woff2|svg|avif|webp)$/;

/**
 * The content hashes in a file's address ("?v=<hash>", or "?v=<hash>-<hash>" for a poster's two formats).
 * [] for everything else, which always comes from the network: the page, the showtimes, this file.
 */
function hashesIn(address) {
  const url = new URL(address);
  if (!url.href.startsWith(self.registration.scope) || !KINDS.test(url.pathname)) return [];
  return (url.searchParams.get("v") || "").split("-").filter((hash) => hash.length >= 6);
}

/** Keep a file, only if it is what its address says: just after a publish, the server can still send the old one. */
async function keep(address, response) {
  if (!response.ok) return;
  const copy = response.clone();
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) return;
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!hashesIn(address).some((hash) => digest.startsWith(hash))) return;
  const cache = await caches.open(CACHE);
  await cache.put(address, copy);
  const kept = await cache.keys();
  await Promise.all(kept.slice(0, Math.max(0, kept.length - MAX_FILES)).map((request) => cache.delete(request)));
}

const find = (address) => caches.open(CACHE).then((cache) => cache.match(address)).catch(() => undefined);
const quietly = (promise) => promise.catch(() => {}); // storage full or blocked: the file just isn't kept

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Where supported, pages don't wait for this worker to start.
  if (ON && event.addRoutes) event.waitUntil(quietly(event.addRoutes({ condition: { requestMode: "navigate" }, source: "network" })));
});

self.addEventListener("activate", (event) => event.waitUntil((async () => {
  // Other sites on this github.io address share the storage: only touch our own.
  const old = (await caches.keys()).filter((name) => name.startsWith("52frames-") && !(ON && name === CACHE));
  await Promise.all(old.map((name) => caches.delete(name)));
  await (ON ? self.clients.claim() : self.registration.unregister());
})()));

if (ON) {
  self.addEventListener("fetch", (event) => {
    const { method, url } = event.request;
    if (method !== "GET" || !hashesIn(url).length) return;
    event.respondWith(find(url).then(async (kept) => {
      if (kept) return kept;
      const response = await fetch(event.request);
      event.waitUntil(quietly(keep(url, response.clone())));
      return response;
    }));
  });

  // The page sends the addresses it loaded before this worker was there (app.js).
  self.addEventListener("message", (event) => event.waitUntil(Promise.all(event.data.filter((url) => hashesIn(url).length).map((url) =>
    quietly(find(url).then((kept) => kept || fetch(url).then((response) => keep(url, response))))))));
}
