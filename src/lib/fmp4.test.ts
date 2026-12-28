import { describe, expect, it } from "vitest";
import {
  avcSets,
  correctInit,
  fragmentStartsWithKeyframe,
  parameterSets,
  videoDescription,
  videoTrackId,
} from "./fmp4";

const ue = (n: number) => {
  const b = (n + 1).toString(2);
  return "0".repeat(b.length - 1) + b;
};

function unit(header: number, bits: string): Uint8Array {
  bits += "1";
  bits += "0".repeat((8 - (bits.length % 8)) % 8);
  const out = [header];
  for (let i = 0; i < bits.length; i += 8) {
    const byte = parseInt(bits.slice(i, i + 8), 2);
    if (byte <= 3 && out.length > 2 && out.at(-1) === 0 && out.at(-2) === 0) out.push(3);
    out.push(byte);
  }
  return new Uint8Array(out);
}

/** A PPS; `qp` makes it a different one with the same id. */
const pps = (qp = 0, id = 0) =>
  unit(0x68, ue(id) + ue(0) + "0" + "0" + ue(0) + ue(0) + ue(0) + "0" + "00" + ue(qp) + ue(0) + ue(0) + "100");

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

describe("correctInit", () => {
  const bytes = (hex: string) => new Uint8Array(hex.match(/../g)!.map((x) => parseInt(x, 16)));
  const u16 = (n: number) => new Uint8Array([n >> 8, n & 255]);
  const cat = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
  // What go2rtc makes up for a camera that announces no parameters: 176x144
  const MADE_UP = bytes("0142000affe100076742000af841a201000468ce3880");
  const SPS = bytes("6742c01fda014016e8400000030040000007a3c60ca8");
  const PPS = bytes("68ce3c80");
  const init = (type: string, config: Uint8Array) => {
    const entry = box(type === "avcC" ? "avc1" : "hvc1", new Uint8Array(78), box(type, config), box("pasp", u32(1, 1)));
    const trak = box(
      "trak",
      box("tkhd", u32(0, 0, 0, 1, 0)),
      box(
        "mdia",
        box("hdlr", u32(0, 0, 0x76696465, 0, 0, 0)),
        box("minf", box("stbl", box("stsd", u32(0, 1), entry), box("stts", u32(0, 0)))),
      ),
    );
    return cat(box("ftyp", u32(1)), box("moov", box("mvhd", u32(0)), trak, box("mvex", u32(7))));
  };
  const sample = (...units: Uint8Array[]) =>
    cat(
      box("moof", u32(0)),
      box("mdat", ...units.flatMap((u) => [u32(u.length), u])),
    );
  const IDR = bytes("6588822262");

  it("replaces made-up H.264 parameters with the ones in the video", () => {
    const sets = parameterSets(sample(SPS, PPS, IDR), false);
    expect(sets).toEqual([SPS, PPS]);
    const before = init("avcC", MADE_UP);
    const after = correctInit(before, sets)!;
    expect(after.codec).toBe("avc1.42C01F");
    expect(videoDescription(after.init)).toEqual(
      cat(bytes("0142c01fffe1"), u16(SPS.length), SPS, bytes("01"), u16(PPS.length), PPS),
    );
    // Still a well-formed file: everything around it is found as before
    expect(videoTrackId(after.init)).toBe(1);
    expect([...after.init].slice(-12)).toEqual([...before].slice(-12));
    // Nothing left to do
    expect(correctInit(after.init, sets)).toBeNull();
  });

  it("leaves a right description, or one it can't check, alone", () => {
    const right = correctInit(init("avcC", MADE_UP), [SPS, PPS])!.init;
    expect(correctInit(right, [SPS, PPS, SPS, PPS])).toBeNull();
    expect(correctInit(init("avcC", MADE_UP), [SPS])).toBeNull();
    expect(correctInit(init("avcC", MADE_UP), [])).toBeNull();
    expect(correctInit(new Uint8Array(40), [SPS, PPS])).toBeNull();
  });

  it("goes by the newest of two sets with the same id", () => {
    // iPhones may take the older one, and decode everything wrongly
    const old = pps(1);
    const now = pps(3);
    const { init: out } = correctInit(init("avcC", MADE_UP), [SPS, old, now])!;
    expect(avcSets(videoDescription(out)!)).toEqual([SPS, now]);
    const changed = correctInit(out, [SPS, old])!;
    expect(avcSets(videoDescription(changed.init)!)).toEqual([SPS, old]);
    // Different ids stay side by side
    const both = correctInit(out, [SPS, old, pps(0, 1)])!;
    expect(avcSets(videoDescription(both.init)!)).toEqual([SPS, old, pps(0, 1)]);
  });

  it("does the same for H.265, with the real profile and level", () => {
    const VPS = bytes("40010c01ffff022000000300900000030000030078");
    // Main 10, level 4.0
    const SPS265 = bytes("420101022000000300900000030000030078a003c08010e58d");
    const PPS265 = bytes("4401c172b46240");
    const old = new Uint8Array(23);
    old[0] = 1;
    old[21] = 0x0f;
    const sets = parameterSets(sample(VPS, SPS265, PPS265, bytes("2601af")), true);
    expect(sets).toHaveLength(3);
    const { init: out, codec } = correctInit(init("hvcC", old), sets)!;
    expect(codec).toBe("hvc1.2.4.L120.90");
    const config = videoDescription(out)!;
    expect(config[22]).toBe(3);
    expect(config[21]).toBe(0x0f);
    expect(config.length).toBe(23 + 3 * 5 + VPS.length + SPS265.length + PPS265.length);
  });
});
