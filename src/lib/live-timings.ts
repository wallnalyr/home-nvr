/**
 * How long live view took to open on this device, step by step. Kept in the
 * browser only (Settings → System shows it), without camera names, so it can
 * be read out or screenshotted when live view feels slow.
 */

import type { LivePlayerMode } from "@/types/live-player";

export interface LiveOpening {
  /** When (ms epoch) */
  at: number;
  /**
   * The app was opened on live view, live view was opened later (after a
   * login, or from another page), or it came back
   */
  kind: "open" | "later" | "return";
  /** All of these are ms from the start of the opening */
  page: number | null; // the page itself started to arrive
  saved?: boolean; // the page came from the copy on the device
  app: number; // the players started
  lookup?: number; // the server's name was looked up
  connected?: number; // the connection to it was up
  still?: number[]; // each camera's first still picture
  live: number[]; // each camera's first moving video, in the order they came
  full: number[]; // each camera's first video of the main stream
  /** Cameras that were opened */
  cameras: number;
  /** How each camera was played last, in the order they were opened */
  how?: string[];
  /** Players that gave up, and why: "camera 2, mse: ..." */
  dropped?: string[];
  /** When live view was left, if that was before all cameras were live */
  left?: number;
}

/** Asked for at the very start, see connectionProbeScript */
const CONNECTION_PROBE = "/api/ping";

const KEY = "live-timings";
const KEEP = 10;
// Players starting this close together belong to the same opening
const SAME_OPENING_MS = 1500;
// Anything later than this isn't the opening anymore
const OPENING_MAX_MS = 120_000;
const DROPPED_MAX = 8;

const NAMES: Record<LivePlayerMode, string> = {
  mse: "video player",
  webrtc: "WebRTC",
  jsmpeg: "low quality",
};

// The browser refused to play it by itself, see mse-player.tsx
const DRAWN = " (drawn)";

/** Collects one opening after another; separate from the storage for tests. */
export class LiveTimings {
  private current: LiveOpening | null = null;
  private startedAt = 0;
  private lastAskAt = 0;
  private cameras: string[] = [];
  private seen = { still: new Set<string>(), live: new Set<string>(), full: new Set<string>() };
  private loaded = false;
  private elsewhereFirst = false;

  constructor(
    private readonly save: (opening: LiveOpening) => void,
    private readonly page: () => { arrivedAt: number | null; saved: boolean },
  ) {}

  /**
   * Another page than live view is showing. The page load, and the time spent
   * there (logging in, say), have nothing to do with live view from now on.
   */
  elsewhere(): void {
    if (!this.loaded) this.elsewhereFirst = true;
    this.loaded = true;
  }

  /** A camera is opened, or the app comes back to it. */
  ask(camera: string, now: number): void {
    if (!this.current || now - this.lastAskAt > SAME_OPENING_MS) {
      const { arrivedAt, saved } = this.page();
      const fresh = !this.loaded && arrivedAt !== null;
      const first = this.elsewhereFirst;
      this.loaded = true;
      this.elsewhereFirst = false;
      this.startedAt = fresh ? 0 : now;
      this.cameras = [];
      this.seen = { still: new Set(), live: new Set(), full: new Set() };
      this.current = {
        at: Date.now(),
        kind: fresh ? "open" : first ? "later" : "return",
        page: fresh ? Math.round(arrivedAt) : null,
        ...(fresh && saved ? { saved } : {}),
        app: Math.round(now - this.startedAt),
        still: [],
        live: [],
        full: [],
        cameras: 0,
      };
    }
    this.lastAskAt = now;
    if (this.cameras.includes(camera)) return;
    this.cameras.push(camera);
    this.current.cameras++;
    // Even if nothing more happens: that is worth knowing too
    this.save(this.current);
  }

  /** How the connection came up, if this opening had to make one. */
  connection(lookupEnd: number, connectEnd: number): void {
    const { current } = this;
    if (current?.kind !== "open" || current.connected !== undefined) return;
    current.lookup = Math.round(lookupEnd);
    current.connected = Math.round(connectEnd);
  }

  /** A still picture of a camera is on the screen. */
  still(camera: string, now: number): void {
    if (this.current && this.first("still", camera, now)) this.save(this.current);
  }

