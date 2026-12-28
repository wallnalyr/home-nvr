import { NextRequest, NextResponse } from "next/server";
import { fromFrigate, UpstreamError } from "@/lib/vod-pieces";

const SERVER_TZ =
  process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

type RouteContext = { params: Promise<{ camera: string }> };

/** Which hours of which days a camera has recordings of. */
export async function GET(request: NextRequest, context: RouteContext) {
  const { camera } = await context.params;
  const path = `/api/${encodeURIComponent(camera)}/recordings/summary`;

  try {
    const res = await fromFrigate(`${path}?timezone=${encodeURIComponent(SERVER_TZ)}`, request.signal);
    const days: unknown = await res.json();
    // Anything else would look like a camera without recordings
    if (!Array.isArray(days)) throw new UpstreamError(502, "sent something else than a list");
    return NextResponse.json(days, {
      headers: { "Cache-Control": "private, max-age=30" },
    });
  } catch (error) {
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    const known = error instanceof UpstreamError;
    console.error(`[Recordings] ${known ? error.message : `Frigate can't be reached (${reason(error)})`}: ${path}`);
    // A 401 of Frigate's own must not look like an expired login to the app
    const status = known && error.status !== 401 ? error.status : 502;
    return NextResponse.json({ error: "Couldn't get the list of recordings" }, { status });
  }
}

function reason(error: unknown): string {
  const { cause, message } = error as { cause?: { code?: string }; message?: string };
  return cause?.code ?? message ?? "unknown";
}
