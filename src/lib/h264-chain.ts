/**
 * Notices when H.264 frames are missing. Every frame but a keyframe only holds
 * the changes since earlier ones, and a decoder that misses one carries on
 * without a word: iPhones then show grey with a few moving edges until the
 * next keyframe. The numbers the camera puts on its frames give it away.
 */

/** Reads the bits of a NAL unit, skipping the emulation prevention bytes. */
class Bits {
  private pos = 0;
  private readonly bytes: number[] = [];

  constructor(unit: Uint8Array, max: number) {
    const end = Math.min(unit.length, max);
    for (let i = 1; i < end; i++) {
      if (unit[i] === 3 && i >= 3 && unit[i - 1] === 0 && unit[i - 2] === 0) continue;
      this.bytes.push(unit[i]);
    }
  }

  bit(): number {
    const byte = this.bytes[this.pos >> 3];
    if (byte === undefined) throw new Error("out of data");
    return (byte >> (7 - (this.pos++ & 7))) & 1;
  }

  bits(n: number): number {
    let v = 0;
    while (n-- > 0) v = v * 2 + this.bit();
    return v;
  }

  /** ue(v) */
  number(): number {
    let zeros = 0;
    while (this.bit() === 0) if (++zeros > 31) throw new Error("not a number");
    return 2 ** zeros - 1 + this.bits(zeros);
  }

  /** se(v) */
  signed(): number {
    const n = this.number();
    return n & 1 ? (n + 1) / 2 : -n / 2;
  }
}

const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/** What the frame numbers look like, or null if they can't be relied on. */
function numbering(sps: Uint8Array): { bits: number; planes: boolean } | null {
  try {
    const r = new Bits(sps, sps.length);
    const profile = r.bits(8);
    r.bits(16); // constraints, level
    r.number(); // id
    let planes = false;
    if (HIGH_PROFILES.includes(profile)) {
      const chroma = r.number();
      if (chroma === 3) planes = r.bit() === 1;
      r.number(); // bit depths
      r.number();
      r.bit();
      if (r.bit()) {
        for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
          if (!r.bit()) continue;
          for (let k = 0, last = 8, next = 8; k < (i < 6 ? 16 : 64); k++) {
            if (next !== 0) next = (last + r.signed() + 256) % 256;
            if (next !== 0) last = next;
          }
        }
      }
    }
    const bits = r.number() + 4;
    const order = r.number();
    if (order === 0) {
      r.number();
    } else if (order === 1) {
      r.bit();
      r.signed();
      r.signed();
      for (let n = r.number(); n > 0; n--) r.signed();
    }
    r.number(); // reference frames
    const gapsAllowed = r.bit() === 1;
    return gapsAllowed || bits > 16 ? null : { bits, planes };
  } catch {
    return null;
  }
}

// A camera whose numbers never add up doesn't follow the rules: this many
// groups in a row that break right after their keyframe, and they are ignored
const MAX_ODD_GROUPS = 3;
const RIGHT_AFTER = 3;

export class FrameChain {
  private format: { bits: number; planes: boolean } | null = null;
  private last: number | null = null;
  private broken = false;
  private frames = 0; // since the keyframe
  private oddGroups = 0;

  /** `sets`: the stream's parameter sets, from its description */
  setFormat(sets: Uint8Array[]): void {
    const sps = sets.find((u) => (u[0] & 0x1f) === 7);
    this.format = sps ? numbering(sps) : null;
    this.last = null;
    this.broken = false;
  }

  /**
   * The next frame, as its NAL units. False if it can't be decoded properly:
   * something before it is missing, and no keyframe has come since.
   */
  next(units: Uint8Array[]): boolean {
    if (!this.format || this.oddGroups >= MAX_ODD_GROUPS) return true;
    const slice = units.find((u) => [1, 2, 5].includes(u[0] & 0x1f));
    if (!slice) return !this.broken;
    const key = (slice[0] & 0x1f) === 5;
    try {
      const r = new Bits(slice, 32);
      const complete = r.number() === 0; // starts with the first block
      r.number(); // slice type
      r.number(); // parameter set
      if (this.format.planes) r.bits(2);
      const n = r.bits(this.format.bits);
      if (key) {
        this.broken = !complete;
        this.frames = 0;
      } else if (this.broken) {
        return false;
      } else {
        this.frames++;
        const last = this.last ?? n;
        if (!complete || (n !== last && n !== (last + 1) % 2 ** this.format.bits)) {
          this.broken = true;
          if (this.frames <= RIGHT_AFTER) this.oddGroups++;
          return this.oddGroups >= MAX_ODD_GROUPS;
        }
        if (this.frames > RIGHT_AFTER) this.oddGroups = 0;
      }
      const reference = (slice[0] & 0x60) !== 0;
      if (reference) this.last = n;
      return !this.broken;
    } catch {
      return true;
    }
  }
}
