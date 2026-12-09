/* UA Office Feedback: service worker. Lets the installed app open and work without internet. */
const CACHE = "ua-feedback-v8";
const FILES = ["./", "./index.html", "./style.css", "./app.js", "./qr.js", "./offline.js", "./manifest.webmanifest",
  "./icon.svg", "./icon-192.png", "./icon-512.png", "./icon-maskable-512.png", "./apple-touch-icon.png", "./logo.png", "./art-right.webp"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(FILES.map((f) => c.add(new Request(f, { cache: "reload" }))))));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x !== CACHE).map((x) => caches.delete(x)))).then(() => self.clients.claim()));
});

// Try the network briefly (so updates arrive), then fall back to what is saved on the device.
function networkFirst(req, ms) {
  return new Promise((resolve) => {
    let done = false;
    const fallback = () => caches.match(req, { ignoreSearch: true }).then((m) => m || (req.mode === "navigate" ? caches.match("./index.html") : undefined));
    const timer = setTimeout(() => { if (!done) fallback().then((m) => { if (m && !done) { done = true; resolve(m); } }); }, ms);
    fetch(req).then((r) => {
      clearTimeout(timer);
      if (r && r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      if (!done) { done = true; resolve(r); }
    }).catch(() => {
      clearTimeout(timer);
      if (!done) fallback().then((m) => { done = true; resolve(m || Response.error()); });
    });
  });
}

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  // Never touch the API: feedback and logins must always reach the server (the app queues them itself when offline).
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  e.respondWith(networkFirst(e.request, 3500));
});
