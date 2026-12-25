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
  fragmentPayload,
  fragmentStartsWithKeyframe,
  fragmentTiming,
  trackTimescales,
  videoDescription,
  videoTrackId,
} from "@/lib/fmp4";
import { lookAt } from "@/lib/picture-check";
import type { FeedSink } from "@/lib/relay-feed";

// Decoder this many frames behind outside start-up: skip to a keyframe
const MAX_DECODE_QUEUE = 180;

// While more than this is still waiting to be decoded, the frames coming out
// are the opening backlog — painting them only delays getting to live
const CATCHING_UP_QUEUE = 3;

// Frames that are one flat color, for this long, are no picture
const FLAT_MS = 1000;

export function canPlayOnCanvas(): boolean {
  return typeof VideoDecoder !== "undefined" && typeof EncodedVideoChunk !== "undefined";
}

export class CanvasPlayer implements FeedSink {
  private decoder: VideoDecoder | null = null;
  private track: number | null = null;
  private scale = 90000;
  private waitForKey = true;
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
  ) {}

  onInit(mime: string, init: Uint8Array<ArrayBuffer>): void {
    const codec = /(?:avc1|hvc1|hev1)[^",;\s]*/.exec(mime)?.[0];
    const description = videoDescription(init);
    this.track = videoTrackId(init);
    if (!codec || !description || this.track === null) return this.fail();
    this.scale = trackTimescales(init).get(this.track) ?? 90000;
    try {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          this.decoded = true;
          this.onFrame(frame);
        },
        error: () => this.fail(),
      });
      this.decoder.configure({ codec, description, optimizeForLatency: true });
    } catch {
      this.fail();
    }
  }

  onFragment(data: Uint8Array<ArrayBuffer>): void {
    if (this.closed || !this.decoder || this.track === null) return;
    const key = fragmentStartsWithKeyframe(data, this.track);
    if (key === null) return; // audio
    if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE && !key) this.waitForKey = true;
    if (this.waitForKey && !key) return;
    this.waitForKey = false;
    const timing = fragmentTiming(data);
    const payload = fragmentPayload(data);
    if (!timing || !payload || timing.samples !== 1) return this.fail();
    this.decodingSince ??= Date.now();
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: key ? "key" : "delta",
          timestamp: Math.round((timing.decodeTime / this.scale) * 1e6),
          data: payload,
        }),
      );
    } catch {
      this.fail();
    }
  }

  onEnd(): void {
    if (!this.closed) this.onStop("ended");
  }

  close(): void {
    this.closed = true;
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

  private onFrame(frame: VideoFrame): void {
    const catchingUp = (this.decoder?.decodeQueueSize ?? 0) > CATCHING_UP_QUEUE;
    if (this.closed || catchingUp || (this.lastPaintAt === 0 && !this.canShow())) {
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
