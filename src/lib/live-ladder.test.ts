import { beforeEach, describe, expect, it } from "vitest";
import { LiveLadder } from "./live-ladder";

let now = 0;
const ladder = (streams = ["cam", "cam_sub"], mse = true, webrtc = true) =>
  new LiveLadder(streams, mse, webrtc, () => now);
const behind = (l: LiveLadder, seconds: number) => {
  for (let i = 0; i < seconds; i++) {
    now += 1000;
    l.sample({ bytes: 1000, mediaSeconds: 0.5, wallSeconds: 1 });
  }
};
const fine = (l: LiveLadder, seconds: number) => {
  for (let i = 0; i < seconds; i++) {
    now += 1000;
    l.sample({ bytes: 1000, mediaSeconds: 1, wallSeconds: 1 });
    l.tick();
  }
};

describe("LiveLadder", () => {
  beforeEach(() => {
    now = 0;
  });

  it("starts with the video player on the main stream", () => {
    expect(ladder().getSnapshot()).toEqual({ mode: "mse", stream: "cam" });
  });

  it("goes to WebRTC when the browser can't decode, then to jsmpeg", () => {
    const l = ladder();
    l.failed("mse-decode", true);
    expect(l.getSnapshot()).toEqual({ mode: "webrtc", stream: "cam" });
    l.failed("stalled", true);
    expect(l.getSnapshot().mode).toBe("jsmpeg");
    fine(l, 200);
    expect(l.getSnapshot().mode).toBe("jsmpeg");
  });

  it("remembers what the browser can't decode, but tries WebRTC again", () => {
    const l = ladder();
    l.failed("mse-decode", true);
    l.failed("stalled", true);
    l.resume(5000);
    expect(l.getSnapshot()).toEqual({ mode: "webrtc", stream: "cam" });
    l.reset();
    expect(l.getSnapshot().mode).toBe("webrtc");
  });

  it("takes the sub stream on a slow connection, and the main one again later", () => {
    const l = ladder();
    behind(l, 9);
    expect(l.getSnapshot()).toEqual({ mode: "mse", stream: "cam_sub" });
    fine(l, 59);
    expect(l.getSnapshot().stream).toBe("cam_sub");
    fine(l, 2);
    expect(l.getSnapshot()).toEqual({ mode: "mse", stream: "cam" });
  });

  it("ends at jsmpeg when both streams stall, and climbs back", () => {
    const l = ladder();
    l.failed("stalled", true);
    l.failed("stalled", true);
    expect(l.getSnapshot().mode).toBe("jsmpeg");
    fine(l, 61);
    expect(l.getSnapshot()).toEqual({ mode: "mse", stream: "cam_sub" });
  });

  it("keeps the lower stream over a short absence, not over a long one", () => {
    const l = ladder();
    l.failed("stalled", true);
    l.resume(5000);
    expect(l.getSnapshot().stream).toBe("cam_sub");
    l.resume(120_000);
    expect(l.getSnapshot().stream).toBe("cam");
  });

  it("works without a sub stream, without MSE and without WebRTC", () => {
    const one = ladder(["cam"]);
    one.failed("stalled", true);
    expect(one.getSnapshot()).toEqual({ mode: "jsmpeg", stream: "cam" });
    expect(ladder(["cam"], false).getSnapshot().mode).toBe("webrtc");
    expect(ladder(["cam"], false, false).getSnapshot().mode).toBe("jsmpeg");
  });
});

describe("LiveLadder, when the browser doesn't play by itself", () => {
  it("never takes a lower quality for it, and starts over at the first touch", () => {
    const l = ladder();
    l.touched();
    expect(l.getSnapshot()).toEqual({ mode: "mse", stream: "cam" });
    l.failed("not-allowed", true);
    expect(l.getSnapshot()).toEqual({ mode: "webrtc", stream: "cam" });
    l.touched(); // it plays: leave it
    expect(l.getSnapshot().mode).toBe("webrtc");
    l.failed("stalled", true);
    expect(l.getSnapshot().mode).toBe("jsmpeg");
    l.touched();
    expect(l.getSnapshot()).toEqual({ mode: "mse", stream: "cam", keep: true });
  });

  it("asks again when the app comes back", () => {
    const l = ladder(["cam", "cam_sub"], true, false);
    l.failed("not-allowed", true);
    expect(l.getSnapshot().mode).toBe("jsmpeg");
    l.resume(1000);
    expect(l.getSnapshot()).toEqual({ mode: "mse", stream: "cam" });
  });
});
