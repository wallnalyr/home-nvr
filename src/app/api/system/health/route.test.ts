import { afterEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ payload: null as { sub: string } | null }));
vi.mock("@/lib/auth", () => ({ getAuthPayload: async () => auth.payload }));
vi.mock("@/lib/db", () => ({
  prisma: {
    camera: { findMany: async () => [{ name: "Front", slug: "front" }] },
    pushSubscription: { count: async () => 0 },
  },
}));

import { GET } from "./route";

const URL_WITH_LOGIN = "rtsp://admin:hunter2@192.0.2.10:554/live";

afterEach(() => {
  vi.unstubAllGlobals();
  auth.payload = null;
});

describe("health check", () => {
  it("says only ok without a login, and asks no other service", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives details with a login, without camera addresses or logins", async () => {
    auth.payload = { sub: "admin" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/api/streams")
          ? Response.json({
              front: { producers: [{ url: URL_WITH_LOGIN }] },
              [URL_WITH_LOGIN]: { producers: [] },
            })
          : new Response("0.18.0"),
      ),
    );
    const body = await (await GET()).json();
    expect(body.app.go2rtcStreamNames).toContain("front");
    expect(body.app.slugsMatchStreams).toBe(true);
    const text = JSON.stringify(body);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("admin:");
  });
});
