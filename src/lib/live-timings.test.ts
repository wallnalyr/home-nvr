import { describe, expect, it } from "vitest";
import { LiveTimings, type LiveOpening } from "./live-timings";

function recorder() {
  const saved = new Map<number, LiveOpening>();
  let last: LiveOpening | null = null;
  const t = new LiveTimings((o) => {
    last = structuredClone(o);
    saved.set(o.at, last);
  });
  return { t, last: () => last };
}

describe("LiveTimings", () => {
  it("counts from the page load, and the switch to full quality apart", () => {
    const { t, last } = recorder();
    t.ask("a", 500, 230);
    t.ask("b", 505, 230);
    t.live("a", 800, "light", 120);
    t.live("b", 850, "light", 180);
    t.live("a", 2400, "full", 900);
    expect(last()).toMatchObject({
      kind: "open", page: 230, app: 500, cameras: 2, light: 2, live: [800, 850], full: [2400], kb: 120,
    });
  });

  it("starts a new one from zero when live view comes back", () => {
    const { t, last } = recorder();
    t.ask("a", 500, 230);
    t.live("a", 800, "full", 1);
    t.ask("a", 60000, 230);
    t.live("a", 60300, "full", 1);
    expect(last()).toMatchObject({ kind: "return", page: null, app: 0, live: [300], full: [300] });
  });

  it("keeps waiting through a retry, and ignores drops much later", () => {
    const { t, last } = recorder();
    t.ask("a", 0, null);
    t.ask("a", 1000, null);
    t.live("a", 1300, "full", 1);
    t.live("a", 1900, "full", 1);
    expect(last()).toMatchObject({ kind: "return", cameras: 1, live: [1300], full: [1300] });
  });
});
