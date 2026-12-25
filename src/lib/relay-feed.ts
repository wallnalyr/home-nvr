/**
 * Browser side of the live relay: one streaming request per camera that
 * starts with everything since the last keyframe (see live-relay.ts).
 *
 * What was received since the last keyframe is kept until the player
 * settles, so a second player (the canvas goes first, the video element
 * takes over) can start from there without asking the server again.
 */

import {
  Fmp4Splitter,
  avcCodec,
  fragmentStartsWithKeyframe,
  isInit,
  takeStamp,
  videoDescription,
  videoTrackId,
} from "@/lib/fmp4";
import { CONNECTION_PROBE } from "@/lib/live-timings";
import { streamId } from "@/lib/playable";
import { restoreSession } from "@/lib/session";

export interface FeedSink {
  onInit(mime: string, init: Uint8Array<ArrayBuffer>): void;
  onFragment(data: Uint8Array<ArrayBuffer>): void;
  onEnd(): void;
}

// Includes waking the phone's connection: opening the app from its saved copy,
// this is the first thing it asks the network for
const RESPONSE_TIMEOUT_MS = 9000;
// A request can fail right away while the phone is changing networks, or on a
// connection that died in the background. Asking again usually works.
const RETRY_AFTER_MS = [0, 250, 500, 750, 1000];


// Browsers allow six connections per host over HTTP/1.1, and every live
// stream holds one. Behind TLS the proxy speaks HTTP/2 and there is no such
// limit; without it, leave room for the rest of the app.
const MAX_STREAMS_HTTP1 = 4;
let openStreams = 0;

function hasRoom(): boolean {
  if (openStreams < MAX_STREAMS_HTTP1) return true;
  if (window.location.protocol !== "https:") return false;
  const entries = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return entries[0]?.nextHopProtocol !== "http/1.1";
}

export type FeedQuality = "light" | "full";

export interface FeedOptions {
  /** "light" asks for the sub stream; the answer may still be "full" */
  quality?: FeedQuality;
  /** Start at the next keyframe rather than the last one */
  fromNext?: boolean;
}

function liveUrl(slug: string, { quality, fromNext }: FeedOptions): string {
  const query = [quality === "light" && "q=light", fromNext && "from=next"].filter(Boolean);
  return `/api/live/${encodeURIComponent(slug)}${query.length ? `?${query.join("&")}` : ""}`;
}

/** A request the page started before the app's scripts ran. */
interface EarlyRequest {
  at: number;
  askedAt: number;
  abort: AbortController;
  response: Promise<Response>;
  /** When the response started (performance.now()) */
  answeredAt?: number;
}
const EARLY_MAX_AGE_MS = 10000;

/**
 * Inline script for the live page: asks for video while the browser is still
 * loading the app, so it is there when the player is. Only for cameras on
 * the screen, and only the topmost one if it has no light stream — several
 * full streams starting at once hold each other up (see stream-session.ts).
 * Only over HTTPS (HTTP/2) — see MAX_STREAMS_HTTP1.
 *
 * A tiny request goes first: the browser only tells how long name lookup and
 * connecting took once a request has ended, and those for video don't.
 */
export function earlyRequestScript(cameras: { slug: string; light: boolean }[]): string {
  const list = JSON.stringify(cameras.map((c) => [liveUrl(c.slug, { quality: "light" }), c.slug, c.light])).replace(/</g, "\\u003c");
  // One column below 640px (see camera-grid.tsx): 16:9 tiles plus a title row
  return `(function(s){if(location.protocol!=="https:"||!window.AbortController)return;fetch("${CONNECTION_PROBE}",{cache:"no-store"}).catch(function(){});var e=window.__liveEarly={},w=innerWidth,n=w<640?Math.ceil(innerHeight/((w-32)*.5625+46)):s.length;s.slice(0,n).forEach(function(k,i){if(i&&!k[2])return;var c=new AbortController(),q={at:Date.now(),askedAt:performance.now(),abort:c};q.response=fetch(k[0],{signal:c.signal,cache:"no-store"}).then(function(r){q.answeredAt=performance.now();return r});q.response.catch(function(){});e[k[1]]=q});setTimeout(function(){for(var k in e)e[k].abort.abort()},${EARLY_MAX_AGE_MS})})(${list});`;
}

/** The page's own early request for this camera; each is used once. */
function takeEarlyRequest(slug: string): EarlyRequest | null {
  const all = (window as unknown as { __liveEarly?: Record<string, EarlyRequest> }).__liveEarly;
  const early = all?.[slug];
  if (!all || !early) return null;
  delete all[slug];
  if (Date.now() - early.at > EARLY_MAX_AGE_MS / 2 && !early.answeredAt) {
    early.abort.abort();
    return null;
  }
  return early;
}

/**
 * The quickest answer to one of the app's own requests lately, in ms: about a
 * round trip to the server. A live request can't tell, since the first one
 * also waits for the connection to be made.
 */
export function roundTrip(): number {
  const since = performance.now() - 20000;
  let best = Infinity;
  for (const e of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
    if (e.startTime < since || e.requestStart === 0 || !e.name.includes("/api/")) continue;
    best = Math.min(best, e.responseStart - e.requestStart);
  }
  return best;
}

// See STAMP_AT_ATTACH in live-relay.ts
const STAMP_AT_ATTACH = 1_000_000;

export class RelayFeed {
  /** What the server sent, once open */
  quality: FeedQuality = "full";
  /** When video last arrived (ms epoch) */
  lastDataAt = 0;
  /** How far behind the camera the newest received video is, in ms */
  lag = Infinity;
  /** Video received since the page loaded, by all feeds */
  static totalBytes = 0;
  /** Request to answer, in ms: about one round trip to the server */
  turnaround = Infinity;

