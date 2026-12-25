import { NextResponse } from "next/server";
import { getLiveRelay, lightStream } from "@/lib/live-relay";
import { getAllCameraHealth } from "@/lib/stream-warmer";

export async function GET() {
  const health = Object.entries(getAllCameraHealth()).map(([slug, camera]) => {
    const light = getLiveRelay(lightStream(slug));
    return [
      slug,
      {
        ...camera,
        codec: getLiveRelay(slug)?.stats.codec ?? null,
        // Whether live view can start on the sub stream (see live-relay.ts)
        light: light ? (light.ready ? "ready" : "down") : "none",
      },
    ];
  });
  return NextResponse.json(Object.fromEntries(health));
}
