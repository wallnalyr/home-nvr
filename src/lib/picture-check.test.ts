import { describe, expect, it } from "vitest";
import { judge } from "./picture-check";

const pixels = (...px: number[][]) => px.flat();

describe("judge", () => {
  it("tells a picture from one flat color and from nothing", () => {
    expect(judge(pixels([0, 0, 0, 0], [0, 0, 0, 0]))).toBe("none");
    expect(judge(pixels([0, 0, 0, 255], [0, 0, 0, 255]))).toBe("flat");
    expect(judge(pixels([0, 135, 0, 255], [0, 135, 1, 255]))).toBe("flat");
    expect(judge(pixels([12, 12, 12, 255], [20, 20, 20, 255]))).toBe("picture");
  });
});
