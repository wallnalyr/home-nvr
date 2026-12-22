/**
 * Minimal fragmented-MP4 handling for live video, shared by the browser
 * player and the server-side live relay (live-relay.ts).
 *
 * go2rtc sends one moof+mdat per WebSocket message. To trim the
 * SourceBuffer safely the player needs to know where keyframes are:
 * SourceBuffer.remove() also drops every frame that depends on a removed
 * frame up to the next keyframe, so trimming to an arbitrary time can
 * delete the frames currently playing and freeze the video.
 */

export type Bytes = ArrayBuffer | Uint8Array;

function viewOf(data: Bytes): DataView {
  return data instanceof Uint8Array
    ? new DataView(data.buffer, data.byteOffset, data.byteLength)
    : new DataView(data);
}

interface Box {
  type: string;
  start: number; // offset of the box header
  size: number;
}

function* boxes(view: DataView, start: number, end: number): Generator<Box> {
  let off = start;
  while (off + 8 <= end) {
    const size = view.getUint32(off);
    if (size < 8 || off + size > end) return;
    const type = String.fromCharCode(
      view.getUint8(off + 4),
      view.getUint8(off + 5),
      view.getUint8(off + 6),
      view.getUint8(off + 7),
    );
    yield { type, start: off, size };
    off += size;
  }
}

function child(view: DataView, parent: Box, type: string): Box | null {
  for (const b of boxes(view, parent.start + 8, parent.start + parent.size)) {
    if (b.type === type) return b;
  }
  return null;
}

function topLevel(view: DataView, type: string): Box | null {
  for (const b of boxes(view, 0, view.byteLength)) {
    if (b.type === type) return b;
  }
  return null;
}

/**
 * Track ID of the video track in an init segment (ftyp+moov), or null if
 * the data isn't an init segment or has no video track.
 */
