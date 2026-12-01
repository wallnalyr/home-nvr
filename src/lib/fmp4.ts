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

function topLevel(view: DataView, type: string): Box | null {
  for (const b of boxes(view, 0, view.byteLength)) {
    if (b.type === type) return b;
  }
  return null;
}

/**
 * Track ID of the video track in an init segment (ftyp+moov), or null if
 * the data isn't an init segment or has no video track.
 */
export function videoTrackId(init: ArrayBuffer): number | null {
  try {
    const view = new DataView(init);
    const moov = topLevel(view, "moov");
    if (!moov) return null;
    for (const trak of boxes(view, moov.start + 8, moov.start + moov.size)) {
      if (trak.type !== "trak") continue;
      const tkhd = child(view, trak, "tkhd");
      const mdia = child(view, trak, "mdia");
      const hdlr = mdia && child(view, mdia, "hdlr");
      if (!tkhd || !hdlr) continue;
      // hdlr: fullbox header (12) + pre_defined (4) + handler_type
      if (view.getUint32(hdlr.start + 16) !== 0x76696465 /* "vide" */) continue;
      // tkhd: fullbox header, then creation/modification times (64-bit in v1)
      const version = view.getUint8(tkhd.start + 8);
      return view.getUint32(tkhd.start + 12 + (version === 1 ? 16 : 8));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether a media segment starts a video GOP: it carries the video track
 * and its first video sample is a sync sample (keyframe).
 *
 * go2rtc sends each track in its own moof, and every audio sample is a
 * sync sample — so only the video track's flags count. Returns null when
 * that can't be determined (not a moof, no fragment for the video track),
 * so callers can tell "not a keyframe" from "unknown".
 */
export function fragmentStartsWithKeyframe(
  data: ArrayBuffer,
  videoTrack: number,
): boolean | null {
  try {
    const view = new DataView(data);
    const moof = topLevel(view, "moof");
    if (!moof) return null;

    for (const traf of boxes(view, moof.start + 8, moof.start + moof.size)) {
      if (traf.type !== "traf") continue;
      const tfhd = child(view, traf, "tfhd");
      if (!tfhd || view.getUint32(tfhd.start + 12) !== videoTrack) continue;
      const trun = child(view, traf, "trun");
      if (!trun) return null;

      let flags: number | null = null;
      const tf = view.getUint32(tfhd.start + 8) & 0xffffff;
      let o = tfhd.start + 16; // fullbox header + track_ID
      if (tf & 0x1) o += 8; // base_data_offset
      if (tf & 0x2) o += 4; // sample_description_index
      if (tf & 0x8) o += 4; // default_sample_duration
      if (tf & 0x10) o += 4; // default_sample_size
      if (tf & 0x20) flags = view.getUint32(o); // default_sample_flags

      const rf = view.getUint32(trun.start + 8) & 0xffffff;
      o = trun.start + 16; // fullbox header + sample_count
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
    }
    return null; // no fragment for the video track (e.g. audio)
  } catch {
    return null;
  }
}
