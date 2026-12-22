import { NextRequest, NextResponse } from "next/server";
import { getLiveRelay, lightStream } from "@/lib/live-relay";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ slug: string }> };

/**
 * Live video of one camera as an endless fragmented-MP4 response, starting
 * with everything since the last keyframe (see live-relay.ts).
 *
 * `?q=light` prefers the camera's sub stream; X-Live-Quality says which one
 * came. `?from=next` starts at the next keyframe instead.
 *
 * 503 means "not ready" (app just started, camera down) — the player then
 * connects to go2rtc directly.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const { slug } = await context.params;
  const { searchParams } = request.nextUrl;
  const light =
    searchParams.get("q") === "light" ? getLiveRelay(lightStream(slug))?.attach() : null;
  const viewer = light ?? getLiveRelay(slug)?.attach(searchParams.get("from") === "next");
  if (!viewer) return new NextResponse(null, { status: 503 });

  request.signal.addEventListener("abort", () => viewer.close());
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const data = await viewer.read();
        if (data) controller.enqueue(data);
        else controller.close();
      },
      cancel() {
        viewer.close();
      },
    },
    // Nothing queued here: the viewer decides what is still worth sending
    { highWaterMark: 0 },
  );

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "video/mp4",
      "Cache-Control": "no-store, no-transform",
      "X-Live-Mime": viewer.mime,
      "X-Live-Quality": light ? "light" : "full",
    },
  });
}
