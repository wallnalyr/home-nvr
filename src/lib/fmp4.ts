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

/** The video track's decoder configuration box within an init segment. */
function configBox(view: DataView): { path: number[]; box: Box } | null {
  const moov = topLevel(view, "moov");
  if (!moov) return null;
  for (const trak of boxes(view, moov.start + 8, moov.start + moov.size)) {
    if (trak.type !== "trak") continue;
    const mdia = child(view, trak, "mdia");
    const minf = mdia && child(view, mdia, "minf");
    const stbl = minf && child(view, minf, "stbl");
    const stsd = stbl && child(view, stbl, "stsd");
    if (!stsd) continue;
    const entry = stsd.start + 16;
    const end = Math.min(entry + view.getUint32(entry), stsd.start + stsd.size);
    for (const box of boxes(view, entry + 8 + 78, end)) {
      if (box.type !== "avcC" && box.type !== "hvcC") continue;
      const parents = [moov, trak, mdia, minf, stbl, stsd].map((b) => b.start);
      return { path: [...parents, entry], box };
    }
  }
  return null;
}

/** The NAL units of a sample (4-byte lengths, as go2rtc writes them). */
export function nalUnits(sample: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const view = viewOf(sample);
  for (let off = 0; off + 4 < sample.length; ) {
    const size = view.getUint32(off);
    if (size === 0 || off + 4 + size > sample.length) break;
    out.push(sample.subarray(off + 4, off + 4 + size));
    off += 4 + size;
  }
  return out;
}

const concat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
};
const u16 = (n: number) => new Uint8Array([n >> 8, n & 0xff]);
const hex2 = (n: number) => n.toString(16).padStart(2, "0");
const includes = (data: Uint8Array, part: Uint8Array) => {
  outer: for (let i = 0; i + part.length <= data.length; i++) {
    for (let k = 0; k < part.length; k++) if (data[i + k] !== part[k]) continue outer;
    return true;
  }
  return false;
};

