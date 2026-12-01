#!/usr/bin/env node
/**
 * Mock go2rtc + front proxy for measuring live-view startup locally.
 *
 * Emulates the parts of go2rtc the app uses, backed by ffmpeg test
 * patterns instead of real cameras:
 *   - /go2rtc/api/ws?src=<slug>   MSE over WebSocket (fMP4)
 *   - /go2rtc/api/frame.jpeg      JPEG snapshot
 *   - /go2rtc/api/streams         stream list with a producer per camera
 *   - /go2rtc/api/webrtc          502 (forces the MSE path), or forwarded to
 *                                 --webrtc <url> (any server that answers an
 *                                 SDP offer POSTed to <url>/api/webrtc?src=)
 *
 * Like a real go2rtc restream that Frigate keeps warm, each camera has one
 * long-running encoder. A new MSE client gets the init segment right away
 * and media from the NEXT keyframe on, with timestamps rebased to zero —
 * so time-to-first-frame includes the same keyframe wait a real camera has.
 *
 * Everything else is proxied to the Next server (stands in for Traefik).
 *
 * Usage:
 *   node scripts/stream-bench/mock-go2rtc.mjs --cameras front,back,side,drive \
 *     --port 8080 --app http://127.0.0.1:3000 --gop 2 --fps 15
 *
 * Optional fault injection:
 *   --handshake-delay <ms>   delay before answering the MSE handshake
 *   --audio                  add an AAC track, sent as separate per-track
 *                            fragments like go2rtc (audio samples are all
 *                            sync samples — they must not be mistaken for
 *                            video keyframes)
 *   --health-delay <ms>      delay proxied /api/system/camera-health
 *                            responses (a phone on a slow link: the first
 *                            health poll lands mid-connect)
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1]]);
    return acc;
  }, []),
);
const PORT = Number(args.port ?? 8080);
const APP = new URL(args.app ?? "http://127.0.0.1:3000");
const CAMERAS = (args.cameras ?? "front,back,side,drive").split(",");
const GOP_SECONDS = Number(args.gop ?? 2);
const FPS = Number(args.fps ?? 15);
const HANDSHAKE_DELAY = Number(args["handshake-delay"] ?? 0);
const HEALTH_DELAY = Number(args["health-delay"] ?? 0);
const WEBRTC_URL = args.webrtc ?? null;
const AUDIO = process.argv.includes("--audio");
const CODEC = AUDIO
  ? 'video/mp4; codecs="avc1.640029,mp4a.40.2"'
  : 'video/mp4; codecs="avc1.640029"';
const VIDEO_TRACK = 1; // ffmpeg numbers tracks in input order

// --- MP4 box helpers ---

function* boxes(buf) {
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    if (size < 8 || off + size > buf.length) return;
    yield { type, off, size };
    off += size;
  }
}

/** Child box of moof>traf by type, as absolute offset into moof. */
function findInTraf(moof, type) {
  for (const traf of boxes(moof.subarray(8))) {
    if (traf.type !== "traf") continue;
    const trafBuf = moof.subarray(8 + traf.off, 8 + traf.off + traf.size);
    for (const b of boxes(trafBuf.subarray(8))) {
      if (b.type === type) return 8 + traf.off + 8 + b.off;
    }
  }
  return -1;
}

/** Whether the fragment's first sample is a sync sample (keyframe). */
function isKeyframe(moof) {
  const tfhd = findInTraf(moof, "tfhd");
  const trun = findInTraf(moof, "trun");
  if (trun < 0) return false;
  let flags = null;
  if (tfhd >= 0) {
    const tf = moof.readUInt32BE(tfhd + 8) & 0xffffff;
    let o = tfhd + 16; // after fullbox header + track_ID
    if (tf & 0x1) o += 8;
    if (tf & 0x2) o += 4;
    if (tf & 0x8) o += 4;
    if (tf & 0x10) o += 4;
    if (tf & 0x20) flags = moof.readUInt32BE(o);
  }
  const rf = moof.readUInt32BE(trun + 8) & 0xffffff;
  let o = trun + 16; // after fullbox header + sample_count
  if (rf & 0x1) o += 4;
  if (rf & 0x4) {
    flags = moof.readUInt32BE(o);
    o += 4;
  } else if (rf & 0x400) {
    if (rf & 0x100) o += 4;
    if (rf & 0x200) o += 4;
    flags = moof.readUInt32BE(o);
  }
  return flags !== null && (flags & 0x10000) === 0;
}

