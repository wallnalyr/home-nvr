import { NextRequest, NextResponse } from "next/server";
import { type RecordingFile, wholeFiles } from "@/lib/recording-files";
import { fromFrigate, UpstreamError } from "@/lib/vod-pieces";

type RouteContext = { params: Promise<{ camera: string }> };

/** Enough to see the recording files next to the first and the last one */
const MARGIN_S = 60;

/** The times of the whole recording files that hold `from` to `to`. */
export async function GET(request: NextRequest, context: RouteContext) {
  const { camera } = await context.params;
  const [from, to] = ["from", "to"].map((name) => Number(request.nextUrl.searchParams.get(name) ?? NaN));
  if (!/^[A-Za-z0-9_-]+$/.test(camera) || !(from > 0) || !(to > from)) {
    return new NextResponse(null, { status: 400 });
  }
  const path = `/api/${camera}/recordings?after=${from - MARGIN_S}&before=${to + MARGIN_S}`;
  try {
    const files: RecordingFile[] = await (await fromFrigate(path, request.signal)).json();
    const stretch = wholeFiles(files, from, to);
    return NextResponse.json(stretch, { status: stretch ? 200 : 404, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (request.signal.aborted) return new NextResponse(null, { status: 499 });
    console.error(`[Recordings] Can't list recording files: ${path}`, error);
    return new NextResponse(null, { status: error instanceof UpstreamError ? error.status : 502 });
  }
}
