import { describe, expect, it } from "vitest";
import { fragmentStartsWithKeyframe, videoTrackId } from "./fmp4";

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const len = 8 + payload.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len);
  out.set([...type].map((c) => c.charCodeAt(0)), 4);
  let off = 8;
  for (const p of payload) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u32(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v));
  return out;
}

const SYNC = 0x02000000; // depends_on=2 (I-frame), non_sync=0
const NON_SYNC = 0x01010000; // depends_on=1, non_sync=1

function fragment(opts: { track?: number; trun: Uint8Array }): ArrayBuffer {
  const tfhd = box("tfhd", u32(0x020000, opts.track ?? 1));
  const moof = box("moof", box("mfhd", u32(0, 1)), box("traf", tfhd, opts.trun));
  const mdat = box("mdat", new Uint8Array(16));
  const out = new Uint8Array(moof.length + mdat.length);
  out.set(moof);
  out.set(mdat, moof.length);
  return out.buffer;
}

describe("fragmentStartsWithKeyframe", () => {
  it("reads first_sample_flags (ffmpeg / go2rtc style)", () => {
    // flags: data_offset | first_sample_flags | sample_size
    const trun = (f: number) => box("trun", u32(0x000205, 1, 0, f, 100));
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(SYNC) }), 1)).toBe(true);
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(NON_SYNC) }), 1)).toBe(false);
  });

  it("reads per-sample flags", () => {
    // flags: data_offset | sample_duration | sample_size | sample_flags
    const trun = (f: number) => box("trun", u32(0x000701, 1, 0, 3000, 100, f));
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(SYNC) }), 1)).toBe(true);
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(NON_SYNC) }), 1)).toBe(false);
  });

  it("falls back to tfhd default_sample_flags", () => {
    // tfhd: default_sample_duration | default_sample_flags
    const tfhd = (f: number) => box("tfhd", u32(0x000028), u32(1, 3000, f));
    const trun = box("trun", u32(0x000001, 1, 0));
    const frag = (f: number) => {
      const moof = box("moof", box("traf", tfhd(f), trun));
      return moof.buffer as ArrayBuffer;
    };
    expect(fragmentStartsWithKeyframe(frag(SYNC), 1)).toBe(true);
    expect(fragmentStartsWithKeyframe(frag(NON_SYNC), 1)).toBe(false);
  });

  it("returns null for non-media data", () => {
    const init = box("ftyp", u32(0x69736f6d, 0)).buffer as ArrayBuffer;
    expect(fragmentStartsWithKeyframe(init, 1)).toBeNull();
    expect(fragmentStartsWithKeyframe(new ArrayBuffer(3), 1)).toBeNull();
  });

  it("ignores fragments of other tracks (go2rtc audio is all sync samples)", () => {
    const trun = box("trun", u32(0x000205, 1, 0, SYNC, 100));
    // Audio fragment on track 2 looks like a keyframe but is not video
    expect(fragmentStartsWithKeyframe(fragment({ track: 2, trun }), 1)).toBeNull();
    expect(fragmentStartsWithKeyframe(fragment({ track: 1, trun }), 1)).toBe(true);
  });
});

describe("videoTrackId", () => {
  function trak(id: number, handler: string, tkhdVersion = 0): Uint8Array {
    const times = tkhdVersion === 1 ? u32(0, 0, 0, 0) : u32(0, 0);
    const tkhd = box("tkhd", u32(tkhdVersion << 24), times, u32(id, 0));
    const hdlr = box("hdlr", u32(0, 0), new Uint8Array([...handler].map((c) => c.charCodeAt(0))));
    return box("trak", tkhd, box("mdia", box("mdhd", u32(0)), hdlr));
  }
  const init = (...traks: Uint8Array[]) => {
    const ftyp = box("ftyp", u32(0x69736f6d, 0));
    const moov = box("moov", box("mvhd", u32(0)), ...traks);
    const out = new Uint8Array(ftyp.length + moov.length);
    out.set(ftyp);
    out.set(moov, ftyp.length);
    return out.buffer as ArrayBuffer;
  };

  it("finds the video track regardless of order", () => {
    expect(videoTrackId(init(trak(1, "vide"), trak(2, "soun")))).toBe(1);
    expect(videoTrackId(init(trak(1, "soun"), trak(2, "vide")))).toBe(2);
    expect(videoTrackId(init(trak(7, "vide", 1)))).toBe(7);
  });

  it("returns null without a video track or moov", () => {
    expect(videoTrackId(init(trak(1, "soun")))).toBeNull();
    expect(videoTrackId(box("moof", u32(0)).buffer as ArrayBuffer)).toBeNull();
  });
});
