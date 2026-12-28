import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const CLIP = "front/start/1000.123/end/1020.5/index.m3u8";
let status: number;
let recordings: unknown;
let asked: string[];
let logged: string[];

async function get(path: string) {
  const res = await GET(new NextRequest(`http://app/api/frigate/vod/${path}`), {
    params: Promise.resolve({ path: path.split("/") }),
  });
  return res.status;
}

beforeEach(() => {
  status = 502;
  recordings = [{}, {}];
  asked = [];
  logged = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(new URL(url).pathname + new URL(url).search);
    return url.includes("/vod/") ? new Response(null, { status }) : Response.json(recordings);
  });
  vi.spyOn(console, "error").mockImplementation((line) => void logged.push(String(line)));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("when Frigate doesn't send a recording", () => {
  it("passes on that it failed, and leaves a trace of what it was asked", async () => {
    expect(await get(CLIP)).toBe(502);
    expect(logged).toEqual([
      "[Recordings] Frigate answered 502: /vod/front/start/1000.123/end/1020.5/index.m3u8 (it has 2 recording files for that time)",
    ]);
  });

  it("says that it's gone when Frigate has nothing for that time, whatever it answers", async () => {
    recordings = [];
    expect(await get(CLIP)).toBe(404);
    expect(asked).toContain("/api/front/recordings?after=1000.123&before=1020.5");
  });

  it("passes on the failure when Frigate can't tell", async () => {
    recordings = { message: "no" };
    expect(await get(CLIP)).toBe(502);
  });

  it("doesn't ask any further, or log, when it says itself that it's gone", async () => {
    status = 404;
    expect(await get(CLIP)).toBe(404);
    expect(asked).toHaveLength(1);
    expect(logged).toEqual([]);
  });
});