/** The SPS and PPS units in an avcC record. */
export function avcSets(record: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let off = 5;
  for (const mask of [0x1f, 0xff]) {
    for (let n = record[off++] & mask; n > 0; n--) {
      const size = (record[off] << 8) | record[off + 1];
      out.push(record.subarray(off + 2, off + 2 + size));
      off += 2 + size;
    }
  }
  return out;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Two H.264 units that set the same thing: the later one counts. */
function sameSlot(a: Uint8Array, b: Uint8Array): boolean {
  if ((a[0] & 0x1f) !== (b[0] & 0x1f)) return false;
  // Their id comes right after the profile and level (SPS) or first (PPS), as
  // an exp-Golomb number: up to 6 it fits the first byte
  const at = (a[0] & 0x1f) === 7 ? 4 : 1;
  const id = (u: Uint8Array) => {
    const zeros = Math.clz32(u[at] ?? 0) - 24;
    return zeros > 3 ? u[at] * 256 + (u[at + 1] ?? 0) : u[at] >> (7 - 2 * zeros);
  };
  return id(a) === id(b);
}

/** An avcC record for these parameter sets, and the codec string. */
function avcConfig(sps: Uint8Array[], pps: Uint8Array[]) {
  const [profile, compat, level] = sps[0].subarray(1, 4);
  const record = concat([
    new Uint8Array([1, profile, compat, level, 0xff, 0xe0 | sps.length]),
    ...sps.flatMap((s) => [u16(s.length), s]),
    new Uint8Array([pps.length]),
    ...pps.flatMap((s) => [u16(s.length), s]),
  ]);
  return { record, codec: `avc1.${hex2(profile)}${hex2(compat)}${hex2(level)}`.toUpperCase().replace("AVC", "avc") };
}

/** Whether a unit from Fmp4Splitter describes the stream, instead of carrying it. */
export const isInit = (unit: Uint8Array): boolean => {
  const type = String.fromCharCode(...unit.subarray(4, 8));
  return type === "ftyp" || type === "moov";
};

/** What the description says the codec is, for H.264; null for others. */
export function avcCodec(init: Uint8Array): string | null {
  const box = configBox(viewOf(init))?.box;
  if (box?.type !== "avcC") return null;
  return "avc1." + [1, 2, 3].map((i) => hex2(init[box.start + 8 + i])).join("").toUpperCase();
}

/** An hvcC record: the old one with new parameter sets and their profile. */
function hevcConfig(old: Uint8Array, sets: [number, Uint8Array[]][]) {
  const sps = sets.find(([type]) => type === 33)![1][0];
  // Without the emulation prevention bytes (00 00 03)
  const raw: number[] = [];
  for (let i = 0; i < sps.length && raw.length < 16; i++) {
    const n = raw.length;
    if (sps[i] === 3 && n >= 2 && raw[n - 1] === 0 && raw[n - 2] === 0) continue;
    raw.push(sps[i]);
  }
  const head = old.slice(0, 23);
  head.set(raw.slice(3, 15), 1); // profile, compatibility, constraints, level
  head[22] = sets.length;
  const record = concat([
    head,
    ...sets.flatMap(([type, units]) => [
      new Uint8Array([0x80 | type]),
      u16(units.length),
      ...units.flatMap((u) => [u16(u.length), u]),
    ]),
  ]);
  const [ptl, ...rest] = head.subarray(1, 13);
  let compat = 0;
  for (let i = 0; i < 32; i++) if ((rest[i >> 3] >> (7 - (i & 7))) & 1) compat += 2 ** i;
  const constraints = [...rest.slice(4, 10)];
  while (constraints.length > 0 && constraints.at(-1) === 0) constraints.pop();
  const codec = [
    "hvc1",
    ["", "A", "B", "C"][ptl >> 6] + (ptl & 31),
    compat.toString(16).toUpperCase(),
    (ptl & 32 ? "H" : "L") + rest[10],
    ...constraints.map((c) => c.toString(16).toUpperCase()),
  ].join(".");
  return { record, codec };
}

/**
 * The parameter set units in a sample, if any. Most cameras repeat them with
 * every keyframe, but not all do.
 */
export function parameterSets(fragment: Uint8Array, h265: boolean): Uint8Array[] {
  const sample = fragmentPayload(fragment);
  if (!sample) return [];
  return nalUnits(sample).filter((u) => {
    const type = h265 ? (u[0] >> 1) & 0x3f : u[0] & 0x1f;
    return h265 ? type >= 32 && type <= 34 : type === 7 || type === 8;
  });
}

/**
 * Make an init segment describe the video that actually comes: cameras that
 * don't announce their picture parameters up front get made-up ones from
 * go2rtc, and some announce others than they send. Desktop browsers notice
 * the real ones inside the video; iPhones go by the description and show
 * nothing. `units` are the parameter sets seen in the stream.
 *
 * Returns null if nothing has to change.
 */
export function correctInit(
  init: Uint8Array,
  units: Uint8Array[],
): { init: Uint8Array<ArrayBuffer>; codec: string } | null {
  try {
    const view = viewOf(init);
    const found = configBox(view);
    if (!found) return null;
    const { box, path } = found;
    const old = init.subarray(box.start + 8, box.start + box.size);
    const avc = box.type === "avcC";
    const typeOf = (u: Uint8Array) => (avc ? u[0] & 0x1f : (u[0] >> 1) & 0x3f);
    const sets = (avc ? [7, 8] : [32, 33, 34]).map((type): [number, Uint8Array[]] => {
      const different: Uint8Array[] = [];
      for (const u of units) {
        if (typeOf(u) !== type) continue;
        const at = different.findIndex((d) => (avc ? sameSlot(d, u) : same(d, u)));
        if (at < 0) different.push(u);
        else different[at] = u;
      }
      return [type, different];
    });
    if (sets.some(([, list]) => list.length === 0 || list.length > 16)) return null;
    const known = avc ? avcSets(old) : [];
    const right = sets.every(([, list]) =>
      list.every((u) => includes(old, u) && !known.some((k) => sameSlot(k, u) && !same(k, u))),
    );
    if (right) return null;

    const { record, codec } = avc ? avcConfig(sets[0][1], sets[1][1]) : hevcConfig(old, sets);
    const out = concat([
      init.subarray(0, box.start + 8),
      record,
      init.subarray(box.start + box.size),
    ]);
    const grown = record.length - old.length;
    const outView = viewOf(out);
    for (const start of [...path, box.start]) {
      outView.setUint32(start, outView.getUint32(start) + grown);
    }
    return { init: out, codec };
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
