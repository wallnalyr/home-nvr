/**
 * Keeps camera addresses and logins out of responses that don't need them.
 */

/**
 * Masks the login part of every URL in a text. Greedy to the LAST @ of the
 * token, so passwords containing "/", "@" or quotes are over-redacted
 * rather than leaked.
 */
export function redactCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*):\/\/\S*@/gi, "$1://***@");
}

/** Applies redactCredentials to every string inside a JSON value. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactCredentials(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, redactDeep(v)]),
    );
  }
  return value;
}

/** A camera record without its RTSP URLs. */
export function withoutRtspUrls<T extends object>(
  camera: T,
): Omit<T, "rtspUrl" | "rtspSubUrl"> {
  const safe = { ...camera } as T & { rtspUrl?: unknown; rtspSubUrl?: unknown };
  delete safe.rtspUrl;
  delete safe.rtspSubUrl;
  return safe;
}
