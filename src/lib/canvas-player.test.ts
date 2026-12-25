import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pps, slice, SPS } from "./h264-samples";

vi.mock("@/lib/picture-check", () => ({
  lookAt: () => "picture",
  contrastOf: (frame: { bad: boolean }) => (frame.bad ? 3 : 40),
}));
vi.mock("@/lib/fmp4", async (original) => ({
  ...(await original<object>()),
  // Fragments and descriptions here are plain objects
  videoTrackId: () => 1,
  trackTimescales: () => new Map([[1, 1000]]),
  videoDescription: (init: { description: Uint8Array }) => init.description,
  fragmentStartsWithKeyframe: (f: Fake) => (f.audio ? null : f.key),
  fragmentTiming: (f: Fake) => ({ track: 1, decodeTime: f.time, samples: 1 }),
  fragmentPayload: (f: Fake) => f.sample,
}));

import { CanvasPlayer } from "./canvas-player";

interface Fake {
  key: boolean;
  time: number;
  sample: Uint8Array;
  audio?: boolean;
}

/** Decodes like an iPhone: without its keyframe it carries on, badly. */
class PhoneDecoder {
  static all: PhoneDecoder[] = [];
  static configs: { description: Uint8Array }[] = [];
  state = "unconfigured";
  decodeQueueSize = 0;
  private hasKey = false;
  private expected = 0;
  constructor(private readonly on: { output: (f: unknown) => void }) {
    PhoneDecoder.all.push(this);
  }
  configure(config: { description: Uint8Array }) {
    this.state = "configured";
    PhoneDecoder.configs.push(config);
  }
  decode(chunk: { type: string; timestamp: number; n: number }) {
    if (chunk.type === "key") this.hasKey = true;
    else if (chunk.n !== this.expected && this.forgets()) this.hasKey = false;
    this.expected = (chunk.n + 1) % 16;
    this.decodeQueueSize++;
    const bad = !this.hasKey;
    queueMicrotask(() => {
      this.decodeQueueSize--;
      if (this.state !== "closed") {
        this.on.output({ bad, timestamp: chunk.timestamp, displayWidth: 640, displayHeight: 480, close() {} });
      }
    });
  }
  /** Whether a missing frame costs it the whole picture */
  forgets() {
    return true;
  }
  close() {
    this.state = "closed";
  }
  /** What iOS does to an app in the background */
  forget() {
    this.hasKey = false;
  }
}

const bytes = (parts: Uint8Array[]) => {
  const out: number[] = [];
  for (const p of parts) out.push(0, 0, p.length >> 8, p.length & 255, ...p);
  return new Uint8Array(out);
};
const frame = (n: number, time: number): Fake => {
  const key = n === 0;
  return Object.assign({ key, time, sample: bytes([slice(n, { key })]) });
};
const init = (qp = 0) => {
  const p = pps(qp);
  const description = [1, 77, 0, 22, 255, 0xe1, 0, SPS.length, ...SPS, 1, 0, p.length, ...p];
  return { description: new Uint8Array(description) } as never;
};

