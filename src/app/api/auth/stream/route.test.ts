import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ payload: null as { sub: string } | null }));
vi.mock("@/lib/auth", () => ({ getAuthPayload: async () => auth.payload }));
vi.mock("@/lib/db", () => ({
  prisma: {
    camera: {
      findUnique: async ({ where }: { where: { slug: string } }) =>
        ({ front: { enabled: true }, off: { enabled: false } })[where.slug] ?? null,
    },
  },
}));

import { GET } from "./route";

async function check(uri?: string): Promise<number> {
  const res = await GET(
    new NextRequest("http://app.test/api/auth/stream", {
      headers: uri ? { "x-forwarded-uri": uri } : {},
    }),
  );
  return res.status;
}

describe("live video login check", () => {
  beforeEach(() => {
    auth.payload = { sub: "admin" };
  });

  it("allows a camera's live video with a session", async () => {
    expect(await check("/go2rtc/api/ws?src=front")).toBe(204);
  });

  it("refuses without a session", async () => {
    auth.payload = null;
    expect(await check("/go2rtc/api/ws?src=front")).toBe(401);
  });

  it("refuses unknown and disabled cameras", async () => {
    expect(await check("/go2rtc/api/ws?src=nope")).toBe(403);
    expect(await check("/go2rtc/api/ws?src=off")).toBe(403);
  });

  it("refuses everything else go2rtc offers", async () => {
    for (const uri of [
      undefined,
      "/go2rtc/",
      "/go2rtc/api/streams",
      "/go2rtc/api/config",
      "/go2rtc/api/ws",
      "/go2rtc/api/ws?src=front&name=x",
      "/go2rtc/api/ws?src=rtsp%3A%2F%2F192.0.2.1",
      "/go2rtc/api/ws/../streams?src=front",
    ]) {
      expect([uri, await check(uri)]).toEqual([uri, 403]);
    }
  });
});