/** Find tfdt inside moof>traf and return {pos, version}. */
function findTfdt(moof) {
  for (const traf of boxes(moof.subarray(8))) {
    if (traf.type !== "traf") continue;
    const trafBuf = moof.subarray(8 + traf.off, 8 + traf.off + traf.size);
    for (const b of boxes(trafBuf.subarray(8))) {
      if (b.type === "tfdt") {
        const pos = 8 + traf.off + 8 + b.off;
        return { pos, version: moof[pos + 8] };
      }
    }
  }
  return null;
}

function readTfdt(moof) {
  const t = findTfdt(moof);
  if (!t) return 0n;
  return t.version === 1
    ? moof.readBigUInt64BE(t.pos + 12)
    : BigInt(moof.readUInt32BE(t.pos + 12));
}

function trackId(moof) {
  const tfhd = findInTraf(moof, "tfhd");
  return tfhd < 0 ? -1 : moof.readUInt32BE(tfhd + 12);
}

function writeTfdt(moof, value) {
  const t = findTfdt(moof);
  if (!t) return;
  if (t.version === 1) moof.writeBigUInt64BE(value, t.pos + 12);
  else moof.writeUInt32BE(Number(value & 0xffffffffn), t.pos + 12);
}

// --- Per-camera encoder ---

class Camera {
  constructor(slug, index) {
    this.slug = slug;
    this.index = index;
    this.init = null; // ftyp+moov
    this.clients = new Set();
    this.pending = Buffer.alloc(0);
    this.moof = null;
    this.start();
  }

  start() {
    const colors = ["red", "green", "blue", "orange", "purple", "teal"];
    const ff = spawn(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error",
        "-re",
        "-f", "lavfi",
        "-i", `testsrc2=size=1280x720:rate=${FPS},drawbox=x=0:y=0:w=180:h=60:color=${colors[this.index % colors.length]}@0.8:t=fill,drawtext=text='${this.slug}':x=10:y=15:fontsize=28:fontcolor=white`,
        ...(AUDIO
          ? ["-f", "lavfi", "-i", `sine=frequency=${440 + this.index * 110}:sample_rate=16000`,
             "-c:a", "aac", "-b:a", "32k"]
          : []),
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-tune", "zerolatency",
        "-profile:v", "high",
        "-level", "4.1",
        "-pix_fmt", "yuv420p",
        "-g", String(GOP_SECONDS * FPS),
        "-keyint_min", String(GOP_SECONDS * FPS),
        "-sc_threshold", "0",
        "-f", "mp4",
        // One fragment per frame, like go2rtc's MSE output
        "-movflags", `empty_moov+default_base_moof+frag_custom${AUDIO ? "+separate_moof" : ""}`,
        "-frag_duration", "1",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    ff.stdout.on("data", (chunk) => this.onData(chunk));
    ff.on("exit", (code) => {
      console.error(`[mock] encoder for ${this.slug} exited (${code}), restarting`);
      this.init = null;
      this.pending = Buffer.alloc(0);
      setTimeout(() => this.start(), 500);
    });
  }

  onData(chunk) {
    this.pending = Buffer.concat([this.pending, chunk]);
    let consumed = 0;
    for (const b of boxes(this.pending)) {
      const box = Buffer.from(this.pending.subarray(b.off, b.off + b.size));
      consumed = b.off + b.size;
      if (b.type === "ftyp" || b.type === "moov") {
        if (b.type === "ftyp") this.ftyp = box;
        else this.init = Buffer.concat([this.ftyp ?? Buffer.alloc(0), box]);
      } else if (b.type === "moof") {
        this.moof = box;
      } else if (b.type === "mdat" && this.moof) {
        this.onFragment(this.moof, box);
        this.moof = null;
      }
    }
    this.pending = this.pending.subarray(consumed);
  }

  onFragment(moof, mdat) {
    const decodeTime = readTfdt(moof);
    const track = trackId(moof);
    const key = track === VIDEO_TRACK && isKeyframe(moof);
    for (const c of this.clients) {
      if (c.ws.readyState !== 1 || !c.ready) continue;
      // Like go2rtc: start each viewer at a video keyframe; each track's
      // timestamps are rebased from its first fragment after that
      if (!c.started) {
        if (!key) continue;
        c.started = true;
      }
      if (!c.base.has(track)) c.base.set(track, decodeTime);
      const m = Buffer.from(moof);
      writeTfdt(m, decodeTime - c.base.get(track));
      c.ws.send(Buffer.concat([m, mdat]));
    }
  }

  addClient(ws) {
    const client = { ws, base: new Map(), started: false, ready: false };
    this.clients.add(client);
    ws.on("close", () => {
      this.clients.delete(client);
      if (process.env.MOCK_VERBOSE) console.log(`[mock] ${Date.now() % 100000} ws close ${this.slug}`);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.type !== "mse") return;
      setTimeout(() => {
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify({ type: "mse", value: CODEC }));
        const sendInit = () => {
          if (ws.readyState !== 1) return;
          if (!this.init) return setTimeout(sendInit, 100);
          ws.send(this.init);
          client.ready = true; // media starts at the next keyframe
        };
        sendInit();
      }, HANDSHAKE_DELAY);
    });
  }
}

