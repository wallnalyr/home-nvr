/// <reference lib="webworker" />

const CACHE_NAME = "camera-monitor-v4";
const STATIC_ASSETS = ["/login"];
// A copy of the live page to open the app with, without waiting for the
// network. Only stored together with every file it needs (see refreshShell).
const SHELL_CACHE = "camera-monitor-shell-v2";
const SHELL_URL = "/";
const SHELL_START_MS = 8000;

// Tags that should be cleared on app open (not event notifications)
function isTransientTag(tag) {
  return !tag || tag === "test" || tag.endsWith("-offline");
}

function isEventTag(tag) {
  return tag && !isTransientTag(tag);
}

// Install: cache app shell
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// Activate: clean old caches
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const outdated = (await caches.keys()).filter(
        (key) => key !== CACHE_NAME && key !== SHELL_CACHE
      );
      await Promise.all(outdated.map((key) => caches.delete(key)));
      await self.clients.claim();
      if (!outdated.some((key) => key.startsWith("camera-monitor-shell-"))) return;
      // The live page on the screen came from that copy: load the new one.
      // Not waited for, since the page in turn waits for this to finish.
      for (const client of await self.clients.matchAll({ type: "window" })) {
        if (new URL(client.url).pathname === SHELL_URL) client.navigate(SHELL_URL).catch(() => {});
      }
    })()
  );
});

/** Fetch one of the app's versioned files, from the cache if it is there. */
async function versionedFile(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const clone = response.clone();
    caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
  }
  return response;
}

/**
 * Save the current live page for the next time the app opens. It holds no
 * video and no camera addresses, and everything it then asks for still needs
 * the login. If the server sends the login page instead, the copy goes. So it
 * does if the page fails: an older version is no use with this server.
 */
async function refreshShell() {
  const response = await fetch(SHELL_URL, { credentials: "same-origin", cache: "no-store" });
  if (response.redirected || response.status === 401 || response.status === 500) {
    return caches.delete(SHELL_CACHE);
  }
  if (!response.ok) return;
  const html = await response.text();
  const files = new Set(
    [...html.matchAll(/static\/(?:chunks|css|media)\/[^"'\\\s)<]+/g)].map((m) => `/_next/${m[0]}`)
  );
  if (files.size === 0) return;
  const versioned = await caches.open(CACHE_NAME);
  await Promise.all(
    // add() fails, and with it all of this, if a file can't be loaded
    [...files].map(async (file) => (await versioned.match(file)) || versioned.add(file))
  );
  const headers = new Headers(response.headers);
  for (const name of ["vary", "content-encoding", "content-length", "set-cookie"]) headers.delete(name);
  // Lets the page tell that it came from here (see live-timings.ts). Should
  // the app ever fail to start from it, drop it and load the page again.
  const marker =
    `window.__SAVED_PAGE__=1;setTimeout(function(){if(!window.__APP_STARTED__)` +
    `caches.delete("${SHELL_CACHE}").then(function(){location.reload()})},${SHELL_START_MS});`;
  const marked = html.replace("window.__SERVER_TZ__=", () => marker + "window.__SERVER_TZ__=");
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(SHELL_URL, new Response(marked, { headers }));
}

// Fetch: the live page from its saved copy, the app's versioned files from the
// cache, other pages from the network first
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Skip non-GET requests
  if (event.request.method !== "GET") return;

  // Skip API and auth requests
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/go2rtc/")) {
    return;
  }

  // The app's own scripts and styles never change under the same name, so take
  // them from the cache without asking the server: opening the app then only
  // waits for the page itself.
  if (url.origin === self.location.origin && url.pathname.startsWith("/_next/static/")) {
    event.respondWith(versionedFile(event.request));
    return;
  }

  if (event.request.mode === "navigate" && url.pathname === SHELL_URL && !url.search) {
    event.respondWith(
      caches
        .open(SHELL_CACHE)
        .then((cache) => cache.match(SHELL_URL))
        .then((shell) => shell || fetch(event.request))
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        // Cache successful non-redirect responses
        if (response.ok && response.type === "basic" && !response.redirected) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

async function updateBadge() {
  if (!("setAppBadge" in self.navigator)) return;
  try {
    const notifications = await self.registration.getNotifications();
    const eventCount = notifications.filter((n) => isEventTag(n.tag)).length;
    if (eventCount > 0) {
      await self.navigator.setAppBadge(eventCount);
    } else {
      await self.navigator.clearAppBadge();
    }
  } catch {
    // Badge API not supported
  }
}

// Push notification handler
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data?.json() ?? {};
  } catch {
    // Failed to parse push data — show generic notification
  }

  const title = data.title || "Camera Monitor";
  const body = data.body || "New event detected";

  const options = {
    body,
    icon: data.icon || "/icon-192x192.png",
    badge: "/badge-mono.png",
    tag: data.tag || "camera-event",
    renotify: true,
    data: data.data || {},
    vibrate: [200, 100, 200],
    actions: [
      { action: "open", title: "View" },
      { action: "dismiss", title: "Dismiss" },
    ],
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      await updateBadge();
    })()
  );
});

// Notification click handler
self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  // Dismiss action — just close
  if (event.action === "dismiss") {
    event.waitUntil(updateBadge());
    return;
  }

  const eventUrl = event.notification.data?.url || "/events";
  const title = event.notification.title || "Event detected";
  const body = event.notification.body || "";
  const hashData = encodeURIComponent(JSON.stringify({ eventUrl, title, body }));
  const targetUrl = "/#notification=" + hashData;

  event.waitUntil(
    clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(async (clientList) => {
        // Navigate existing window to live feed with notification hash.
        // Using navigate() instead of postMessage because iOS purges
        // backgrounded pages from memory — messages arrive before
        // React mounts the listener and get lost.
        for (const client of clientList) {
          if ("focus" in client && "navigate" in client) {
            await client.focus();
            await client.navigate(targetUrl);
            await updateBadge();
            return;
          }
        }
        // No existing window — open the live feed
        return clients.openWindow(targetUrl);
      })
  );
});

// Notification close
self.addEventListener("notificationclose", (event) => {
  event.waitUntil(updateBadge());
});

// Handle messages from the app
self.addEventListener("message", (event) => {
  if (event.data === "closeTransientNotifications") {
    // Close offline + test notifications on app open, keep event notifications.
    // Badge updates to reflect only remaining event notifications.
    event.waitUntil(
      (async () => {
        const notifications = await self.registration.getNotifications();
        for (const notification of notifications) {
          if (isTransientTag(notification.tag)) {
            notification.close();
          }
        }
        await updateBadge();
      })()
    );
  }

  if (event.data === "refreshShell") {
    event.waitUntil(refreshShell().catch(() => {}));
  }

  if (event.data === "clearAllNotifications") {
    // Clear everything — called when user views the events page.
    event.waitUntil(
      (async () => {
        const notifications = await self.registration.getNotifications();
        notifications.forEach((notification) => notification.close());
        if ("clearAppBadge" in self.navigator) {
          try {
            await self.navigator.clearAppBadge();
          } catch {
            // Badge API not supported
          }
        }
      })()
    );
  }
});
