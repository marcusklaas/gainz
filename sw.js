// Offline shell. Deliberately has no list of files to keep in sync: the cache is
// filled at runtime with whatever the app actually fetches, and thrown away
// wholesale whenever a new version deploys.
//
// __VERSION__ is replaced with the commit SHA by .github/workflows/pages.yml.
// It stays literal when serving locally, which just means the dev cache never
// self-invalidates — hard-reload if a local change seems not to land.
//
// Reminders: the page writes a plan into its own cache and this file only reads
// it and rings, so both halves share one module. That is why the worker is
// registered as { type: "module" } — see the register call in src/main.ts.
import { checkReminders, PLAN_CACHE, SYNC_TAG } from "./js/services/reminders.js";

const CACHE = `gainz-__VERSION__`;

// The app shell is the only thing worth having before the first offline start;
// everything else arrives as it is requested.
const SHELL = ["./", "./index.html", "./style.css", "./manifest.webmanifest"];

self.addEventListener("install", (e) => {
  // Individual failures must not abort the install, or one 404 leaves the app
  // with no worker at all.
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.allSettled(SHELL.map((u) => c.add(u))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          // The plan is data, not a copy of a file, so it outlives a deploy.
          keys.filter((k) => k !== CACHE && k !== PLAN_CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

// Chrome on Android wakes this for installed apps, on its own schedule and no
// more than a few times a day. Nowhere else fires it, which is why the page
// keeps its own timer for the case where it is open.
self.addEventListener("periodicsync", (e) => {
  if (e.tag === SYNC_TAG) e.waitUntil(checkReminders(self.registration));
});

// Tapping a reminder should land in the app that raised it, not a second copy.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const c of clients) if ("focus" in c) return c.focus();
      return self.clients.openWindow("./");
    }),
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);

  // Only same-origin GETs are ours. GitHub and the model providers must always
  // hit the network — serving a stale day's log from cache would be a data bug,
  // not a performance win.
  if (e.request.method !== "GET" || url.origin !== location.origin) return;

  // A navigation to any in-scope URL is the app shell.
  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request).catch(() => caches.match("./index.html").then((r) => r ?? Response.error())),
    );
    return;
  }

  e.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(e.request).then((hit) => {
        if (hit) return hit;
        // Revalidate on a cold cache miss so a newly deployed SW cannot pull an
        // older copy out of the browser's HTTP cache (GitHub Pages max-age=600)
        // and pin it permanently into the new version's cache.
        return fetch(e.request, { cache: "no-cache" }).then((res) => {
          // Only real responses get cached; a 404 or an opaque cross-origin reply
          // would otherwise be served forever.
          if (res.ok && res.type === "basic") {
            cache.put(e.request, res.clone());
          }
          return res;
        });
      }),
    ),
  );
});
