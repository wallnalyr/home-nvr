/**
 * Cuts the pieces of a recording that Frigate serves into short ones.
 *
 * Frigate's playlists have one piece per recording file, or two files in one
 * when the first is cut short, as it is at the start of an event: 10 to 20
 * seconds of video in the camera's full quality. A player shows nothing until
 * it has the whole piece, which takes many seconds on a phone connection.
 *
 * Every piece is one moof+mdat, with the frames in playing order. So a short
 * piece is a new moof plus the bytes of its frames; nothing is re-encoded.
 */

export interface Sample {
  offset: number; // from the start of the piece
  size: number;
  duration: number;
  flags: number;
  cts: number;
}

export interface Track {
  id: number;
  video: boolean;
  /** Decode time of the first sample, in the track's own units */
  base: number;
  timescale: number;
  samples: Sample[];
}

export interface Layout {
  tracks: Track[];
  /** Milliseconds, of the video track if there is one */
  duration: number;
  /** Where the keyframes are, in milliseconds from the start of the piece */
  keyframes: number[];
}

/** A piece may start with a frame that needs earlier ones only this close to a wanted cut */
const KEYFRAME_REACH_MS = 450;
/** The first pieces are shorter, so that the picture comes sooner */
const FIRST_PART_MS = 1000;
const PART_MS = 2000;
/** With keyframes further apart than this, only the start of a recording is cut */
const LONG_GOP_MS = 5000;
const NOT_A_KEYFRAME = 0x10000;

interface Box {
  type: string;
  start: number;
  end: number;
}

function boxes(b: Buffer, start: number, end: number): Box[] {
  const found: Box[] = [];
  while (start + 8 <= end) {
    const size = b.readUInt32BE(start);
    if (size < 8 || start + size > end) throw new Error("unexpected box size");
    found.push({ type: b.toString("latin1", start + 4, start + 8), start: start + 8, end: start + size });
    start += size;
  }
  return found;
}

function only(list: Box[], type: string): Box {
  const box = list.find((b) => b.type === type);
  if (!box) throw new Error(`no ${type}`);
  return box;
}

/** What the tracks of an init segment (ftyp+moov) are. */
export function readTracks(init: Buffer): Map<number, { video: boolean; timescale: number }> {
  const tracks = new Map<number, { video: boolean; timescale: number }>();
  const moov = only(boxes(init, 0, init.length), "moov");
  for (const trak of boxes(init, moov.start, moov.end)) {
    if (trak.type !== "trak") continue;
    const inTrak = boxes(init, trak.start, trak.end);
    const mdia = only(inTrak, "mdia");
    const inMdia = boxes(init, mdia.start, mdia.end);
    const tkhd = only(inTrak, "tkhd");
    const mdhd = only(inMdia, "mdhd");
    const hdlr = only(inMdia, "hdlr");
    tracks.set(init.readUInt32BE(tkhd.start + (init[tkhd.start] === 1 ? 20 : 12)), {
      video: init.toString("latin1", hdlr.start + 8, hdlr.start + 12) === "vide",
      timescale: init.readUInt32BE(mdhd.start + (init[mdhd.start] === 1 ? 20 : 12)),
    });
  }
  return tracks;
}

/**
 * Where the moof of a piece is, once enough of the piece is there to tell. A
 * recording without sound has two small boxes in front of it (styp, sidx).
 */
export function findMoof(b: Buffer): { start: number; end: number } | null {
  let start = 0;
  while (start + 8 <= b.length) {
    const size = b.readUInt32BE(start);
    const type = b.toString("latin1", start + 4, start + 8);
    if (type === "moof") return { start, end: start + size };
    if ((type !== "styp" && type !== "sidx") || size < 8) throw new Error(`unexpected ${type}`);
    start += size;
  }
  return null;
}

