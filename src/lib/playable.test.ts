import { describe, expect, it } from "vitest";
import { cantPlay, forgetCantPlay, noteCantPlay, streamId } from "./playable";

describe("playable", () => {
  it("remembers per way and per stream, and gives changed streams a new chance", () => {
    const mime = 'video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"';
    const a = streamId(mime, new Uint8Array([1, 2, 3]));
    const b = streamId(mime, new Uint8Array([1, 2, 4]));
    expect(a).not.toBe(b);
    noteCantPlay("mse", a);
    expect(cantPlay("mse", a)).toBe(true);
    expect(cantPlay("canvas", a)).toBe(false);
    expect(cantPlay("mse", b)).toBe(false);
    expect(cantPlay("mse", null)).toBe(false);
    expect(forgetCantPlay(b)).toBe(false);
    expect(forgetCantPlay(a)).toBe(true);
    expect(cantPlay("mse", a)).toBe(false);
  });
});
