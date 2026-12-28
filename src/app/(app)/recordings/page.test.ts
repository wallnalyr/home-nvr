// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RecordingsPage from "./page";

vi.mock("@/lib/vod-playback", () => ({ loadPlayer: async () => {} }));
const mounted = vi.hoisted(() => ({ players: 0 }));
vi.mock("@/components/recordings/recording-player", async () => {
  const { useEffect } = await import("react");
  return {
    RecordingPlayer: () => {
      useEffect(() => void mounted.players++, []);
      return "the player";
    },
  };
});

let summary: () => Response;
let asked: number;
let root: Root;
let host: HTMLElement;

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView = () => {};
  asked = mounted.players = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.includes("/summary")) return Response.json([{ id: "1", name: "Front", slug: "front" }]);
    asked++;
    return summary();
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function open() {
  await act(async () =>
    root.render(createElement(SWRConfig, { value: { provider: () => new Map() } }, createElement(RecordingsPage))),
  );
  await pass(100);
}

describe("recordings page", () => {
  it("says that it couldn't get the list, not that nothing is recorded, and keeps asking", async () => {
    summary = () => new Response(null, { status: 502 });
    await open();
    expect(host.textContent).toContain("Couldn't get the list of recordings");
    expect(host.textContent).not.toMatch(/no recordings/i);

    await pass(5 * 60000);
    expect(asked).toBeGreaterThan(20);
    summary = () => Response.json([{ day: "2000-01-01", events: 0, hours: [] }]);
    await pass(11000);
    expect(host.textContent).toContain("No recordings on this day");
    expect(host.textContent).not.toContain("Couldn't get");
  });

  it("tells a Frigate that can't read its recordings from one that doesn't answer", async () => {
    summary = () => new Response(null, { status: 500 });
    await open();
    expect(host.textContent).toContain("Frigate can't read its recordings");
    expect(host.textContent).not.toContain("isn't answering");
  });

  it("lets an hour play meanwhile, without interruption", async () => {
    summary = () => new Response(null, { status: 502 });
    await open();
    const hour = [...host.querySelectorAll("button")].find((b) => b.textContent === "12am")!;
    await act(async () => hour.click());
    expect(host.textContent).toContain("the player");
    await pass(60000);
    expect(mounted.players).toBe(1);
  });

  it("says so when Frigate has nothing at all of this camera", async () => {
    summary = () => Response.json([]);
    await open();
    expect(host.textContent).toContain("Frigate has no recordings of this camera, on any day");
  });
});
