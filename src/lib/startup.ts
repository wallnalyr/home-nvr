"use client";

import { useSyncExternalStore } from "react";

// Everything on the page shares one connection. Right after opening live view,
// on a phone network, the video should have it to itself: anything that can
// wait does, until the first camera has been live for a moment.
const AFTER_LIVE_MS = 700;
// ...or no camera is live this long after the server first answered. Counted
// from there, since waking the connection can take a phone seconds, and what
// was asked for meanwhile would all come in ahead of the video.
const AFTER_ANSWER_MS = 4000;
const MAX_MS = 20000;

let settled = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let due = Infinity;
const listeners = new Set<() => void>();

function settleIn(ms: number): void {
  const at = performance.now() + ms;
  if (settled || at >= due) return;
  due = at;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    settled = true;
    for (const listener of listeners) listener();
  }, ms);
}

let answered = false;

/** The server answered a request, so the connection is up. */
export function serverAnswered(): void {
  if (answered) return;
  answered = true;
  settleIn(AFTER_ANSWER_MS);
}

/** A camera is live. */
export function cameraLive(): void {
  settleIn(AFTER_LIVE_MS);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Only the live page has video to wait for
  settleIn(window.location.pathname === "/" ? MAX_MS : 0);
  return () => {
    listeners.delete(listener);
  };
}

/** False while the live video should not have to share the connection. */
export function useStartupSettled(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => settled,
    () => false,
  );
}
