/**
 * StreamSession — one live camera stream bound to an element it owns.
 *
 * Video normally comes from the app server's live relay (relay-feed.ts),
 * which has everything since the last keyframe ready. It is live on a canvas
 * within a fraction of a second; then the video element, playing through
 * MediaSource, takes over underneath. Where the browser refuses to autoplay
 * that (iOS Low Power Mode), the canvas simply stays until the user taps. If
 * the relay has nothing for this camera, go2rtc is used directly: MSE, then
 * WebRTC.
 *
 * Cameras with a sub stream start on that one, because on a phone network
 * the size of the first keyframe decides how soon there is a picture. The
 * full stream follows for cameras that are on the screen, one at a time, and
 * replaces it once it keeps up with live. If the connection can't carry it,
 * the light stream simply stays.
 *
 * The session is a plain object rather than React state so it can outlive
 * the component that displays it: the stream pool keeps it connected for a
 * short while after the live grid unmounts, and the next mount just
 * re-attaches the already-playing video element (see stream-pool.ts).
 *
 * Every connection attempt is tagged with a generation number. Anything
 * asynchronous that belongs to an attempt (handshake timeouts, socket and
 * peer-connection events, video events, the MSE→WebRTC cascade itself)
 * checks its generation before acting, so a superseded attempt can never
 * tear down or mark live the attempt that replaced it.
 */

import { CanvasPlayer, canPlayOnCanvas } from "@/lib/canvas-player";
import {
  Fmp4Splitter,
  fragmentStartsWithKeyframe,
  fragmentTiming,
  trackTimescales,
  videoTrackId,
} from "@/lib/fmp4";
import { liveTimings, noteConnection, pageArrivedAt, pageWasSaved } from "@/lib/live-timings";
import { framesShown, whenPictureShows } from "@/lib/picture-check";
import { cantPlay, forgetCantPlay, noteCantPlay } from "@/lib/playable";
import { RelayFeed, roundTrip, type FeedQuality, type FeedSink } from "@/lib/relay-feed";
import { cameraLive, serverAnswered } from "@/lib/startup";

export type StreamStatus = "connecting" | "live" | "offline";
export type StreamMethod = "mse" | "canvas" | "webrtc" | null;

export interface StreamSnapshot {
  status: StreamStatus;
  method: StreamMethod;
}

const MAX_RETRIES = 3;
// The first retry is almost immediate: a stream that drops (network change,
// phone back from sleep) is usually available again right away
const RETRY_DELAYS = [250, 2000, 4000];
// After the fast retries are spent the feed shows offline, but keeps
// trying quietly in the background so it heals without a tap.
const SLOW_RETRY_MS = 15000;

// Each attempt gets two allowances:
//  - Handshake (go2rtc's MSE reply / WebRTC SDP answer). go2rtc only
//    answers after it has started every producer the viewer needs, which
//    for a stream's first viewer can include spinning up an ffmpeg audio
//    transcoder — several seconds on real hardware. A short handshake
//    timeout killed exactly those first attempts, so cameras spun and
//    failed on a fresh open but worked once the stream was warm (e.g.
//    after navigating away and back). An unreachable go2rtc still fails
//    fast: the socket errors or the request fails long before this.
//  - First frame, after the handshake: up to a full keyframe interval plus
//    buffering (and ICE/DTLS for WebRTC).
const HANDSHAKE_TIMEOUT = 15000;
// The relay has video in hand, so a canvas that stays empty this long has a
// decoder problem — fall back to WebRTC
const CANVAS_TIMEOUT = 5000;
// Let the canvas get live before the video element starts decoding the same
// video, so the two don't compete
const TAKEOVER_DELAY = 750;
// The video element has to keep up with live this long before it is shown
const TAKEOVER_SETTLED_MS = 250;
const MEDIA_TIMEOUT = 12000;
// With a keyframe and what follows it in hand, a player that works shows a
// picture well within this. One that doesn't never will: some streams a phone
// takes in, and even "plays", without decoding them.
const NO_PICTURE_MS = 2000;
// ...or this long, if the picture decoder already refused the same stream
const NO_PICTURE_AFTER_ERROR_MS = 1000;
// WebRTC doesn't tell when a keyframe came in
const WEBRTC_PICTURE_MS = 8000;
// While autoplay is blocked (iOS Low Power Mode) the connection is fine —
// it's waiting for a tap. Keep it open instead of failing and retrying.
const AUTOPLAY_BLOCKED_TIMEOUT = 120000;

// Keep streams alive this long after the app is backgrounded, so quick
// app switches resume instantly instead of paying a full reconnect.
export const HIDDEN_TEARDOWN_GRACE_MS = 15000;

// Only reset the retry budget once a stream has stayed up this long, so a
// camera that connects briefly then drops can't retry forever at full speed.
const STABLE_MS = 5000;

// Back from the background, a stream that has been silent this long is taken
// for dead: phones cut suspended connections without telling the page, and
// reconnecting is quicker than waiting to find out.
const RESUME_SILENCE_MS = 1000;

const BUFFER_TRIM_INTERVAL = 2000;
// Trim the SourceBuffer once this much is buffered behind the playhead.
// Trims only ever cut at a keyframe at or before the playhead: remove()
// also drops every frame that depends on a removed one up to the next
// keyframe, so cutting mid-GOP deletes the frames being played and the
// video freezes until the catch-up seek (every GOP on cameras with a
// keyframe interval over a few seconds).
const BUFFER_TRIM_BEHIND_SECONDS = 3;
// Without keyframe info (unparseable fragments), only trim very old data
const BUFFER_FALLBACK_MAX_SECONDS = 60;
const BUFFER_FALLBACK_KEEP_SECONDS = 30;

// A stream opens with everything since the last keyframe. While that is
// coming in, playback jumps to its end whenever it is further behind than
// this, at most this often, until it has kept up for a moment.
const STARTUP_BEHIND = 0.4;
const STARTUP_SEEK_MS = 200;
const STARTUP_SETTLED_MS = 1000;
const LIVE_EDGE_MARGIN = 0.15;

// A stream counts as live when what arrives is at most this old
const LIVE_LAG_MS = 700;
// ...or this old in fullscreen, where the sharper picture is worth more
const LIVE_LAG_FULLSCREEN_MS = 1500;
// Moving from the light to the full stream has to work out within this long
// (it starts at the next keyframe). If not, the connection is too slow for
// it, and no camera tries again for a while.
const UPGRADE_TIMEOUT = 10000;
// ...counted from that keyframe. Some cameras send few of them.
const KEYFRAME_WAIT_MS = 30000;
const UPGRADE_PAUSE_MS = 60000;
const UPGRADE_PAUSE_MAX_MS = 15 * 60000;
// See what one full stream does to the connection before adding the next
const UPGRADE_GAP_MS = 1500;
// All cameras share one connection, so when it can't carry them they all fall
// behind together. Half of them this far behind, for this long, means there is
// no room: the newest full stream goes back to light, then the next one if
// that wasn't enough.
const CROWDED_CHECK_MS = 250;
const CROWDED_LAG_MS = 900;
const CROWDED_FOR_MS = 1000;
const FALL_BACK_APART_MS = 3500;
// Answers this quick mean the phone is on the home network, where nothing
// has to wait for its turn or for the next keyframe
const FAST_LINK_MS = 40;

