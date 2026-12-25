/**
 * How long live view took to open on this device, step by step. Kept in the
 * browser only (Settings → System shows it), without camera names, so it can
 * be read out or screenshotted when live view feels slow.
 */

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
  app: number; // the player was ready to ask for video
  lookup?: number; // the server's name was looked up
  connected?: number; // the connection to it was up
  server?: number; // the server's first answer to a request for video
  live: number[]; // each camera's first moving picture, in the order they came
  full: number[]; // each camera's switch to full quality
  /** Cameras that were opened, and how many started on the light stream */
  cameras: number;
  light: number;
  /** Cameras that had to use go2rtc directly, because the relay didn't answer */
  direct?: number;
  /** How each camera was played, in the order they were asked for */
  how?: string[];
  /** Tries that were given up, and why: "camera 2, H.265, video player: ..." */
  dropped?: string[];
  /** The same, while the camera went on showing its picture another way */
  hidden?: string[];
  /** Moves to full quality that were given up as too slow */
  tooSlow?: number;
  /** The last try to move to full quality: how long its keyframe took */
  upgrade?: { camera: number; keyframe: number | null };
  /** Times that frames were missing and the picture had to wait for new ones */
  gaps?: number;
  /** When live view was left, if that was before all were at full quality */
  left?: number;
  /** Video received by the time of the first live picture (app openings only) */
  kb: number | null;
}

/** See earlyRequestScript in relay-feed.ts */
export const CONNECTION_PROBE = "/api/ping";

const KEY = "live-timings";
const KEEP = 10;
// Streams starting this close together belong to the same opening
const SAME_OPENING_MS = 1500;
// Anything later than this isn't the opening anymore
const OPENING_MAX_MS = 120_000;

/** Collects one opening after another; separate from the storage for tests. */
export class LiveTimings {
  private current: LiveOpening | null = null;
  private startedAt = 0;
  private lastAskAt = 0;
  private waiting = new Set<string>();
  private counted = new Set<string>();
  private toFull = new Set<string>();
  private loaded = false;
  private elsewhereFirst = false;
  private backAt: number | null = null;
  private gapAt = new Map<string, number>();

  constructor(private readonly save: (opening: LiveOpening) => void) {}

  /**
   * Another page than live view is showing. The page load, and the time spent
   * there (logging in, say), have nothing to do with live view from now on.
   */
  elsewhere(): void {
    if (!this.loaded) this.elsewhereFirst = true;
    this.loaded = true;
  }

  /**
   * A camera starts connecting. `page` is when the page began to arrive, for
   * the first opening after a page load that started in the foreground. A
   * camera that is only trying again belongs to the opening it is still
   * missing from, however long that takes, and to none if it was live before.
   */
  ask(
    slug: string,
    now: number,
    page: number | null,
    { saved = false, again = false }: { saved?: boolean; again?: boolean } = {},
  ): void {
    if (again && this.current) return;
    if (!this.current || now - this.lastAskAt > SAME_OPENING_MS) {
      const fresh = !this.loaded && page !== null;
      const first = this.elsewhereFirst;
      this.loaded = true;
      this.elsewhereFirst = false;
      this.backAt = null;
      this.startedAt = fresh ? 0 : now;
      this.waiting.clear();
      this.counted.clear();
      this.toFull.clear();
      this.current = {
        at: Date.now(),
        kind: fresh ? "open" : first ? "later" : "return",
        page: fresh ? Math.round(page) : null,
        ...(fresh && saved ? { saved } : {}),
        app: Math.round(now - this.startedAt),
        live: [],
        full: [],
        cameras: 0,
        light: 0,
        kb: null,
      };
    }
    this.lastAskAt = now;
    if (this.counted.has(slug)) return; // trying again
    this.counted.add(slug);
    this.waiting.add(slug);
    this.current.cameras++;
  }

  /** The server started to answer a request for video. */
  answered(now: number): void {
    if (this.current) this.current.server ??= Math.max(0, Math.round(now - this.startedAt));
  }

  /** How the connection came up, if this opening had to make one. */
  connection(lookupEnd: number, connectEnd: number): void {
    this.note((current) => {
      if (current.kind !== "open" || current.connected !== undefined) return;
      current.lookup = Math.round(lookupEnd);
      current.connected = Math.round(connectEnd);
    });
  }

  private number(slug: string): number {
    return [...this.counted].indexOf(slug) + 1;
  }

