import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  correctInit,
  Fmp4Splitter,
  fragmentStartsWithKeyframe,
  fragmentTiming,
  stampBox,
  takeStamp,
  withDecodeTime,
} from "./fmp4";
import { pps, slice, SPS } from "./h264-samples";
import { LiveRelay, type LiveViewer } from "./live-relay";

// --- Minimal fMP4 like go2rtc's: one sample per fragment, track 1 = video
// (90 kHz), track 2 = audio (16 kHz) ---

function u32(...values: number[]): Buffer {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4));
  return b;
}

function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, "latin1"), body]);
}

function trak(id: number, handler: string, scale: number, ...more: Buffer[]): Buffer {
  return box(
    "trak",
    box("tkhd", u32(0, 0, 0, id, 0)),
    box(
      "mdia",
      box("mdhd", u32(0, 0, 0, scale, 0, 0)),
      box("hdlr", u32(0, 0), Buffer.from(handler, "latin1"), u32(0, 0, 0)),
      ...more,
    ),
  );
}

const INIT = Buffer.concat([
  box("ftyp", u32(0x69736f35, 0)),
  box("moov", trak(1, "vide", 90000), trak(2, "soun", 16000)),
]);

function fragment(
  track: number,
  time: number,
  key: boolean,
  size = 16,
  sample = Buffer.alloc(size),
): Buffer {
  const moof = box(
    "moof",
    box("mfhd", u32(0, 1)),
    box(
      "traf",
      box("tfhd", u32(0x020000, track)),
      box("tfdt", u32(0x01000000, Math.floor(time / 2 ** 32), time % 2 ** 32)),
      box("trun", u32(0x000205, 1, 0, key ? 0x02000000 : 0x01010000, sample.length)),
    ),
  );
  return Buffer.concat([moof, box("mdat", sample)]);
}

// A stream that has been running for hours
const START = 90000 * 40000;
const video = (n: number, key = false, size?: number) =>
  fragment(1, START + n * 6000, key, size); // 15 fps
const audio = (n: number) => fragment(2, 7_000_000 + n * 1024, true);

/** What go2rtc writes for a camera that announces no parameters. */
const MADE_UP = Buffer.from("0142000affe100076742000af841a201000468ce3880", "hex");
const H264_INIT = Buffer.concat([
  box("ftyp", u32(0)),
  box(
    "moov",
    trak(
      1,
      "vide",
      90000,
      box("minf", box("stbl", box("stsd", u32(0, 1), box("avc1", Buffer.alloc(78), box("avcC", MADE_UP))))),
    ),
  ),
]);

/** A video fragment made of these units. */
const sampled = (n: number, key: boolean, ...units: Uint8Array[]) =>
  fragment(1, START + n * 6000, key, 0, Buffer.concat(units.flatMap((u) => [u32(u.length), Buffer.from(u)])));

/** Just enough of a WebSocket server to stand in for go2rtc. */
class FakeGo2rtc {
  server: Server;
  sockets: Socket[] = [];
  connections = 0;