// Without light streams, several full ones starting together hold each other
// up on a slow connection. The topmost camera goes first; the others follow
// as soon as it is live, or after this long.
const LEAD_TIMEOUT = 1500;

// Media waiting for the SourceBuffer; more than this and it isn't keeping up
const MAX_QUEUE_BYTES = 48 * 1024 * 1024;

// Playback rate catchup thresholds
const CATCHUP_THRESHOLD = 0.5; // start catching up when >0.5s behind
const CATCHUP_HIGH = 1.5; // aggressive catchup when >1.5s behind
const CATCHUP_SEEK = 4; // hard seek when >4s behind (something went very wrong)
const RATE_NORMAL = 1.0;
const RATE_GENTLE = 1.05;
const RATE_AGGRESSIVE = 1.1;

// Stall detection: a live MSE stream whose playback position hasn't moved
// for this long (while not paused) is dead and gets reconnected. "waiting"
// events are NOT stalls — go2rtc delivers frame-by-frame, so playback sits
// right at the live edge and briefly underflows many times a second.
// Counting those as stalls used to tear down healthy streams within a
// second of going live.
const STALL_TIMEOUT_MS = 6000;
const PAINT_CHECK_MS = 500;
// Missing frames this long in a row and the camera no longer counts as live
const BROKEN_IS_LIVE_MS = 1000;

// WebKit (Safari, every iOS browser, and iOS home-screen apps — whose user
// agent has no "Safari" token) doesn't handle variable playback rate well
const isWebKit =
  typeof navigator !== "undefined" &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (/AppleWebKit/.test(navigator.userAgent) &&
      !/Chrome|Chromium|Edg|OPR|Android/.test(navigator.userAgent)));

type MediaSourceCtor = typeof MediaSource;

/**
 * MediaSource implementation to use. iPhone has no MediaSource — only
 * ManagedMediaSource (iOS 17.1+), which runs the same fMP4 path. Without
 * it, iPhones were forced onto WebRTC.
 */
function getMediaSource(): MediaSourceCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    MediaSource?: MediaSourceCtor;
    ManagedMediaSource?: MediaSourceCtor;
  };
  return w.MediaSource ?? w.ManagedMediaSource ?? null;
}

let cachedCodecs: string | null = null;

// Set once this page has seen the browser refuse to autoplay an MSE
// stream. iOS refuses muted MSE autoplay in some states (notably Low Power
// Mode). From then on the canvas keeps playing until a tap; without one,
// WebRTC is used, whose video is a live MediaStream and may autoplay.
let mseAutoplayRefused = false;

let visibleSince = 0;
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") visibleSince = Date.now();
  });
}

function visibleFor(ms: number): boolean {
  return document.visibilityState === "visible" && Date.now() - visibleSince >= ms;
}

/**
 * Build a codec preference string for the MSE handshake.
 * go2rtc uses this to select the best codec match for the browser.
 */
function getSupportedCodecs(): string {
  if (cachedCodecs !== null) return cachedCodecs;
  const MS = getMediaSource();
  if (!MS) return "";

  const candidates = [
    // H.264 profiles (High, Main, Baseline)
    "avc1.640029",
    "avc1.64002A",
    "avc1.640033",
    "avc1.4D4029",
    "avc1.42E01E",
    // H.265
    "hvc1.1.6.L153.B0",
    // Audio
    "mp4a.40.2", // AAC-LC
    "mp4a.40.5", // AAC-HE
    "flac",
    "opus",
  ];

  const supported = candidates.filter((codec) => {
    try {
      return MS.isTypeSupported(
        codec.startsWith("hvc1") || codec.startsWith("avc1")
          ? `video/mp4; codecs="${codec}"`
          : `audio/mp4; codecs="${codec}"`,
      );
    } catch {
      return false;
    }
  });

  cachedCodecs = supported.join(",");
  return cachedCodecs;
}

// --- Who goes first (see LEAD_TIMEOUT) ---

let lead: { session: StreamSession; done: Promise<void>; release: () => void } | null = null;

function takeLead(session: StreamSession): Promise<void> {
  if (lead && lead.session !== session) return lead.done;
  if (!lead) {
    let resolve = () => {};
    const done = new Promise<void>((r) => (resolve = r));
    const release = () => {
      if (lead?.session === session) lead = null;
      resolve();
    };
    lead = { session, done, release };
    setTimeout(release, LEAD_TIMEOUT);
  }
  return Promise.resolve();
}

// --- Moving to full quality: one camera at a time, unless at home ---

const sessions = new Set<StreamSession>();
const upgradeQueue = new Set<StreamSession>();
const upgraded = new Set<StreamSession>(); // on the full stream, oldest first
let upgradesRunning = 0;
let upgradesPausedUntil = 0;
let upgradePause = UPGRADE_PAUSE_MS;
let upgradeTimer: ReturnType<typeof setTimeout> | null = null;

function runUpgradesIn(ms: number): void {
  if (upgradeTimer) clearTimeout(upgradeTimer);
  upgradeTimer = setTimeout(runUpgrades, ms);
}

/** The connection can't carry more: wait, longer each time it turns out so. */
function pauseUpgrades(): void {
  if (Date.now() < upgradesPausedUntil) return;
  upgradesPausedUntil = Date.now() + upgradePause;
  upgradePause = Math.min(upgradePause * 4, UPGRADE_PAUSE_MAX_MS);
}

/** Back after a while, maybe on another network: start over. */
function forgetPause(): void {
  upgradesPausedUntil = 0;
  upgradePause = UPGRADE_PAUSE_MS;
}

function runUpgrades(): void {
  const wait = upgradesPausedUntil - Date.now();
  if (wait > 0) return runUpgradesIn(wait + 50);
  for (const session of [...upgradeQueue]) {
    if (!session.inView) continue;
    if (upgradesRunning > 0 && !session.onFastLink) continue;
    upgradeQueue.delete(session);
    upgradesRunning++;
    void session.upgrade().then((result) => {
      upgradesRunning--;
      if (result === "too-slow") {
        liveTimings.tooSlow();
        upgradeQueue.add(session);
        pauseUpgrades();
      }
      // "cant-play": this one stays on the light stream, the others go on
      if (result === "done" && !session.onFastLink) runUpgradesIn(UPGRADE_GAP_MS);
      else runUpgrades();
    });
  }
}