  private controller = new AbortController();
  private sinks = new Set<FeedSink>();
  /** When the server started to answer (performance.now()) */
  answeredAt = 0;
  private mime = "";
  private init: Uint8Array<ArrayBuffer> | null = null;
  private onDescribed: () => void = () => {};
  private onFirstVideo: () => void = () => {};
  hasVideo = false;
  private readonly whenDescribed = new Promise<void>((r) => (this.onDescribed = r));
  /** What kind of video this is (see playable.ts), once it is known */
  stream: string | null = null;
  private track: number | null = null;
  private recent: Uint8Array<ArrayBuffer>[] | null = [];
  private ended = false;

  constructor(
    private readonly slug: string,
    private readonly options: FeedOptions = {},
  ) {}

  /** Resolves true once video is on its way, false if the relay can't serve. */
  async open(): Promise<boolean> {
    if (!hasRoom()) return false;
    openStreams++;
    const timer = setTimeout(() => this.controller.abort(), RESPONSE_TIMEOUT_MS);
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      const { res, askedAt, answeredAt } = await this.request();
      const mime = res.headers.get("x-live-mime");
      if (!res.ok || !res.body || !mime) {
        this.controller.abort();
        openStreams--;
        return false;
      }
      this.answeredAt = answeredAt;
      this.turnaround = answeredAt - askedAt;
      this.quality = res.headers.get("x-live-quality") === "light" ? "light" : "full";
      this.mime = mime;
      reader = res.body.getReader();
    } catch {
      openStreams--;
      return false;
    } finally {
      clearTimeout(timer);
    }
    void this.pump(reader);
    return true;
  }

  private async request(): Promise<{ res: Response; askedAt: number; answeredAt: number }> {
    const { signal } = this.controller;
    let early = takeEarlyRequest(this.slug);
    if (early && this.options.quality !== "light") {
      early.abort.abort(); // asked for the light stream
      early = null;
    }
    if (early) signal.addEventListener("abort", () => early.abort.abort());
    let first = early?.response;
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const askedAt = first && early ? early.askedAt : performance.now();
      try {
        const res = await (first ??
          fetch(liveUrl(this.slug, this.options), { signal, cache: "no-store" }));
        const answeredAt = (first && early?.answeredAt) || performance.now();
        // iOS may have dropped the login cookie since the app was last open
        if (res.status !== 401 || renewed || !(await restoreSession())) {
          return { res, askedAt, answeredAt };
        }
        renewed = true;
      } catch (err) {
        if (signal.aborted || attempt >= RETRY_AFTER_MS.length) throw err;
        await new Promise((r) => setTimeout(r, RETRY_AFTER_MS[attempt]));
        if (signal.aborted) throw err;
      }
      first = undefined;
    }
  }

  /** Resolves once the first video is in: a feed `fromNext` can take a while. */
  readonly firstVideo = new Promise<void>((r) => (this.onFirstVideo = r));

  /** What kind of video comes; null if it ended before saying so. */
  async described(): Promise<string | null> {
    await this.whenDescribed;
    return this.stream;
  }

  /** For people: "H.264" and the like */
  get codec(): string | null {
    if (/hvc1|hev1/.test(this.mime)) return "H.265";
    return /avc1/.test(this.mime) ? "H.264" : null;
  }

  /** Send everything since the last keyframe, and all that follows, to `sink`. */
  attach(sink: FeedSink): void {
    this.sinks.add(sink);
    if (this.init) {
      sink.onInit(this.mime, this.init);
      for (const f of this.recent ?? []) sink.onFragment(f);
    }
    if (this.ended) sink.onEnd();
  }

  detach(sink: FeedSink): void {
    this.sinks.delete(sink);
  }

  /** The final player is up — stop keeping video for another one. */
  settle(): void {
    this.recent = null;
  }

  close(): void {
    this.sinks.clear();
    this.recent = null;
    this.onDescribed();
    this.controller.abort();
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const splitter = new Fmp4Splitter();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        RelayFeed.totalBytes += value.length;
        for (const unit of splitter.push(value)) this.onUnit(unit);
      }
    } catch {
      /* aborted or connection lost */
    }
    openStreams--;
    this.ended = true;
    this.onDescribed();
    for (const sink of [...this.sinks]) sink.onEnd();
  }

  private onUnit(stamped: Uint8Array<ArrayBuffer>): void {
    this.lastDataAt = Date.now();
    const { data: unit, stamp } = takeStamp(stamped);
    if (stamp !== null) {
      this.lag = performance.now() - this.answeredAt - (stamp - STAMP_AT_ATTACH);
    }
    if (!this.init || isInit(unit)) {
      // Not only at the start: some cameras change their parameters as they go
      this.init = unit;
      this.recent &&= [];
      this.track = videoTrackId(unit);
      const codec = avcCodec(unit);
      if (codec) this.mime = this.mime.replace(/avc1[^",\s]*/, codec);
      this.stream = streamId(this.mime, videoDescription(unit));
      this.onDescribed();
      for (const sink of [...this.sinks]) sink.onInit(this.mime, unit);
      return;
    }
    if (!this.hasVideo && this.track !== null && fragmentStartsWithKeyframe(unit, this.track) !== null) {
      this.hasVideo = true;
      this.onFirstVideo();
    }
    if (this.recent) {
      if (this.track !== null && fragmentStartsWithKeyframe(unit, this.track)) this.recent = [];
      this.recent.push(unit);
    }
    for (const sink of [...this.sinks]) sink.onFragment(unit);
  }
}
