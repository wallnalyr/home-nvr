// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Camera } from "@/types/camera";
import { CameraGrid } from "./camera-grid";

const camera = (slug: string) =>
  ({ id: slug, name: slug, slug, enabled: true, hasSubStream: true }) as Camera;
const grid = () => createElement(CameraGrid, { cameras: [camera("front"), camera("back")] });

/** As on the server, which has no window or document. */
function onTheServer(): string {
  vi.stubGlobal("window", undefined);
  vi.stubGlobal("document", undefined);
  vi.stubGlobal("navigator", undefined);
  try {
    return renderToString(grid());
  } finally {
    vi.unstubAllGlobals();
    stub();
  }
}

let sockets: string[];
let root: Root | undefined;
let host: HTMLElement;

function stub() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("MediaSource", class {});
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      static CLOSED = 3;
      constructor(url: string) {
        super();
        sockets.push(new URL(url).searchParams.get("src")!);
      }
      close() {}
    },
  );
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
}

const stills = () => [...host.querySelectorAll("img")].map((img) => new URL(img.src).pathname);

describe("live view", () => {
  beforeEach(() => {
    sockets = [];
    stub();
    host = document.body.appendChild(document.createElement("div"));
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    host.remove();
    vi.unstubAllGlobals();
  });

  it("starts when the app is opened: from the page the server made", async () => {
    host.innerHTML = onTheServer();
    expect(host.textContent).toContain("front");
    expect(sockets).toEqual([]);

    const mismatches: unknown[] = [];
    await act(async () => {
      root = hydrateRoot(host, grid(), { onRecoverableError: (error) => mismatches.push(error) });
    });
    expect(mismatches).toEqual([]);
    expect(sockets).toEqual(["front", "back"]);
    // Or it isn't allowed to start by itself
    expect([...host.querySelectorAll("video")].map((video) => video.muted)).toEqual([true, true]);
    expect(stills()).toEqual(["/api/frigate/latest/front", "/api/frigate/latest/back"]);
  });

  it("starts when coming from another page, and again after leaving", async () => {
    root = createRoot(host);
    await act(async () => root!.render(grid()));
    expect(sockets).toEqual(["front", "back"]);
    await act(async () => root!.render(createElement("p", null, "Events")));
    await act(async () => root!.render(grid()));
    expect(sockets).toEqual(["front", "back", "front", "back"]);
  });
});
