/**
 * Client-side pool of live camera streams.
 *
 * A camera's StreamSession (connection + video element) is shared by
 * whoever is showing that camera and survives in-app navigation: when the
 * last viewer unmounts, the playing video element is parked off-screen and
 * kept connected for LINGER_MS. Coming back to the live grid within that
 * window re-attaches the already-playing element — no handshake, no
 * keyframe wait, no spinner.
 *
 * Parked streams are dropped immediately when the app is backgrounded, so
 * lingering never costs bandwidth while the user isn't looking.
 */

import { liveTimings } from "@/lib/live-timings";
import { StreamSession } from "@/lib/stream-session";

const LINGER_MS = 30000;

interface PoolEntry {
  session: StreamSession;
  refs: number;
  lingerTimer: ReturnType<typeof setTimeout> | null;
}

// globalThis so dev HMR re-evaluating this module doesn't orphan streams
const g = globalThis as unknown as {
  __streamPool?: Map<string, PoolEntry>;
  __streamPoolParking?: HTMLDivElement;
  __streamPoolVisibilityBound?: boolean;
};
const pool: Map<string, PoolEntry> = (g.__streamPool ??= new Map());

function parking(): HTMLDivElement {
  let el = g.__streamPoolParking;
  if (!el || !el.isConnected) {
    el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.dataset.streamParking = "";
    Object.assign(el.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: "2px",
      height: "2px",
      overflow: "hidden",
      opacity: "0",
      pointerEvents: "none",
      zIndex: "-1",
    });
    document.body.appendChild(el);
    g.__streamPoolParking = el;
  }
  return el;
}

function bindVisibility() {
  if (g.__streamPoolVisibilityBound) return;
  g.__streamPoolVisibilityBound = true;
  // Any tap retries playback of streams whose autoplay was refused
  const kickAll = () => {
    for (const entry of pool.values()) entry.session.kick();
  };
  for (const type of ["pointerdown", "touchend", "keydown"]) {
    document.addEventListener(type, kickAll, { capture: true, passive: true });
  }
  document.addEventListener("visibilitychange", () => {
    const hidden = document.visibilityState === "hidden";
    if (hidden) liveTimings.left(performance.now());
    else if ([...pool.values()].some((e) => e.refs > 0)) liveTimings.back(performance.now());
    for (const [slug, entry] of pool) {
      if (entry.refs === 0) {
        if (hidden) destroyEntry(slug, entry);
        continue;
      }
      entry.session.onVisibility(hidden);
    }
  });
}

function destroyEntry(slug: string, entry: PoolEntry) {
  if (entry.lingerTimer) clearTimeout(entry.lingerTimer);
  entry.session.destroy();
  if (pool.get(slug) === entry) pool.delete(slug);
}

/**
 * The session for a camera, created (unconnected) if needed. Side-effect
 * free apart from creation, so it is safe to call during render.
 */
export function peekStream(slug: string): StreamSession {
  let entry = pool.get(slug);
  if (!entry) {
    entry = { session: new StreamSession(slug), refs: 0, lingerTimer: null };
    pool.set(slug, entry);
  }
  return entry.session;
}

/** Start showing a camera's stream inside `host`. Pair with releaseStream. */
export function acquireStream(
  slug: string,
  host: HTMLElement,
  hasLight: boolean,
): StreamSession {
  bindVisibility();
  liveTimings.back(performance.now());
  peekStream(slug);
  const entry = pool.get(slug)!;
  entry.refs++;
  if (entry.lingerTimer) {
    clearTimeout(entry.lingerTimer);
    entry.lingerTimer = null;
  }
  const { session } = entry;
  session.hasLight = hasLight;
  // Moving the element synchronously (same task) keeps it playing —
  // browsers only pause media that stays detached from the document.
  if (session.element.parentNode !== host) host.appendChild(session.element);
  session.resume();
  return session;
}

export function releaseStream(session: StreamSession): void {
  const entry = pool.get(session.slug);
  if (!entry || entry.session !== session) {
    session.destroy();
    return;
  }
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;

  liveTimings.left(performance.now());
  session.video.muted = true;
  session.setFullscreen(false);

  if (document.visibilityState === "hidden") {
    destroyEntry(session.slug, entry);
    return;
  }

  parking().appendChild(session.element);
  entry.lingerTimer = setTimeout(() => {
    entry.lingerTimer = null;
    if (entry.refs === 0) destroyEntry(session.slug, entry);
  }, LINGER_MS);
}
