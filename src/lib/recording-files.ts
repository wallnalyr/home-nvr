export interface RecordingFile {
  start_time: number;
  end_time: number;
  duration: number;
}

export interface WholeStretch {
  start: number;
  end: number;
  /** Where the wanted moment is in it, in seconds of video */
  startAt: number;
}

const MOMENT = 0.001;

/**
 * The stretch from `from` to `to`, made longer until it ends where recording
 * files do, so that Frigate cuts none of them. Files can overlap a little:
 * then the stretch leaves out the neighbour's edge, which would be the shortest
 * cut of all. `files` are in order, and include the neighbours.
 */
export function wholeFiles(files: RecordingFile[], from: number, to: number): WholeStretch | null {
  const first = files.findIndex((f) => f.end_time > from && f.start_time < to);
  if (first < 0) return null;
  let last = first;
  while (files[last + 1]?.start_time < to) last++;

  const before = files[first - 1];
  const after = files[last + 1];
  const start = before ? Math.max(files[first].start_time, before.end_time + MOMENT) : files[first].start_time;
  const end = after ? Math.min(files[last].end_time, after.start_time - MOMENT) : files[last].end_time;
  // Between files there can be time without video
  return { start, end, startAt: Math.max(0, from - files[first].start_time) };
}
