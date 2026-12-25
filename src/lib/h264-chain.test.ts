import { describe, expect, it } from "vitest";
import { FrameChain } from "./h264-chain";
import { slice, SPS, SPS_GAPS_ALLOWED } from "./h264-samples";

/** Runs frames through; `true` = can be shown */
function run(chain: FrameChain, frames: Uint8Array[]) {
  return frames.map((f) => chain.next([f]));
}
const group = (n: number, from = 0) => [
  slice(from, { key: true }),
  ...Array.from({ length: n }, (_, i) => slice((from + i + 1) % 16)),
];
const chainWith = (sps = SPS) => {
  const chain = new FrameChain();
  chain.setFormat([sps]);
  return chain;
};

describe("FrameChain", () => {
  it("lets a whole stream through, over the end of the numbers and past unreferenced frames", () => {
    const chain = chainWith();
    expect(run(chain, [...group(40), ...group(20)])).not.toContain(false);
    const extra = [slice(0, { key: true }), slice(1, { ref: false }), slice(1), slice(2, { ref: false }), slice(2)];
    expect(run(chain, extra)).not.toContain(false);
  });

  it("holds from a missing frame until the next keyframe", () => {
    const frames = group(10);
    frames.splice(5, 1);
    const seen = run(chainWith(), [...frames, ...group(2)]);
    expect(seen).toEqual([true, true, true, true, true, false, false, false, false, false, true, true, true]);
  });

  it("holds when a frame lacks its beginning, also a keyframe", () => {
    const chain = chainWith();
    expect(run(chain, [slice(0, { key: true, firstBlock: 40 }), slice(1), ...group(1)])).toEqual([false, false, true, true]);
    expect(run(chain, [...group(6), slice(7, { firstBlock: 40 }), slice(8)])).toEqual([...Array(7).fill(true), false, false]);
  });

  it("gives up on cameras whose numbers never add up, but not on a bad connection", () => {
    const odd = chainWith();
    const oddGroup = [slice(0, { key: true }), slice(5), slice(9), slice(3)];
    run(odd, [...oddGroup, ...oddGroup, ...oddGroup]);
    expect(run(odd, oddGroup)).toEqual([true, true, true, true]);

    const lossy = chainWith();
    const holed = group(10);
    holed.splice(6, 1);
    for (let i = 0; i < 6; i++) expect(run(lossy, holed)).toContain(false);
  });

  it("doesn't judge what it can't read", () => {
    expect(run(new FrameChain(), [slice(0, { key: true }), slice(9)])).toEqual([true, true]);
    expect(run(chainWith(SPS_GAPS_ALLOWED), [slice(0, { key: true }), slice(9)])).toEqual([true, true]);
    expect(run(chainWith(new Uint8Array([0x67, 0x64])), [slice(0, { key: true }), slice(9)])).toEqual([true, true]);
    expect(chainWith().next([new Uint8Array([6, 1])])).toBe(true);
  });
});
