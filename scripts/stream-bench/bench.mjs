#!/usr/bin/env node
/**
 * Measures how long the live grid takes to show moving video, and whether
 * it stays up, against the mock go2rtc (mock-go2rtc.mjs) and a running
 * production build of the app.
 *
 * Scenarios (each repeated --runs times):
 *   cold      fresh tab, load "/" — the "first open" case
 *   return    on Live, go to another page via the bottom nav, wait
 *             --away ms, come back
 *
 * A camera counts as live when its <video> is playing with currentTime
 * advancing, or its canvas (autoplay refused) keeps showing new pictures. After first frame the grid is watched for --watch ms more;
 * any camera whose video stops advancing for >2s in that window is
 * counted as a drop (the "loads, then fails" symptom). The mock's
 * socket counter shows how many MSE connections each load cost: 0 when the
 * app's live relay served every camera.
 *
 * Usage:
 *   node scripts/stream-bench/bench.mjs [--base http://localhost:8080] \
 *     [--password changeme] [--runs 5] [--away 3000] [--watch 15000]
 *
 * Realism options (closer to a real browser, run under xvfb-run):
 *   --headed            headed Chromium (real autoplay policy, compositor)
 *   --sw                leave the service worker enabled
 *   --no-mse            hide MediaSource entirely (WebRTC-only browser)
 *   --iphone            iPhone code path: iOS home-screen user agent, and
 *                       MediaSource only as ManagedMediaSource (iOS 17.1+)
 *   --block-autoplay    play() rejects with NotAllowedError until the first
 *                       tap, like iOS Low Power Mode; the bench taps the
 *                       page after --tap-after ms (default 3000)
 *   --block-mse-autoplay  like --block-autoplay, but WebRTC (MediaStream)
 *                       playback is still allowed — what iOS does in Low
 *                       Power Mode. Combine with mock --webrtc.
 */
import { createRequire } from "node:module";

// Playwright is not a project dependency — resolve it from wherever it is
// installed (globally, or via NODE_PATH).
const { chromium } = createRequire(import.meta.url)("playwright");

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1]]);
    return acc;
  }, []),
);
// localhost (not 127.0.0.1) so the production build's Secure cookies stick
const BASE = args.base ?? "http://localhost:8080";
const PASSWORD = args.password ?? "changeme";
const RUNS = Number(args.runs ?? 5);
const AWAY_MS = Number(args.away ?? 3000);
const AWAY_PAGE = args["away-page"] ?? "/cameras";
const WATCH_MS = Number(args.watch ?? 15000);
const TIMEOUT = Number(args.timeout ?? 20000);
const SCENARIOS = (args.scenarios ?? "cold,return").split(",");
const HEADED = process.argv.includes("--headed");
const SW = process.argv.includes("--sw");
const NO_MSE = process.argv.includes("--no-mse");
const IPHONE = process.argv.includes("--iphone");
const BLOCK_MSE_AUTOPLAY = process.argv.includes("--block-mse-autoplay");
const BLOCK_AUTOPLAY = BLOCK_MSE_AUTOPLAY || process.argv.includes("--block-autoplay");
const TAP_AFTER = Number(args["tap-after"] ?? 3000);
// iOS home-screen apps send no "Safari" token
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/**
 * Per-camera time-to-live (ms since t0, page clock), then watch for drops.
 */
async function measure(page, t0, expected) {
  return page.evaluate(
    async ({ t0, expected, timeout, watch }) => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const feeds = () => [...document.querySelectorAll(".camera-feed-container")];
      // Playback position: currentTime, or the number of different pictures
      // seen so far when the camera is painted on a canvas
      const probe = document.createElement("canvas");
      probe.width = probe.height = 32;
      const ctx = probe.getContext("2d", { willReadFrequently: true });
      const painted = new Map();
      const position = (feed, i) => {
        const c = feed.querySelector("canvas");
        if (c && c.style.display !== "none" && c.width > 0) {
          ctx.drawImage(c, 0, 0, 32, 32);
          const sum = ctx.getImageData(0, 0, 32, 32).data.reduce((h, v) => (h * 31 + v) | 0, 7);
          const p = painted.get(i) ?? { sum, n: 0 };
          if (p.sum !== sum) p.n++;
          p.sum = sum;
          painted.set(i, p);
          return p.n;
        }
        const v = feed.querySelector("video");
        return v && !v.paused && v.readyState >= 2 ? v.currentTime : null;
      };
      const live = {};
      const last = new Map();
      const deadline = t0 + timeout;
      while (performance.now() < deadline) {
        feeds().forEach((feed, i) => {
          if (live[i] !== undefined) return;
          const at = position(feed, i);
          if (at === null) return;
          const prev = last.get(i);
          last.set(i, at);
          if (prev !== undefined && at > prev) {
            live[i] = Math.round(performance.now() - t0);
          }
        });
        if (Object.keys(live).length >= expected) break;
        await sleep(25);
      }

      // Stability window
      const drops = new Set();
      const lastAdvance = new Map();
      const lastTime = new Map();
      const watchEnd = performance.now() + watch;
      while (performance.now() < watchEnd) {
        const now = performance.now();
        feeds().forEach((feed, i) => {
          const t = position(feed, i) ?? -1;
          if (!lastAdvance.has(i) || t !== lastTime.get(i)) lastAdvance.set(i, now);
          lastTime.set(i, t);
          if (now - lastAdvance.get(i) > 2000) drops.add(i);
        });
        await sleep(100);
      }
      const offline = feeds().filter((f) =>
        /Tap to retry|Camera offline/.test(f.textContent ?? ""),
      ).length;
      return { live, drops: drops.size, offline };
    },
    { t0, expected, timeout: TIMEOUT, watch: WATCH_MS },
  );
}

