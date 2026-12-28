import { describe, expect, it } from "vitest";
import { restartDue } from "./stream-recovery";

describe("restartDue", () => {
  it("restarts less and less often while no camera works", () => {
    const minutes: number[] = [];
    let since = 0;
    for (let now = 0; now <= 80 * 60_000; now += 10_000) {
      if (!restartDue({ now, since, attempts: minutes.length })) continue;
      since = now;
      minutes.push(now / 60_000);
    }
    expect(minutes).toEqual([1, 3, 7, 15, 30, 45, 60, 75]);
  });
});
