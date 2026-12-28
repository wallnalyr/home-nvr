import { describe, expect, it } from "vitest";
import { wholeFiles } from "@/lib/recording-files";

const files = (...times: [number, number][]) =>
  times.map(([start_time, end_time]) => ({ start_time, end_time, duration: end_time - start_time }));

describe("the whole files that hold a stretch", () => {
  it("go from the start of the first to the end of the last", () => {
    const list = files([100, 109.9], [110, 119.9], [120, 129.9], [130, 139.9]);
    expect(wholeFiles(list, 113, 122)).toEqual({ start: 110, end: 129.9, startAt: 3 });
  });

  it("leave out the edges of neighbours that overlap", () => {
    const list = files([100, 110.4], [110, 120.4], [120, 130.4]);
    const { start, end } = wholeFiles(list, 113, 117)!;
    expect(start).toBeCloseTo(110.401);
    expect(end).toBeCloseTo(119.999);
  });

  it("begin at the next file when the wanted moment has none", () => {
    expect(wholeFiles(files([100, 110], [120, 130]), 113, 125)).toEqual({ start: 120, end: 130, startAt: 0 });
  });

  it("are none when nothing is kept", () => {
    expect(wholeFiles([], 113, 125)).toBeNull();
    expect(wholeFiles(files([100, 110], [130, 140]), 113, 125)).toBeNull();
  });
});
