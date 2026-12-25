/** Hand-made H.264 units, for tests. */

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

const byte = (n: number) => n.toString(2).padStart(8, "0");

/** Main profile, 640x480, frame numbers of 4 bits. */
const sps = (gapsAllowed: boolean, id = 0) =>
  unit(
    0x67,
    byte(77) + byte(0) + byte(22) + ue(id) + ue(0) + ue(2) + ue(1) + (gapsAllowed ? "1" : "0") +
      ue(39) + ue(29) + "1" + "1" + "0" + "0",
  );
export const SPS = sps(false);
export const SPS_GAPS_ALLOWED = sps(true);
/** A PPS; `qp` makes it a different one with the same id. */
export const pps = (qp = 0, id = 0) =>
  unit(0x68, ue(id) + ue(0) + "0" + "0" + ue(0) + ue(0) + ue(0) + "0" + "00" + ue(qp) + ue(0) + ue(0) + "100");

/** A frame with this number. */
export function slice(number: number, { key = false, ref = true, firstBlock = 0 } = {}): Uint8Array {
  const header = key ? 0x65 : ref ? 0x41 : 0x01;
  return unit(header, ue(firstBlock) + ue(key ? 7 : 5) + ue(0) + number.toString(2).padStart(4, "0") + "1010101010");
}
