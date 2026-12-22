import { NextRequest, NextResponse } from "next/server";
import { getAuthPayload } from "@/lib/auth";
import { prisma } from "@/lib/db";

/**
 * Asked by the proxy (Traefik forwardAuth, see docker-compose.yml) before it
 * passes a live-video connection on to go2rtc: 204 lets it through, anything
 * else is sent back to the browser.
 *
 * go2rtc has no login of its own and its API can do far more than play
 * video, so only the one address the player uses is allowed, for a camera
 * that exists here.
 */
const LIVE_VIDEO_URI = /^\/go2rtc\/api\/ws\?src=([a-z0-9_]+)$/;

export async function GET(request: NextRequest) {
  // Middleware already refuses requests without a session; checked again
  // here because this answer opens a door outside the app.
  if (!(await getAuthPayload())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const uri = request.headers.get("x-forwarded-uri") ?? "";
  const slug = LIVE_VIDEO_URI.exec(uri)?.[1];
  const camera =
    slug &&
    (await prisma.camera.findUnique({
      where: { slug },
      select: { enabled: true },
    }));
  if (!camera || !camera.enabled) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  return new NextResponse(null, { status: 204 });
}
