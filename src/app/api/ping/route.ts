import { buildId } from "@/lib/build-id";
import { BUILD_HEADER } from "@/lib/live-timings";

/**
 * Nothing but an answer. The live page asks for it first, to learn how long
 * the connection took and whether the page is of the server's version (see
 * connectionProbeScript in live-timings.ts).
 */
export const dynamic = "force-dynamic";

export function GET() {
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store", [BUILD_HEADER]: buildId() },
  });
}
