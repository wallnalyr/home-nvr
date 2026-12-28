import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * A player's own video element, which `outerRef` points to as well while that is
 * given. Two players can be on the page for a moment, when one takes over from
 * the other, and only the new one is to be reached from outside.
 */
export function useOwnVideo(
  outerRef: RefObject<HTMLVideoElement | null> | null,
): RefObject<HTMLVideoElement | null> {
  const own = useRef<HTMLVideoElement>(null);
  useLayoutEffect(() => {
    if (!outerRef) return;
    outerRef.current = own.current;
    return () => {
      outerRef.current = null;
    };
  }, [outerRef]);
  return own;
}
