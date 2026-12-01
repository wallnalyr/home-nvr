import { describe, expect, it } from "vitest";
import { fragmentStartsWithKeyframe } from "./fmp4";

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

function fragment(opts: { tfhdFlags?: number; trun: Uint8Array }): ArrayBuffer {
  const tfhd = box("tfhd", ...(opts.tfhdFlags !== undefined ? [u32(opts.tfhdFlags)] : [u32(0x020000)]), u32(1));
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
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(SYNC) }))).toBe(true);
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(NON_SYNC) }))).toBe(false);
  });

  it("reads per-sample flags", () => {
    // flags: data_offset | sample_duration | sample_size | sample_flags
    const trun = (f: number) => box("trun", u32(0x000701, 1, 0, 3000, 100, f));
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(SYNC) }))).toBe(true);
    expect(fragmentStartsWithKeyframe(fragment({ trun: trun(NON_SYNC) }))).toBe(false);
  });

  it("falls back to tfhd default_sample_flags", () => {
    // tfhd: default_sample_duration | default_sample_flags
    const tfhd = (f: number) => box("tfhd", u32(0x000028), u32(1, 3000, f));
    const trun = box("trun", u32(0x000001, 1, 0));
    const frag = (f: number) => {
      const moof = box("moof", box("traf", tfhd(f), trun));
      return moof.buffer as ArrayBuffer;
    };
    expect(fragmentStartsWithKeyframe(frag(SYNC))).toBe(true);
    expect(fragmentStartsWithKeyframe(frag(NON_SYNC))).toBe(false);
  });

  it("returns null for non-media data", () => {
    const init = box("ftyp", u32(0x69736f6d, 0)).buffer as ArrayBuffer;
    expect(fragmentStartsWithKeyframe(init)).toBeNull();
    expect(fragmentStartsWithKeyframe(new ArrayBuffer(3))).toBeNull();
  });
});
