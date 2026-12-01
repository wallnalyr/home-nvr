#!/usr/bin/env node
/**
 * Bench-only WebRTC answerer for mock-go2rtc.mjs --webrtc.
 *
 * POST /api/webrtc?src=<slug> with an SDP offer -> SDP answer that streams
 * that camera's H.264 test pattern (one always-on ffmpeg RTP encoder per
 * camera, like go2rtc's warm restream; new viewers wait for the next
 * keyframe). Video only — the offered audio section is accepted but silent.
 *
 * Needs werift, which is not a project dependency:
 *   npm install --prefix /tmp/werift werift@0.19.9
 *   NODE_PATH=/tmp/werift/node_modules node scripts/stream-bench/webrtc-helper.mjs \
 *     --cameras front,back,side,drive --gop 2 [--port 8090] [--answer-delay <ms>]
 */
import http from "node:http";
import dgram from "node:dgram";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

// werift is not a project dependency — resolve it via NODE_PATH
const { RTCPeerConnection, MediaStreamTrack, RTCRtpCodecParameters } =
  createRequire(import.meta.url)("werift");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1]]);
    return acc;
  }, []),
);
const PORT = Number(args.port ?? 8090);
const CAMERAS = (args.cameras ?? "front,back,side,drive").split(",");
const GOP = Number(args.gop ?? 2), FPS = 15;
const ANSWER_DELAY = Number(args["answer-delay"] ?? 0);

const tracks = new Map(CAMERAS.map((c) => [c, new Set()]));
CAMERAS.forEach((slug) => {
  const sock = dgram.createSocket("udp4");
  sock.on("message", (buf) => { for (const t of tracks.get(slug)) t.writeRtp(buf); });
  sock.bind(0, "127.0.0.1", () => {
    const port = sock.address().port;
    const start = () => {
      const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi",
        "-i", `testsrc2=size=1280x720:rate=${FPS},drawtext=text='${slug} webrtc':x=10:y=15:fontsize=28:fontcolor=white`,
        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-level", "3.1",
        "-pix_fmt", "yuv420p", "-bf", "0", "-g", String(GOP * FPS), "-keyint_min", String(GOP * FPS), "-sc_threshold", "0",
        "-f", "rtp", "-payload_type", "96", `rtp://127.0.0.1:${port}?pkt_size=1200`], { stdio: ["ignore", "ignore", "inherit"] });
      ff.on("exit", () => setTimeout(start, 500));
    };
    start();
  });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const slug = url.searchParams.get("src");
  if (req.method !== "POST" || !tracks.has(slug)) { res.statusCode = 404; return res.end(); }
  let sdp = ""; for await (const c of req) sdp += c;
  try {
    const pc = new RTCPeerConnection({
      // Local only: no STUN (unreachable hosts stall gathering for seconds)
      iceServers: [], iceUseIpv6: false,
      codecs: {
        video: [new RTCRtpCodecParameters({
          mimeType: "video/H264", clockRate: 90000,
          rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }],
          parameters: "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1",
        })],
        audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48000, channels: 2 })],
      },
    });
    const track = new MediaStreamTrack({ kind: "video" });
    await pc.setRemoteDescription({ type: "offer", sdp });
    const vt = pc.getTransceivers().find((t) => t.kind === "video");
    vt.sender.replaceTrack(track);
    vt.setDirection("sendonly");
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise((r) => { if (pc.iceGatheringState === "complete") r(); pc.iceGatheringStateChange.subscribe((s) => s === "complete" && r()); setTimeout(r, 300); });
    tracks.get(slug).add(track);
    pc.connectionStateChange.subscribe((s) => { if (s === "closed" || s === "failed" || s === "disconnected") tracks.get(slug).delete(track); });
    if (ANSWER_DELAY) await new Promise((r) => setTimeout(r, ANSWER_DELAY));
    res.setHeader("content-type", "application/sdp");
    res.end(pc.localDescription.sdp);
    console.log(`[rtc] answered ${slug}`);
  } catch (e) {
    console.error("[rtc] error", e);
    res.statusCode = 500; res.end();
  }
}).listen(PORT, () => console.log(`[rtc] listening :${PORT}`));
