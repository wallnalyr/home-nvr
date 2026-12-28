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
let connections: (EventTarget & { readyState: number; sent: string[] })[];
let allowed: boolean;
let root: Root | undefined;
let host: HTMLElement;

function stub() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("MediaSource", class extends EventTarget {
    static isTypeSupported = () => true;
  });
  URL.createObjectURL = () => "blob:x";
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 0;
      sent: string[] = [];
      constructor(url: string) {
        super();
        sockets.push(new URL(url).searchParams.get("src")!);
        connections.push(this);
      }
      send(message: string) {
        this.sent.push(message);
      }
      close() {
        this.readyState = 3;
      }
    },
  );
  // jsdom has no player: this one plays, or refuses like an iPhone does
  HTMLMediaElement.prototype.play = () =>
    allowed ? Promise.resolve() : Promise.reject(new DOMException("no", "NotAllowedError"));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
}

const stills = () => [...host.querySelectorAll("img")].map((img) => new URL(img.src).pathname);

describe("live view", () => {
  beforeEach(() => {
    sockets = [];
    connections = [];
    allowed = true;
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

  it("keeps the quality when the browser doesn't play by itself, whatever is touched", async () => {
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("EncodedVideoChunk", class {});
    allowed = false;
    root = createRoot(host);
    await act(async () => root!.render(grid()));
    await act(async () => {
      for (const connection of connections) {
        connection.readyState = 1;
        connection.dispatchEvent(new Event("open"));
      }
    });
    // Drawn on a canvas of its own, from the same connection
    expect(host.querySelectorAll("canvas:not(.hidden)")).toHaveLength(2);
    await vi.waitFor(() => expect(connections.map((c) => c.sent.length)).toEqual([1, 1]));
    expect(sockets).toEqual(["front", "back"]);

    await act(async () => void document.body.click());
    expect(sockets.every((stream) => !stream.endsWith("_sub"))).toBe(true);
    expect(host.querySelectorAll("video")).toHaveLength(2);
  });
});
