/**
 * Plays an event clip or a recording in a <video>, and always comes to an end:
 * a picture, or a reason why there is none. No wait goes on without a limit.
 *
 * The player library plays short pieces first (see vod-parts.ts). If the
 * browser can't handle those, it gets the pieces as Frigate made them, and last
 * the browser's own HLS player.
 */

import type Hls from "hls.js";
import { restoreSession } from "@/lib/session";

export type VodProblem =
  | "missing" // no recording for this time
  | "connection"
  | "server"
  | "unplayable"
  | "signed-out";

export interface VodState {
  phase: "loading" | "ready" | "failed";
  problem: VodProblem | null;
  /** Loading, but there is no recording yet: it is still being saved */
  saving: boolean;
  /** The video stands still because more of it has to arrive */
  buffering: boolean;
  /** The browser wants a tap before it plays */
  needsTap: boolean;
  /** This wait has been going on for a while */
  slow: boolean;
}

export interface VodOptions {
  /** Address of the folder with Frigate's playlists */
  source: string;
  /** Start with sound if the browser allows it */
  sound?: boolean;
  /** Whether Frigate may still be saving the end of this recording */
  mayGrow?: () => boolean;
  onState: (state: VodState) => void;
}

const LOADING: VodState = {
  phase: "loading",
  problem: null,
  saving: false,
  buffering: false,
  needsTap: false,
  slow: false,
};

const METHODS = ["short", "whole", "native"] as const;
type Method = (typeof METHODS)[number];

const RETRY_DELAYS_MS = [500, 1500, 3000];
const SAVING_RETRY_MS = 2000;
const SAVING_LIMIT_MS = 75000;
const CHECK_MS = 500;
const STALLED = -1;
const SLOW_MS = 8000;
/** Nothing arrived and nothing moved for this long: the connection is dead */
const STALL_MS = 15000;
/** Video is there but doesn't show: this method doesn't work here */
const NO_PICTURE_MS = 6000;
const HAVE_CURRENT_DATA = 2;
/** After running dry, collect this many seconds first, instead of stopping every second */
const COLLECT_S = [3, 6, 10];
const COLLECT_LIMIT_MS = 30000;

let library: Promise<typeof Hls> | null = null;

/** Load the player library, ahead of time if called early. */
export function loadPlayer(): Promise<typeof Hls> {
  library ??= import("hls.js").then(
    (m) => m.default,
    (error) => {
      library = null;
      throw error;
    },
  );
  return library;
}