/** Where every frame of a piece is. Throws on anything but one plain moof. */
export function readLayout(b: Buffer, info: Map<number, { video: boolean; timescale: number }>): Layout {
  const moof = findMoof(b);
  if (!moof || b.length < moof.end) throw new Error("incomplete moof");
  const tracks: Track[] = [];

  for (const traf of boxes(b, moof.start + 8, moof.end)) {
    if (traf.type !== "traf") continue;
    const inTraf = boxes(b, traf.start, traf.end);
    const tfhd = only(inTraf, "tfhd");
    const tfdt = only(inTraf, "tfdt");
    // Offsets count from the moof, and every frame carries its own values
    if ((b.readUInt32BE(tfhd.start) & 0xffffff) !== 0x020000) throw new Error("unexpected tfhd");
    const id = b.readUInt32BE(tfhd.start + 4);
    const known = info.get(id);
    if (!known) throw new Error("unknown track");

    const samples: Sample[] = [];
    for (const trun of inTraf) {
      if (trun.type !== "trun") continue;
      const flags = b.readUInt32BE(trun.start) & 0xffffff;
      if ((flags & 0x301) !== 0x301 || flags & 0x4) throw new Error("unexpected trun");
      const count = b.readUInt32BE(trun.start + 4);
      let offset = moof.start + b.readInt32BE(trun.start + 8);
      let p = trun.start + 12;
      for (let i = 0; i < count; i++) {
        const sample: Sample = {
          offset,
          duration: b.readUInt32BE(p),
          size: b.readUInt32BE(p + 4),
          flags: 0,
          cts: 0,
        };
        p += 8;
        if (flags & 0x400) {
          sample.flags = b.readUInt32BE(p);
          p += 4;
        }
        if (flags & 0x800) {
          sample.cts = b.readInt32BE(p);
          p += 4;
        }
        offset += sample.size;
        samples.push(sample);
      }
    }
    tracks.push({
      id,
      ...known,
      base: b[tfdt.start] === 1 ? Number(b.readBigUInt64BE(tfdt.start + 4)) : b.readUInt32BE(tfdt.start + 4),
      samples,
    });
  }

  const main = tracks.find((t) => t.video && t.samples.length > 0);
  if (!main) throw new Error("no video");
  const keyframes: number[] = [];
  let time = 0;
  for (const s of main.samples) {
    if (!(s.flags & NOT_A_KEYFRAME)) keyframes.push((time * 1000) / main.timescale);
    time += s.duration;
  }
  return { tracks, duration: (time * 1000) / main.timescale, keyframes };
}

/** Usual distance between keyframes; the whole piece if it has only one. */
export function keyframeInterval(layout: Layout): number {
  const gaps = layout.keyframes.slice(1).map((k, i) => k - layout.keyframes[i]);
  if (gaps.length === 0) return layout.duration;
  gaps.sort((a, b) => a - b);
  return gaps[gaps.length >> 1];
}

/**
 * Where to cut a piece of `duration` ms: at keyframes, so that a player can
 * start at any of the short pieces after a jump. The first piece of a
 * recording is played from its start, so until its second keyframe it can be
 * cut anywhere.
 */
export function planCuts(duration: number, interval: number, first: boolean): number[] {
  const cuts = [0];
  const tooShort = duration - 500;
  if (first) {
    const until = Math.min(interval, tooShort) - 500;
    for (let t = FIRST_PART_MS; t < until; t += t < 3 * FIRST_PART_MS ? FIRST_PART_MS : PART_MS) cuts.push(t);
  }
  if (interval <= LONG_GOP_MS) {
    const step = interval * Math.max(1, Math.round(PART_MS / interval));
    for (let t = step; t < tooShort; t += step) if (t > cuts[cuts.length - 1] + 500) cuts.push(Math.round(t));
  }
  return cuts;
}

/** Index of the first video frame at a cut: the keyframe next to it, or else the frame there. */
function frameAt(track: Track, cut: number, keyframes: number[]): number {
  if (cut <= 0) return 0;
  let wanted = cut;
  let best = KEYFRAME_REACH_MS;
  for (const k of keyframes) {
    if (Math.abs(k - cut) < best) {
      best = Math.abs(k - cut);
      wanted = k;
    }
  }
  return indexAt(track, wanted);
}

