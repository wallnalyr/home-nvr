/**
 * Live relay — keeps every camera's video ready to play, server-side.
 *
 * go2rtc has the cameras connected all the time, but it keeps no video: a
 * new viewer gets nothing until the camera sends its next keyframe, which
 * is the whole keyframe interval in the worst case (commonly 2-4s, longer
 * with "smart" codecs). That wait was most of the "Connecting" time.
 *
 * The relay is one permanent go2rtc MSE viewer per camera that remembers
 * everything since the last keyframe. A new viewer is handed that right
 * away — a complete, decodable picture — and then follows live. Nothing is
 * decoded or re-encoded: the cost per camera is its own bitrate over the
 * container network plus one keyframe interval of video in memory.
 *
 * Cameras with a sub stream get a second relay for it. Its keyframes are ten
 * times smaller or so, which is what counts on a phone network: the player
 * starts on it and moves to the full stream once that is running.
 *
 * Runs server-side only; served by /api/live/[slug].
 */

import {
  correctInit,
  Fmp4Splitter,
  fragmentStartsWithKeyframe,
  fragmentTiming,
  parameterSets,
  trackTimescales,
  videoTrackId,
  stampBox,
  withDecodeTime,
} from "@/lib/fmp4";

const GO2RTC_URL = process.env.FRIGATE_INTERNAL_URL || "http://frigate:1984";

// Same list the browser player offers go2rtc. A viewer whose browser can't
// play what comes out connects to go2rtc directly instead.
const CODECS = "avc1.640029,hvc1.1.6.L153.B0,mp4a.40.2,flac,opus";

// Give up remembering a GOP beyond this (camera with practically no
// keyframes); viewers then wait for the next keyframe, as without a relay.
const MAX_GOP_BYTES = 24 * 1024 * 1024;

// go2rtc keeps the socket open while it retries a lost camera, so silence
// is the only sign. Reconnecting also picks up changed stream parameters.
const SILENCE_MS = 10000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 5000;

// A viewer that is this far behind (slow link, or still downloading its
// opening backlog) when a new keyframe arrives jumps straight to it. So a
// slow viewer reaches live no later than it would have by waiting for that
// keyframe, and never drifts further and further behind.
const MAX_LAG_SECONDS = 0.5;
// Hard cap for a viewer that has stopped reading altogether
const VIEWER_MAX_BYTES = 32 * 1024 * 1024;
// Stamps (see stampBox) count from here, so that video from before the viewer
// came can be told apart from what came after
const STAMP_AT_ATTACH = 1_000_000;
// Fragments are handed to the network in chunks of about this size
const CHUNK_BYTES = 256 * 1024;

interface Fragment {
  data: Uint8Array;
  track: number;
  decodeTime: number;
  key: boolean;
  /** When it came in from go2rtc (ms) — what ties the tracks together */
  arrivedAt: number;
}

/** One viewer's position in the stream. The network side pulls from it. */
export class LiveViewer {
  private queue: { fragment: Fragment; restart: boolean; init: Uint8Array | null }[] = [];
  private queuedBytes = 0;
  private waitForKey = true;
  private newInit: Uint8Array | null = null;
  private ended = false;
  private wake: (() => void) | null = null;

  // Timeline of what was handed out: every run of video (from a keyframe to
  // the next jump) continues exactly where the previous one stopped
  private origin = 0;
  private originArrivedAt = 0;
  private readonly attachedAt = Date.now();
  private bases = new Map<number, number>();
  private lastVideoStart: number | null = null;
  private lastVideoEnd = 0;

  constructor(
    public mime: string,
    private init: Uint8Array | null,
    private readonly videoTrack: number,
    private readonly scales: Map<number, number>,
    private readonly onClose: (viewer: LiveViewer) => void,
  ) {}

  /** Relay side: a fragment arrived. */
  push(fragment: Fragment): void {
    if (this.ended) return;
    if (fragment.key && (this.waitForKey || this.lag(fragment) > MAX_LAG_SECONDS)) {
      this.skipQueue();
      this.waitForKey = false;
      this.enqueue(fragment, true);
    } else if (!this.waitForKey) {
      this.enqueue(fragment, false);
      if (this.queuedBytes > VIEWER_MAX_BYTES) {
        this.skipQueue();
        this.waitForKey = true;
      }
    }
    this.wakeUp();
  }

  /**
   * Relay side: what comes from the next keyframe on needs another
   * description. Older video still waiting goes out before it.
   */
  describe(init: Uint8Array, mime: string): void {
    if (this.init) {
      this.init = init; // nothing sent yet
      this.mime = mime;
      this.skipQueue();
      this.waitForKey = true;
    } else {
      this.newInit = init;
    }
  }

  /** Relay side: the camera connection is gone. */
  end(): void {
    this.ended = true;
    this.wakeUp();
  }