export function videoTrackId(init: Bytes): number | null {
  try {
    const view = viewOf(init);
    const moov = topLevel(view, "moov");
    if (!moov) return null;
    for (const trak of boxes(view, moov.start + 8, moov.start + moov.size)) {
      if (trak.type !== "trak") continue;
      const tkhd = child(view, trak, "tkhd");
      const mdia = child(view, trak, "mdia");
      const hdlr = mdia && child(view, mdia, "hdlr");
      if (!tkhd || !hdlr) continue;
      // hdlr: fullbox header (12) + pre_defined (4) + handler_type
      if (view.getUint32(hdlr.start + 16) !== 0x76696465 /* "vide" */) continue;
      // tkhd: fullbox header, then creation/modification times (64-bit in v1)
      const version = view.getUint8(tkhd.start + 8);
      return view.getUint32(tkhd.start + 12 + (version === 1 ? 16 : 8));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether a media segment starts a video GOP: it carries the video track
 * and its first video sample is a sync sample (keyframe).
 *
 * go2rtc sends each track in its own moof, and every audio sample is a
 * sync sample — so only the video track's flags count. Returns null when
 * that can't be determined (not a moof, no fragment for the video track),
 * so callers can tell "not a keyframe" from "unknown".
 */
export function fragmentStartsWithKeyframe(
  data: Bytes,
  videoTrack: number,
): boolean | null {
  try {
    const view = viewOf(data);
    const moof = topLevel(view, "moof");
    if (!moof) return null;

    for (const traf of boxes(view, moof.start + 8, moof.start + moof.size)) {
      if (traf.type !== "traf") continue;
      const tfhd = child(view, traf, "tfhd");
      if (!tfhd || view.getUint32(tfhd.start + 12) !== videoTrack) continue;
      const trun = child(view, traf, "trun");
      if (!trun) return null;

      let flags: number | null = null;
      const tf = view.getUint32(tfhd.start + 8) & 0xffffff;
      let o = tfhd.start + 16; // fullbox header + track_ID
      if (tf & 0x1) o += 8; // base_data_offset
      if (tf & 0x2) o += 4; // sample_description_index
      if (tf & 0x8) o += 4; // default_sample_duration
      if (tf & 0x10) o += 4; // default_sample_size
      if (tf & 0x20) flags = view.getUint32(o); // default_sample_flags

      const rf = view.getUint32(trun.start + 8) & 0xffffff;
      o = trun.start + 16; // fullbox header + sample_count
      if (rf & 0x1) o += 4; // data_offset
      if (rf & 0x4) {
        flags = view.getUint32(o); // first_sample_flags
      } else if (rf & 0x400) {
        if (rf & 0x100) o += 4; // sample_duration
        if (rf & 0x200) o += 4; // sample_size
        flags = view.getUint32(o); // sample_flags of sample 0
      }
      if (flags === null) return null;
      // sample_is_non_sync_sample
      return (flags & 0x10000) === 0;
    }
    return null; // no fragment for the video track (e.g. audio)
  } catch {
    return null;
  }
}

/** Timescale (units per second) of every track in an init segment. */
export function trackTimescales(init: Bytes): Map<number, number> {
  const out = new Map<number, number>();
  try {
    const view = viewOf(init);
    const moov = topLevel(view, "moov");
    if (!moov) return out;
    for (const trak of boxes(view, moov.start + 8, moov.start + moov.size)) {
      if (trak.type !== "trak") continue;
      const tkhd = child(view, trak, "tkhd");
      const mdia = child(view, trak, "mdia");
      const mdhd = mdia && child(view, mdia, "mdhd");
      if (!tkhd || !mdhd) continue;
      const id = view.getUint32(tkhd.start + 12 + (view.getUint8(tkhd.start + 8) === 1 ? 16 : 8));
      const scale = view.getUint32(mdhd.start + 12 + (view.getUint8(mdhd.start + 8) === 1 ? 16 : 8));
      if (scale > 0) out.set(id, scale);
    }
  } catch {
    /* malformed — return what was read */
  }
  return out;
}

/**
 * Decoder configuration record (avcC / hvcC payload) of the video track,
 * as WebCodecs' VideoDecoder wants it, or null if there is none.
 */
export function videoDescription(init: Bytes): Uint8Array | null {
  try {
    const view = viewOf(init);
    const moov = topLevel(view, "moov");
    if (!moov) return null;
    for (const trak of boxes(view, moov.start + 8, moov.start + moov.size)) {
      if (trak.type !== "trak") continue;
      const mdia = child(view, trak, "mdia");
      const minf = mdia && child(view, mdia, "minf");
      const stbl = minf && child(view, minf, "stbl");
      const stsd = stbl && child(view, stbl, "stsd");
      if (!stsd) continue;
      // stsd: fullbox header (12) + entry_count (4), then the sample entry;
      // a visual sample entry has 78 bytes of fields before its child boxes
      const entry = stsd.start + 16;
      const end = entry + view.getUint32(entry);
      for (const b of boxes(view, entry + 8 + 78, Math.min(end, stsd.start + stsd.size))) {
        if (b.type === "avcC" || b.type === "hvcC") {
          return new Uint8Array(view.buffer, view.byteOffset + b.start + 8, b.size - 8).slice();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface FragmentTiming {
  track: number;
  /** Decode time of the first sample, in the track's timescale */
  decodeTime: number;
  samples: number;
}

function readTfdt(view: DataView, tfdt: Box): number {
  const o = tfdt.start + 12;
  return view.getUint8(tfdt.start + 8) === 1
    ? view.getUint32(o) * 0x100000000 + view.getUint32(o + 4)
    : view.getUint32(o);
}

/** Track and timing of a media fragment, or null if it isn't one. */
export function fragmentTiming(data: Bytes): FragmentTiming | null {
  try {
    const view = viewOf(data);
    const moof = topLevel(view, "moof");
    const traf = moof && child(view, moof, "traf");
    const tfhd = traf && child(view, traf, "tfhd");
    const tfdt = traf && child(view, traf, "tfdt");
    const trun = traf && child(view, traf, "trun");
    if (!tfhd || !tfdt || !trun) return null;
    return {
      track: view.getUint32(tfhd.start + 12),
      decodeTime: readTfdt(view, tfdt),
      samples: view.getUint32(trun.start + 12),
    };
  } catch {
    return null;
  }
}

/**
 * Copy of a fragment with its decode time replaced. The timeline of a
 * long-running stream starts hours before a viewer joins, and each track's
 * clock drifts on its own, so every viewer gets its own zero.
 */
export function withDecodeTime(data: Uint8Array, decodeTime: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(data);
  const view = viewOf(out);
  const moof = topLevel(view, "moof");
  const traf = moof && child(view, moof, "traf");
  const tfdt = traf && child(view, traf, "tfdt");
  if (!tfdt) return out;
  const t = Math.max(0, Math.round(decodeTime));
  const o = tfdt.start + 12;
  if (view.getUint8(tfdt.start + 8) === 1) {
    view.setUint32(o, Math.floor(t / 0x100000000));
    view.setUint32(o + 4, t % 0x100000000);
  } else {
    view.setUint32(o, t % 0x100000000);
  }
  return out;
}

/** Payload of the fragment's mdat box (the encoded sample). */
export function fragmentPayload(data: Bytes): Uint8Array | null {
  const view = viewOf(data);
  const mdat = topLevel(view, "mdat");
  if (!mdat) return null;
  return new Uint8Array(view.buffer, view.byteOffset + mdat.start + 8, mdat.size - 8);
}

const STAMP_BYTES = 16;

/**
 * A 16-byte box the relay puts in front of every fragment, saying when the
 * fragment came in from the camera (ms, on a clock that is only meaningful
 * within one response). The player takes it off again; it is what lets it
 * tell "caught up with live" from "still downloading what came before".
 */
export function stampBox(ms: number): Uint8Array {
  const out = new Uint8Array(STAMP_BYTES);
  const view = viewOf(out);
  view.setUint32(0, STAMP_BYTES);
  out.set([0x73, 0x6b, 0x69, 0x70], 4); // "skip"
  view.setUint32(8, Math.max(0, Math.round(ms)));
  return out;
}

/** The fragment without its stamp, and the stamp (null if it had none). */
export function takeStamp(
  unit: Uint8Array<ArrayBuffer>,
): { data: Uint8Array<ArrayBuffer>; stamp: number | null } {
  const view = viewOf(unit);
  if (unit.length <= STAMP_BYTES || view.getUint32(4) !== 0x736b6970) {
    return { data: unit, stamp: null };
  }
  return { data: unit.subarray(STAMP_BYTES), stamp: view.getUint32(8) };
}

/**
 * Cuts a byte stream back into init segments (ftyp+moov) and fragments
 * (moof+mdat), however the bytes were chunked in transit.
 */
export class Fmp4Splitter {
  private chunks: Uint8Array[] = [];
  private length = 0;
  private scanned = 0; // bytes of complete boxes at the front of the data

  constructor(private readonly maxBytes = 64 * 1024 * 1024) {}

  push(chunk: Uint8Array): Uint8Array<ArrayBuffer>[] {
    if (chunk.length === 0) return [];
    this.chunks.push(chunk);
    this.length += chunk.length;
    if (this.length > this.maxBytes) throw new Error("fMP4 unit too large");

    const out: Uint8Array<ArrayBuffer>[] = [];
    for (;;) {
      const size = this.peek(this.scanned, 8);
      if (!size) break;
      const boxSize = viewOf(size).getUint32(0);
      if (boxSize < 8) throw new Error("not an fMP4 stream");
      if (this.scanned + boxSize > this.length) break;
      this.scanned += boxSize;
      const type = String.fromCharCode(size[4], size[5], size[6], size[7]);
      if (type === "moov" || type === "mdat") out.push(this.take(this.scanned));
    }
    return out;
  }

  /** Copy of `n` bytes at `at`, or null if they haven't arrived yet. */
  private peek(at: number, n: number): Uint8Array | null {
    if (at + n > this.length) return null;
    const out = new Uint8Array(n);
    let filled = 0;
    let off = 0;
    for (const c of this.chunks) {
      const from = at + filled - off;
      if (from < c.length) {
        const part = c.subarray(from, from + n - filled);
        out.set(part, filled);
        filled += part.length;
        if (filled === n) break;
      }
      off += c.length;
    }
    return out;
  }

  private take(n: number): Uint8Array<ArrayBuffer> {
    const out = this.peek(0, n) as Uint8Array<ArrayBuffer>;
    let drop = n;
    while (drop > 0) {
      const c = this.chunks[0];
      if (c.length <= drop) {
        drop -= c.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = c.subarray(drop);
        drop = 0;
      }
    }
    this.length -= n;
    this.scanned = 0;
    return out;
  }
}
