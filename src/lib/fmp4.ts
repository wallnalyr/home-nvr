/**
 * Minimal fragmented-MP4 inspection for the live MSE player.
 *
 * go2rtc sends one moof+mdat per WebSocket message. To trim the
 * SourceBuffer safely the player needs to know where keyframes are:
 * SourceBuffer.remove() also drops every frame that depends on a removed
 * frame up to the next keyframe, so trimming to an arbitrary time can
 * delete the frames currently playing and freeze the video.
 */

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

/**
 * Whether a media segment starts with a sync sample (keyframe).
 * Returns null when the data isn't a parseable moof (e.g. an init
 * segment), so callers can tell "not a keyframe" from "unknown".
 */
export function fragmentStartsWithKeyframe(data: ArrayBuffer): boolean | null {
  try {
    const view = new DataView(data);
    let moof: Box | null = null;
    for (const b of boxes(view, 0, view.byteLength)) {
      if (b.type === "moof") {
        moof = b;
        break;
      }
    }
    if (!moof) return null;

    // First video-bearing traf — go2rtc puts video first
    const traf = child(view, moof, "traf");
    if (!traf) return null;
    const tfhd = child(view, traf, "tfhd");
    const trun = child(view, traf, "trun");
    if (!trun) return null;

    let flags: number | null = null;
    if (tfhd) {
      const tf = view.getUint32(tfhd.start + 8) & 0xffffff;
      let o = tfhd.start + 16; // fullbox header + track_ID
      if (tf & 0x1) o += 8; // base_data_offset
      if (tf & 0x2) o += 4; // sample_description_index
      if (tf & 0x8) o += 4; // default_sample_duration
      if (tf & 0x10) o += 4; // default_sample_size
      if (tf & 0x20) flags = view.getUint32(o); // default_sample_flags
    }

    const rf = view.getUint32(trun.start + 8) & 0xffffff;
    let o = trun.start + 16; // fullbox header + sample_count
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
  } catch {
    return null;
  }
}
