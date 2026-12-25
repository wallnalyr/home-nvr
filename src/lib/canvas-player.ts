/**
 * Plays live video on a canvas with WebCodecs.
 *
 * This is the quickest way to get from the relay's backlog to a live
 * picture: frames are decoded straight through and shown, with none of a
 * media element's buffering. It also needs no autoplay permission, which
 * iOS refuses to a <video> fed by MediaSource in some states (notably Low
 * Power Mode). Picture only — a <video> takes over afterwards for sound and
 * smooth, battery-friendly playback (see stream-session.ts).
 */

import {
  avcSets,
  fragmentPayload,
  fragmentStartsWithKeyframe,
  fragmentTiming,
  nalUnits,
  trackTimescales,
  videoDescription,
  videoTrackId,
} from "@/lib/fmp4";
import { FrameChain } from "@/lib/h264-chain";
import { contrastOf, lookAt } from "@/lib/picture-check";
import type { FeedSink } from "@/lib/relay-feed";

// Decoder this many frames behind outside start-up: skip to a keyframe
const MAX_DECODE_QUEUE = 180;

// While more than this is still waiting to be decoded, the frames coming out
// are the opening backlog — painting them only delays getting to live
const CATCHING_UP_QUEUE = 3;

// Frames that are one flat color, for this long, are no picture
const FLAT_MS = 1000;

// Video since the last keyframe, kept to start the decoder afresh; without it
// that has to wait for the next keyframe
const MAX_KEPT_BYTES = 12 * 1024 * 1024;

// How often to compare the picture with the last keyframe's
const COMPARE_MS = 250;
// Losing this much of its contrast isn't the scene changing, most likely
const WASHED_OUT = 0.35;
const MIN_COMPARABLE = 8;

// The last good picture stays this long when frames are missing
const HOLD_MS = 3000;

export function canPlayOnCanvas(): boolean {
  return typeof VideoDecoder !== "undefined" && typeof EncodedVideoChunk !== "undefined";
}

export class CanvasPlayer implements FeedSink {
  private decoder: VideoDecoder | null = null;
  private track: number | null = null;
  private scale = 90000;
  private config: VideoDecoderConfig | null = null;
  private waitForKey = true;
  private readonly chain = new FrameChain();
  /** What was decoded since the last keyframe, to go over it again */
  private kept: EncodedVideoChunk[] | null = null;
  private keptBytes = 0;
  /** The decoder may have lost what it knew (see onVisibility) */
  private stale = false;
  private keyTime: number | null = null;
  private keyContrast = 0;
  private comparedAt = 0;
  private wentOver = false;
  private latest: VideoFrame | null = null;
  private raf = 0;
  private closed = false;
  /** When a new frame was last painted (ms epoch) */
  lastPaintAt = 0;
  private decodingSince: number | null = null;
  private decoded = false;
  private flatSince: number | null = null;