let crowdedTimer: ReturnType<typeof setInterval> | null = null;
let crowdedSince: number | null = null;
let fellBackAt = 0;

/** Watch for the connection being overloaded while full streams are on it. */
function watchForCrowding(): void {
  crowdedTimer ??= setInterval(() => {
    const now = Date.now();
    const lags = [...sessions].map((s) => s.lagNow).filter((lag) => lag !== null);
    const behind = lags.filter((lag) => lag > CROWDED_LAG_MS).length;
    const hidden = document.visibilityState === "hidden";
    if (hidden || behind === 0 || behind * 2 < lags.length) crowdedSince = null;
    else crowdedSince ??= now;
    if (upgradesRunning === 0 && upgraded.size === 0) {
      clearInterval(crowdedTimer!);
      crowdedTimer = null;
      crowdedSince = null;
      return;
    }
    if (crowdedSince === null || now - crowdedSince < CROWDED_FOR_MS) return;
    if (now - fellBackAt < FALL_BACK_APART_MS) return;
    fellBackAt = now;
    pauseUpgrades();
    const upgrading = [...sessions].filter((s) => s.cancelUpgrade());
    // What the user is watching fullscreen goes last
    const candidates = [...upgraded].reverse();
    if (upgrading.length === 0) {
      (candidates.find((s) => !s.isFullscreen) ?? candidates[0])?.fallBack();
    }
  }, CROWDED_CHECK_MS);
}

function liveEdgeOf(video: HTMLVideoElement): number | null {
  try {
    if (video.buffered.length === 0) return null;
    return video.buffered.end(video.buffered.length - 1);
  } catch {
    return null;
  }
}

export class StreamSession {
  readonly slug: string;
  /** What gets placed on the page: the video, with a canvas over it */
  readonly element: HTMLDivElement;
  readonly video: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  /** Whether the camera has a sub stream; set by whoever shows it */
  hasLight = false;
  /** On the screen, rather than scrolled away or parked */
  inView = false;
  private viewObserver: IntersectionObserver | null = null;

  private snapshot: StreamSnapshot = { status: "connecting", method: null };
  private listeners = new Set<() => void>();

  // Attempt generation — bumped whenever the current transport is
  // superseded (new attempt, drop, teardown, destroy)
  private gen = 0;
  private pendingFail: (() => void) | null = null;

  private ws: WebSocket | null = null;
  private ms: MediaSource | null = null;
  private msUrl: string | null = null;
  private pc: RTCPeerConnection | null = null;
  private abort: AbortController | null = null;
  private feed: RelayFeed | null = null; // what is on the screen
  private nextFeed: RelayFeed | null = null; // the full stream, before it takes over
  private painter: CanvasPlayer | null = null;
  private takingOver = false;
  private stopLooking: (() => void) | null = null;
  private upgradeId = 0;

  private attemptTimer: ReturnType<typeof setTimeout> | null = null;
  private trimTimer: ReturnType<typeof setInterval> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private takeoverTimer: ReturnType<typeof setTimeout> | null = null;
  private paintTimer: ReturnType<typeof setInterval> | null = null;
  private hiddenTeardownTimer: ReturnType<typeof setTimeout> | null = null;

  private retryCount = 0;
  private gaveUp = false;
  private live = false;
  private idle = true; // no connection and none in progress
  private destroyed = false;
  private fullscreen = false;
  private hiddenAt: number | null = null;
  private lastDataAt = 0; // last video received from go2rtc over MSE

  constructor(slug: string) {
    this.slug = slug;
    sessions.add(this);
    const video = document.createElement("video");
    video.muted = true;
    video.defaultMuted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    const fill = { position: "absolute", inset: "0", width: "100%", height: "100%" };
    Object.assign(video.style, fill, { objectFit: "contain" });
    this.video = video;
    this.canvas = this.createCanvas();
    this.element = document.createElement("div");
    Object.assign(this.element.style, fill);
    this.element.append(video, this.canvas);

    if (typeof IntersectionObserver !== "undefined") {
      this.viewObserver = new IntersectionObserver(([entry]) => {
        // A parked stream is technically visible, but only a few pixels wide
        this.inView = entry.isIntersecting && entry.boundingClientRect.width > 50;
        if (this.inView) runUpgrades();
      });
      this.viewObserver.observe(this.element);
    } else {
      this.inView = true;
    }
  }

