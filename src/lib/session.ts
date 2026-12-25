/**
 * Browser side of the login: getting the session back when iOS has dropped
 * the installed app's cookies, and forgetting what the app keeps on the
 * device when the login is over.
 */

import { serverAnswered } from "@/lib/startup";

const SESSION_KEY = "session-token-backup";
const LEGACY_KEY = "auth-token-backup";
// Requests that fail together share one refresh
const REUSE_MS = 10000;

let last: { at: number; result: Promise<boolean> } | null = null;

async function refresh(): Promise<boolean> {
  try {
    localStorage.removeItem(LEGACY_KEY);
    const backup = localStorage.getItem(SESSION_KEY);
    const res = await fetch("/api/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(backup ? { token: backup } : {}),
    });
    serverAnswered();
    if (res.ok) {
      const data = await res.json();
      if (data.sessionToken) localStorage.setItem(SESSION_KEY, data.sessionToken);
      return true;
    }
    if (res.status === 401) await forgetSession();
  } catch {
    // Network error — leave the backup in place for the next attempt
  }
  return false;
}

/** Renew the login from the long-lived session; true if that worked. */
export function restoreSession(): Promise<boolean> {
  if (!last || Date.now() - last.at > REUSE_MS) {
    last = { at: Date.now(), result: refresh() };
  }
  return last.result;
}

/** Logged out: drop the backup and the saved copies of the app's pages. */
export async function forgetSession(): Promise<void> {
  last = null;
  try {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(LEGACY_KEY);
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const { pathname } = new URL(request.url);
        if (pathname !== "/login" && !pathname.startsWith("/_next/static/")) {
          await cache.delete(request);
        }
      }
    }
  } catch {
    /* no cache or storage here */
  }
}
