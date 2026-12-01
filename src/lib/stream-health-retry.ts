import type { StreamStatus } from "@/lib/stream-session";

/**
 * Whether a server health update should restart a camera's stream.
 *
 * Retry when the server reports the camera came back (offline → online)
 * and the client isn't live, or when the server says online while the
 * client has given up. Never on the first health response (unknown →
 * online): it arrives while the initial connection is still in flight,
 * and restarting there is what made cameras spin and then fail on a
 * fresh app open.
 */
export function shouldRetryOnHealth(
  prevServerOffline: boolean | undefined,
  serverOffline: boolean | undefined,
  status: StreamStatus,
): boolean {
  if (serverOffline !== false || prevServerOffline === false) return false;
  if (prevServerOffline === true) return status !== "live";
  return status === "offline";
}
