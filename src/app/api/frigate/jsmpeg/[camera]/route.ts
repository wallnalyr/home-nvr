import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const FRIGATE_URL = process.env.FRIGATE_URL || "http://frigate:5000";
// A viewer this far behind can't keep up. It connects again and starts at now.
const MAX_BEHIND_BYTES = 1024 * 1024;

type RouteContext = { params: Promise<{ camera: string }> };

/**
 * Frigate's low-bandwidth live video of a camera (MPEG-1 made from the frames
 * it looks for objects in) as an endless response. Frigate offers it as a
 * websocket, on a port that is not open to the outside.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  const { camera } = await context.params;
  const base = FRIGATE_URL.replace(/^http/, "ws").replace(/\/$/, "");
  const ws = new WebSocket(`${base}/live/jsmpeg/${encodeURIComponent(camera)}`);
  ws.binaryType = "arraybuffer";

  const opened = await new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), 5000);
    ws.onopen = () => resolve(true);
    ws.onerror = ws.onclose = () => resolve(false);
    request.signal.addEventListener("abort", () => resolve(false));
  });
  if (!opened || request.signal.aborted) {
    ws.close();
    return new NextResponse(null, { status: 502 });
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const end = () => {
          ws.onmessage = ws.onclose = ws.onerror = null;
          ws.close();
          try {
            controller.close();
          } catch {
            // closed already
          }
        };
        ws.onmessage = (event) => {
          if (!(event.data instanceof ArrayBuffer)) return;
          if ((controller.desiredSize ?? 0) < 0) return end();
          controller.enqueue(new Uint8Array(event.data));
        };
        ws.onclose = ws.onerror = end;
        request.signal.addEventListener("abort", end);
      },
      cancel() {
        ws.close();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: MAX_BEHIND_BYTES }),
  );

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "video/mp2t",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
