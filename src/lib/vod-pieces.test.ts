import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shortenPlaylist, shortPiece, UpstreamError } from "@/lib/vod-pieces";
import { makeInit, makePiece } from "@/lib/vod-parts.fixture";

const PLAYLIST = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:20
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MAP:URI="init-v1-a1.mp4"
#EXTINF:12.000,
seg-1-v1-a1.m4s
#EXTINF:10.000,
seg-3-v1-a1.m4s
#EXT-X-ENDLIST
`;

let folder = "";
let count = 0;
let asked: string[];
let answer: (name: string) => Response | Promise<Response>;

beforeEach(() => {
  folder = `/vod/event/test-${count++}`; // pieces are kept for a while, by address
  asked = [];
  answer = (name) =>
    new Response(
      new Uint8Array(
        name.startsWith("init") ? makeInit(true) : makePiece({ seconds: name.startsWith("seg-1") ? 12 : 10, keyframeEvery: 2 }),
      ),
    );
  vi.stubGlobal("fetch", async (url: string) => {
    const name = url.split("/").at(-1)!;
    asked.push(name);
    return answer(name);
  });
});
afterEach(() => vi.unstubAllGlobals());

const pieceLines = (playlist: string) => playlist.split("\n").filter((l) => l.startsWith("seg-"));
const query = (line: string) => new URLSearchParams(line.split("?")[1]);

describe("playlists with short pieces", () => {
  it("lists short pieces that add up to the same length", async () => {
    const short = await shortenPlaylist(PLAYLIST, folder);
    const lengths = [...short.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
    expect(lengths[0]).toBe(1);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(2);
    expect(lengths.reduce((a, b) => a + b, 0)).toBeCloseTo(22);
    expect(short).toContain("#EXT-X-TARGETDURATION:2\n");
    expect(short).not.toContain("INDEPENDENT-SEGMENTS");
    expect(short).toContain("#EXT-X-ENDLIST");
  });

  it("serves them all while asking Frigate only once for each piece", async () => {
    const short = await shortenPlaylist(PLAYLIST, folder);
    for (const line of pieceLines(short)) {
      const piece = await shortPiece(`${folder}/${line.split("?")[0]}`, query(line));
      expect(piece!.toString("latin1", 4, 8)).toBe("moof");
    }
    expect(asked.filter((n) => n.startsWith("seg-1"))).toHaveLength(1);
    expect(asked.filter((n) => n.startsWith("seg-3"))).toHaveLength(1);
    expect(asked.filter((n) => n.startsWith("init"))).toHaveLength(1);
  });

  it("fetches again what has grown since", async () => {
    await shortenPlaylist(PLAYLIST, folder);
    await shortenPlaylist(PLAYLIST.replace("12.000", "11.000"), folder);
    expect(asked.filter((n) => n.startsWith("seg-1"))).toHaveLength(2);
  });

  it("leaves a playlist alone if its video isn't what it expects", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    answer = (name) => new Response(name.startsWith("init") ? new Uint8Array(makeInit(true)) : "something else entirely");
    expect(await shortenPlaylist(PLAYLIST, folder)).toBe(PLAYLIST);
  });

  it("passes on what Frigate says is wrong, and tries again next time", async () => {
    answer = () => new Response(null, { status: 503 });
    await expect(shortenPlaylist(PLAYLIST, folder)).rejects.toMatchObject({ status: 503 });
    answer = (name) => new Response(new Uint8Array(name.startsWith("init") ? makeInit(true) : makePiece({ seconds: 12, keyframeEvery: 2 })));
    expect(pieceLines(await shortenPlaylist(PLAYLIST, folder)).length).toBeGreaterThan(2);
  });

  it("notices a piece that breaks off", async () => {
    const whole = makePiece({ seconds: 12, keyframeEvery: 2 });
    answer = (name) =>
      name.startsWith("init")
        ? new Response(new Uint8Array(makeInit(true)))
        : new Response(new Uint8Array(whole.subarray(0, whole.length - 50)), {
            headers: { "content-length": String(whole.length) },
          });
    const lines = pieceLines(await shortenPlaylist(PLAYLIST, folder)).filter((l) => l.startsWith("seg-1"));
    const last = lines.at(-1)!;
    await expect(shortPiece(`${folder}/${last.split("?")[0]}`, query(last))).rejects.toBeInstanceOf(UpstreamError);
  });

  it("refuses addresses it didn't make", async () => {
    for (const q of ["from=0", "from=5&to=1&of=9&init=init.mp4", "from=0&to=1&of=9&init=../../api/config"]) {
      expect(await shortPiece(`${folder}/seg-1-v1.m4s`, new URLSearchParams(q))).toBeNull();
    }
    expect(asked).toEqual([]);
  });
});
