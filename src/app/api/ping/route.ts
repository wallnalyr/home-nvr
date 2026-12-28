/**
 * Nothing but an answer. The live page asks for it first, to learn how long
 * the connection took (see connectionProbeScript in live-timings.ts).
 */
export const dynamic = "force-dynamic";

export function GET() {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