  private createCanvas(): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    Object.assign(canvas.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
      objectFit: "contain",
      display: "none",
    });
    return canvas;
  }

  // --- External store (useSyncExternalStore) ---

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): StreamSnapshot => this.snapshot;

  private setState(status: StreamStatus, method: StreamMethod = this.snapshot.method) {
    if (this.snapshot.status === status && this.snapshot.method === method) return;
    this.snapshot = { status, method };
    for (const l of this.listeners) l();
  }

  get onFastLink(): boolean {
    return Math.min(this.feed?.turnaround ?? Infinity, roundTrip()) < FAST_LINK_MS;
  }

  private get liveLag(): number {
    return this.fullscreen ? LIVE_LAG_FULLSCREEN_MS : LIVE_LAG_MS;
  }

  get isFullscreen(): boolean {
    return this.fullscreen;
  }

  /** How far behind live what arrives is, in ms; null when not on a relay */
  get lagNow(): number | null {
    const { feed } = this;
    if (!this.live || !feed || this.ws || this.pc) return null;
    return Math.max(feed.lag, Date.now() - feed.lastDataAt);
  }

  get isLive(): boolean {
    return this.live;
  }

  // --- Lifecycle ---

  /** Connect if nothing is connected or connecting. */
  start(): void {
    if (this.destroyed || !this.idle) return;
    this.retryCount = 0;
    this.gaveUp = false;
    void this.connect();
  }

  /** User-initiated retry — fresh retry budget, immediate attempt. */
  retry = (): void => {
    if (this.destroyed) return;
    this.retryCount = 0;
    this.gaveUp = false;
    void this.connect();
  };

  /**
   * Fullscreen starts with a tap, which lifts any autoplay refusal: hand
   * over to the video element now, since only that has sound. The player has
   * to be set up before this returns, or it no longer counts as tapped.
   */
  setFullscreen = (active: boolean): void => {
    this.fullscreen = active;
    if (active && this.painter) {
      if (this.nextFeed && mseAutoplayRefused) this.dropUpgrade();
      if (this.takingOver) return; // on its way
      upgradeQueue.delete(this);
      // Not even one full stream fits: sound right away beats trying again
      const full = Date.now() >= upgradesPausedUntil || upgraded.size > 0;
      if (this.feed?.quality !== "light" || !full) return void this.takeOver();
      // No room for another one: the camera being watched matters more
      if (Date.now() < upgradesPausedUntil) for (const s of [...upgraded]) s.fallBack();
      void this.upgrade(true);
    } else if (!active && this.snapshot.method === "mse" && this.feed?.quality === "light") {
      void this.backToCanvas(this.feed);
    }
  };

  /**
   * The light stream had to play in the video element, for its sound. Free
   * that again, so the full stream can come in behind the canvas later.
   */
  private async backToCanvas(feed: RelayFeed): Promise<void> {
    const { gen } = this;
    if (!canPlayOnCanvas()) return;
    if (!(await this.connectCanvas(gen, feed)) || gen !== this.gen) return;
    this.releaseVideo();
    upgradeQueue.add(this);
    runUpgrades();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    sessions.delete(this);
    this.teardown();
    this.clearTimer("retryTimer");
    this.clearTimer("hiddenTeardownTimer");
    this.viewObserver?.disconnect();
    this.element.remove();
    this.listeners.clear();
  }

  /**
   * Jump back to the live edge and play; reconnect if playback doesn't
   * resume within `waitMs`. Used after fullscreen exit, after returning
   * from the background, and when a parked stream is re-attached.
   */
  recover = (waitMs = 500): void => {
    if (this.destroyed) return;
    if (!this.live) {
      if (this.idle) this.start();
      return;
    }
    if (this.painter) return; // always paints the newest frame
    const video = this.video;
    const edge = liveEdgeOf(video);
    if (edge !== null && edge - video.currentTime > 0.3) {
      try {
        video.currentTime = edge - 0.1;
      } catch {
        /* ignore */
      }
    }
    video.play().catch(() => {});

    this.clearTimer("recoverTimer");
    const gen = this.gen;
    this.recoverTimer = setTimeout(() => {
      this.recoverTimer = null;
      if (gen !== this.gen || this.destroyed) return;
      if (video.paused || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        this.retry();
      }
    }, waitMs);
  };

  /**
   * Retry play() after a user gesture — needed when autoplay was refused
   * (iOS Low Power Mode refuses even muted inline autoplay).
   */
  kick(): void {
    if (this.destroyed || this.idle) return;
    const v = this.video;
    if (v.paused && (v.srcObject || v.hasAttribute("src"))) v.play().catch(() => {});
  }

  /** Called when the video element has just been placed into a new host. */
  resume(): void {
    if (this.destroyed) return;
    if (this.idle) {
      this.start();
      return;
    }
    if (!this.live || this.painter) return; // in flight, or on the canvas
    const edge = liveEdgeOf(this.video);
    const behind = edge !== null ? edge - this.video.currentTime : 0;
    if (this.video.paused || behind > CATCHUP_HIGH) this.recover(1500);
  }

  /**
   * Tab/app visibility changed. Hidden: tear down after a grace window so a
   * quick app switch resumes instantly. Visible: resume or reconnect.
   * Skipped during fullscreen — iOS fires visibilitychange when entering
   * or exiting native fullscreen.
   */
  onVisibility(hidden: boolean): void {
    if (this.destroyed || this.fullscreen) return;
    if (hidden) {
      this.hiddenAt = Date.now();
      this.clearTimer("hiddenTeardownTimer");
      this.hiddenTeardownTimer = setTimeout(() => {
        this.hiddenTeardownTimer = null;
        this.teardown();
        this.clearTimer("retryTimer");
        this.setState("connecting", null);
      }, HIDDEN_TEARDOWN_GRACE_MS);
      return;
    }

    // On iOS the PWA's JS freezes while backgrounded, so the teardown timer
    // may not have fired yet — the elapsed-time check covers that.
    const hiddenFor = this.hiddenAt !== null ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = null;
    this.clearTimer("hiddenTeardownTimer");
    const silent =
      this.snapshot.method !== "webrtc" &&
      Date.now() - Math.max(this.lastDataAt, this.feed?.lastDataAt ?? 0) > RESUME_SILENCE_MS;
    if (this.live && hiddenFor < HIDDEN_TEARDOWN_GRACE_MS && !silent) {
      this.recover();
    } else if (this.live || this.idle || this.gaveUp) {
      forgetPause();
      this.retry();
    }
    // else: an attempt is already in flight — let it finish
  }

  // --- Internals ---

  private clearTimer(
    name:
      | "attemptTimer"
      | "stableTimer"
      | "retryTimer"
      | "recoverTimer"
      | "takeoverTimer"
      | "hiddenTeardownTimer",
  ) {
    const t = this[name];
    if (t) clearTimeout(t);
    this[name] = null;
  }

  /** Close the current transport and invalidate its callbacks. */
  private teardown(): void {
    this.gen++;
    const fail = this.pendingFail;
    this.pendingFail = null;
    fail?.();

    this.clearTimer("attemptTimer");
    this.clearTimer("stableTimer");
    this.clearTimer("recoverTimer");
    this.clearTimer("takeoverTimer");
    this.takingOver = false;
    upgradeQueue.delete(this);
    upgraded.delete(this);
    if (lead?.session === this) lead.release();
    this.stopLooking?.();
    this.stopLooking = null;
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.closePainter();
    this.feed?.close();
    this.feed = null;
    this.nextFeed?.close();
    this.nextFeed = null;
    this.abort?.abort();
    this.abort = null;
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    this.releaseVideo();
    this.live = false;
    this.idle = true;
  }

  private closePainter(): void {
    if (this.paintTimer) clearInterval(this.paintTimer);
    this.paintTimer = null;
    if (this.painter) this.feed?.detach(this.painter);
    this.painter?.close();
    this.painter = null;
  }

  /**
   * Leave the last picture up while reconnecting, instead of going black.
   * The canvas has it already; from the video element it has to be copied.
   */
  private holdPicture(): void {
    const { video, canvas } = this;
    if (this.painter || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    try {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d")?.drawImage(video, 0, 0);
      canvas.style.display = "block";
    } catch {
      /* no picture then */
    }
  }

  private hidePicture(): void {
    this.canvas.style.display = "none";
  }

  /** Detach whatever is playing in the video element. */
  private releaseVideo(): void {
    if (this.trimTimer) {
      clearInterval(this.trimTimer);
      this.trimTimer = null;
    }
    if (this.ms?.readyState === "open") {
      try {
        this.ms.endOfStream();
      } catch {
        /* ignore */
      }
    }
    this.ms = null;
    if (this.msUrl) {
      URL.revokeObjectURL(this.msUrl);
      this.msUrl = null;
    }
    const video = this.video;
    this.stopLooking?.();
    this.stopLooking = null;
    video.onerror = null;
    video.playbackRate = RATE_NORMAL;
    video.srcObject = null;
    if (video.hasAttribute("src")) {
      video.removeAttribute("src");
      video.load();
    }
  }

  /** Connect, trying each way of playing in turn. */
  private async connect(again = false): Promise<void> {
    this.clearTimer("retryTimer");
    this.teardown();
    if (this.destroyed) return;
    this.idle = false;
    let gen = this.gen;
    // While quietly retrying after giving up, keep showing offline until
    // something actually plays — no flicker back to "connecting".
    if (!this.gaveUp) this.setState("connecting", null);
    liveTimings.ask(this.slug, performance.now(), pageArrivedAt(), {
      saved: pageWasSaved(),
      again,
    });

    if (!this.hasLight) {
      await takeLead(this);
      if (gen !== this.gen) return;
    }
    // The light stream only makes sense on the canvas, from where the full one
    // can take over. If it can't be shown there, start on the full one.
    const qualities: FeedQuality[] = canPlayOnCanvas() ? ["light", "full"] : ["full"];
    const streams = new Set<string>();
    for (const quality of qualities) {
      const feed = new RelayFeed(this.slug, { quality });
      this.feed = feed;
      const relayed = await feed.open();
      if (gen !== this.gen) return; // superseded while we waited
      if (relayed) {
        liveTimings.answered(feed.answeredAt);
        serverAnswered();
      } else if (lead?.session === this) {
        lead.release(); // nothing here that the others would slow down
      }
      const stream = relayed ? await feed.described() : null;
      if (gen !== this.gen) return;
      if (stream) streams.add(stream);

      if (relayed && canPlayOnCanvas() && !cantPlay("canvas", stream)) {
        if (await this.connectCanvas(gen, feed)) {
          this.takeOverSoon(feed);
          return;
        }
        if (gen !== this.gen) return;
        this.closePainter();
      }
      if (relayed && feed.quality === "light") {
        feed.close();
        continue;
      }
      if (!mseAutoplayRefused && !cantPlay("mse", stream)) {
        if (await this.connectMSE(gen, relayed ? feed : null)) return;
        if (gen !== this.gen) return;
      }
      break;
    }
    this.teardown();

    gen = this.gen;
    this.idle = false;
    if (await this.connectWebRTC(gen)) return;
    if (gen !== this.gen) return;
    // Nothing worked, so what was given up on earlier gets another chance
    for (const stream of streams) forgetCantPlay(stream);

    this.teardown();
    this.scheduleRetry();
  }

  /** Live on the canvas: next comes the full stream, or the video element. */
  private takeOverSoon(feed: RelayFeed): void {
    this.takeoverTimer = setTimeout(() => {
      this.takeoverTimer = null;
      if (this.takingOver || !this.painter) return;
      if (feed.quality === "light" && this.fullscreen) {
        // Reconnected while the user is watching it: get the sound back
        void (Date.now() < upgradesPausedUntil ? this.takeOver() : this.upgrade(true));
      } else if (feed.quality === "light") {
        upgradeQueue.add(this);
        runUpgrades();
      } else if (!mseAutoplayRefused && !cantPlay("mse", feed.stream)) {
        void this.takeOver();
      }
    }, TAKEOVER_DELAY);
  }

  /**
   * Start the video element on the same feed underneath the live canvas,
   * and show it once it keeps up with live. If it can't play (autoplay
   * refused, usually), the canvas just carries on.
   */
  private async takeOver(): Promise<void> {
    const { gen, feed } = this;
    if (!this.painter || !feed) return;
    this.takingOver = true;
    const ok = await this.connectMSE(gen, feed);
    if (gen !== this.gen) return;
    this.takingOver = false;
    if (!ok) this.releaseVideo();
  }

  /**
   * Bring in the full stream behind the light one and swap once it is live:
   * on the video element, or on another canvas where that may not autoplay.
   * `fromTap` is the user opening this camera, so it starts at once instead
   * of waiting for the next keyframe.
   */
  async upgrade(fromTap = false): Promise<"done" | "too-slow" | "cant-play" | "gone"> {
    const { gen } = this;
    if (!this.painter || this.takingOver) return "gone";
    this.takingOver = true;
    const id = ++this.upgradeId;
    const full = new RelayFeed(this.slug, { fromNext: !fromTap && !this.onFastLink });
    this.nextFeed = full;
    const opening = full.open();
    const giveUp = () => {
      if (gen === this.gen && this.nextFeed === full) this.pendingFail?.();
    };
    let deadline = setTimeout(giveUp, KEYFRAME_WAIT_MS);
    const askedAt = performance.now();
    liveTimings.upgrading(this.slug, null);
    void full.firstVideo.then(() => {
      if (this.nextFeed !== full) return;
      clearTimeout(deadline);
      deadline = setTimeout(giveUp, UPGRADE_TIMEOUT);
      liveTimings.upgrading(this.slug, performance.now() - askedAt);
    });
    watchForCrowding();

    // The first bytes say what it is. A tap can't wait for them.
    const stream = fromTap ? null : (await opening) ? await full.described() : null;
    const current = () => gen === this.gen && id === this.upgradeId;
    let ok = false;
    const tryMse = (!mseAutoplayRefused && !cantPlay("mse", stream)) || fromTap;
    if (tryMse && current()) ok = await this.connectMSE(gen, full, opening);
    const mseIsOut = mseAutoplayRefused || cantPlay("mse", full.stream);
    if (!ok && mseIsOut && !fromTap && !cantPlay("canvas", full.stream) && (await opening)) {
      if (current()) {
        this.releaseVideo();
        ok = await this.connectCanvas(gen, full);
      }
    }
    clearTimeout(deadline);
    if (!current()) return "gone";
    this.takingOver = false;
    if (ok) {
      upgraded.add(this);
      return "done";
    }
    this.releaseVideo();
    full.close();
    this.nextFeed = null;
    // Opened by the user: the light stream has sound too, usually
    if (fromTap || this.fullscreen) void this.takeOver();
    const out = cantPlay("mse", full.stream) && cantPlay("canvas", full.stream);
    return out ? "cant-play" : "too-slow";
  }

  private scheduleRetry(): void {
    if (this.destroyed) return;
    this.clearTimer("retryTimer");
    let delay: number;
    if (this.retryCount >= MAX_RETRIES) {
      this.gaveUp = true;
      this.hidePicture();
      this.setState("offline", null);
      delay = SLOW_RETRY_MS;
    } else {
      delay = RETRY_DELAYS[Math.min(this.retryCount, RETRY_DELAYS.length - 1)];
      this.retryCount++;
      if (!this.gaveUp) this.setState("connecting");
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect(true);
    }, delay);
  }

  /** A live stream dropped (socket closed, peer failed, repeated stalls). */
  private onDrop(gen: number): void {
    if (gen !== this.gen || !this.live) return;
    // The full stream didn't last: give the light one a while
    if (this.hasLight && this.feed?.quality === "full") pauseUpgrades();
    this.holdPicture();
    this.teardown();
    this.setState("connecting");
    this.scheduleRetry();
  }

  /**
   * Forget a move to the full stream that is under way, right now: one on a
   * canvas can't bring sound, and a tap only counts until this returns.
   */
  private dropUpgrade(): void {
    this.upgradeId++;
    this.pendingFail?.();
    this.nextFeed?.close();
    this.nextFeed = null;
    this.takingOver = false;
  }

  /** Give up on a move to the full stream that is under way. */
  cancelUpgrade(): boolean {
    if (!this.nextFeed) return false;
    this.pendingFail?.();
    return true;
  }

  /** Go back to the light stream because the full one can't keep up. */
  fallBack(): void {
    this.onDrop(this.gen);
  }

  private markLive(gen: number, method: StreamMethod): void {
    // "playing" fires again after every live-edge underflow — only the
    // first one per attempt is a transition
    if (gen !== this.gen) return;
    if (lead?.session === this) lead.release();
    if (method === "canvas") {
      this.canvas.style.display = "block";
    } else {
      this.closePainter();
      this.hidePicture();
    }
    if (this.nextFeed) {
      this.feed?.close();
      this.feed = this.nextFeed;
      this.nextFeed = null;
    }
    // Playing from go2rtc directly after all (see openSocket)
    if (this.ws) this.feed?.close();
    if (method !== "canvas") this.feed?.settle();
    this.setState("live", method);
    liveTimings.live(
      this.slug,
      performance.now(),
      this.ws || method === "webrtc" ? "full" : (this.feed?.quality ?? "full"),
      Math.round(RelayFeed.totalBytes / 1024),
      this.ws !== null || method === "webrtc",
    );
    liveTimings.playing(this.slug, method ?? "", this.feed?.codec ?? null);
    noteConnection();
    cameraLive();
    if (this.live) return; // a takeover: it has been live all along
    this.live = true;
    this.gaveUp = false;
    this.clearTimer("stableTimer");
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (gen === this.gen && this.live) this.retryCount = 0;
    }, STABLE_MS);
  }

  /**
   * Play through MediaSource, from the relay's feed or else straight from
   * go2rtc. During a takeover the canvas is what's live until this keeps up.
   */
  private connectMSE(
    gen: number,
    feed: RelayFeed | null,
    opening: Promise<boolean> = Promise.resolve(true),
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const video = this.video;
      const MS = getMediaSource();
      if (!MS) {
        resolve(false);
        return;
      }

      let resolved = false;
      const finish = (ok: boolean) => {
        if (resolved) return;
        resolved = true;
        if (this.pendingFail === fail) this.pendingFail = null;
        this.clearTimer("attemptTimer");
        if (pictureTimer) clearTimeout(pictureTimer);
        if (!ok) stopLooking();
        resolve(ok);
      };
      const fail = () => finish(false);
      this.pendingFail = fail;
      let pictureSeen = false;
      let pictureTimer: ReturnType<typeof setTimeout> | null = null;
      /** It has the video but doesn't show it, so it never will. */
      const cannotPlay = (why: string) => {
        if (stale() || showing()) return broken();
        if (!this.ws) noteCantPlay("mse", feed?.stream ?? null);
        liveTimings.dropped(this.slug, feed?.codec ?? null, `video player: ${why}`, takeover);
        fail();
      };
      const expectPicture = () => {
        if (pictureSeen || pictureTimer || autoplayBlocked) return;
        const wait = cantPlay("canvas", feed?.stream ?? null) ? NO_PICTURE_AFTER_ERROR_MS : NO_PICTURE_MS;
        const armedAt = Date.now();
        pictureTimer = setTimeout(() => {
          pictureTimer = null;
          if (stale() || pictureSeen || resolved) return;
          // In the background, or asleep meanwhile: that says nothing
          if (!visibleFor(wait) || Date.now() - armedAt > wait + 500) return expectPicture();
          // Paused is not its fault: the browser hasn't let it start
          if (video.paused && !video.error) return;
          const ready = (liveEdgeOf(video) ?? video.currentTime) - video.currentTime;
          cannotPlay(
            `no picture (${framesShown(video) ?? "?"} frames, ` +
              `${video.currentTime > 0 ? "running" : "not started"}, ${ready.toFixed(1)} s ready)`,
          );
        }, wait);
      };
      const takeover = this.takingOver;
      const showing = () => this.snapshot.method === "mse";
      const stale = () => gen !== this.gen || (resolved && !showing());
      /** This player broke: a dropped stream if it is the one on screen. */
      const broken = () => {
        if (showing()) this.onDrop(gen);
        else fail();
      };
      const armTimeout = (ms: number) => {
        this.clearTimer("attemptTimer");
        this.attemptTimer = setTimeout(fail, ms);
      };
      armTimeout(HANDSHAKE_TIMEOUT);
      let handshakeDone = false;
      let autoplayBlocked = false;

      const ms = new MS();
      this.ms = ms;
      // ManagedMediaSource only opens when remote playback (AirPlay) is
      // disabled or an alternative source is provided
      video.disableRemotePlayback = true;
      this.msUrl = URL.createObjectURL(ms);
      video.src = this.msUrl;
      const opened = new Promise<void>((r) => {
        ms.addEventListener("sourceopen", () => r(), { once: true });
      });

      // The decoder gave up
      video.onerror = () => {
        if (!stale() && video.error) cannotPlay(`error ${video.error.code}`);
      };

      let sourceBuffer: SourceBuffer | null = null;
      let queue: Uint8Array<ArrayBuffer>[] = [];
      let queuedBytes = 0;
      // Start times of video keyframes in the buffer, oldest first
      const keyframes: number[] = [];
      let videoTrack: number | null = null;
      let videoScale = 90000;
      let settledAt: number | null = null; // start-up catch-up finished
      let keptUpSince: number | null = null;
      let lastSeekAt = 0;

      const trim = (sb: SourceBuffer) => {
        if (sb.updating || sb.buffered.length === 0) return;
        const start = sb.buffered.start(0);
        const pos = video.currentTime;
        let cut = -1;
        for (const k of keyframes) if (k <= pos) cut = k;
        if (cut >= 0) {
          if (cut - start > BUFFER_TRIM_BEHIND_SECONDS) {
            sb.remove(start, cut);
            while (keyframes.length > 0 && keyframes[0] < cut) keyframes.shift();
          }
        } else if (pos - start > BUFFER_FALLBACK_MAX_SECONDS) {
          sb.remove(start, pos - BUFFER_FALLBACK_KEEP_SECONDS);
        }
      };

      /** Append everything waiting as one piece — a whole backlog at once. */
      const flush = () => {
        const sb = sourceBuffer;
        if (!sb || sb.updating || queue.length === 0) return;
        const batch = new Uint8Array(queuedBytes);
        let off = 0;
        for (const part of queue) {
          batch.set(part, off);
          off += part.length;
        }
        queue = [];
        queuedBytes = 0;
        try {
          sb.appendBuffer(batch);
        } catch {
          // Usually QuotaExceeded — free space for the next segment
          try {
            trim(sb);
          } catch {
            /* ignore */
          }
        }
      };

      const enqueue = (data: Uint8Array<ArrayBuffer>) => {
        this.lastDataAt = Date.now();
        if (videoTrack !== null && fragmentStartsWithKeyframe(data, videoTrack)) {
          const timing = fragmentTiming(data);
          if (timing) keyframes.push(timing.decodeTime / videoScale);
          if (keyframes.length > 64) keyframes.shift();
          expectPicture();
        }
        queue.push(data);
        queuedBytes += data.length;
        if (queuedBytes > MAX_QUEUE_BYTES) return broken();
        flush();
      };

      /** Bring playback to the live edge while the opening backlog lands. */
      const catchUpAtStart = () => {
        if (settledAt !== null || queue.length > 0) return;
        const edge = liveEdgeOf(video);
        if (edge === null) return;
        const now = performance.now();
        if (edge - video.currentTime > STARTUP_BEHIND) {
          keptUpSince = null;
          if (now - lastSeekAt < STARTUP_SEEK_MS) return;
          lastSeekAt = now;
          video.currentTime = edge - LIVE_EDGE_MARGIN;
        } else if (!video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          if (takeover && !pictureSeen) return; // don't cover the one there is
          if (takeover && !this.ws && feed && feed.lag > this.liveLag) {
            keptUpSince = null; // at the end of the buffer, but not live yet
            return;
          }
          keptUpSince ??= now;
          if (takeover && !showing() && now - keptUpSince > TAKEOVER_SETTLED_MS) {
            finish(true);
            this.markLive(gen, "mse");
          }
          if (now - keptUpSince > STARTUP_SETTLED_MS) settledAt = now;
        }
      };

      const begin = (mime: string): boolean => {
        // Handshake complete — swap to the longer first-frame allowance
        handshakeDone = true;
        const waiting = feed !== null && !feed.hasVideo; // for its first keyframe
        armTimeout(
          autoplayBlocked ? AUTOPLAY_BLOCKED_TIMEOUT : waiting ? KEYFRAME_WAIT_MS : MEDIA_TIMEOUT,
        );
        try {
          sourceBuffer = ms.addSourceBuffer(mime);
          sourceBuffer.mode = "segments";
        } catch {
          return false;
        }
        sourceBuffer.addEventListener("updateend", () => {
          if (stale()) return;
          try {
            catchUpAtStart();
          } catch {
            /* ignore */
          }
          flush();
        });
        return true;
      };

      const onInit = (init: Uint8Array<ArrayBuffer>) => {
        videoTrack = videoTrackId(init);
        if (videoTrack !== null) videoScale = trackTimescales(init).get(videoTrack) ?? videoScale;
        enqueue(init);
      };

      const openSocket = () => {
        const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(
          `${wsProtocol}//${window.location.host}/go2rtc/api/ws?src=${encodeURIComponent(this.slug)}`,
        );
        this.ws = ws;
        ws.binaryType = "arraybuffer";
        const splitter = new Fmp4Splitter();
        let gotInit = false;

        ws.onopen = () => {
          const codecs = getSupportedCodecs();
          ws.send(JSON.stringify({ type: "mse", ...(codecs ? { value: codecs } : {}) }));
        };
        ws.onmessage = (event) => {
          if (stale()) return;
          try {
            if (typeof event.data === "string") {
              const msg = JSON.parse(event.data);
              if (msg.type === "mse" && msg.value && !sourceBuffer) {
                if (!begin(msg.value)) fail();
              } else if (msg.type === "error") {
                fail();
              }
              return;
            }
            for (const unit of splitter.push(new Uint8Array(event.data))) {
              if (gotInit) {
                enqueue(unit);
              } else {
                gotInit = true;
                onInit(unit);
              }
            }
          } catch {
            fail();
          }
        };
        ws.onerror = () => {
          if (!stale()) fail();
        };
        ws.onclose = () => {
          if (stale()) return;
          broken();
        };
      };

      void Promise.all([opened, opening]).then(([, relayed]) => {
        if (stale()) return;
        if (!feed || !relayed) return openSocket();
        const sink: FeedSink = {
          onInit: (mime, init) => {
            if (stale()) return;
            if (sourceBuffer) return onInit(init); // its parameters changed
            if (MS.isTypeSupported(mime) && begin(mime)) return onInit(init);
            // This browser can't play what the relay carries (an audio codec,
            // usually) — go2rtc can pick another one for it
            feed.detach(sink);
            openSocket();
          },
          onFragment: (data) => {
            if (stale()) feed.detach(sink);
            else enqueue(data);
          },
          onEnd: () => {
            if (!stale()) broken();
          },
        };
        feed.attach(sink);
      });

      // Playing isn't enough (see picture-check.ts)
      const stopLooking = whenPictureShows(video, () => {
        pictureSeen = true;
        if (stale() || takeover) return;
        finish(true);
        this.markLive(gen, "mse");
      });
      this.stopLooking?.();
      this.stopLooking = stopLooking;

      // Asked for before there is any data, so a refusal comes right away
      video.play().catch((err: unknown) => {
        if (stale() || (err as Error)?.name !== "NotAllowedError") return;
        if (takeover || typeof RTCPeerConnection !== "undefined") {
          // Autoplay refused (e.g. iOS Low Power Mode) — the canvas isn't
          // subject to that, and WebRTC is still allowed to autoplay
          mseAutoplayRefused = true;
          fail();
          return;
        }
        // No fallback: keep the stream; the next tap starts it
        autoplayBlocked = true;
        if (handshakeDone) armTimeout(AUTOPLAY_BLOCKED_TIMEOUT);
      });

      // Buffer management, stall watchdog, playback rate catchup
      let lastPos = -1;
      let lastFrames: number | null = -1;
      let lastProgressAt = Date.now();
      this.trimTimer = setInterval(() => {
        if (stale() || !sourceBuffer) return;

        const now = Date.now();
        // The clock alone may just be the sound going on
        const frames = framesShown(video);
        const moving = video.currentTime !== lastPos && (frames === null || frames !== lastFrames);
        const waiting = feed !== null && !feed.hasVideo; // for its first keyframe
        if (video.paused || moving || waiting || document.visibilityState === "hidden") {
          lastPos = video.currentTime;
          lastFrames = frames;
          lastProgressAt = now;
        } else if (now - lastProgressAt > STALL_TIMEOUT_MS && (showing() || takeover)) {
          return broken();
        }

        try {
          trim(sourceBuffer);

          const liveEdge = liveEdgeOf(video);
          if (liveEdge === null || video.paused) return;
          const behind = liveEdge - video.currentTime;

          if (behind > CATCHUP_SEEK) {
            video.currentTime = liveEdge - 0.2;
            video.playbackRate = RATE_NORMAL;
          } else if (isWebKit) {
            // Safari doesn't handle variable playback rate well — seek instead
            if (behind > CATCHUP_HIGH) video.currentTime = liveEdge - 0.2;
          } else if (behind > CATCHUP_HIGH) {
            video.playbackRate = RATE_AGGRESSIVE;
          } else if (behind > CATCHUP_THRESHOLD) {
            video.playbackRate = RATE_GENTLE;
          } else {
            video.playbackRate = RATE_NORMAL;
          }
        } catch {
          /* ignore */
        }
      }, BUFFER_TRIM_INTERVAL);
    });
  }

  /**
   * Paint the relay's video on a canvas over the video element. If something
   * is showing already, it is replaced once the canvas is live.
   */
  private connectCanvas(gen: number, feed: RelayFeed): Promise<boolean> {
    return new Promise((resolve) => {
      const replacing = this.live;
      const canvas = replacing ? this.createCanvas() : this.canvas;
      if (replacing) this.element.append(canvas);
      let painting = false;
      const settle = (ok: boolean) => {
        if (this.pendingFail === fail) this.pendingFail = null;
        this.clearTimer("attemptTimer");
        if (!ok) {
          painter.close();
          feed.detach(painter);
          if (replacing) canvas.remove();
        }
        resolve(ok);
      };
      const fail = () => settle(false);
      this.pendingFail = fail;
      this.clearTimer("attemptTimer");
      this.attemptTimer = setTimeout(
        () => {
          if (painter.gotNothingFor(NO_PICTURE_MS) && visibleFor(CANVAS_TIMEOUT)) cannotPlay("no picture");
          else fail();
        },
        replacing ? KEYFRAME_WAIT_MS + UPGRADE_TIMEOUT : CANVAS_TIMEOUT, // see upgrade()
      );
      const cannotPlay = (why: string) => {
        noteCantPlay("canvas", feed.stream);
        liveTimings.dropped(this.slug, feed.codec, `picture decoder: ${why}`, replacing);
        fail();
      };

      const painter = new CanvasPlayer(
        canvas,
        () => {
          if (gen !== this.gen) return;
          painting = true;
          settle(true);
          if (replacing) {
            this.closePainter();
            this.canvas.remove();
            this.canvas = canvas;
          }
          this.painter = painter;
          this.watchPainter(gen);
          this.markLive(gen, "canvas");
        },
        (reason) => {
          if (gen !== this.gen) return;
          if (painting) this.onDrop(gen);
          // iOS takes the decoder away from an app in the background
          else if (reason === "ended" || !visibleFor(0)) fail();
          else cannotPlay(reason === "flat" ? "empty picture" : "error");
        },
        () => !replacing || feed.lag < this.liveLag,
      );
      if (!replacing) this.painter = painter;
      feed.attach(painter);
    });
  }

  /** Reconnect when the canvas stops getting new pictures. */
  private watchPainter(gen: number): void {
    this.paintTimer = setInterval(() => {
      if (gen !== this.gen || !this.painter) return;
      if (document.visibilityState === "hidden") return; // rAF is paused
      const { lastPaintAt, brokenSince } = this.painter;
      const now = Date.now();
      // Frames went missing: what is on the screen isn't live. A new connection
      // would only get to the same gap, so give it more time.
      const broken = brokenSince !== null && now - brokenSince > BROKEN_IS_LIVE_MS;
      this.setState(broken ? "connecting" : "live");
      if (brokenSince !== null) liveTimings.gap(this.slug, brokenSince);
      if (now - lastPaintAt > (broken ? KEYFRAME_WAIT_MS : STALL_TIMEOUT_MS)) this.onDrop(gen);
    }, PAINT_CHECK_MS);
  }

  private connectWebRTC(gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      const video = this.video;
      if (typeof RTCPeerConnection === "undefined") {
        resolve(false);
        return;
      }

      const controller = new AbortController();
      this.abort = controller;
      const { signal } = controller;

      let resolved = false;
      const finish = (ok: boolean) => {
        if (resolved) return;
        resolved = true;
        if (this.pendingFail === fail) this.pendingFail = null;
        this.clearTimer("attemptTimer");
        resolve(ok);
      };
      const fail = () => finish(false);
      this.pendingFail = fail;
      const armTimeout = (ms: number) => {
        this.clearTimer("attemptTimer");
        this.attemptTimer = setTimeout(fail, ms);
      };
      armTimeout(HANDSHAKE_TIMEOUT);
      let handshakeDone = false;
      let autoplayBlocked = false;

      (async () => {
        try {
          const pc = new RTCPeerConnection({
            iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
          });
          if (gen !== this.gen) {
            pc.close();
            return;
          }
          this.pc = pc;

          pc.addTransceiver("video", { direction: "recvonly" });
          pc.addTransceiver("audio", { direction: "recvonly" });

          pc.ontrack = (event) => {
            if (gen !== this.gen) return;
            if (event.streams[0]) {
              video.srcObject = event.streams[0];
              video.play().catch((err: unknown) => {
                if (gen !== this.gen || (err as Error)?.name !== "NotAllowedError") return;
                autoplayBlocked = true;
                if (handshakeDone) armTimeout(AUTOPLAY_BLOCKED_TIMEOUT);
              });
            }
          };

          pc.onconnectionstatechange = () => {
            if (gen !== this.gen) return;
            if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
              if (this.live) this.onDrop(gen);
              else fail();
            }
          };

          // Sound alone also counts as playing, so wait for a picture. This
          // is the last way there is, so a flat one will do.
          this.stopLooking?.();
          this.stopLooking = whenPictureShows(
            video,
            () => {
              if (gen !== this.gen) return;
              finish(true);
              this.markLive(gen, "webrtc");
            },
            true,
          );

          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          if (gen !== this.gen) return;

          const res = await fetch(`/api/go2rtc/webrtc?src=${encodeURIComponent(this.slug)}`, {
            method: "POST",
            headers: { "Content-Type": "application/sdp" },
            body: pc.localDescription?.sdp,
            signal,
          });
          if (gen !== this.gen) return;
          if (!res.ok) {
            fail();
            return;
          }

          const answer = await res.text();
          if (gen !== this.gen) return;
          await pc.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: answer }));
          if (gen !== this.gen) return;
          // go2rtc answered — now allow for ICE/DTLS and the first keyframe
          handshakeDone = true;
          armTimeout(autoplayBlocked ? AUTOPLAY_BLOCKED_TIMEOUT : WEBRTC_PICTURE_MS);
        } catch {
          if (gen === this.gen) fail();
        }
      })();
    });
  }
}
