// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type VodOptions, VodPlayback, type VodState } from "@/lib/vod-playback";

const restoreSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/session", () => ({ restoreSession }));

const lib = vi.hoisted(() => {
  class FakeHls {
    static all: FakeHls[] = [];
    static supported = true;
    static isSupported = () => FakeHls.supported;
    static Events = { MANIFEST_PARSED: "parsed", FRAG_LOADING: "loading", FRAG_BUFFERED: "buffered", ERROR: "error" };
    static ErrorDetails = { LEVEL_EMPTY_ERROR: "empty" };
    static ErrorTypes = { NETWORK_ERROR: "network", MEDIA_ERROR: "media" };
    handlers: Record<string, (e: string, data: unknown) => void> = {};
    url = "";
    destroyed = false;
    resumed = 0;
    constructor(readonly config: { startPosition: number }) {
      FakeHls.all.push(this);
    }
    on(type: string, f: (e: string, data: unknown) => void) {
      this.handlers[type] = f;
    }
    loadSource(url: string) {
      this.url = url;
    }
    attachMedia() {}
    stopLoad() {}
    loads = 0;
    startLoad() {
      this.loads++;
    }
    arrived(end: number) {
      this.handlers.buffered("", { frag: { end } });
    }
    resumeBuffering() {
      this.resumed++;
    }
    destroy() {
      this.destroyed = true;
    }
    parsed() {
      this.handlers.parsed("", {});
    }
    fails(type: "network" | "media", code?: number, details?: string) {
      this.handlers.error("", { fatal: true, type, details, response: { code } });
    }
  }
  return { FakeHls };
});
vi.mock("hls.js", () => ({ default: lib.FakeHls }));
const { FakeHls } = lib;

let video: HTMLVideoElement;
let states: VodState[];
let playback: VodPlayback;
let refuse: (muted: boolean) => boolean;
let media: { paused: boolean; time: number; ready: number; buffered: [number, number][]; native: string; ended: boolean };
let visible: boolean;
let reachable: boolean;

