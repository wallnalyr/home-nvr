# Stream startup bench

Measures how fast the live grid shows moving video, and whether it stays up,
without real cameras or Frigate.

- `mock-go2rtc.mjs` stands in for go2rtc and Traefik. Each camera gets one
  always-on ffmpeg test-pattern encoder, the same way Frigate keeps the
  restream warm. It serves MSE over WebSocket the way go2rtc does: the init
  segment first, then one fragment per frame starting at the next keyframe,
  with timestamps rebased to zero. It also serves `frame.jpeg` and
  `/api/streams`, and proxies everything else to the app.
  The app's live relay connects to it just like it does to go2rtc, so a
  normal run measures the relay. Stop the relay from being used (block
  `/api/live/`) to measure go2rtc directly.
- `webrtc-helper.mjs` (optional) answers WebRTC offers with real H.264 over
  RTP, so the WebRTC path can be tested too. Pass it to the mock with
  `--webrtc http://127.0.0.1:8090`. It needs `werift` (not a project
  dependency, see the file header).
- `bench.mjs` uses Playwright to load the live grid ("cold") and to come back
  to it from another page ("return"). It records each camera's
  time-to-first-frame, counts cameras that stall after going live, and
  counts how many MSE sockets each load opened.

## Running

Requirements: `ffmpeg`, a Chromium for Playwright, and a production build of
the app (`npm run build`).

```bash
# 1. DB with a few cameras (rtspUrl is ignored by the mock)
export DATABASE_URL=file:/tmp/bench.db
npx prisma migrate deploy
# ...insert cameras with slugs front, back, side, drive

# 2. App, pointed at the mock
FRIGATE_INTERNAL_URL=http://127.0.0.1:8080/go2rtc FRIGATE_URL=http://127.0.0.1:8080/frigate \
  ADMIN_PASSWORD=changeme JWT_SECRET=bench PORT=3000 HOSTNAME=127.0.0.1 \
  node .next/standalone/server.js

# 3. Mock go2rtc + proxy on :8080
node scripts/stream-bench/mock-go2rtc.mjs --cameras front,back,side,drive --gop 2

# 4. Bench
node scripts/stream-bench/bench.mjs --runs 5
```

Browser options: `--iphone` (iOS home-screen user agent, MediaSource only as
ManagedMediaSource), `--no-mse` (WebRTC-only browser), `--block-autoplay`
(play() refused until a tap) and `--block-mse-autoplay` (refused for MSE but
allowed for WebRTC and canvas, as iOS does in Low Power Mode), plus `--headed` and `--sw`
for a real headed Chromium with the service worker (run under `xvfb-run`).

Useful mock options: `--gop <s>` (keyframe interval; real cameras are often
2–4s), `--health-delay <ms>` (slow camera-health responses, like a phone on
a weak link), and `--handshake-delay <ms>`.
