import { describe, expect, it } from "vitest";
import { LiveTimings, type LiveOpening } from "./live-timings";

function recorder() {
  const all: LiveOpening[] = [];
  let last: LiveOpening | null = null;
  let current: LiveOpening | null = null;
  const t = new LiveTimings((o) => {
    last = structuredClone(o);
    if (o !== current) all.push(last);
    else all[all.length - 1] = last;
    current = o;
  });
  return { t, last: () => last, all: () => all };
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
    t.ask("a", 5000, null, { again: true });
    t.live("a", 5300, "full", 1);
    t.live("a", 5900, "full", 1);
    expect(last()).toMatchObject({ kind: "return", cameras: 1, live: [5300], full: [5300] });
  });

  it("tells a slow connection from a view that was left early", () => {
    const { t, last } = recorder();
    t.ask("a", 60, 10, { saved: true });
    t.ask("b", 61, 10, { saved: true });
    t.answered(2900);
    t.answered(3000);
    t.live("a", 3100, "light", 1);
    t.live("b", 3150, "light", 1);
    t.live("a", 5000, "full", 1);
    t.tooSlow();
    t.left(9000);
    t.left(20000);
    expect(last()).toMatchObject({
      saved: true, page: 10, app: 60, server: 2900, tooSlow: 1, left: 9000, full: [5000],
    });
    t.live("b", 12000, "full", 1);
    expect(last()).toMatchObject({ full: [5000, 12000] });
  });

  it("keeps one opening while a dead camera keeps trying, and says what failed", () => {
    const { t, last } = recorder();
    t.ask("a", 100, 10);
    t.ask("dead", 101, 10);
    t.dropped("a", "H.265", "video player: no picture");
    expect(last()).toMatchObject({ live: [], dropped: ["camera 1, H.265, video player: no picture"] });
    t.ask("dead", 3000, 10, { again: true });
    t.live("a", 3400, "full", 1, true);
    t.playing("a", "webrtc", null);
    // A camera that drops out later and comes back is no new opening
    t.ask("a", 20000, 10, { again: true });
    t.live("a", 20100, "full", 1);
    expect(last()).toMatchObject({ kind: "open", cameras: 2, live: [3400], direct: 1, how: ["WebRTC"] });
  });

  it("doesn't count a login, however long, or call it a page load", () => {
    const { t, last } = recorder();
    t.elsewhere(); // the login page
    t.ask("a", 34_800, 400);
    t.ask("b", 34_801, 400);
    t.answered(34_900);
    t.live("a", 35_100, "light", 300);
    t.live("b", 35_300, "light", 300);
    t.dropped("a", "H.264", "video player: no picture", true);
    expect(last()).toMatchObject({
      kind: "later", page: null, app: 0, server: 100, live: [300, 500], cameras: 2,
      hidden: ["camera 1, H.264, video player: no picture"],
    });
    expect(last()).not.toHaveProperty("dropped");
    // Later ones are returns again, also from another page
    t.elsewhere();
    t.ask("a", 90_000, 400);
    t.live("a", 90_200, "light", 300);
    expect(last()).toMatchObject({ kind: "return", app: 0, live: [200] });
  });

  it("still counts from the page load when the app opens on live view", () => {
    const { t, last } = recorder();
    t.ask("a", 3_400, 100);
    t.live("a", 45_000, "light", 300);
    expect(last()).toMatchObject({ kind: "open", app: 3_400, live: [45_000] });
  });

  it("leaves out the time away when the cameras just go on afterwards", () => {
    const { t, last } = recorder();
    t.ask("a", 0, 0);
    t.live("a", 500, "light", 300);
    t.left(900);
    expect(last()).toMatchObject({ left: 900 });
    t.back(8_000);
    t.live("a", 9_000, "full", 300);
    expect(last()).toMatchObject({ live: [500], full: [1_900] });
    expect(last()).not.toHaveProperty("left");
  });

  it("keeps when live view was left if it starts over", () => {
    const { t, last, all } = recorder();
    t.ask("a", 0, 0);
    t.live("a", 500, "light", 300);
    t.left(900);
    t.back(60_000);
    t.ask("a", 60_001, 0);
    t.live("a", 60_201, "light", 300);
    expect(last()).toMatchObject({ kind: "return", live: [200] });
    expect(all()[0]).toMatchObject({ live: [500], left: 900 });
  });
});
