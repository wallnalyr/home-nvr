/**
 * Server side of short pieces (see vod-parts.ts): fetches a piece from Frigate
 * once and keeps it for a moment, since the player asks for its parts one after
 * the other. For a recent recording, Frigate looks it up again on every request.
 */

import {
  buildPart,
  findMoof,
  keyframeInterval,
  type Layout,
  planCuts,
  readLayout,
  readTracks,
  selectPart,
} from "@/lib/vod-parts";

const FRIGATE_URL = process.env.FRIGATE_URL || "http://frigate:5000";
const ANSWER_MS = 15000;
const STALL_MS = 10000;
const KEEP_MS = 30000;
const KEEP_BYTES = 64 * 1024 * 1024;

export class UpstreamError extends Error {
  constructor(
    readonly status: number,
    what = `answered ${status}`,
  ) {
    super(`Frigate ${what}`);
  }
}

const CAMERA_PATH = /^\/vod\/([^/]+)\/start\/([\d.]+)\/end\/([\d.]+)\//;

/**
 * How many recording files Frigate has for the time that a path asks for; null
 * if it can't tell. Depending on its version, Frigate reports a recording that
 * is gone as an error of the server.
 */
export async function countRecordings(path: string): Promise<number | null> {
  const [, camera, after, before] = path.match(CAMERA_PATH) ?? [];
  if (!camera) return null;
  try {
    const res = await fromFrigate(`/api/${camera}/recordings?after=${after}&before=${before}`);
    const list = await res.json();
    return Array.isArray(list) ? list.length : null;
  } catch {
    return null;
  }
}