const state = () => states.at(-1)!;
const player = () => FakeHls.all.at(-1)!;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function open(options: Partial<VodOptions> = {}) {
  playback = new VodPlayback(video, { source: () => "/vod/x", onState: (s) => states.push(s), ...options });
  await pass(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeHls.all = [];
  FakeHls.supported = true;
  states = [];
  visible = true;
  reachable = true;
  vi.stubGlobal("fetch", async () => {
    if (!reachable) throw new TypeError("Load failed");
    return new Response(null, { status: 204 });
  });
  refuse = () => false;
  restoreSession.mockReset();
  media = { paused: true, time: 0, ready: 0, buffered: [], native: "", ended: false };
  video = document.createElement("video");
  video.muted = true;
  Object.defineProperties(video, {
    paused: { get: () => media.paused },
    ended: { get: () => media.ended },
    duration: { get: () => 60 },
    readyState: { get: () => media.ready },
    currentTime: { get: () => media.time, set: (t) => (media.time = t) },
    buffered: {
      get: () => ({ length: media.buffered.length, start: (i: number) => media.buffered[i][0], end: (i: number) => media.buffered[i][1] }),
    },
  });
  video.load = () => {};
  video.canPlayType = () => media.native as CanPlayTypeResult;
  video.pause = () => {
    media.paused = true;
    video.dispatchEvent(new Event("pause"));
  };
  video.play = async () => {
    if (refuse(video.muted)) throw new DOMException("no", "NotAllowedError");
    media.paused = false;
    video.dispatchEvent(new Event("play"));
  };
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (visible ? "visible" : "hidden"));
});
afterEach(() => {
  playback.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("playing a clip or recording", () => {
  it("plays short pieces as soon as the playlist is there", async () => {
    await open();
    expect(state().phase).toBe("loading");
    expect(player().url).toBe("/vod/x/index.m3u8?short");
    player().parsed();
    await pass(0);
    expect(state().phase).toBe("ready");
    expect(media.paused).toBe(false);
  });

  it("keeps looking for more at the end of an event that is still going on", async () => {
    let lengths = [60];
    vi.stubGlobal("fetch", async () => new Response(lengths.map((s) => `#EXTINF:${s},\nx\n`).join("")));
    await open({ mayGrow: () => true });
    player().parsed();
    media.time = 60;
    media.ended = true;
    video.dispatchEvent(new Event("ended"));
    await pass(9000);
    expect(FakeHls.all).toHaveLength(1);
    lengths = [60, 10];
    await pass(4000);
    expect(FakeHls.all).toHaveLength(2);
    expect(player().config.startPosition).toBe(60);
  });

  describe("with a longer stretch in reserve", () => {
    const fallback = async () => ({ source: "/vod/wide", startAt: 25 });

    it("goes over to it when the server keeps refusing, at the same moment", async () => {
      await open({ fallback });
      player().fails("network", 502);
      await pass(500);
      expect(player().url).toBe("/vod/x/index.m3u8?short");
      player().fails("network", 502);
      await pass(0);
      expect(player().url).toBe("/vod/wide/index.m3u8?short");
      expect(player().config.startPosition).toBe(25);
      player().parsed();
      expect(state().phase).toBe("ready");
    });

    it("goes over to it at once when there is nothing in the first", async () => {
      await open({ fallback });
      player().fails("network", 200, "empty");
      await pass(0);
      expect(player().url).toBe("/vod/wide/index.m3u8?short");
    });

    it("comes to an end when that is refused too", async () => {
      await open({ fallback });
      for (let i = 0; i < 6 && state().phase !== "failed"; i++) {
        player().fails("network", 502);
        await pass(3000);
      }
      expect(state()).toMatchObject({ phase: "failed", problem: "server" });
    });

    it("blames the server when there is no other stretch", async () => {
      await open({ fallback: async () => null });
      player().fails("network", 502);
      await pass(500);
      player().fails("network", 502);
      await pass(0);
      expect(state()).toMatchObject({ phase: "failed", problem: "server" });
    });

    it("doesn't blame the server for a recording that is gone", async () => {
      await open({ fallback });
      player().fails("network", 404);
      expect(state()).toMatchObject({ phase: "failed", problem: "missing" });
      expect(FakeHls.all).toHaveLength(1);
    });
  });

  it("says that a recording with nothing in it is gone", async () => {
    await open();
    player().fails("network", 200, "empty");
    expect(state()).toMatchObject({ phase: "failed", problem: "missing" });
  });

  it("says at once that a recording is gone", async () => {
    await open();
    player().fails("network", 404);
    expect(state()).toMatchObject({ phase: "failed", problem: "missing" });
    await pass(60000);
    expect(FakeHls.all).toHaveLength(1);
  });

  it("waits for a recording that is still being saved, but not forever", async () => {
    await open({ mayGrow: () => true });
    player().fails("network", 404);
    expect(state()).toMatchObject({ phase: "loading", saving: true });
    await pass(2000);
    expect(FakeHls.all).toHaveLength(2);
    for (let i = 0; i < 60 && state().phase !== "failed"; i++) {
      player().fails("network", 404);
      await pass(2000);
    }
    expect(state()).toMatchObject({ phase: "failed", problem: "missing" });
  });

  it("gives up on a server that keeps failing, and starts over on request", async () => {
    await open();
    for (let i = 0; i < 4; i++) {
      expect(state().phase).toBe("loading");
      player().fails("network", 500);
      await pass(3000);
    }
    expect(state()).toMatchObject({ phase: "failed", problem: "server" });
    const tries = FakeHls.all.length;
    playback.retry();
    await pass(0);
    expect(state().phase).toBe("loading");
    expect(FakeHls.all).toHaveLength(tries + 1);
  });

  it("ends a wait in which nothing happens at all", async () => {
    await open();
    await pass(9000);
    expect(state().slow).toBe(true);
    await pass(40000);
    expect(state()).toMatchObject({ phase: "failed", problem: "connection" });
  });

  it("goes over to whole pieces, then to the browser's own player, then says so", async () => {
    media.native = "maybe";
    await open();
    media.time = 7;
    player().fails("media");
    await pass(0);
    expect(player().url).toContain("?short"); // once more the same way
    expect(player().config.startPosition).toBe(7);
    player().fails("media");
    await pass(0);
    expect(player().url).toBe("/vod/x/index.m3u8");
    player().fails("media");
    await pass(0);
    expect(video.src).toContain("/vod/x/master.m3u8");
    Object.defineProperty(video, "error", { get: () => ({ code: 4 }) });
    video.dispatchEvent(new Event("error"));
    expect(state()).toMatchObject({ phase: "failed", problem: "unplayable" });
  });

  it("changes the method when video arrives but doesn't show", async () => {
    await open();
    player().parsed();
    media.buffered = [[0, 5]];
    await pass(7000);
    await pass(7000);
    expect(player().url).toBe("/vod/x/index.m3u8");
  });

  it("renews an expired login once", async () => {
    restoreSession.mockResolvedValue(true);
    await open();
    player().fails("network", 401);
    await pass(0);
    expect(FakeHls.all).toHaveLength(2);
    player().fails("network", 401);
    await pass(0);
    expect(state()).toMatchObject({ phase: "failed", problem: "signed-out" });
  });

  it("starts without sound if the browser refuses it, and asks for a tap if it refuses that too", async () => {
    refuse = (muted) => !muted;
    await open({ sound: true });
    player().parsed();
    await pass(0);
    expect(video.muted).toBe(true);
    expect(media.paused).toBe(false);

    playback.destroy();
    media.paused = true;
    refuse = () => true;
    await open();
    player().parsed();
    await pass(0);
    expect(state().needsTap).toBe(true);
    await pass(60000);
    expect(state().phase).toBe("ready"); // waiting for a tap is no failure
    refuse = () => false;
    playback.play();
    await pass(0);
    expect(state().needsTap).toBe(false);
  });

  it("makes the library load again after a jump, which iPhones hold back", async () => {
    await open();
    const before = player().resumed;
    video.dispatchEvent(new Event("seeking"));
    expect(player().resumed).toBe(before + 1);
  });

  it("collects a stretch of video when the connection is slower than the camera", async () => {
    await open();
    player().parsed();
    await pass(0);
    media.time = 5;
    media.buffered = [[0, 5]];
    video.dispatchEvent(new Event("waiting"));
    expect(media.paused).toBe(true);
    media.buffered = [[0, 6]];
    await pass(1000);
    expect(media.paused).toBe(true);
    media.buffered = [[0, 8.5]];
    await pass(1000);
    expect(media.paused).toBe(false);
  });

  it("goes on where it was after the app was away", async () => {
    await open();
    player().parsed();
    await pass(0);
    media.time = 12;
    visible = false;
    document.dispatchEvent(new Event("visibilitychange"));
    video.pause();
    player().fails("network", 0);
    await pass(60000);
    expect(state().phase).toBe("ready");
    visible = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(0);
    expect(player().config.startPosition).toBe(12);
    player().parsed();
    await pass(0);
    expect(media.paused).toBe(false);
  });

  it("stays paused after the app was away if it was paused before", async () => {
    await open();
    player().parsed();
    await pass(0);
    video.pause();
    visible = false;
    document.dispatchEvent(new Event("visibilitychange"));
    visible = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(0);
    expect(media.paused).toBe(true);
  });

  /** Restarts get the same video again, up to the same point */
  async function failsAt(end: number, code: number) {
    player().parsed();
    await pass(0);
    media.time = end - 1;
    media.buffered = [[0, end]];
    player().arrived(end);
    player().fails("network", code);
    await pass(3000);
  }

  it("ends when the server stops at the same point again and again", async () => {
    await open();
    for (let i = 0; i < 8 && state().phase !== "failed"; i++) await failsAt(8, 504);
    expect(state()).toMatchObject({ phase: "failed", problem: "server" });
    expect(FakeHls.all.length).toBeLessThan(5);
  });

  it("goes on as long as every restart gets further, and counts anew after a jump", async () => {
    await open();
    for (let i = 1; i < 10; i++) await failsAt(8 * i, 500);
    expect(state().phase).not.toBe("failed");
    for (let i = 0; i < 2; i++) await failsAt(72, 500);
    media.time = 10;
    video.dispatchEvent(new Event("seeking"));
    for (let i = 0; i < 2; i++) await failsAt(11, 500);
    expect(state().phase).not.toBe("failed");
  });

  it("plays what it has while the connection is gone, and keeps asking for more", async () => {
    await open();
    player().parsed();
    await pass(0);
    media.time = 5;
    media.ready = 4;
    media.buffered = [[0, 25]];
    reachable = false;
    player().fails("network", 0);
    await pass(2000);
    expect(FakeHls.all).toHaveLength(1);
    expect(player().loads).toBe(1);
    expect(media.paused).toBe(false);
  });

  async function loseConnection() {
    await open();
    player().parsed();
    await pass(0);
    media.time = 5;
    reachable = false;
    for (let i = 0; i < 4; i++) {
      player().fails("network", 0);
      await pass(3000);
    }
    expect(state()).toMatchObject({ phase: "failed", problem: "connection" });
  }

  it("goes on by itself when the server can be reached again, without any event", async () => {
    await loseConnection();
    await pass(30000);
    expect(state().phase).toBe("failed");
    reachable = true;
    await pass(2000);
    expect(state().phase).toBe("loading");
    expect(player().config.startPosition).toBe(5);
  });

  it("goes on when the browser says it is online", async () => {
    await loseConnection();
    window.dispatchEvent(new Event("online"));
    await pass(0);
    expect(state().phase).toBe("loading");
  });

  it("doesn't start over by itself when the connection was never gone", async () => {
    await open();
    for (let i = 0; i < 4; i++) {
      player().fails("network", 0);
      await pass(3000);
    }
    expect(state().phase).toBe("failed");
    await pass(60000);
    expect(state().phase).toBe("failed");
  });

  it("leaves the sound on for the tap that starts it, whichever button that is", async () => {
    refuse = () => true;
    await open({ sound: true });
    player().parsed();
    await pass(0);
    expect(state().needsTap).toBe(true);
    expect(video.muted).toBe(false);
  });

  it("collects a short stretch again after a jump", async () => {
    await open();
    player().parsed();
    const dry = async (at: number) => {
      media.paused = false;
      media.time = at;
      media.buffered = [[0, at]];
      video.dispatchEvent(new Event("waiting"));
      media.buffered = [[0, at + 3.5]];
      await pass(1000);
      return media.paused;
    };
    expect(await dry(5)).toBe(false);
    expect(await dry(9)).toBe(true); // now it wants more than that
    media.time = 40;
    video.dispatchEvent(new Event("seeking"));
    expect(await dry(41)).toBe(false);
  });
});