const stats = { opened: 0 };
const cameras = new Map(CAMERAS.map((slug, i) => [slug, new Camera(slug, i)]));

function snapshot(slug) {
  return new Promise((resolve) => {
    const ff = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=1",
      "-vf", `drawtext=text='${slug} (snapshot)':x=10:y=15:fontsize=28:fontcolor=white`,
      "-frames:v", "1", "-f", "mjpeg", "pipe:1",
    ]);
    const parts = [];
    ff.stdout.on("data", (d) => parts.push(d));
    ff.on("exit", () => resolve(Buffer.concat(parts)));
  });
}

// --- HTTP ---

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/go2rtc/")) {
    const path = url.pathname.slice("/go2rtc".length);
    const src = url.searchParams.get("src") ?? "";
    if (path === "/api/_stats") {
      // Bench-only: how many MSE sockets have been opened / are open
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ opened: stats.opened, open: [...cameras.values()].reduce((n, c) => n + c.clients.size, 0) }));
      return;
    }
    if (path === "/api/streams") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Object.fromEntries(
        [...cameras.keys()].map((s) => [s, { producers: [{ url: "mock" }] }]),
      )));
      return;
    }
    if (path === "/api/frame.jpeg") {
      if (!cameras.has(src)) { res.statusCode = 404; res.end(); return; }
      if (req.method === "HEAD") { res.end(); return; }
      const jpg = await snapshot(src);
      res.setHeader("content-type", "image/jpeg");
      res.end(jpg);
      return;
    }
    if (path === "/api/webrtc" && WEBRTC_URL && req.method === "POST") {
      const up = http.request(
        `${WEBRTC_URL}/api/webrtc?src=${encodeURIComponent(src)}`,
        { method: "POST", headers: { "content-type": req.headers["content-type"] ?? "application/sdp" } },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      up.on("error", () => { res.statusCode = 502; res.end(); });
      req.pipe(up);
      return;
    }
    res.statusCode = path === "/api/webrtc" ? 502 : 404;
    res.end();
    return;
  }

  // Proxy everything else to the app
  if (HEALTH_DELAY && url.pathname === "/api/system/camera-health") {
    await new Promise((r) => setTimeout(r, HEALTH_DELAY));
  }
  const upstream = http.request(
    {
      host: APP.hostname,
      port: APP.port,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: req.headers.host },
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => { res.statusCode = 502; res.end(); });
  req.pipe(upstream);
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/go2rtc/api/ws") return socket.destroy();
  const cam = cameras.get(url.searchParams.get("src") ?? "");
  if (!cam) return socket.destroy();
  stats.opened++;
  if (process.env.MOCK_VERBOSE) console.log(`[mock] ${Date.now() % 100000} ws open ${cam.slug}`);
  wss.handleUpgrade(req, socket, head, (ws) => cam.addClient(ws));
});

server.listen(PORT, () => {
  console.log(`[mock] go2rtc + proxy on :${PORT} -> app ${APP.href} | cameras=${CAMERAS.join(",")} gop=${GOP_SECONDS}s fps=${FPS} audio=${AUDIO}`);
});
