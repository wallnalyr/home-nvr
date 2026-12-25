/**
 * What to do about a camera that sends no video. Setting its stream up again
 * in go2rtc touches nothing else. Pushing the config restarts all of Frigate:
 * every other camera drops out of live view, and has a gap in its recordings,
 * for as long as that takes. A camera that is simply unplugged can't be helped
 * by either, so the attempts get further apart.
 */

const FIRST_WAIT_MS = 60 * 1000;
const LONGEST_WAIT_MS = 15 * 60 * 1000;
// While other cameras work, a restart is a last resort: on the third attempt,
// and no more often than this for all cameras together
const RESTART_GAP_MS = 6 * 60 * 60 * 1000;

export function nextRecovery(state: {
  now: number;
  /** Attempts since the camera went offline, and when the last one was */
  attempts: number;
  lastAttemptAt: number;
  othersOnline: boolean;
  /** When a restart last interrupted cameras that worked */
  lastRestartAt: number;
}): "wait" | "stream" | "restart" {
  const { now, attempts } = state;
  if (attempts > 0) {
    const wait = Math.min(FIRST_WAIT_MS * 2 ** (attempts - 1), LONGEST_WAIT_MS);
    if (now - state.lastAttemptAt < wait) return "wait";
  }
  if (attempts === 0) return "stream";
  if (!state.othersOnline) return "restart";
  return attempts === 2 && now - state.lastRestartAt >= RESTART_GAP_MS ? "restart" : "stream";
}
