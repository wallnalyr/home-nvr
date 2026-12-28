import { NextRequest, NextResponse } from "next/server";
import { countRecordings, fromFrigate, shortenPlaylist, shortPiece, UpstreamError } from "@/lib/vod-pieces";

type RouteContext = { params: Promise<{ path: string[] }> };

const HOUR = 3600;

/**
 * Whether what is at this address can still change: a recording that is still
 * going on grows. Frigate itself goes by the start being an hour ago.
 */
function isSettled(path: string[]): boolean {
  const now = Date.now() / 1000;
  // Event IDs begin with the time that the event started
  const start = Number(path[0] === "event" ? path[1]?.split("-")[0] : path[path.indexOf("start") + 1]);
  const end = Number(path[0] === "event" ? 0 : path[path.indexOf("end") + 1]);
  return start > 0 && start < now - HOUR && end < now - 60;
}

/**
 * Recordings and event clips as HLS, from Frigate. A playlist asked for with
 * `?short` lists short pieces, so that playback starts sooner (see vod-parts.ts).
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  const query = request.nextUrl.searchParams;

  // Real VOD paths only use these characters
  if (path.some((s) => !/^[A-Za-z0-9_.,:-]+$/.test(s) || /^\.+$/.test(s))) {
    return new NextResponse(null, { status: 400 });
  }

  const vodPath = `/vod/${path.join("/")}`;
  const cacheControl = isSettled(path) ? "private, max-age=3600" : "no-store";

  try {
    if (query.has("from")) {
      const piece = await shortPiece(vodPath, query);
      if (!piece) return new NextResponse(null, { status: 400 });
      return new NextResponse(new Uint8Array(piece), {
        headers: { "Content-Type": "video/iso.segment", "Cache-Control": cacheControl },
      });
    }

    // Stops loading from Frigate when the phone leaves
    const res = await fromFrigate(vodPath, request.signal);
    const contentType = res.headers.get("content-type") || "application/octet-stream";

    // For m3u8 playlists, rewrite absolute /vod/ paths to our proxy path
    if (contentType.includes("mpegurl") || vodPath.endsWith(".m3u8")) {
      let body = (await res.text()).replace(/\/vod\//g, "/api/frigate/vod/");
      if (query.has("short")) {
        body = await shortenPlaylist(body, vodPath.slice(0, vodPath.lastIndexOf("/")));
      }
      return new NextResponse(body, {
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": "no-store",
        },
      });
    }

    // For segments and other binary data, stream directly
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    };
    const contentLength = res.headers.get("content-length");
    if (contentLength) {
      headers["Content-Length"] = contentLength;
    }
    return new NextResponse(res.body, { headers });
  } catch (error) {
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    if (error instanceof UpstreamError) {
      if (error.status === 404) return new NextResponse(null, { status: 404 });
      const recordings = error.status >= 500 && error.status !== 504 ? await countRecordings(vodPath) : null;
      // The only trace of why something didn't play
      console.error(
        `[Recordings] ${error.message}: ${vodPath}` +
          (recordings === null ? "" : ` (it has ${recordings} recording files for that time)`),
      );
      return new NextResponse(null, { status: recordings === 0 ? 404 : error.status });
    }
    console.error("[Recordings] Failed to load", vodPath, error);
    // 415: this piece can't be cut, the player then takes it as it is
    const status = query.has("from") && !(error instanceof TypeError) ? 415 : 502;
    return NextResponse.json({ error: "Failed to fetch VOD content" }, { status });
  }
}
