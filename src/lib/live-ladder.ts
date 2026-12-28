// The rules are those of Frigate's web app (LiveCameraView.tsx,
// LiveDashboardView.tsx and use-auto-live-stream.ts; MIT License, Copyright (c)
// 2026 Frigate, Inc.), see THIRD_PARTY_NOTICES.md.

import { LiveStreamGovernor } from "@/lib/live-stream-governor";
import type { LiveHealthSample, LivePlayerError, LivePlayerMode } from "@/types/live-player";

const NEW_CONNECTION_MS = 60_000;

export interface LiveChoice {
  mode: LivePlayerMode;
  /** go2rtc's name of the stream; jsmpeg plays the camera instead */
  stream: string;
  /**
   * The player before this one still has a picture. It stays on the screen
   * until this one has its own.
   */
  keep?: true;
}

/**
 * Which player shows a camera, and which of its streams.
 *
 * It starts with the browser's video player (MSE) on the main stream. If the
 * browser can't decode that, WebRTC gets a try, which uses another decoder.
 * If the connection can't keep up, the sub stream comes next, and a minute
 * later the main one again. jsmpeg is what is left when nothing else works.
 *
 * One per camera for as long as the app is open, so that a camera opened again
 * goes on with what worked.
 */
export class LiveLadder {
  private readonly governor: LiveStreamGovernor;
  private readonly listeners = new Set<() => void>();
  private cannotDecode = false;
  private noWebRtc = false;
  /** The browser doesn't play a video by itself, and it can't be drawn either */
  private notAllowed = false;
  /** Everything failed: jsmpeg until the next reset */
  private stuck = false;
  private choice: LiveChoice;
  private readonly start: LiveChoice;

  constructor(
    readonly streams: string[],
    private readonly mseSupported: boolean,
    private readonly webRtcSupported: boolean,
    now?: () => number,
  ) {
    this.governor = new LiveStreamGovernor(streams.length + 1, now);
    this.governor.subscribe(this.update);
    this.choice = this.choose();
    this.start = { mode: "mse", stream: streams[0] };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): LiveChoice => this.choice;

  /** What the server puts on the page, where nothing is known of the browser. */
  getServerSnapshot = (): LiveChoice => this.start;

  /** The player gave up. `cameraOnline` is what the server says about it. */
  failed(error: LivePlayerError, cameraOnline: boolean, stillShown = false): void {
    if (this.choice.mode === "webrtc") {
      this.noWebRtc = true;
    } else if (error === "not-allowed") {
      // Nothing is wrong with the stream or the connection. WebRTC may be
      // allowed, since the browser counts that as a call.
      this.notAllowed = true;
    } else if (error === "mse-decode" && this.webRtcSupported && !this.noWebRtc) {
      this.cannotDecode = true;
    } else if (!this.governor.playerError(error, cameraOnline)) {
      this.stuck = true;
    }
    this.change(stillShown);
  }

  sample(sample: LiveHealthSample): void {
    this.governor.sample(sample);
  }

  /** Once a second while the camera is on the screen. */
  tick(): void {
    if (!this.stuck && !this.cannotDecode) this.governor.tick();
  }

  /** The user touched the screen, after which the browser allows more. */
  touched = (): void => {
    if (!this.notAllowed || this.choice.mode !== "jsmpeg") return;
    this.notAllowed = false;
    this.noWebRtc = false;
    this.change(true);
  };

  /** The app went to the background, or the camera off the screen. */
  pause(): void {
    this.governor.resetHistory();
  }

  /** ...and came back. After a while the connection may be another one. */
  resume(awayMs: number): void {
    this.stuck = false;
    this.noWebRtc = false;
    this.notAllowed = false;
    if (awayMs > NEW_CONNECTION_MS) this.governor.reset();
    else this.governor.resetHistory();
    this.update();
  }

  /**
   * Start over from the top, but leave out what this browser can't decode:
   * that is still so.
   */
  reset(): void {
    this.resume(Infinity);
  }

  private choose(): LiveChoice {
    const { rung } = this.governor.getSnapshot();
    const { streams } = this;
    const stream = streams[Math.min(rung, streams.length - 1)];
    if (this.stuck) return { mode: "jsmpeg", stream };
    if (this.cannotDecode || this.notAllowed || !this.mseSupported) {
      const usable = this.webRtcSupported && !this.noWebRtc;
      return { mode: usable ? "webrtc" : "jsmpeg", stream: streams[0] };
    }
    return { mode: rung === streams.length ? "jsmpeg" : "mse", stream };
  }

  private update = (): void => this.change(false);

  private change(keep: boolean): void {
    const next = this.choose();
    if (next.mode === this.choice.mode && next.stream === this.choice.stream) return;
    this.choice = keep ? { ...next, keep } : next;
    for (const listener of this.listeners) listener();
  }
}

const ladders = new Map<string, LiveLadder>();

/** The ladder of a camera. On the server, one that only serves to start with. */
export function liveLadder(camera: string, hasSubStream: boolean): LiveLadder {
  // See frigate-config-gen.ts for the names
  const streams = hasSubStream ? [camera, `${camera}_sub`] : [camera];
  if (typeof window === "undefined") return new LiveLadder(streams, true, true);
  const key = streams.join("|");
  let ladder = ladders.get(key);
  if (!ladder) {
    ladder = new LiveLadder(
      streams,
      "MediaSource" in window || "ManagedMediaSource" in window,
      "RTCPeerConnection" in window,
    );
    ladders.set(key, ladder);
  }
  return ladder;
}