  /**
   * A camera shows moving video; `main` if it is that of its main stream,
   * `drawn` if the app draws it.
   */
  live(camera: string, now: number, mode: LivePlayerMode, main: boolean, drawn = false): void {
    const { current } = this;
    const n = this.cameras.indexOf(camera);
    if (!current || n < 0) return;
    this.first("live", camera, now);
    if (main && mode !== "jsmpeg") this.first("full", camera, now);
    current.how ??= [];
    while (current.how.length <= n) current.how.push("");
    const before = current.how[n];
    const player = NAMES[mode] + (main || mode === "jsmpeg" ? "" : ", sub stream");
    current.how[n] = drawn ? player + DRAWN : before.endsWith(DRAWN) ? `${before}, then ${player}` : player;
    this.save(current);
  }

  /** A player gave up on a camera. */
  dropped(camera: string, why: string): void {
    const { current } = this;
    const n = this.cameras.indexOf(camera);
    if (!current || n < 0) return;
    const line = `camera ${n + 1}, ${why}`;
    current.dropped ??= [];
    if (current.dropped.length < DROPPED_MAX && !current.dropped.includes(line)) {
      current.dropped.push(line);
    }
    this.save(current);
  }

  /** Live view was closed or hidden. */
  left(now: number): void {
    const { current } = this;
    if (!current || current.live.length === current.cameras) return;
    current.left ??= Math.round(now - this.startedAt);
    this.save(current);
  }

  private first(what: "still" | "live" | "full", camera: string, now: number): boolean {
    const { current } = this;
    const ms = Math.round(now - this.startedAt);
    if (!current || ms > OPENING_MAX_MS || !this.cameras.includes(camera)) return false;
    if (this.seen[what].has(camera)) return false;
    this.seen[what].add(camera);
    (current[what] ??= []).push(ms);
    return true;
  }
}

export function readLiveTimings(): LiveOpening[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export const liveTimings = new LiveTimings(
  (opening) => {
    noteConnection();
    try {
      const others = readLiveTimings().filter((o) => o.at !== opening.at);
      localStorage.setItem(KEY, JSON.stringify([opening, ...others].slice(0, KEEP)));
    } catch {
      /* storage is off or full: no timings then */
    }
  },
  () => ({ arrivedAt: pageArrivedAt(), saved: "__SAVED_PAGE__" in window }), // see sw.js
);

/** Add what the browser knows about making the connection, once it does. */
function noteConnection(): void {
  const entries = [
    ...performance.getEntriesByType("navigation"),
    ...performance.getEntriesByType("resource").filter((e) => e.name.endsWith(CONNECTION_PROBE)),
  ] as PerformanceResourceTiming[];
  // The one that made the connection; the others just used it
  const made = entries.find((e) => e.connectEnd > e.connectStart && e.connectStart > 0);
  if (made) liveTimings.connection(made.domainLookupEnd, made.connectEnd);
}

/** When the page began to arrive, unless it was opened in the background. */
function pageArrivedAt(): number | null {
  const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return nav && document.visibilityState === "visible" ? nav.responseStart : null;
}

/** Names the server's build in the answer to the probe, see /api/ping */
export const BUILD_HEADER = "x-app-build";

/**
 * Goes at the top of the live page. That one opens from a copy on the device,
 * so this is what makes the connection to the server, before the app itself
 * has even started. And if the server has been updated since, so that the copy
 * is of another version, it drops the copy and loads the page again: the old
 * app and the new server may not go together.
 */
export function connectionProbeScript(build: string): string {
  return (
    `fetch("${CONNECTION_PROBE}",{cache:"no-store"}).then(function(r){` +
    `var b=r.headers.get("${BUILD_HEADER}");` +
    `if(!window.__SAVED_PAGE__||!b||b===${JSON.stringify(build).replace(/</g, "\\u003c")})return;` +
    `return caches.keys().then(function(k){return Promise.all(k.filter(function(n){return n.indexOf("camera-monitor-shell")===0}).map(function(n){return caches.delete(n)}))})` +
    `.then(function(){location.reload()})}).catch(function(){});`
  );
}
