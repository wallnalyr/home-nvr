import { NextRequest, NextResponse } from "next/server";
import { getCachedSnapshot } from "@/lib/stream-warmer";

const FRIGATE_URL = process.env.FRIGATE_URL || "http://frigate:5000";

type RouteContext = { params: Promise<{ camera: string }> };

/**
 * What a camera sees right now, as a small picture. Frigate decodes the camera
 * all the time to look for objects, so this takes no keyframe and no waiting:
 * live view shows these until the video plays. `?h=` is the height.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const { camera } = await context.params;
  const asked = Number(request.nextUrl.searchParams.get("h"));
  const height = Number.isInteger(asked) && asked > 0 ? Math.min(Math.max(asked, 90), 1080) : 360;

  try {
    const response = await fetch(
      `${FRIGATE_URL}/api/${encodeURIComponent(camera)}/latest.webp?height=${height}`,
      { signal: AbortSignal.timeout(5000), cache: "no-store" },
    );
    if (response.ok) {
      return new NextResponse(await response.arrayBuffer(), {
        headers: {
          "Content-Type": response.headers.get("content-type") || "image/webp",
          "Cache-Control": "no-store",
        },
      });
    }
  } catch {
    // Frigate is down or busy
  }

  const cached = getCachedSnapshot(camera);
  if (cached) {
    return new NextResponse(new Uint8Array(cached.buffer), {
      headers: { "Content-Type": cached.contentType, "Cache-Control": "no-store" },
    });
  }
  return new NextResponse(null, { status: 502 });
}