  constructor(private readonly init = INIT) {
    this.server = createServer();
    this.server.on("upgrade", (req, socket: Socket) => {
      const accept = createHash("sha1")
        .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
          `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      this.connections++;
      this.sockets.push(socket);
      socket.on("error", () => {});
      this.send('{"type":"mse","value":"video/mp4; codecs=\\"avc1.640029,mp4a.40.2\\""}');
      this.send(this.init);
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  send(data: Buffer | string): void {
    const body = Buffer.from(data);
    const head =
      body.length < 126
        ? Buffer.from([0, body.length])
        : Buffer.from([0, 126, body.length >> 8, body.length & 0xff]);
    head[0] = 0x80 | (typeof data === "string" ? 1 : 2);
    this.sockets.at(-1)?.write(Buffer.concat([head, body]));
  }

  close(): void {
    for (const s of this.sockets) s.destroy();
    this.server.close();
  }
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** Keep reading a viewer; returns the (growing) list of its fragments. */
function collect(viewer: LiveViewer) {
  const out = Object.assign([] as { track: number; time: number; key: boolean }[], {
    inits: [] as Buffer[],
  });
  const splitter = new Fmp4Splitter();
  void (async () => {
    for (let data; (data = await viewer.read()); ) {
      for (const unit of splitter.push(data)) {
        const t = fragmentTiming(unit);
        if (!t) {
          out.inits.push(Buffer.from(unit));
          continue;
        }
        const key = fragmentStartsWithKeyframe(unit, 1) === true;
        out.push({ track: t.track, time: t.decodeTime, key });
      }
    }
  })();
  return out;
}

describe("LiveRelay", () => {
  let go2rtc: FakeGo2rtc;
  let relay: LiveRelay;

  async function setup(init = INIT) {
    go2rtc = new FakeGo2rtc(init);
    relay = new LiveRelay("front", await go2rtc.listen());
    await tick(80);
  }

  afterEach(() => {
    relay.stop();
    go2rtc.close();
  });

  it("isn't ready until it has a keyframe", async () => {
    await setup();
    go2rtc.send(video(0));
    await tick();
    expect(relay.ready).toBe(false);
    expect(relay.attach()).toBeNull();
    go2rtc.send(video(1, true));
    await tick();
    expect(relay.ready).toBe(true);
  });

  it("hands a new viewer everything since the last keyframe, starting at zero", async () => {
    await setup();
    for (const f of [video(0, true), video(1), video(2, true)]) go2rtc.send(f);
    await tick(100);
    for (const f of [audio(0), video(3), video(4)]) go2rtc.send(f);
    await tick();
    const got = collect(relay.attach()!);
    await tick();
    expect(got.map((f) => [f.track, f.key])).toEqual([
      [1, true],
      [2, false],
      [1, false],
      [1, false],
    ]);
    expect(got.filter((f) => f.track === 1).map((f) => f.time)).toEqual([0, 6000, 12000]);
    // Sound came in about 100 ms after the keyframe and stays there (16 kHz)
    expect(got[1].time).toBeGreaterThan(1300);
    expect(got[1].time).toBeLessThan(4000);
  });

  it("corrects a description that go2rtc made up, also for who is watching", async () => {
    await setup(H264_INIT);
    const units = (...hex: string[]) =>
      Buffer.concat(hex.flatMap((h) => [u32(h.length / 2), Buffer.from(h, "hex")]));
    const [sps, pps] = ["6742c01fda014016e84000", "68ce3c80"];
    const key = (n: number, sample: ReturnType<typeof units>) => fragment(1, START + n * 6000, true, 0, sample);

    go2rtc.send(key(0, units("6588822262")));
    await tick();
    const early = relay.attach()!;
    expect(early.mime).toContain("avc1.640029");
    const got = collect(early);
    go2rtc.send(key(1, units(sps, pps, "6588822262")));
    await tick();
    expect(got.map((f) => f.key)).toEqual([true, true]);
    expect(got.inits).toHaveLength(2); // the right one, ahead of its keyframe
    expect(got.inits[1].includes(Buffer.from(sps, "hex"))).toBe(true);
    expect(relay.stats.viewers).toBe(1);
    const viewer = relay.attach()!;
    expect(viewer.mime).toBe('video/mp4; codecs="avc1.42C01F,mp4a.40.2"');
    const first = Buffer.from((await viewer.read())!);
    expect(first.includes(Buffer.from(sps, "hex"))).toBe(true);
    expect(first.includes(Buffer.from("6742000af841a2", "hex"))).toBe(false);
    // Once is enough
    go2rtc.send(key(2, units(sps, pps, "6588822262")));
    await tick();
    expect(got.inits).toHaveLength(2);
    viewer.close();
  });

  it("hands a slow viewer the new description too when it skips ahead", async () => {
    const good = correctInit(H264_INIT, [SPS, pps(1)])!.init;
    await setup(Buffer.from(good));
    go2rtc.send(sampled(0, true, SPS, pps(1), slice(0, { key: true })));
    await tick();
    const viewer = relay.attach()!;
    const first = await viewer.read();
    expect(Buffer.from(first!).includes(Buffer.from(pps(1)))).toBe(true);
    // New parameters come, but it reads nothing until long after
    go2rtc.send(sampled(1, true, SPS, pps(2), slice(0, { key: true })));
    for (let i = 2; i < 30; i++) go2rtc.send(sampled(i, false, slice((i - 1) % 16)));
    go2rtc.send(sampled(30, true, slice(0, { key: true })));
    await tick();
    const got = collect(viewer);
    await tick();
    expect(got.inits).toHaveLength(1);
    expect(got.inits[0].includes(Buffer.from(pps(2)))).toBe(true);
    expect(got.inits[0].includes(Buffer.from(pps(1)))).toBe(false);
    expect(got.map((f) => f.key)).toEqual([true]);
    viewer.close();
  });

  it("follows live after the backlog, and forgets a viewer that leaves", async () => {
    await setup();
    go2rtc.send(video(0, true));
    await tick();
    const viewer = relay.attach()!;
    const got = collect(viewer);
    await tick();
    expect(got.map((f) => f.time)).toEqual([0]);
    go2rtc.send(video(1));
    go2rtc.send(video(2));
    await tick();
    expect(got.map((f) => f.time)).toEqual([0, 6000, 12000]);
    expect(relay.stats.viewers).toBe(1);
    viewer.close();
    expect(relay.stats.viewers).toBe(0);
  });

  it("jumps a slow viewer to the newest keyframe without a gap in its timeline", async () => {
    await setup();
    go2rtc.send(video(0, true));
    for (let i = 1; i < 30; i++) go2rtc.send(video(i));
    await tick();
    const viewer = relay.attach()!; // hasn't read anything yet: 2s behind
    go2rtc.send(video(30, true));
    go2rtc.send(video(31));
    await tick();
    const got = collect(viewer);
    await tick();
    expect(got.map((f) => f.time)).toEqual([0, 6000]);
    expect(got[0].key).toBe(true);
  });

  it("starts at the next keyframe for a player that already shows something", async () => {
    await setup();
    for (const f of [video(0, true), video(1)]) go2rtc.send(f);
    await tick();
    const got = collect(relay.attach(true)!);
    for (const f of [video(2), video(3, true), video(4)]) go2rtc.send(f);
    await tick();
    expect(got.map((f) => [f.time, f.key])).toEqual([
      [0, true],
      [6000, false],
    ]);
  });

  it("stamps fragments with when they came in, before or after the viewer", async () => {
    await setup();
    go2rtc.send(video(0, true));
    await tick(200);
    const viewer = relay.attach()!;
    go2rtc.send(video(1));
    await tick();
    const splitter = new Fmp4Splitter();
    const stamps = [...splitter.push(await viewer.read().then((d) => d!))]
      .map((u) => takeStamp(u).stamp)
      .filter((s) => s !== null);
    expect(stamps).toHaveLength(2);
    expect(stamps[0]).toBeLessThan(1_000_000 - 150);
    expect(stamps[1]).toBeGreaterThanOrEqual(1_000_000);
  });

  it("ends its viewers when go2rtc drops, then reconnects", async () => {
    await setup();
    go2rtc.send(video(0, true));
    await tick();
    const viewer = relay.attach()!;
    await viewer.read();
    const next = viewer.read();
    go2rtc.sockets[0].destroy();
    expect(await next).toBeNull();
    expect(relay.ready).toBe(false);
    await tick(1300);
    expect(go2rtc.connections).toBe(2);
  });
});

describe("fMP4 helpers", () => {
  it("cuts a stream into units regardless of chunking", () => {
    const stream = Buffer.concat([INIT, video(0, true, 500), audio(0), video(1)]);
    for (const step of [1, 7, 333, stream.length]) {
      const splitter = new Fmp4Splitter();
      const units: Uint8Array[] = [];
      for (let i = 0; i < stream.length; i += step) {
        units.push(...splitter.push(new Uint8Array(stream.subarray(i, i + step))));
      }
      expect(units.map((u) => u.length)).toEqual([
        INIT.length,
        video(0, true, 500).length,
        audio(0).length,
        video(1).length,
      ]);
    }
  });

  it("rejects data that isn't fMP4", () => {
    expect(() => new Fmp4Splitter().push(new Uint8Array(16))).toThrow();
  });

  it("takes a stamp off again, and leaves fragments without one alone", () => {
    const bare = new Uint8Array(video(3, true));
    const [unit] = new Fmp4Splitter().push(new Uint8Array(Buffer.concat([stampBox(1234), bare])));
    expect(takeStamp(unit)).toEqual({ data: bare, stamp: 1234 });
    expect(takeStamp(bare)).toEqual({ data: bare, stamp: null });
  });

  it("rewrites the decode time on a copy", () => {
    const original = new Uint8Array(video(3, true));
    const copy = withDecodeTime(original, 2 ** 33 + 5);
    expect(fragmentTiming(copy)?.decodeTime).toBe(2 ** 33 + 5);
    expect(fragmentTiming(original)?.decodeTime).toBe(START + 18000);
  });
});