describe("CanvasPlayer", () => {
  let painted: { time: number; bad: boolean }[];
  let visibility: (state: string) => void;
  let player: CanvasPlayer;
  const stops: string[] = [];
  const feed = async (...frames: Fake[]) => {
    for (const f of frames) {
      player.onFragment(f as never);
      await Promise.resolve();
    }
  };
  const times = () => painted.map((p) => p.time);

  beforeEach(() => {
    vi.useFakeTimers();
    painted = [];
    stops.length = 0;
    PhoneDecoder.all = [];
    PhoneDecoder.configs = [];
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    visibility = (state) => {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event("visibilitychange"));
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("VideoDecoder", PhoneDecoder);
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        type: string;
        timestamp: number;
        n: number;
        constructor(c: { type: string; timestamp: number; data: Uint8Array }) {
          this.type = c.type;
          this.timestamp = c.timestamp;
          this.n = c.type === "key" ? 0 : numberOf(c.data);
        }
      },
    );
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => (f(), 0));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: (f: { timestamp: number; bad: boolean }) =>
          painted.push({ time: f.timestamp / 1000, bad: f.bad }),
      }),
    };
    player = new CanvasPlayer(canvas as never, () => {}, (why) => stops.push(why));
    player.onInit("video/mp4; codecs=\"avc1.4D0016\"", init());
  });
  afterEach(() => {
    player.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Frame numbers by sample, as the decoder sees them. */
  const numberOf = (data: Uint8Array) => {
    for (let n = 0; n < 16; n++) {
      if (bytes([slice(n)]).every((b, i) => b === data[i])) return n;
    }
    return -1;
  };

  const group = (count: number, at: number) =>
    Array.from({ length: count }, (_, i) => frame(i, at + i * 60));

  it("goes over the video since the keyframe when the app comes back from the background", async () => {
    await feed(...group(6, 0));
    visibility("hidden");
    PhoneDecoder.all[0].forget();
    await feed(frame(6, 360), frame(7, 420));
    visibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    await feed(frame(8, 480));
    expect(painted.some((p) => p.bad)).toBe(false);
    expect(times().at(-1)).toBe(480);
    expect(stops).toEqual([]);
  });

  it("notices a decoder that lost its keyframe by itself", async () => {
    await feed(...group(6, 0));
    PhoneDecoder.all[0].forget();
    vi.advanceTimersByTime(300);
    await feed(frame(6, 360), frame(7, 420), frame(8, 480));
    await vi.advanceTimersByTimeAsync(0);
    expect(PhoneDecoder.all).toHaveLength(2);
    expect(painted.some((p) => p.bad)).toBe(false);
    expect(times().at(-1)).toBe(480);
  });

  it("keeps the last good picture while frames are missing, and says so", async () => {
    const broken = group(10, 0);
    broken.splice(5, 1);
    await feed(...broken);
    expect(times().at(-1)).toBe(240);
    expect(player.brokenSince).not.toBeNull();
    await feed(...group(3, 600));
    expect(player.brokenSince).toBeNull();
    expect(times().at(-1)).toBe(720);
    expect(painted.some((p) => p.bad)).toBe(false);
  });

  it("never shows the grey of a missing keyframe, however long the next one takes", async () => {
    const broken = group(15, 0);
    broken.splice(5, 1);
    await feed(...broken);
    vi.advanceTimersByTime(4000);
    await feed(frame(15, 900));
    expect(times().at(-1)).toBe(240);
    expect(painted.some((p) => p.bad)).toBe(false);
  });

  it("shows what there is after a while if it only is a little wrong", async () => {
    const broken = group(15, 0);
    broken.splice(5, 1);
    vi.spyOn(PhoneDecoder.prototype, "forgets").mockReturnValue(false);
    await feed(...broken);
    expect(times().at(-1)).toBe(240);
    vi.advanceTimersByTime(4000);
    await feed(frame(15, 900));
    expect(times().at(-1)).toBe(900);
    expect(player.brokenSince).not.toBeNull();
  });

  it("starts nothing in the middle of a group", async () => {
    await feed(frame(3, 0), frame(4, 60));
    expect(painted).toEqual([]);
    await feed(...group(2, 120));
    expect(times()).toEqual([120, 180]);
  });

  it("takes on new parameters in the middle of the stream", async () => {
    await feed(...group(4, 0));
    player.onInit("video/mp4; codecs=\"avc1.4D0016\"", init(5));
    await feed(...group(4, 240));
    expect(PhoneDecoder.configs).toHaveLength(2);
    expect(PhoneDecoder.configs[1].description).not.toEqual(PhoneDecoder.configs[0].description);
    expect(PhoneDecoder.all[0].state).toBe("closed");
    expect(times().at(-1)).toBe(420);
    expect(painted.some((p) => p.bad)).toBe(false);
  });
});
