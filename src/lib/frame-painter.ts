import {
  correctInit,
  Fmp4Splitter,
  fragmentPayload,
  fragmentStartsWithKeyframe,
  fragmentTiming,
  parameterSets,
  trackTimescales,
  videoDescription,
  videoTrackId,
} from "@/lib/fmp4";

// The decoder this many frames behind: skip to the next keyframe
const MAX_QUEUE = 180;
// With more than this left to decode, what comes out is still the backlog
// that go2rtc sends first. Showing it would only delay getting to live.
const CATCHING_UP = 3;
// Given video for this long without returning a picture, it won't anymore
const NOTHING_MS = 4000;
const MAX_ERRORS = 3;
// Of the video kept for the browser's player, see `recent`
const MAX_RECENT_BYTES = 24 * 1024 * 1024;

export function canPaintFrames(): boolean {
  return typeof VideoDecoder !== "undefined" && typeof EncodedVideoChunk !== "undefined";
}

/**
 * Draws the video that go2rtc sends for the browser's video player, frame by
 * frame, on a canvas. No browser asks for a touch before that, unlike before
 * playing a video. Same stream and quality, but without its sound.
 */
export class FramePainter {
  /** How far the video goes that came in, in seconds */
  mediaEnd = 0;
  private readonly splitter = new Fmp4Splitter();
  private init: Uint8Array | null = null;
  private codec: string | null;
  private readonly units: Uint8Array[] = [];
  private unitBytes = 0;
  private track = 0;
  private scale = 90000;
  private config: VideoDecoderConfig | null = null;
  private decoder: VideoDecoder | null = null;
  private waitForKey = true;
  private latest: VideoFrame | null = null;
  private raf = 0;
  private painted = false;
  private errors = 0;
  private nothingTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    /** What go2rtc says it sends: video/mp4; codecs="..." */
    mime: string,
    private readonly onPicture: () => void,
    private readonly onFail: () => void,
  ) {
    this.codec = /(?:avc1|hvc1|hev1)[^",;\s]*/.exec(mime)?.[0] ?? null;
  }

  push(data: ArrayBufferLike): void {
    if (this.closed) return;
    try {
      for (const unit of this.splitter.push(new Uint8Array(data))) {
        if (videoTrackId(unit) !== null) this.describe(unit);
        else this.keep(unit);
      }
    } catch {
      this.fail();
    }
  }

  /**
   * All that came since the last keyframe: what another player needs to start
   * with the picture of right now. Null if there is no keyframe to start with.
   */
  recent(): Uint8Array[] | null {
    return this.units.length > 0 ? [...this.units] : null;
  }

  close(): void {
    this.closed = true;
    this.forget();
    clearTimeout(this.nothingTimer);
    cancelAnimationFrame(this.raf);
    this.latest?.close();
    this.latest = null;
    this.stopDecoder();
  }

  private keep(fragment: Uint8Array): void {
    const key = fragmentStartsWithKeyframe(fragment, this.track);
    if (key || this.unitBytes > MAX_RECENT_BYTES) this.forget();
    if (key || this.units.length > 0) {
      this.units.push(fragment);
      this.unitBytes += fragment.length;
    }
    this.frame(fragment, key);
  }

  private forget(): void {
    this.units.length = 0;
    this.unitBytes = 0;
  }

  private describe(init: Uint8Array): void {
    this.init = init;
    this.track = videoTrackId(init)!;
    this.scale = trackTimescales(init).get(this.track) ?? this.scale;
    const description = videoDescription(init);
    if (!this.codec || !description) return this.fail();
    this.config = { codec: this.codec, description, optimizeForLatency: true };
    this.startDecoder();
  }

  private startDecoder(): void {
    if (!this.config) return;
    this.stopDecoder();
    this.waitForKey = true;
    const decoder = new VideoDecoder({
      output: (frame) => {
        if (decoder === this.decoder) this.show(frame);
        else frame.close();
      },
      error: () => {
        if (decoder !== this.decoder) return;
        // One broken frame: go on from the next keyframe
        if (++this.errors >= MAX_ERRORS) return this.fail();
        this.startDecoder();
      },
    });
    this.decoder = decoder;
    decoder.configure(this.config);
  }

  private stopDecoder(): void {
    const { decoder } = this;
    this.decoder = null;
    if (decoder && decoder.state !== "closed") decoder.close();
  }

  private frame(fragment: Uint8Array, key: boolean | null): void {
    if (key === null) return; // sound
    const timing = fragmentTiming(fragment);
    const data = fragmentPayload(fragment);
    // go2rtc puts every frame in a fragment of its own
    if (!timing || !data || timing.samples !== 1) return this.fail();
    this.mediaEnd = timing.decodeTime / this.scale;
    if (key) this.correct(fragment);
    if (!this.decoder) return;
    if (this.decoder.decodeQueueSize > MAX_QUEUE) this.waitForKey = true;
    if (this.waitForKey && !key) return;
    this.waitForKey = false;
    if (!this.painted) this.nothingTimer ??= setTimeout(() => this.fail(), NOTHING_MS);
    this.decoder.decode(
      new EncodedVideoChunk({
        type: key ? "key" : "delta",
        timestamp: Math.round(this.mediaEnd * 1e6),
        data,
      }),
    );
  }

  /** Some cameras send other video than go2rtc's description says. */
  private correct(keyframe: Uint8Array): void {
    if (!this.init || !this.codec) return;
    const sets = parameterSets(keyframe, !this.codec.startsWith("avc1"));
    const corrected = correctInit(this.init, sets);
    if (!corrected) return;
    this.codec = corrected.codec;
    this.describe(corrected.init);
  }

  private show(frame: VideoFrame): void {
    if (this.closed || (this.decoder?.decodeQueueSize ?? 0) > CATCHING_UP) return frame.close();
    this.latest?.close();
    this.latest = frame;
    if (!this.raf) this.raf = requestAnimationFrame(this.paint);
  }

  private paint = (): void => {
    this.raf = 0;
    const { latest: frame, canvas } = this;
    this.latest = null;
    if (!frame) return;
    if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
    if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
    canvas.getContext("2d")?.drawImage(frame, 0, 0, canvas.width, canvas.height);
    frame.close();
    this.errors = 0;
    if (this.painted) return;
    this.painted = true;
    clearTimeout(this.nothingTimer);
    this.onPicture();
  };

  private fail(): void {
    if (this.closed) return;
    this.close();
    this.onFail();
  }
}