export class VodPlayback {
  private state = LOADING;
  private hls: Hls | null = null;
  private method: Method = "short";
  /** Goes up with every (re)start; answers to an older one are ignored */
  private run = 0;
  private destroyed = false;
  private retries = 0;
  private repaired = false;
  private savingSince: number | null = null;
  private renewedLogin = false;
  private wantsToPlay = true;
  private position = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private checkTimer: ReturnType<typeof setInterval>;
  private lastProgress = "";
  private progressAt = Date.now();
  private waitingSince: number | null = Date.now();
  private unseenSince: number | null = null;
  private loading: { loaded: number } | null = null;
  /** Paused by us to collect some video first */
  private collecting: { seconds: number; since: number } | null = null;
  private ranDry = 0;
  private cleanups: (() => void)[] = [];

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly options: VodOptions,
  ) {
    const on = (target: EventTarget, type: string, handler: () => void) => {
      target.addEventListener(type, handler);
      this.cleanups.push(() => target.removeEventListener(type, handler));
    };
    // iPhones tell the library to stop loading while there is enough video, and
    // don't always tell it to go on: after a jump, it would never load again.
    const resume = () => this.hls?.resumeBuffering();
    on(video, "seeking", resume);
    on(video, "waiting", () => {
      resume();
      this.onRanDry();
    });
    on(video, "play", () => {
      this.wantsToPlay = true;
      this.collecting = null;
      this.progressAt = Date.now();
      this.set({ needsTap: false });
      resume();
    });
    on(video, "playing", () => this.set({ buffering: false, needsTap: false }));
    on(video, "pause", () => {
      // iPhones pause the video of an app that goes to the background
      if (document.visibilityState === "visible" && !video.ended && !this.collecting) this.wantsToPlay = false;
    });
    on(video, "ended", () => void this.onEnded());
    on(video, "error", () => {
      if (video.error && !video.ended) this.onMediaError();
    });
    on(document, "visibilitychange", () => this.onVisibility());
    this.checkTimer = setInterval(() => this.check(), CHECK_MS);
    this.set(LOADING);
    void this.start();
  }

  destroy() {
    this.destroyed = true;
    this.run++;
    clearInterval(this.checkTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const f of this.cleanups) f();
    this.dropPlayer();
  }

  /** The user asked to try again. */
  retry() {
    this.method = "short";
    this.retries = 0;
    this.repaired = false;
    this.savingSince = null;
    this.renewedLogin = false;
    this.ranDry = 0;
    this.wantsToPlay = true;
    this.set(LOADING);
    void this.start();
  }

  /** From a tap, so the browser lets it play. */
  play() {
    this.wantsToPlay = true;
    this.collecting = null;
    this.tryToPlay();
  }

  private set(change: Partial<VodState>) {
    const next = { ...this.state, ...change };
    if ((Object.keys(next) as (keyof VodState)[]).every((k) => next[k] === this.state[k]) && change !== LOADING) {
      return;
    }
    this.state = next;
    if (!this.destroyed) this.options.onState(next);
  }

  private dropPlayer() {
    this.hls?.destroy();
    this.hls = null;
    this.loading = null;
    if (this.video.getAttribute("src")) {
      this.video.removeAttribute("src");
      this.video.load();
    }
  }

  private fail(problem: VodProblem) {
    this.rememberPosition();
    this.run++;
    this.dropPlayer();
    this.set({ ...LOADING, phase: "failed", problem });
  }

  private rememberPosition() {
    if (this.video.currentTime > 0) this.position = this.video.currentTime;
  }

  private async start() {
    const run = ++this.run;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.dropPlayer();
    this.progressAt = this.waitingSince = Date.now();
    this.unseenSince = null;
    this.collecting = null;

    if (this.method === "native") return this.startNative();
    let Library: typeof Hls;
    try {
      Library = await loadPlayer();
    } catch {
      if (run === this.run) this.onConnectionError();
      return;
    }
    if (run !== this.run) return;
    if (!Library.isSupported()) {
      this.method = "native";
      return this.startNative();
    }

    const hls = new Library({
      // Enough to ride out a weak moment, and little enough for a phone's memory
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 40 * 1000 * 1000,
      backBufferLength: 30,
      startPosition: this.position || -1,
      manifestLoadPolicy: {
        default: { maxTimeToFirstByteMs: 18000, maxLoadTimeMs: 20000, timeoutRetry: null, errorRetry: null },
      },
      playlistLoadPolicy: {
        default: { maxTimeToFirstByteMs: 18000, maxLoadTimeMs: 20000, timeoutRetry: null, errorRetry: null },
      },
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 18000,
          maxLoadTimeMs: 60000,
          timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
          errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
        },
      },
    });
    this.hls = hls;
    const { Events, ErrorTypes } = Library;

    hls.on(Events.MANIFEST_PARSED, () => {
      if (run === this.run) this.onReady();
    });
    hls.on(Events.FRAG_LOADING, (_, data) => {
      this.loading = data.frag.stats;
    });
    hls.on(Events.FRAG_BUFFERED, () => {
      this.retries = 0;
      this.renewedLogin = false;
    });
    hls.on(Events.ERROR, (_, data) => {
      if (run !== this.run || !data.fatal) return;
      if (data.type === ErrorTypes.NETWORK_ERROR) this.onNetworkError(data.response?.code ?? 0);
      else this.onMediaError();
    });
    hls.loadSource(`${this.options.source}/index.m3u8${this.method === "short" ? "?short" : ""}`);
    hls.attachMedia(this.video);
  }

  /** Browsers with their own HLS player only (Safari). */
  private startNative() {
    if (!this.video.canPlayType("application/vnd.apple.mpegurl")) return this.fail("unplayable");
    this.video.src = `${this.options.source}/master.m3u8`;
    if (this.position > 0) {
      const { position } = this;
      this.video.addEventListener("loadedmetadata", () => (this.video.currentTime = position), { once: true });
    }
    this.onReady();
  }

  private onReady() {
    this.set({ phase: "ready", saving: false, problem: null });
    if (this.wantsToPlay) this.tryToPlay();
  }

  private tryToPlay() {
    const { video } = this;
    const run = this.run;
    const refused = (error: unknown) =>
      run === this.run && (error as { name?: string } | null)?.name === "NotAllowedError";
    if (this.options.sound && this.position === 0 && video.currentTime === 0) video.muted = false;
    video.play().catch((error) => {
      if (!refused(error)) return;
      const needsTap = () => this.set({ needsTap: true, buffering: false });
      if (video.muted) return needsTap();
      // Not with sound, then
      video.muted = true;
      video.play().catch((again) => refused(again) && needsTap());
    });
  }

  private onNetworkError(status: number) {
    if (status === 404) return this.onMissing();
    if (status === 415) return this.nextMethod();
    if (status === 401) return void this.renewLogin();
    this.onConnectionError(status);
  }

  private onMissing() {
    // Frigate saves a recording some seconds after it was made
    this.savingSince ??= Date.now();
    if (this.options.mayGrow?.() && Date.now() - this.savingSince < SAVING_LIMIT_MS) {
      this.set({ ...LOADING, saving: true });
      return this.restartIn(SAVING_RETRY_MS);
    }
    this.fail("missing");
  }

  private async renewLogin() {
    const run = ++this.run;
    const renewed = !this.renewedLogin && (await restoreSession());
    if (run !== this.run) return;
    if (!renewed) return this.fail("signed-out");
    this.renewedLogin = true;
    this.rememberPosition();
    void this.start();
  }

  private onConnectionError(status = 0) {
    // In the background, a phone cuts connections. Coming back starts again.
    if (document.visibilityState === "hidden") {
      this.rememberPosition();
      this.run++;
      this.hls?.stopLoad();
      this.progressAt = 0;
      return;
    }
    // Each of these took a long wait already
    if (status === STALLED || status === 504) this.retries++;
    if (this.retries >= RETRY_DELAYS_MS.length) return this.fail(status >= 500 ? "server" : "connection");
    this.restartIn(RETRY_DELAYS_MS[this.retries++]);
  }

  private restartIn(ms: number) {
    this.rememberPosition();
    this.run++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.start(), ms);
  }

  private onMediaError() {
    if (document.visibilityState === "hidden") {
      this.rememberPosition();
      this.run++;
      this.progressAt = 0;
      return;
    }
    // Once, the same way again: a phone's decoder can fail for no lasting reason
    if (!this.repaired) {
      this.repaired = true;
      this.rememberPosition();
      return void this.start();
    }
    this.nextMethod();
  }

  private nextMethod() {
    const next = METHODS[METHODS.indexOf(this.method) + 1];
    if (!next) return this.fail("unplayable");
    this.rememberPosition();
    this.method = next;
    void this.start();
  }

  private onVisibility() {
    if (document.visibilityState !== "visible") return this.rememberPosition();
    const broken = this.progressAt === 0 || !!this.video.error;
    if (broken || (this.state.phase === "failed" && this.state.problem === "connection")) {
      this.retries = 0;
      this.repaired = false;
      this.set(LOADING);
      void this.start();
    } else if (this.state.phase === "ready") {
      this.progressAt = Date.now();
      if (this.wantsToPlay && this.video.paused && !this.video.ended) this.tryToPlay();
    }
  }

  /** Something that was still being saved when it was opened may have more by now. */
  private async onEnded() {
    const { video } = this;
    if (!this.hls || !this.options.mayGrow?.()) return;
    const run = this.run;
    const end = video.duration;
    try {
      const res = await fetch(`${this.options.source}/index.m3u8`);
      if (!res.ok) return;
      const lengths = [...(await res.text()).matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
      if (run !== this.run || !video.ended || lengths.reduce((a, b) => a + b, 0) < end + 1) return;
      this.position = end;
      this.wantsToPlay = true;
      void this.start();
    } catch {
      // What there is has been played
    }
  }

  /** Seconds of video that can be played from here on */
  private ahead(): number {
    const { buffered, currentTime } = this.video;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= currentTime + 0.5 && buffered.end(i) > currentTime) return buffered.end(i) - currentTime;
    }
    return 0;
  }

  /** The connection is slower than the video: wait for a stretch of it, not for the next second. */
  private onRanDry() {
    const { video } = this;
    if (!this.hls || video.seeking || video.paused || video.ended || video.currentTime === 0) return;
    if (this.ahead() > 0.5) return;
    this.collecting = {
      seconds: COLLECT_S[Math.min(this.ranDry++, COLLECT_S.length - 1)],
      since: Date.now(),
    };
    video.pause();
  }

  /** Looks at what really happens, whatever the player says about it. */
  private check() {
    const { video } = this;
    if (document.visibilityState !== "visible" || this.state.phase === "failed" || this.progressAt === 0) return;
    const now = Date.now();
    const { buffered, currentTime } = video;
    const loaded = this.loading?.loaded ?? 0;
    const ahead = this.ahead();
    const progress = [this.run, currentTime, loaded, ahead, buffered.length].join();
    if (progress !== this.lastProgress) {
      this.lastProgress = progress;
      this.progressAt = now;
    }

    if (this.collecting) {
      this.hls?.resumeBuffering();
      const { seconds, since } = this.collecting;
      const toTheEnd = currentTime + ahead > video.duration - 0.5;
      if (ahead >= seconds || (ahead > 0 && (toTheEnd || now - since > COLLECT_LIMIT_MS))) {
        this.collecting = null;
        this.tryToPlay();
      }
    }

    const waiting =
      this.state.phase === "loading" ||
      !!this.collecting ||
      (!video.ended && !this.state.needsTap && video.readyState < (video.paused ? HAVE_CURRENT_DATA : HAVE_CURRENT_DATA + 1));
    if (!waiting) this.waitingSince = null;
    else this.waitingSince ??= now;
    const waited = this.waitingSince === null ? 0 : now - this.waitingSince;
    this.set({ slow: waited > SLOW_MS, buffering: this.state.phase === "ready" && waited > CHECK_MS });

    if (!waiting || this.state.saving) {
      this.unseenSince = null;
      return;
    }
    // Plenty of video has arrived, but none of it shows
    if (ahead > 2 && !this.collecting) {
      this.unseenSince ??= now;
      if (now - this.unseenSince > NO_PICTURE_MS) this.onMediaError();
    } else {
      this.unseenSince = null;
      if (now - this.progressAt > STALL_MS && (this.method !== "native" || !video.paused)) {
        this.progressAt = now;
        // Its own player says nothing about why, and has tried by itself
        if (this.method === "native") this.fail("unplayable");
        else this.onConnectionError(STALLED);
      }
    }
  }
}