/** Fetch from Frigate. The time limit is for its answer to start, not for all of it. */
export async function fromFrigate(path: string, signal?: AbortSignal): Promise<Response> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new UpstreamError(504, `gave no answer within ${ANSWER_MS / 1000} s`)), ANSWER_MS);
  try {
    const res = await fetch(`${FRIGATE_URL}${path}`, {
      cache: "no-store",
      signal: signal ? AbortSignal.any([limit.signal, signal]) : limit.signal,
    });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new UpstreamError(res.status);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

class Piece {
  used = Date.now();
  size = 0;
  private data = Buffer.alloc(0);
  private done = false;
  private failed: unknown = null;
  private waiting: (() => void)[] = [];
  private layoutPromise: Promise<Layout> | null = null;

  constructor(
    path: string,
    private readonly init: Promise<Buffer>,
  ) {
    this.load(path).catch((error) => {
      this.failed = error ?? new Error("failed");
    }).finally(() => {
      this.done = true;
      this.wake();
    });
  }

  get broken(): boolean {
    return this.failed !== null;
  }

  private wake() {
    for (const f of this.waiting.splice(0)) f();
  }

  private async load(path: string) {
    const res = await fromFrigate(path);
    const expected = Number(res.headers.get("content-length")) || 0;
    this.data = Buffer.allocUnsafe(expected || 1024 * 1024);
    const reader = res.body!.getReader();
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new UpstreamError(504, "stopped sending")), STALL_MS);
      });
      const { done, value } = await Promise.race([reader.read(), stalled])
        .catch((error) => {
          reader.cancel().catch(() => {});
          throw error;
        })
        .finally(() => clearTimeout(timer));
      if (done) break;
      if (this.size + value.length > this.data.length) {
        const larger = Buffer.allocUnsafe(Math.max(this.data.length * 2, this.size + value.length));
        this.data.copy(larger, 0, 0, this.size);
        this.data = larger;
      }
      this.data.set(value, this.size);
      this.size += value.length;
      this.wake();
    }
    if (expected && this.size < expected) throw new UpstreamError(502, "sent only a part");
  }

  private async until(size: number) {
    while (this.size < size) {
      if (this.failed) throw this.failed;
      if (this.done) throw new UpstreamError(502, "sent only a part");
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  layout(): Promise<Layout> {
    return (this.layoutPromise ??= (async () => {
      const tracks = readTracks(await this.init);
      let moof: ReturnType<typeof findMoof>;
      while (!(moof = findMoof(this.data.subarray(0, this.size)))) await this.until(this.size + 1);
      await this.until(moof.end);
      return readLayout(this.data.subarray(0, moof.end), tracks);
    })());
  }

  async part(from: number, to: number, sequence: number): Promise<Buffer> {
    this.used = Date.now();
    const part = selectPart(await this.layout(), from, to);
    await this.until(part.end);
    this.used = Date.now();
    return buildPart(part, this.data.subarray(part.start, part.end), sequence);
  }
}

const pieces = new Map<string, Piece>();
const inits = new Map<string, { at: number; init: Promise<Buffer> }>();
let sweeper: ReturnType<typeof setInterval> | null = null;

function sweep() {
  const now = Date.now();
  let total = 0;
  // The most recently used ones stay, as far as they fit
  for (const [key, piece] of [...pieces].sort((a, b) => b[1].used - a[1].used)) {
    total += piece.size;
    if (piece.broken || now - piece.used > KEEP_MS || total > KEEP_BYTES) pieces.delete(key);
  }
  for (const [key, { at }] of inits) if (now - at > 10 * 60 * 1000) inits.delete(key);
  if (pieces.size === 0 && inits.size === 0 && sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
}

function loadInit(path: string): Promise<Buffer> {
  let entry = inits.get(path);
  if (!entry) {
    entry = {
      at: Date.now(),
      init: fromFrigate(path).then(async (res) => Buffer.from(await res.arrayBuffer())),
    };
    entry.init.catch(() => inits.delete(path));
    inits.set(path, entry);
  }
  return entry.init;
}

/** `version` tells apart what the same address held at different times. */
function getPiece(path: string, initPath: string, version: string): Piece {
  const key = `${path}?${version}`;
  let piece = pieces.get(key);
  if (!piece || piece.broken) {
    piece = new Piece(path, loadInit(initPath));
    pieces.set(key, piece);
    sweep();
    sweeper ??= setInterval(sweep, KEEP_MS / 2);
    sweeper.unref?.();
  }
  return piece;
}

const PIECE_LINE = /^seg-(\d+)[A-Za-z0-9-]*\.m4s$/;
const INIT_LINE = /^#EXT-X-MAP:URI="([A-Za-z0-9-]+\.mp4)"/m;

/**
 * Rewrite a playlist so that it lists short pieces. The first piece is fetched
 * for that, which the player needs next anyway. If anything about it is not as
 * expected, the playlist stays as Frigate made it.
 */
export async function shortenPlaylist(playlist: string, folder: string): Promise<string> {
  const initName = playlist.match(INIT_LINE)?.[1];
  const lines = playlist.split("\n");
  const first = lines.findIndex((l) => PIECE_LINE.test(l));
  if (!initName || first < 1) return playlist;

  const lengthOf = (index: number) => Math.round(Number(lines[index - 1].match(/^#EXTINF:([\d.]+)/)?.[1]) * 1000);
  let interval: number;
  try {
    const layout = await getPiece(
      `${folder}/${lines[first]}`,
      `${folder}/${initName}`,
      String(lengthOf(first)),
    ).layout();
    interval = keyframeInterval(layout);
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    console.warn("[Recordings] Can't cut this recording into short pieces:", error);
    return playlist;
  }

  let longest = 1;
  const out: string[] = [];
  lines.forEach((line, index) => {
    if (line.startsWith("#EXTINF:")) return;
    // Not every short piece starts with a keyframe
    if (line === "#EXT-X-INDEPENDENT-SEGMENTS") return;
    if (!PIECE_LINE.test(line)) return void out.push(line);
    const length = lengthOf(index);
    const cuts = planCuts(length, interval, index === first);
    cuts.forEach((from, i) => {
      const to = cuts[i + 1] ?? length;
      longest = Math.max(longest, Math.ceil((to - from) / 1000));
      out.push(`#EXTINF:${((to - from) / 1000).toFixed(3)},`);
      out.push(`${line}?from=${from}&to=${to}&of=${length}&init=${initName}`);
    });
  });
  return out.join("\n").replace(/#EXT-X-TARGETDURATION:\d+/, `#EXT-X-TARGETDURATION:${longest}`);
}

/** One short piece, asked for with the address that shortenPlaylist() gave. */
export async function shortPiece(path: string, query: URLSearchParams): Promise<Buffer | null> {
  const [from, to, of] = ["from", "to", "of"].map((name) => Number(query.get(name) ?? NaN));
  const init = query.get("init") ?? "";
  if (![from, to, of].every(Number.isInteger) || from < 0 || to <= from || !/^[A-Za-z0-9-]+\.mp4$/.test(init)) {
    return null;
  }
  const folder = path.slice(0, path.lastIndexOf("/"));
  return getPiece(path, `${folder}/${init}`, String(of)).part(from, to, Math.round(from / 100) + 1);
}
