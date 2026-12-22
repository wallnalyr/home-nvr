/**
 * Browser side of the live relay: one streaming request per camera that
 * starts with everything since the last keyframe (see live-relay.ts).
 *
 * What was received since the last keyframe is kept until the player
 * settles, so a second player (the canvas goes first, the video element
 * takes over) can start from there without asking the server again.
 */

import { Fmp4Splitter, fragmentStartsWithKeyframe, videoTrackId } from "@/lib/fmp4";

export interface FeedSink {
  onInit(mime: string, init: Uint8Array<ArrayBuffer>): void;
  onFragment(data: Uint8Array<ArrayBuffer>): void;
  onEnd(): void;
}

const RESPONSE_TIMEOUT_MS = 4000;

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

/** A request the page started before the app's scripts ran. */
interface EarlyRequest {
  at: number;
  abort: AbortController;
  response: Promise<Response>;
}
const EARLY_MAX_AGE_MS = 10000;

/**
 * Inline script for the live page: asks for every camera's video while the
 * browser is still loading the app, so it is there when the player is.
 * Only over HTTPS (HTTP/2) — see MAX_STREAMS_HTTP1.
 */
export function earlyRequestScript(slugs: string[]): string {
  const list = JSON.stringify(slugs).replace(/</g, "\\u003c");
  return `(function(s){if(location.protocol!=="https:"||!window.AbortController)return;var e=window.__liveEarly={};s.forEach(function(k){var c=new AbortController(),r=fetch("/api/live/"+encodeURIComponent(k),{signal:c.signal,cache:"no-store"});r.catch(function(){});e[k]={at:Date.now(),abort:c,response:r}});setTimeout(function(){for(var k in e)e[k].abort.abort()},${EARLY_MAX_AGE_MS})})(${list});`;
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

export class RelayFeed {
  private controller = new AbortController();
  private sinks = new Set<FeedSink>();
  /** When video last arrived (ms epoch) */
  lastDataAt = 0;
  private mime = "";
  private init: Uint8Array<ArrayBuffer> | null = null;
  private track: number | null = null;
  private recent: Uint8Array<ArrayBuffer>[] | null = [];
  private ended = false;

  constructor(private readonly slug: string) {}

  /** Resolves true once video is on its way, false if the relay can't serve. */
  async open(): Promise<boolean> {
    if (!hasRoom()) return false;
    openStreams++;
    const timer = setTimeout(() => this.controller.abort(), RESPONSE_TIMEOUT_MS);
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      const early = takeEarlyRequest(this.slug);
      if (early) {
        this.controller.signal.addEventListener("abort", () => early.abort.abort());
      }
      const res = await (early?.response ??
        fetch(`/api/live/${encodeURIComponent(this.slug)}`, {
          signal: this.controller.signal,
          cache: "no-store",
        }));
      const mime = res.headers.get("x-live-mime");
      if (!res.ok || !res.body || !mime) {
        this.controller.abort();
        openStreams--;
        return false;
      }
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
        for (const unit of splitter.push(value)) this.onUnit(unit);
      }
    } catch {
      /* aborted or connection lost */
    }
    openStreams--;
    this.ended = true;
    for (const sink of [...this.sinks]) sink.onEnd();
  }

  private onUnit(unit: Uint8Array<ArrayBuffer>): void {
    this.lastDataAt = Date.now();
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
