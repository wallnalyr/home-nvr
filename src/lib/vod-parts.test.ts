import { describe, expect, it } from "vitest";
import { buildPart, findMoof, keyframeInterval, planCuts, readLayout, readTracks, selectPart } from "@/lib/vod-parts";
import { makeInit, makePiece } from "@/lib/vod-parts.fixture";

const tracks = readTracks(makeInit(true));

/** Bytes of every frame of a track, in order, over several pieces */
function framesOf(pieces: Buffer[], id: number): string[] {
  return pieces.flatMap((p) => {
    const track = readLayout(p, tracks).tracks.find((t) => t.id === id);
    return (track?.samples ?? []).map((s) => p.subarray(s.offset, s.offset + s.size).toString("hex"));
  });
}

function cutUp(piece: Buffer, cuts: number[]): Buffer[] {
  const layout = readLayout(piece, tracks);
  return cuts.map((from, i) => {
    const part = selectPart(layout, from, cuts[i + 1] ?? layout.duration);
    return buildPart(part, piece.subarray(part.start, part.end), i + 1);
  });
}

describe("short pieces of a recording", () => {
  it("reads the tracks and keyframes", () => {
    expect(tracks.get(1)).toEqual({ video: true, timescale: 90000 });
    expect(tracks.get(2)).toEqual({ video: false, timescale: 16000 });
    const layout = readLayout(makePiece({ seconds: 12, keyframeEvery: 4 }), tracks);
    expect(layout.duration).toBeCloseTo(12000);
    expect(layout.keyframes).toEqual([0, 4000, 8000]);
    expect(keyframeInterval(layout)).toBe(4000);
  });

  it("keeps every frame once and in order, with picture and sound", () => {
    const piece = makePiece({ seconds: 20, keyframeEvery: 4 });
    const parts = cutUp(piece, planCuts(20000, 4000, true));
    expect(parts.length).toBeGreaterThan(5);
    for (const id of [1, 2]) expect(framesOf(parts, id)).toEqual(framesOf([piece], id));
  });

  it("goes on in time where the part before ended", () => {
    const layouts = cutUp(makePiece({ seconds: 12, keyframeEvery: 2, start: 30 }), [0, 2000, 4000, 8000]).map((p) =>
      readLayout(p, tracks),
    );
    for (const id of [1, 2]) {
      let next = id === 1 ? 30 * 90000 : 30 * 16000;
      for (const layout of layouts) {
        const track = layout.tracks.find((t) => t.id === id)!;
        expect(track.base).toBe(next);
        next += track.samples.reduce((n, s) => n + s.duration, 0);
      }
    }
  });

  it("starts parts at a keyframe when it is close to the cut", () => {
    const layout = readLayout(makePiece({ seconds: 12, keyframeEvery: 3.8 }), tracks);
    const part = selectPart(layout, 4000, 8000);
    expect(part.tracks[0].track.samples[part.tracks[0].from].flags & 0x10000).toBe(0);
  });

  it("skips the boxes in front of a recording without sound", () => {
    const piece = makePiece({ seconds: 6, keyframeEvery: 2, sound: false, header: true });
    expect(findMoof(piece)!.start).toBeGreaterThan(0);
    const parts = cutUp(piece, [0, 2000, 4000]);
    expect(framesOf(parts, 1)).toEqual(framesOf([piece], 1));
  });

  it("asks for more before the start of the frames is there, and refuses anything else", () => {
    expect(findMoof(Buffer.alloc(4))).toBeNull();
    expect(() => findMoof(Buffer.from("0000000c66747970", "hex"))).toThrow();
  });

  it("cuts the start finely, the rest at keyframes, and rare keyframes not at all", () => {
    expect(planCuts(20000, 4000, true)).toEqual([0, 1000, 2000, 3000, 4000, 8000, 12000, 16000]);
    expect(planCuts(10000, 1000, false)).toEqual([0, 2000, 4000, 6000, 8000]);
    expect(planCuts(10000, 10000, false)).toEqual([0]);
    expect(planCuts(10000, 10000, true)[1]).toBe(1000);
    expect(planCuts(900, 900, true)).toEqual([0]);
  });
});