async function sockets(context) {
  return (await context.request.get(`${BASE}/go2rtc/api/_stats`)).json();
}

function summarize(label, samples, expected) {
  const all = samples.flatMap((s) => s.times).sort((a, b) => a - b);
  const worst = samples.map((s) => (s.times.length < expected ? Infinity : Math.max(...s.times)));
  const fails = samples.reduce((n, s) => n + (expected - s.times.length), 0);
  const drops = samples.reduce((n, s) => n + s.drops, 0);
  const socks = samples.reduce((n, s) => n + s.sockets, 0);
  const fmt = (n) => (Number.isFinite(n) ? `${n}ms` : "FAIL");
  const median = all.length ? all[Math.floor(all.length / 2)] : NaN;
  console.log(
    `${label.padEnd(7)} median ${fmt(median)} | all-live per run: ${worst.map(fmt).join(", ")}` +
      ` | never-live ${fails}/${samples.length * expected} | dropped after live ${drops}` +
      ` | sockets/load ${(socks / samples.length).toFixed(1)}`,
  );
}

const browser = await chromium.launch({ headless: !HEADED });
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    // Headless Chromium crashes the tab when the service worker touches the
    // notifications API, so it is blocked unless --sw (use with --headed)
    serviceWorkers: SW ? "allow" : "block",
    ...(IPHONE ? { userAgent: IPHONE_UA } : {}),
  });
  if (IPHONE) {
    await context.addInitScript(() => {
      window.ManagedMediaSource = window.MediaSource;
      delete window.MediaSource;
    });
  }
  if (BLOCK_AUTOPLAY) {
    await context.addInitScript((allowMediaStream) => {
      let activated = false;
      document.addEventListener("pointerdown", () => (activated = true), true);
      // Native autoplay is refused too
      Object.defineProperty(HTMLMediaElement.prototype, "autoplay", {
        get: () => false,
        set: () => {},
      });
      const setAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (name, value) {
        if (this instanceof HTMLMediaElement && name === "autoplay") return;
        return setAttribute.call(this, name, value);
      };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        const exempt = allowMediaStream && this.srcObject instanceof MediaStream;
        if (!activated && !exempt) {
          return Promise.reject(new DOMException("blocked", "NotAllowedError"));
        }
        return play.call(this);
      };
    }, BLOCK_MSE_AUTOPLAY);
  }
  if (NO_MSE) {
    await context.addInitScript(() => {
      delete window.MediaSource;
      delete window.ManagedMediaSource;
    });
  }
  // Surface client errors — they're often the whole story
  context.on("page", (page) => {
    page.on("pageerror", (e) => console.log(`  [pageerror] ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") {
        console.log(`  [console.${m.type()}] ${m.text().slice(0, 200)}`);
      }
    });
  });
  const login = await context.request.post(`${BASE}/api/auth/login`, {
    data: { username: "admin", password: PASSWORD },
  });
  if (!login.ok()) throw new Error(`login failed: ${login.status()}`);
  const expected = (await (await context.request.get(`${BASE}/api/cameras`)).json()).length;
  console.log(`cameras: ${expected}, runs: ${RUNS}, watch: ${WATCH_MS}ms`);

  const report = (name, r, i, s) =>
    console.log(
      `  ${name.padEnd(6)} #${i + 1}: live=${JSON.stringify(r.live)} drops=${r.drops} offline=${r.offline} sockets=${s}`,
    );

  if (SCENARIOS.includes("cold")) {
    const samples = [];
    for (let r = 0; r < RUNS; r++) {
      const before = (await sockets(context)).opened;
      const page = await context.newPage();
      await page.goto(`${BASE}/`, { waitUntil: "commit" });
      await page.waitForSelector(".camera-feed-container");
      if (BLOCK_AUTOPLAY && !BLOCK_MSE_AUTOPLAY) {
        setTimeout(() => page.mouse.click(5, 5).catch(() => {}), TAP_AFTER);
      }
      const res = await measure(page, 0, expected);
      await page.close();
      const opened = (await sockets(context)).opened - before;
      samples.push({ times: Object.values(res.live), drops: res.drops, sockets: opened });
      report("cold", res, r, opened);
    }
    summarize("cold", samples, expected);
  }

  if (SCENARIOS.includes("return")) {
    const samples = [];
    const page = await context.newPage();
    await page.goto(`${BASE}/`);
    await measure(page, 0, expected);
    for (let r = 0; r < RUNS; r++) {
      await page.click(`a[href="${AWAY_PAGE}"]`);
      await page.waitForURL(`**${AWAY_PAGE}`);
      await page.waitForTimeout(AWAY_MS);
      const before = (await sockets(context)).opened;
      const t0 = await page.evaluate(() => performance.now());
      await page.click('a[href="/"]');
      await page.waitForSelector(".camera-feed-container");
      const res = await measure(page, t0, expected);
      const opened = (await sockets(context)).opened - before;
      samples.push({ times: Object.values(res.live), drops: res.drops, sockets: opened });
      report("return", res, r, opened);
    }
    await page.close();
    summarize("return", samples, expected);
  }
} finally {
  await browser.close();
}
