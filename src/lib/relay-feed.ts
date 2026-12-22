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
  fragmentStartsWithKeyframe,
  takeStamp,
  videoTrackId,
} from "@/lib/fmp4";

export interface FeedSink {
  onInit(mime: string, init: Uint8Array<ArrayBuffer>): void;
  onFragment(data: Uint8Array<ArrayBuffer>): void;
  onEnd(): void;
}

const RESPONSE_TIMEOUT_MS = 6000;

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
 */
export function earlyRequestScript(cameras: { slug: string; light: boolean }[]): string {
  const list = JSON.stringify(cameras.map((c) => [liveUrl(c.slug, { quality: "light" }), c.slug, c.light])).replace(/</g, "\\u003c");
  // One column below 640px (see camera-grid.tsx): 16:9 tiles plus a title row
  return `(function(s){if(location.protocol!=="https:"||!window.AbortController)return;var e=window.__liveEarly={},w=innerWidth,n=w<640?Math.ceil(innerHeight/((w-32)*.5625+46)):s.length;s.slice(0,n).forEach(function(k,i){if(i&&!k[2])return;var c=new AbortController(),q={at:Date.now(),askedAt:performance.now(),abort:c};q.response=fetch(k[0],{signal:c.signal,cache:"no-store"}).then(function(r){q.answeredAt=performance.now();return r});q.response.catch(function(){});e[k[1]]=q});setTimeout(function(){for(var k in e)e[k].abort.abort()},${EARLY_MAX_AGE_MS})})(${list});`;
}

/** The page's own early request for this camera; each is used once. */
function takeEarlyRequest(slug: string): EarlyRequest | null {
  const all = (window as unknown as { __liveEarly?: Record<string, EarlyRequest> }).__liveEarly;
  const early = all?.[slug];
  if (!all || !early) return null;
  delete all[slug];
  if (Date.now() - early.at > EARLY_MAX_AGE_MS / 2) {
    early.abort.abort();
    return null;
  }
  return early;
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
  private answeredAt = 0;
  private mime = "";
  private init: Uint8Array<ArrayBuffer> | null = null;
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
    const askedAt = performance.now();
    try {
      const early = this.options.quality === "light" ? takeEarlyRequest(this.slug) : null;
      if (early) {
        this.controller.signal.addEventListener("abort", () => early.abort.abort());
      }
      const res = await (early?.response ??
        fetch(liveUrl(this.slug, this.options), {
          signal: this.controller.signal,
          cache: "no-store",
        }));
      const mime = res.headers.get("x-live-mime");
      if (!res.ok || !res.body || !mime) {
        this.controller.abort();
        openStreams--;
        return false;
      }
      this.answeredAt = early?.answeredAt ?? performance.now();
      this.turnaround = this.answeredAt - (early?.askedAt ?? askedAt);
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
    for (const sink of [...this.sinks]) sink.onEnd();
  }

  private onUnit(stamped: Uint8Array<ArrayBuffer>): void {
    this.lastDataAt = Date.now();
    const { data: unit, stamp } = takeStamp(stamped);
    if (stamp !== null) {
      this.lag = performance.now() - this.answeredAt - (stamp - STAMP_AT_ATTACH);
    }
    if (!this.init) {
      this.init = unit;
      this.track = videoTrackId(unit);
      for (const sink of [...this.sinks]) sink.onInit(this.mime, unit);
      return;
    }
    if (this.recent) {
      if (this.track !== null && fragmentStartsWithKeyframe(unit, this.track)) this.recent = [];
      this.recent.push(unit);
    }
    for (const sink of [...this.sinks]) sink.onFragment(unit);
  }
}
