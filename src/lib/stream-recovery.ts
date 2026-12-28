/**
 * When to restart Frigate because no camera works at all.
 *
 * One camera that sends nothing is left to go2rtc, which goes on dialing it,
 * and to Frigate, which restarts its own readers. Setting the stream up again
 * from here did more harm than good: Frigate went on reading the old one, and
 * a camera that came back got both connections. And a restart interrupts live
 * view and recordings of every other camera.
 *
 * With no camera left there is nothing to interrupt, and Frigate or go2rtc may
 * be what is stuck. It may as well be the network, so the attempts get further
 * apart.
 */

const FIRST_WAIT_MS = 60 * 1000;
const LONGEST_WAIT_MS = 15 * 60 * 1000;

export function restartDue(state: {
  now: number;
  /** When the last camera went offline, or the last restart was if later */
  since: number;
  /** Restarts since then */
  attempts: number;
}): boolean {
  const wait = Math.min(FIRST_WAIT_MS * 2 ** state.attempts, LONGEST_WAIT_MS);
  return state.now - state.since >= wait;
}
