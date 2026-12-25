/**
 * Remembers which streams this device can't play, and how, so that the next
 * opening goes straight to a way that works. A stream is known by its codec
 * and parameters: when those change, it gets a new chance. So it does after a
 * day, and when nothing else works either.
 */

export type Way = "canvas" | "mse";

const KEY = "unplayable-streams";
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 40;

let known: Record<string, number> | null = null;

function load(): Record<string, number> {
  if (known) return known;
  known = {};
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, number>;
    for (const [id, at] of Object.entries(saved)) {
      if (Date.now() - at < KEEP_MS) known[id] = at;
    }
  } catch {
    /* starts empty */
  }
  return known;
}

export function streamId(mime: string, description: Uint8Array | null): string {
  let hash = 5381;
  for (const byte of description ?? []) hash = ((hash * 33) ^ byte) >>> 0;
  return `${mime.replace(/^.*codecs=|"/g, "")}#${hash.toString(36)}`;
}

export function cantPlay(way: Way, stream: string | null): boolean {
  return stream !== null && `${way}:${stream}` in load();
}

export function noteCantPlay(way: Way, stream: string | null): void {
  if (stream === null) return;
  const all = load();
  all[`${way}:${stream}`] = Date.now();
  const newest = Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, MAX_ENTRIES);
  known = Object.fromEntries(newest);
  save();
}

/** Give a stream a new chance in every way. Returns whether it needed one. */
export function forgetCantPlay(stream: string | null): boolean {
  const all = load();
  const ids = (["canvas", "mse"] as const).map((way) => `${way}:${stream}`).filter((id) => id in all);
  for (const id of ids) delete all[id];
  if (ids.length > 0) save();
  return ids.length > 0;
}

function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(known));
  } catch {
    /* remembered for this page then */
  }
}
