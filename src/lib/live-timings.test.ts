import { describe, expect, it, vi } from "vitest";
import { BUILD_HEADER, connectionProbeScript, LiveTimings, type LiveOpening } from "./live-timings";

function recorder(arrivedAt: number | null = null, saved = false) {
  let last: LiveOpening | null = null;
  const t = new LiveTimings(
    (o) => (last = structuredClone(o)),
    () => ({ arrivedAt, saved }),
  );
  return { t, last: () => last };
}

describe("LiveTimings", () => {
  it("counts from the page load: stills, video, and the main stream apart", () => {
    const { t, last } = recorder(230, true);
    t.ask("a", 500);
    t.ask("b", 505);
    t.connection(100, 210);
    t.still("a", 600);
    t.still("a", 800);
    t.still("b", 650);
    t.live("a", 1800, "mse", true);
    t.live("b", 1900, "mse", false);
    expect(last()).toMatchObject({
      kind: "open", page: 230, saved: true, app: 500, connected: 210, cameras: 2,
      still: [600, 650], live: [1800, 1900], full: [1800],
      how: ["video player", "video player, sub stream"],
    });
  });

  it("starts a new one from zero when live view comes back", () => {
    const { t, last } = recorder(230);
    t.ask("a", 500);
    t.live("a", 800, "mse", true);
    t.ask("a", 60000);
    t.live("a", 60300, "mse", true);
    expect(last()).toMatchObject({ kind: "return", page: null, app: 0, live: [300] });
  });

  it("leaves out the time on other pages first, like the login", () => {
    const { t, last } = recorder(230);
    t.elsewhere();
    t.ask("a", 33000);
    t.live("a", 33400, "mse", true);
    expect(last()).toMatchObject({ kind: "later", page: null, live: [400] });
  });

  it("says which players gave up and what came instead", () => {
    const { t, last } = recorder();
    t.ask("a", 0);
    t.ask("b", 1);
    t.dropped("b", "mse: mse-decode");
    t.dropped("b", "mse: mse-decode");
    expect(last()).toMatchObject({ live: [], dropped: ["camera 2, mse: mse-decode"] });
    t.live("b", 900, "webrtc", true);
    t.live("b", 9000, "jsmpeg", true);
    expect(last()).toMatchObject({ how: ["", "low quality"], live: [900], full: [900] });
  });

  it("tells video the app had to draw from video the browser played", () => {
    const { t, last } = recorder();
    t.ask("a", 0);
    t.live("a", 300, "mse", true, true);
    expect(last()).toMatchObject({ how: ["video player (drawn)"], full: [300] });
    t.live("a", 9000, "mse", true);
    expect(last()?.how).toEqual(["video player (drawn), then video player"]);
    t.live("a", 12000, "webrtc", true);
    expect(last()?.how).toEqual(["WebRTC"]);
  });

  it("notes that it was left before every camera was live", () => {
    const { t, last } = recorder();
    t.ask("a", 0);
    t.ask("b", 1);
    t.live("a", 900, "mse", true);
    t.left(2000);
    t.left(3000);
    expect(last()?.left).toBe(2000);
  });
});

describe("connectionProbeScript", () => {
  /** Runs the script on a page of build "b1" that a server of `build` answers. */
  async function run(build: string | null, saved: boolean) {
    const deleted: string[] = [];
    const reload = vi.fn();
    const caches = {
      keys: async () => ["camera-monitor-v4", "camera-monitor-shell-v2"],
      delete: async (name: string) => deleted.push(name),
    };
    const fetch = async () => new Response(null, build === null ? {} : { headers: { [BUILD_HEADER]: build } });
    new Function("window", "fetch", "caches", "location", connectionProbeScript("b1"))(
      saved ? { __SAVED_PAGE__: 1 } : {}, fetch, caches, { reload },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { reloads: reload.mock.calls.length, deleted };
  }

  it("replaces a saved page of another version, and only that", async () => {
    expect(await run("b2", true)).toEqual({ reloads: 1, deleted: ["camera-monitor-shell-v2"] });
    expect(await run("b1", true)).toEqual({ reloads: 0, deleted: [] });
    expect(await run("b2", false)).toEqual({ reloads: 0, deleted: [] });
    // Not logged in, or a server that doesn't say
    expect(await run(null, true)).toEqual({ reloads: 0, deleted: [] });
  });
});
