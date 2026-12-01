/**
 * StreamSession — one live go2rtc stream (MSE with WebRTC fallback) bound
 * to a video element it owns.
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

import { fragmentStartsWithKeyframe, videoTrackId } from "@/lib/fmp4";

export type StreamStatus = "connecting" | "live" | "offline";
export type StreamMethod = "mse" | "webrtc" | null;

export interface StreamSnapshot {
  status: StreamStatus;
  method: StreamMethod;
}

const MAX_RETRIES = 3;
const RETRY_DELAYS = [1000, 2000, 4000];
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
const MEDIA_TIMEOUT = 12000;
// While autoplay is blocked (iOS Low Power Mode) the connection is fine —
// it's waiting for a tap. Keep it open instead of failing and retrying.
const AUTOPLAY_BLOCKED_TIMEOUT = 120000;

// Keep streams alive this long after the app is backgrounded, so quick
// app switches resume instantly instead of paying a full reconnect.
export const HIDDEN_TEARDOWN_GRACE_MS = 15000;

// Only reset the retry budget once a stream has stayed up this long, so a
// camera that connects briefly then drops can't retry forever at full speed.
const STABLE_MS = 5000;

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
// Mode) but still autoplays WebRTC, whose video is a live MediaStream — so
// from then on, go straight to WebRTC and the grid goes live without a tap.
let mseAutoplayRefused = false;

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
  readonly video: HTMLVideoElement;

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

  private attemptTimer: ReturnType<typeof setTimeout> | null = null;
  private trimTimer: ReturnType<typeof setInterval> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTeardownTimer: ReturnType<typeof setTimeout> | null = null;

  private retryCount = 0;
  private gaveUp = false;
  private live = false;
  private idle = true; // no connection and none in progress
  private destroyed = false;
  private fullscreen = false;
  private hiddenAt: number | null = null;

  constructor(slug: string) {
    this.slug = slug;
    const video = document.createElement("video");
    video.muted = true;
    video.defaultMuted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    Object.assign(video.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
      objectFit: "contain",
    });
    this.video = video;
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

  setFullscreen = (active: boolean): void => {
    this.fullscreen = active;
  };

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.teardown();
    this.clearTimer("retryTimer");
    this.clearTimer("hiddenTeardownTimer");
    this.video.remove();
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
    if (!this.live) return; // an attempt is already in flight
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
    if (this.live && hiddenFor < HIDDEN_TEARDOWN_GRACE_MS) {
      this.recover();
    } else if (this.live || this.idle || this.gaveUp) {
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
    if (this.trimTimer) {
      clearInterval(this.trimTimer);
      this.trimTimer = null;
    }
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
    this.abort?.abort();
    this.abort = null;
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    const video = this.video;
    video.onplaying = null;
    video.playbackRate = RATE_NORMAL;
    video.srcObject = null;
    if (video.hasAttribute("src")) {
      video.removeAttribute("src");
      video.load();
    }
    this.live = false;
    this.idle = true;
  }

  private async connect(): Promise<void> {
    this.clearTimer("retryTimer");
    this.teardown();
    if (this.destroyed) return;
    this.idle = false;
    const gen = this.gen;
    // While quietly retrying after giving up, keep showing offline until
    // something actually plays — no flicker back to "connecting".
    if (!this.gaveUp) this.setState("connecting", null);

    // MSE first (smooth, buffered — what production NVRs use), unless this
    // browser has refused to autoplay it
    if (!mseAutoplayRefused) {
      if (await this.connectMSE(gen)) return;
      if (gen !== this.gen) return; // superseded while we waited
      this.teardown();
    }

    const rtcGen = this.gen;
    this.idle = false;
    if (await this.connectWebRTC(rtcGen)) return;
    if (rtcGen !== this.gen) return;

    this.teardown();
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.destroyed) return;
    this.clearTimer("retryTimer");
    let delay: number;
    if (this.retryCount >= MAX_RETRIES) {
      this.gaveUp = true;
      this.setState("offline", null);
      delay = SLOW_RETRY_MS;
    } else {
      delay = RETRY_DELAYS[Math.min(this.retryCount, RETRY_DELAYS.length - 1)];
      this.retryCount++;
      if (!this.gaveUp) this.setState("connecting");
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  /** A live stream dropped (socket closed, peer failed, repeated stalls). */
  private onDrop(gen: number): void {
    if (gen !== this.gen || !this.live) return;
    this.teardown();
    this.setState("connecting");
    this.scheduleRetry();
  }

  private markLive(gen: number, method: StreamMethod): void {
    // "playing" fires again after every live-edge underflow — only the
    // first one per attempt is a transition
    if (gen !== this.gen || this.live) return;
    this.live = true;
    this.gaveUp = false;
    this.setState("live", method);
    this.clearTimer("stableTimer");
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (gen === this.gen && this.live) this.retryCount = 0;
    }, STABLE_MS);
  }

  private connectMSE(gen: number): Promise<boolean> {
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

      const ms = new MS();
      this.ms = ms;
      // ManagedMediaSource only opens when remote playback (AirPlay) is
      // disabled or an alternative source is provided
      video.disableRemotePlayback = true;
      this.msUrl = URL.createObjectURL(ms);
      video.src = this.msUrl;

      ms.addEventListener("error", () => {
        if (gen === this.gen) fail();
      });

      ms.addEventListener(
        "sourceopen",
        () => {
          if (gen !== this.gen) return;

          const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
          const ws = new WebSocket(
            `${wsProtocol}//${window.location.host}/go2rtc/api/ws?src=${encodeURIComponent(this.slug)}`,
          );
          this.ws = ws;
          ws.binaryType = "arraybuffer";

          let sourceBuffer: SourceBuffer | null = null;
          const queue: ArrayBuffer[] = [];
          // Buffered start times of video keyframe fragments, oldest first
          const keyframes: number[] = [];
          // Video track ID from the init segment; until known, no keyframes
          // are recorded and trimming stays in its conservative fallback
          let videoTrack: number | null = null;

          const append = (sb: SourceBuffer, data: ArrayBuffer) => {
            if (videoTrack === null) {
              videoTrack = videoTrackId(data);
            } else if (fragmentStartsWithKeyframe(data, videoTrack)) {
              // A fragment lands where the buffer currently ends
              const at = sb.buffered.length > 0 ? sb.buffered.end(sb.buffered.length - 1) : 0;
              keyframes.push(at);
              if (keyframes.length > 64) keyframes.shift();
            }
            sb.appendBuffer(data);
          };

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

          ws.onopen = () => {
            const codecs = getSupportedCodecs();
            ws.send(JSON.stringify({ type: "mse", ...(codecs ? { value: codecs } : {}) }));
          };

          ws.onmessage = (event) => {
            if (gen !== this.gen) return;
            if (typeof event.data === "string") {
              try {
                const msg = JSON.parse(event.data);
                if (msg.type === "mse" && msg.value && !sourceBuffer) {
                  // Handshake complete — go2rtc is alive and the stream
                  // exists. Swap to the longer first-frame allowance.
                  handshakeDone = true;
                  armTimeout(autoplayBlocked ? AUTOPLAY_BLOCKED_TIMEOUT : MEDIA_TIMEOUT);
                  sourceBuffer = ms.addSourceBuffer(msg.value);
                  sourceBuffer.mode = "segments";
                  sourceBuffer.addEventListener("updateend", () => {
                    if (queue.length > 0 && sourceBuffer && !sourceBuffer.updating) {
                      try {
                        append(sourceBuffer, queue.shift()!);
                      } catch {
                        /* ignore — next segment will retry */
                      }
                    }
                  });
                } else if (msg.type === "error") {
                  fail();
                }
              } catch {
                fail();
              }
              return;
            }

            if (!sourceBuffer) return;

            if (sourceBuffer.updating || queue.length > 0) {
              if (queue.length < 30) queue.push(event.data);
            } else {
              try {
                append(sourceBuffer, event.data);
              } catch {
                // Usually QuotaExceeded — free space for the next segment
                try {
                  trim(sourceBuffer);
                } catch {
                  /* ignore */
                }
              }
            }
          };

          ws.onerror = () => {
            if (gen === this.gen) fail();
          };
          ws.onclose = () => {
            if (gen !== this.gen) return;
            if (this.live) this.onDrop(gen);
            else fail();
          };

          video.onplaying = () => {
            if (gen !== this.gen) return;
            finish(true);
            this.markLive(gen, "mse");
          };

          video.play().catch((err: unknown) => {
            if (gen !== this.gen || (err as Error)?.name !== "NotAllowedError") return;
            if (typeof RTCPeerConnection !== "undefined") {
              // Autoplay refused (e.g. iOS Low Power Mode) — WebRTC is
              // still allowed to autoplay, so switch to it now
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
          let lastProgressAt = Date.now();
          this.trimTimer = setInterval(() => {
            if (gen !== this.gen || !sourceBuffer) return;

            const now = Date.now();
            if (video.paused || video.currentTime !== lastPos) {
              lastPos = video.currentTime;
              lastProgressAt = now;
            } else if (this.live && now - lastProgressAt > STALL_TIMEOUT_MS) {
              this.onDrop(gen);
              return;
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
        },
        { once: true },
      );
    });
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

          video.onplaying = () => {
            if (gen !== this.gen) return;
            finish(true);
            this.markLive(gen, "webrtc");
          };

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
          armTimeout(autoplayBlocked ? AUTOPLAY_BLOCKED_TIMEOUT : MEDIA_TIMEOUT);
        } catch {
          if (gen === this.gen) fail();
        }
      })();
    });
  }
}