function indexAt(track: Track, ms: number): number {
  const target = (ms * track.timescale) / 1000 - 0.5;
  let time = 0;
  for (let i = 0; i < track.samples.length; i++) {
    if (time >= target) return i;
    time += track.samples[i].duration;
  }
  return track.samples.length;
}

export interface Part {
  tracks: { track: Track; from: number; to: number }[];
  /** The bytes of the piece that hold these frames */
  start: number;
  end: number;
}

/** The frames between two cuts. Neighbouring parts neither overlap nor leave anything out. */
export function selectPart(layout: Layout, from: number, to: number): Part {
  const main = layout.tracks.find((t) => t.video)!;
  const edge = (cut: number) =>
    cut >= layout.duration - 250 ? main.samples.length : frameAt(main, cut, layout.keyframes);
  const range = [edge(from), edge(to)];
  const seconds = range.map((index) => {
    let time = main.base;
    for (let i = 0; i < index; i++) time += main.samples[i].duration;
    return time / main.timescale;
  });

  let start = Infinity;
  let end = 0;
  const tracks = layout.tracks.map((track) => {
    let [a, b] = range;
    if (track !== main) {
      const at = (s: number) => indexAt(track, (s - track.base / track.timescale) * 1000);
      a = from <= 0 ? 0 : at(seconds[0]);
      b = range[1] === main.samples.length ? track.samples.length : at(seconds[1]);
    }
    for (let i = a; i < b; i++) {
      const s = track.samples[i];
      start = Math.min(start, s.offset);
      end = Math.max(end, s.offset + s.size);
    }
    return { track, from: a, to: Math.max(a, b) };
  });
  if (range[0] >= range[1]) throw new Error("nothing between these cuts");
  return { tracks, start, end };
}

function box(type: string, ...parts: Buffer[]): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0), 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...parts]);
}

function uint32(...values: number[]): Buffer {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, 4 * i));
  return b;
}

/** A complete moof+mdat of a part. `bytes` are those of the piece from part.start to part.end. */
export function buildPart(part: Part, bytes: Buffer, sequence: number): Buffer {
  const runs = part.tracks
    .filter((t) => t.to > t.from)
    .map(({ track, from, to }) => {
      let base = track.base;
      for (let i = 0; i < from; i++) base += track.samples[i].duration;
      return { track, base, samples: track.samples.slice(from, to) };
    });

  const moof = (dataStart: number): Buffer => {
    let at = dataStart;
    return box(
      "moof",
      box("mfhd", uint32(0, sequence)),
      ...runs.map(({ track, base, samples }) => {
        const tfdt = Buffer.alloc(12);
        tfdt[0] = 1;
        tfdt.writeBigUInt64BE(BigInt(base), 4);
        const table = Buffer.alloc(16 * samples.length);
        samples.forEach((s, i) => {
          table.writeUInt32BE(s.duration, 16 * i);
          table.writeUInt32BE(s.size, 16 * i + 4);
          table.writeUInt32BE(s.flags >>> 0, 16 * i + 8);
          table.writeInt32BE(s.cts, 16 * i + 12);
        });
        const trun = box("trun", uint32(0x01000f01, samples.length, at), table);
        at += samples.reduce((n, s) => n + s.size, 0);
        return box("traf", box("tfhd", uint32(0x020000, track.id)), box("tfdt", tfdt), trun);
      }),
    );
  };

  const size = moof(0).length;
  const data: Buffer[] = [];
  for (const { samples } of runs) {
    for (let i = 0; i < samples.length; ) {
      // Frames that lie next to each other are taken in one go
      const from = samples[i].offset;
      let to = from;
      while (i < samples.length && samples[i].offset === to) to += samples[i++].size;
      data.push(bytes.subarray(from - part.start, to - part.start));
    }
  }
  return Buffer.concat([moof(size + 8), box("mdat", ...data)]);
}