  /** Network side: next bytes to send; null when the stream has ended. */
  async read(): Promise<Uint8Array | null> {
    while (!this.ended && !this.init && this.queue.length === 0) {
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    if (this.ended) return null;
    const parts: Uint8Array[] = [];
    let bytes = 0;
    if (this.init) {
      parts.push(this.init);
      bytes += this.init.length;
      this.init = null;
    }
    while (this.queue.length > 0 && bytes < CHUNK_BYTES) {
      const { fragment, restart, init } = this.queue.shift()!;
      this.queuedBytes -= fragment.data.length;
      const data = this.retime(fragment, restart);
      if (!data) continue;
      if (init) {
        parts.push(init);
        bytes += init.length;
      }
      const stamp = stampBox(STAMP_AT_ATTACH + fragment.arrivedAt - this.attachedAt);
      parts.push(stamp, data);
      bytes += stamp.length + data.length;
    }
    const out = new Uint8Array(bytes);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  /** Network side: the viewer went away. */
  close(): void {
    if (!this.ended) this.end();
    this.queue = [];
    this.onClose(this);
  }

  private skipQueue(): void {
    this.newInit ??= this.queue.findLast((q) => q.init)?.init ?? null;
    this.queue = [];
    this.queuedBytes = 0;
  }

  private enqueue(fragment: Fragment, restart: boolean): void {
    const init = fragment.key ? this.newInit : null;
    if (init) this.newInit = null;
    this.queue.push({ fragment, restart, init });
    this.queuedBytes += fragment.data.length;
  }

  private wakeUp(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** Seconds of video waiting to be sent ahead of `next`. */
  private lag(next: Fragment): number {
    const oldest = this.queue.find((q) => q.fragment.track === this.videoTrack);
    if (!oldest) return 0;
    const scale = this.scales.get(this.videoTrack) ?? 90000;
    return (next.decodeTime - oldest.fragment.decodeTime) / scale;
  }

  private retime(f: Fragment, restart: boolean): Uint8Array | null {
    if (restart) {
      this.origin = this.lastVideoEnd;
      this.originArrivedAt = f.arrivedAt;
      this.bases.clear();
      this.lastVideoStart = null;
    }
    const scale = this.scales.get(f.track);
    if (!scale) return null;
    let base = this.bases.get(f.track);
    if (base === undefined) {
      // The tracks' clocks are unrelated, so sound that came in a moment
      // after the keyframe is placed that moment after it
      const offset = Math.min(Math.max(f.arrivedAt - this.originArrivedAt, 0), 1000) / 1000;
      base = f.decodeTime - offset * scale;
      this.bases.set(f.track, base);
    }
    const at = this.origin * scale + (f.decodeTime - base);
    if (f.track === this.videoTrack) {
      const start = at / scale;
      const step = this.lastVideoStart === null ? 0.04 : start - this.lastVideoStart;
      this.lastVideoStart = start;
      this.lastVideoEnd = start + step;
    }
    return withDecodeTime(f.data, at);
  }
}

export class LiveRelay {
  private ws: WebSocket | null = null;
  private splitter = new Fmp4Splitter();
  private mime: string | null = null;
  private init: Uint8Array | null = null;
  /** The newest SPS/PPS/VPS units seen in the video itself */
  private sets: Uint8Array[] = [];
  /** Time between the last two keyframes, in seconds */
  private keyEvery: number | null = null;
  private lastKeyTime: number | null = null;
  private videoTrack: number | null = null;
  private scales = new Map<number, number>();

  private gop: Fragment[] = [];
  private gopBytes = 0;

  private viewers = new Set<LiveViewer>();
  private lastDataAt = 0;
  private failures = 0;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    readonly slug: string,
    private readonly go2rtcUrl = GO2RTC_URL,
  ) {
    this.connect();
  }

  /** Whether a viewer attached now would get a picture straight away. */
  get ready(): boolean {
    return this.init !== null && this.gop.length > 0;
  }

  get stats() {
    return {
      keyEvery: this.keyEvery,
      ready: this.ready,
      codec: this.mime && (/avc1/.test(this.mime) ? "H.264" : /hvc1|hev1/.test(this.mime) ? "H.265" : null),
      viewers: this.viewers.size,
      bufferedBytes: this.gopBytes,
      bufferedFragments: this.gop.length,
    };
  }

  /**
   * A viewer that starts with everything since the last keyframe — or, with
   * `fromNext`, at the next one, for a player that already shows something
   * and shouldn't fill the line with older video.
   */
  attach(fromNext = false): LiveViewer | null {
    if (!this.ready || !this.init || !this.mime || this.videoTrack === null) return null;
    const viewer = new LiveViewer(this.mime, this.init, this.videoTrack, this.scales, (v) =>
      this.viewers.delete(v),
    );
    if (!fromNext) for (const f of this.gop) viewer.push(f);
    this.viewers.add(viewer);
    return viewer;
  }

  /** Drop the go2rtc connection and make a new one. */
  reset(): void {
    if (this.stopped) return;
    this.disconnect();
    this.scheduleConnect(RECONNECT_MIN_MS);
  }

  stop(): void {
    this.stopped = true;
    this.disconnect();
  }

  // --- go2rtc side ---

  private connect(): void {
    if (this.stopped) return;
    this.disconnect();
    let ws: WebSocket;
    try {
      const base = this.go2rtcUrl.replace(/^http/, "ws").replace(/\/$/, "");
      ws = new WebSocket(`${base}/api/ws?src=${encodeURIComponent(this.slug)}`);
    } catch {
      this.fail();
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    this.lastDataAt = Date.now();

    ws.onopen = () => ws.send(JSON.stringify({ type: "mse", value: CODECS }));
    ws.onmessage = (event) => {
      if (ws !== this.ws) return;
      try {
        if (typeof event.data === "string") {
          const msg = JSON.parse(event.data) as { type?: string; value?: string };
          if (msg.type === "mse" && msg.value) this.mime = msg.value;
          else if (msg.type === "error") this.fail();
          return;
        }
        for (const unit of this.splitter.push(new Uint8Array(event.data as ArrayBuffer))) {
          this.onUnit(unit);
        }
      } catch {
        this.fail();
      }
    };
    ws.onerror = () => {
      if (ws === this.ws) this.fail();
    };
    ws.onclose = () => {
      if (ws === this.ws) this.fail();
    };

    this.silenceTimer = setInterval(() => {
      if (Date.now() - this.lastDataAt > SILENCE_MS) this.fail();
    }, 2000);
  }

  private onUnit(data: Uint8Array): void {
    if (!this.init) {
      const track = videoTrackId(data);
      if (track === null) throw new Error("no video track");
      this.init = data;
      this.videoTrack = track;
      this.scales = trackTimescales(data);
      return;
    }
    const timing = fragmentTiming(data);
    if (!timing || this.videoTrack === null) return;
    const isVideo = timing.track === this.videoTrack;
    const fragment: Fragment = {
      data,
      track: timing.track,
      decodeTime: timing.decodeTime,
      key: isVideo && fragmentStartsWithKeyframe(data, this.videoTrack) === true,
      arrivedAt: Date.now(),
    };
    if (isVideo) {
      this.lastDataAt = Date.now();
      this.failures = 0;
    }

    if (isVideo) {
      const sets = parameterSets(data, /hvc1|hev1/.test(this.mime ?? ""));
      if (sets.length > 0) this.sets = sets.length > 1 ? sets : [...this.sets, ...sets].slice(-8);
    }

    if (fragment.key) {
      this.checkInit();
      const at = timing.decodeTime / (this.scales.get(timing.track) ?? 90000);
      if (this.lastKeyTime !== null && at > this.lastKeyTime) this.keyEvery = at - this.lastKeyTime;
      this.lastKeyTime = at;
      this.gop = [fragment];
      this.gopBytes = data.length;
    } else if (this.gop.length > 0) {
      this.gop.push(fragment);
      this.gopBytes += data.length;
      if (this.gopBytes > MAX_GOP_BYTES) {
        this.gop = [];
        this.gopBytes = 0;
      }
    }
    for (const viewer of this.viewers) viewer.push(fragment);
  }

  /** Keep the stream's description in line with its video (see correctInit). */
  private checkInit(): void {
    const corrected = this.init && correctInit(this.init, this.sets);
    if (!corrected) return;
    this.init = corrected.init;
    this.mime = this.mime?.replace(/(?:avc1|hvc1|hev1)[^",\s]*/, corrected.codec) ?? null;
    // Whoever is watching gets it right before the keyframe it is for
    for (const viewer of this.viewers) viewer.describe(corrected.init, this.mime!);
  }

  private fail(): void {
    this.disconnect();
    const delay = Math.min(RECONNECT_MIN_MS * 2 ** this.failures, RECONNECT_MAX_MS);
    this.failures++;
    this.scheduleConnect(delay);
  }

  private scheduleConnect(delay: number): void {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  /** Forget the current connection; its viewers end and reconnect. */
  private disconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.silenceTimer = null;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    this.splitter = new Fmp4Splitter();
    this.mime = null;
    this.init = null;
    this.sets = [];
    this.lastKeyTime = null;
    this.videoTrack = null;
    this.gop = [];
    this.gopBytes = 0;
    const viewers = [...this.viewers];
    this.viewers.clear();
    for (const v of viewers) v.end();
  }
}

// globalThis: Next bundles instrumentation (which starts the relays) and
// the API routes (which attach viewers) separately
const g = globalThis as unknown as { __liveRelays?: Map<string, LiveRelay> };
const relays: Map<string, LiveRelay> = (g.__liveRelays ??= new Map());

/** Run exactly one relay per given go2rtc stream. */
export function syncLiveRelays(slugs: string[]): void {
  for (const [slug, relay] of relays) {
    if (!slugs.includes(slug)) {
      relay.stop();
      relays.delete(slug);
    }
  }
  for (const slug of slugs) {
    if (!relays.has(slug)) relays.set(slug, new LiveRelay(slug));
  }
}

export function getLiveRelay(slug: string): LiveRelay | null {
  return relays.get(slug) ?? null;
}

/** go2rtc's name for a camera's sub stream (see frigate-config-gen.ts). */
export function lightStream(slug: string): string {
  return `${slug}_sub`;
}
