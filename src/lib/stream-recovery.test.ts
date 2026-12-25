import { describe, expect, it } from "vitest";
import { nextRecovery } from "./stream-recovery";

/** Runs a camera that stays dead through the 10 s health checks. */
function dead(hours: number, othersOnline: boolean, lastRestartAt = -Infinity) {
  const done: [number, string][] = [];
  let lastAttemptAt = -Infinity;
  for (let now = 0; now < hours * 3600_000; now += 10_000) {
    const next = nextRecovery({ now, attempts: done.length, lastAttemptAt, othersOnline, lastRestartAt });
    if (next === "wait") continue;
    if (next === "restart") lastRestartAt = now;
    lastAttemptAt = now;
    done.push([now / 60_000, next]);
  }
  return done;
}

describe("nextRecovery", () => {
  it("restarts everything at most once for a camera that stays dead next to working ones", () => {
    const day = dead(24, true);
    expect(day.slice(0, 5)).toEqual([
      [0, "stream"],
      [1, "stream"],
      [3, "restart"],
      [7, "stream"],
      [15, "stream"],
    ]);
    expect(day.filter(([, what]) => what === "restart")).toHaveLength(1);
    expect(day.length).toBeLessThan(110);
  });

  it("doesn't restart again for the next camera, or the next outage, soon after", () => {
    expect(dead(5, true, -30 * 60_000).map(([, what]) => what)).not.toContain("restart");
  });

  it("restarts when no camera works, less and less often", () => {
    expect(dead(1, false).slice(0, 6)).toEqual([
      [0, "stream"],
      [1, "restart"],
      [3, "restart"],
      [7, "restart"],
      [15, "restart"],
      [30, "restart"],
    ]);
  });
});
