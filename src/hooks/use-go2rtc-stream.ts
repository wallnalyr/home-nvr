"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { acquireStream, peekStream, releaseStream } from "@/lib/stream-pool";
import type { StreamSnapshot } from "@/lib/stream-session";

export type { StreamStatus, StreamMethod } from "@/lib/stream-session";

const SERVER_SNAPSHOT: StreamSnapshot = { status: "connecting", method: null };
const noopSubscribe = () => () => {};

/**
 * Live go2rtc stream for a camera, backed by the shared stream pool.
 *
 * Render `hostRef` on the element that should contain the video; the
 * pooled video element is moved into it on mount and parked (still
 * connected, for a short while) on unmount, so returning to a page that
 * shows the same camera is instant.
 */
export function useGo2rtcStream(slug: string, hasLight: boolean) {
  // Session lookup is render-safe (no connection, no refcount); the layout
  // effect below does the actual acquire. Null during SSR.
  const session = useMemo(
    () => (typeof window === "undefined" ? null : peekStream(slug)),
    [slug],
  );

  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noopSubscribe,
    session?.getSnapshot ?? (() => SERVER_SNAPSHOT),
    () => SERVER_SNAPSHOT,
  );

  const hostRef = useRef<HTMLDivElement | null>(null);
  // The pooled video element, set while attached (for imperative use in
  // event handlers: mute, play, fullscreen)
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // Layout effect: attach/detach in the same commit as the DOM change, so
  // the video element is never left detached long enough to be paused.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!session || !host) return;
    const s = acquireStream(session.slug, host, hasLight);
    videoRef.current = s.video;
    return () => {
      videoRef.current = null;
      releaseStream(s);
    };
  }, [session, hasLight]);

  const retry = useCallback(() => session?.retry(), [session]);
  const recover = useCallback(() => session?.recover(), [session]);
  const setFullscreen = useCallback(
    (active: boolean) => session?.setFullscreen(active),
    [session],
  );

  return {
    status: snapshot.status,
    method: snapshot.method,
    videoRef,
    hostRef,
    retry,
    recover,
    setFullscreen,
  };
}
