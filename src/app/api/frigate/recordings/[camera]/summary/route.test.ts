import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

let answer: () => Response;
let logged: string[];

const get = () =>
  GET(new NextRequest("http://app/api/frigate/recordings/front/summary"), {
    params: Promise.resolve({ camera: "front" }),
  });

beforeEach(() => {
  logged = [];
  vi.stubGlobal("fetch", async () => answer());
  vi.spyOn(console, "error").mockImplementation((line) => void logged.push(String(line)));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the list of recorded hours", () => {
  it("is passed on, also when it's empty", async () => {
    answer = () => Response.json([]);
    const res = await get();
    expect([res.status, await res.json()]).toEqual([200, []]);
    expect(logged).toEqual([]);
  });

  it("is an error when Frigate refuses it, with a line in the log", async () => {
    answer = () => new Response(null, { status: 503 });
    expect((await get()).status).toBe(503);
    expect(logged).toEqual(["[Recordings] Frigate answered 503: /api/front/recordings/summary"]);
  });

  it("is an error when Frigate isn't there yet", async () => {
    answer = () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    expect((await get()).status).toBe(502);
    expect(logged[0]).toBe("[Recordings] Frigate can't be reached (ECONNREFUSED): /api/front/recordings/summary");
  });

  it("is an error when it's no list, or when Frigate wants a login", async () => {
    answer = () => Response.json({ detail: "no" });
    expect((await get()).status).toBe(502);
    answer = () => new Response(null, { status: 401 });
    expect((await get()).status).toBe(502);
  });
});