  /** How a camera is being played now. Follows live(). */
  playing(slug: string, method: string, codec: string | null): void {
    this.note((current) => {
      const n = this.number(slug);
      if (n === 0) return;
      current.how ??= [];
      while (current.how.length < n) current.how.push("");
      current.how[n - 1] = method === "webrtc" ? "WebRTC" : [codec, method].filter(Boolean).join(" ");
    });
  }

  /** A way of playing a camera was given up, maybe with another one `showing`. */
  dropped(slug: string, codec: string | null, why: string, showing = false): void {
    const { current } = this;
    const n = this.number(slug);
    if (!current || n === 0) return;
    const line = [`camera ${n}`, codec, why].filter(Boolean).join(", ");
    const list = (current[showing ? "hidden" : "dropped"] ??= []);
    if (list.length < 8 && !list.includes(line)) list.push(line);
    // Worth keeping even if no camera gets live
    this.save(current);
  }

  /** A camera's full stream didn't get going in time. */
  tooSlow(): void {
    this.note((current) => (current.tooSlow = (current.tooSlow ?? 0) + 1));
  }

  /** A camera is moving to full quality, which takes a keyframe. */
  upgrading(slug: string, keyframe: number | null): void {
    this.note((current) => {
      const camera = this.number(slug);
      if (camera === 0 || current.full.length === current.cameras) return;
      current.upgrade = { camera, keyframe: keyframe === null ? null : Math.round(keyframe) };
    });
  }

  /** Frames of a camera are missing, since `at`. */
  gap(slug: string, at: number): void {
    if (this.gapAt.get(slug) === at) return;
    this.gapAt.set(slug, at);
    this.note((current) => (current.gaps = (current.gaps ?? 0) + 1));
  }

  /** Live view was closed or hidden. */
  left(now: number): void {
    this.note((current) => {
      if (current.full.length < current.cameras) {
        current.left ??= Math.round(now - this.startedAt);
      }
    });
  }

  /** ...and is back. If the cameras then just go on, it is the same opening. */
  back(now: number): void {
    if (this.current?.left !== undefined) this.backAt ??= now;
  }

  /** Something goes on in this opening: don't count the time away. */
  private goOn(current: LiveOpening): void {
    if (this.backAt === null || current.left === undefined) return;
    this.startedAt = this.backAt - current.left;
    delete current.left;
    this.backAt = null;
  }

  private note(change: (current: LiveOpening) => void): void {
    const { current } = this;
    if (!current || current.live.length === 0) return;
    this.goOn(current);
    change(current);
    this.save(current);
  }

  /** A camera shows moving video, at the given quality. */
  live(slug: string, now: number, quality: "light" | "full", kb: number, direct = false): void {
    const { current } = this;
    if (!current) return;
    this.goOn(current);
    const ms = Math.round(now - this.startedAt);
    if (ms > OPENING_MAX_MS) return;
    if (this.waiting.delete(slug)) {
      current.live.push(ms);
      if (current.kind === "open") current.kb ??= kb;
      if (direct) current.direct = (current.direct ?? 0) + 1;
      if (quality === "light") {
        current.light++;
        this.toFull.add(slug);
      } else {
        current.full.push(ms);
      }
    } else if (quality === "full" && this.toFull.delete(slug)) {
      current.full.push(ms);
    } else {
      return;
    }
    this.save(current);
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

export const liveTimings = new LiveTimings((opening) => {
  try {
    const others = readLiveTimings().filter((o) => o.at !== opening.at);
    localStorage.setItem(KEY, JSON.stringify([opening, ...others].slice(0, KEEP)));
  } catch {
    /* storage is off or full: no timings then */
  }
});

/** Add what the browser knows about making the connection, once it does. */
export function noteConnection(): void {
  const entries = [
    ...performance.getEntriesByType("navigation"),
    ...performance.getEntriesByType("resource").filter((e) => e.name.endsWith(CONNECTION_PROBE)),
  ] as PerformanceResourceTiming[];
  // The one that made the connection; the others just used it
  const made = entries.find((e) => e.connectEnd > e.connectStart && e.connectStart > 0);
  if (made) liveTimings.connection(made.domainLookupEnd, made.connectEnd);
}

/** Whether this page came from the copy on the device (see sw.js). */
export function pageWasSaved(): boolean {
  return "__SAVED_PAGE__" in window;
}

/** When the page began to arrive, unless it was opened in the background. */
export function pageArrivedAt(): number | null {
  const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return nav && document.visibilityState === "visible" ? nav.responseStart : null;
}
