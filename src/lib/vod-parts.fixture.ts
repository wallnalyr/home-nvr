/** Test data: recordings the way Frigate's web server packs them, with made-up frames. */

const box = (type: string, ...parts: Buffer[]): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0));
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...parts]);
};
const uint32 = (...values: number[]): Buffer => {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, 4 * i));
  return b;
};

export function makeInit(sound: boolean): Buffer {
  const trak = (id: number, handler: string, timescale: number) =>
    box(
      "trak",
      box("tkhd", uint32(0, 0, 0, id, 0, 0)),
      box("mdia", box("mdhd", uint32(0, 0, 0, timescale, 0, 0)), box("hdlr", uint32(0, 0), Buffer.from(handler), uint32(0, 0, 0))),
    );
  return Buffer.concat([
    box("ftyp", Buffer.from("iso6")),
    box("moov", trak(1, "vide", 90000), ...(sound ? [trak(2, "soun", 16000)] : [])),
  ]);
}

interface PieceOptions {
  seconds: number;
  keyframeEvery: number;
  start?: number;
  sound?: boolean;
  header?: boolean;
}

/** One moof+mdat, with picture and sound taking turns every quarter of a second. */
export function makePiece({ seconds, keyframeEvery, start = 0, sound = true, header = false }: PieceOptions): Buffer {
  const all: { id: number; time: number; bytes: Buffer; duration: number; key: boolean }[] = [];
  let nextKey = 0;
  for (let i = 0; i < seconds * 10; i++) {
    const key = i / 10 >= nextKey - 1e-9;
    if (key) nextKey += keyframeEvery;
    all.push({ id: 1, time: i / 10, bytes: Buffer.concat([uint32(1, i), Buffer.alloc(i % 7)]), duration: 9000, key });
  }
  if (sound) {
    for (let i = 0; i < (seconds * 16000) / 1000; i++) {
      all.push({ id: 2, time: i / 16, bytes: Buffer.concat([uint32(2, i), Buffer.alloc(i % 3)]), duration: 1000, key: true });
    }
  }
  all.sort((a, b) => Math.floor(a.time * 4) - Math.floor(b.time * 4) || a.id - b.id || a.time - b.time);

  let offset = 0;
  const runs: { id: number; offset: number; frames: typeof all }[] = [];
  for (const frame of all) {
    if (runs.at(-1)?.id !== frame.id) runs.push({ id: frame.id, offset, frames: [] });
    runs.at(-1)!.frames.push(frame);
    offset += frame.bytes.length;
  }
  const moof = (dataStart: number) =>
    box(
      "moof",
      box("mfhd", uint32(0, 1)),
      ...[1, ...(sound ? [2] : [])].map((id) => {
        const tfdt = Buffer.alloc(12);
        tfdt[0] = 1;
        tfdt.writeBigUInt64BE(BigInt(start * (id === 1 ? 90000 : 16000)), 4);
        return box(
          "traf",
          box("tfhd", uint32(0x020000, id)),
          box("tfdt", tfdt),
          ...runs
            .filter((r) => r.id === id)
            .map((r) =>
              box(
                "trun",
                uint32(id === 1 ? 0x01000f01 : 0x301, r.frames.length, dataStart + r.offset),
                ...r.frames.map((f) =>
                  id === 1
                    ? uint32(f.duration, f.bytes.length, f.key ? 0x02000000 : 0x01010000, 0)
                    : uint32(f.duration, f.bytes.length),
                ),
              ),
            ),
        );
      }),
    );
  return Buffer.concat([
    ...(header ? [box("styp", Buffer.from("iso6")), box("sidx", uint32(0, 1, 90000, 0, 0, 1, 0, 0, 0))] : []),
    moof(moof(0).length + 8),
    box("mdat", ...all.map((f) => f.bytes)),
  ]);
}