  /** Given video for this long, the decoder has not returned a single frame */
  gotNothingFor(ms: number): boolean {
    return !this.decoded && this.decodingSince !== null && Date.now() - this.decodingSince > ms;
  }

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly onFirstPaint: () => void,
    /** Stopped for good: the stream ended, or the decoder can't play it */
    private readonly onStop: (reason: "ended" | "error" | "flat") => void,
    /** Holds painting back while false (video that isn't live yet) */
    private readonly canShow: () => boolean = () => true,
  ) {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
  }

  onInit(mime: string, init: Uint8Array<ArrayBuffer>): void {
    const codec = /(?:avc1|hvc1|hev1)[^",;\s]*/.exec(mime)?.[0];
    const description = videoDescription(init);
    this.track = videoTrackId(init);
    if (!codec || !description || this.track === null) return this.fail();
    this.scale = trackTimescales(init).get(this.track) ?? 90000;
    this.config = { codec, description, optimizeForLatency: true };
    this.chain.setFormat(codec.startsWith("avc1") ? avcSets(description) : []);
    this.kept = null;
    this.waitForKey = true;
    this.setUp();
  }

  /** A fresh decoder; it needs a keyframe first. */
  private setUp(): void {
    if (!this.config) return;
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (decoder !== this.decoder) return frame.close();
          this.decoded = true;
          this.onFrame(frame);
        },
        error: () => {
          if (decoder !== this.decoder) return;
          if (this.brokenSince === null) return this.fail();
          this.waitForKey = true; // no wonder
          this.setUp();
        },
      });
      this.decoder = decoder;
      decoder.configure(this.config);
    } catch {
      this.fail();
    }
  }

  /**
   * Start the decoder over from the last keyframe. What is on the canvas stays
   * until that has caught up with live, which takes a moment.
   */
  private goOver(): void {
    this.stale = false;
    this.setUp();
    if (!this.kept) {
      this.waitForKey = true;
      return;
    }
    for (const chunk of this.kept) this.decode(chunk);
  }

  /**
   * iOS takes the decoder's memory away from an app in the background. The
   * decoder doesn't say so: it goes on with the next frame, on top of nothing.
   */
  private onVisibility = (): void => {
    this.stale = document.visibilityState === "hidden";
    if (!this.stale && !this.closed && this.decoder) this.goOver();
  };

  /**
   * Since when the picture is wrong, because frames before it are missing (ms
   * epoch). The last good one stays, but not for as long as it can take some
   * cameras to send a keyframe: then a smeared picture tells more than an old
   * one. Either way it isn't live.
   */
  brokenSince: number | null = null;
  private brokenFrom: number | null = null;

  onFragment(data: Uint8Array<ArrayBuffer>): void {
    if (this.closed || !this.decoder || this.track === null) return;
    const key = fragmentStartsWithKeyframe(data, this.track);
    if (key === null) return; // audio
    if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE && !key) this.waitForKey = true;
    if (this.waitForKey && !key) return;
    const timing = fragmentTiming(data);
    const payload = fragmentPayload(data);
    if (!timing || !payload || timing.samples !== 1) return this.fail();
    // If something is missing, the picture is wrong until the next keyframe
    const timestamp = Math.round((timing.decodeTime / this.scale) * 1e6);
    if (this.chain.next(nalUnits(payload))) {
      this.brokenSince = null;
    } else if (this.brokenSince === null) {
      this.brokenSince = Date.now();
      this.brokenFrom = timestamp;
    }
    this.waitForKey = false;
    const chunk = new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: payload });
    if (key) {
      this.kept = [];
      this.keptBytes = 0;
      this.keyTime = timestamp;
      this.wentOver = false;
    }
    this.kept?.push(chunk);
    this.keptBytes += payload.length;
    if (this.keptBytes > MAX_KEPT_BYTES) this.kept = null;
    if (!this.stale) this.decode(chunk);
  }

  private decode(chunk: EncodedVideoChunk): void {
    this.decodingSince ??= Date.now();
    try {
      this.decoder?.decode(chunk);
    } catch {
      this.fail();
    }
  }

  onEnd(): void {
    if (!this.closed) this.onStop("ended");
  }

  close(): void {
    this.closed = true;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    this.kept = null;
    cancelAnimationFrame(this.raf);
    this.latest?.close();
    this.latest = null;
    try {
      if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* ignore */
    }
    this.decoder = null;
  }

  /**
   * Whether a frame had better not be shown, because it builds on something
   * the decoder doesn't have.
   */
  private unfit(frame: VideoFrame): boolean {
    const { timestamp } = frame;
    const now = Date.now();
    if (timestamp === this.keyTime) {
      this.keyContrast = contrastOf(frame) ?? 0;
      this.comparedAt = now;
      return false;
    }
    const faded = () => {
      const contrast = contrastOf(frame);
      return (
        contrast !== null &&
        this.keyContrast >= MIN_COMPARABLE &&
        contrast < this.keyContrast * WASHED_OUT
      );
    };
    // Between a gap and the next keyframe
    const { brokenFrom, keyTime } = this;
    if (brokenFrom !== null && timestamp >= brokenFrom && !(keyTime! > brokenFrom && timestamp > keyTime!)) {
      return this.brokenSince === null || now - this.brokenSince < HOLD_MS || faded();
    }
    // Nothing is missing, but the picture went close to one flat grey: the
    // decoder lost the keyframe. Or the lights went out, so this only goes
    // over the video since the keyframe once more: that will show the same.
    if (this.wentOver || now - this.comparedAt < COMPARE_MS) return false;
    this.comparedAt = now;
    if (!faded()) return false;
    this.wentOver = true;
    this.goOver();
    return true;
  }

  private onFrame(frame: VideoFrame): void {
    const catchingUp = (this.decoder?.decodeQueueSize ?? 0) > CATCHING_UP_QUEUE;
    if (this.closed || this.unfit(frame) || catchingUp || (this.lastPaintAt === 0 && !this.canShow())) {
      return frame.close();
    }
    this.latest?.close();
    this.latest = frame;
    if (!this.raf) this.raf = requestAnimationFrame(this.paint);
  }

  private paint = (): void => {
    this.raf = 0;
    const frame = this.latest;
    if (!frame || this.closed) return;
    this.latest = null;
    const { canvas } = this;
    if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
    if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
    canvas.getContext("2d")?.drawImage(frame, 0, 0, canvas.width, canvas.height);
    frame.close();
    if (this.lastPaintAt === 0 && lookAt(canvas) === "flat") {
      this.flatSince ??= Date.now();
      if (Date.now() - this.flatSince > FLAT_MS) this.onStop("flat");
      return;
    }
    const first = this.lastPaintAt === 0;
    this.lastPaintAt = Date.now();
    if (first) this.onFirstPaint();
  };

  private fail(): void {
    if (!this.closed) this.onStop("error");
  }
}
