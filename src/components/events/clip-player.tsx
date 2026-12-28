"use client";

import { useCallback, useMemo } from "react";
import { Loader2 } from "lucide-react";
import { VodPlayer } from "@/components/video/vod-player";
import type { FrigateEvent } from "@/types/event";

/** Seconds shown before and after the event */
const PADDING_S = 5;
/**
 * If the server can't send that, a longer stretch, started at the same moment.
 * It holds several whole recording files, where the short one may hold only
 * the cut-off ends of one or two.
 */
const WIDE_PADDING_S = 30;
// The last recording of an event is there up to this long after its end
const SAVING_S = 60;

const FALLBACK_START_S = WIDE_PADDING_S - PADDING_S;

type ClipEvent = Pick<FrigateEvent, "id" | "camera" | "start_time" | "end_time">;

/** Where the recordings of an event are. One that is still going on ends now. */
export function clipSource({ camera, start_time, end_time }: ClipEvent, padding: number): string {
  const now = Math.ceil(Date.now() / 1000);
  const start = (start_time - padding).toFixed(3);
  const end = end_time ? (end_time + padding).toFixed(3) : now;
  return `/api/frigate/vod/${encodeURIComponent(camera)}/start/${start}/end/${end}`;
}

/**
 * Plays an event from its camera's recordings. Frigate also has an address for
 * the clip of an event, but nothing in its own app uses that one.
 * Needs a `key` per event.
 */
export function ClipPlayer({ event }: { event: ClipEvent }) {
  const source = useCallback(() => clipSource(event, PADDING_S), [event]);
  const fallback = useMemo(
    () => ({ source: () => clipSource(event, WIDE_PADDING_S), startAt: FALLBACK_START_S }),
    [event],
  );
  const mayGrow = useCallback(
    () => !event.end_time || event.end_time > Date.now() / 1000 - SAVING_S - PADDING_S,
    [event],
  );

  return (
    <VodPlayer
      source={source}
      fallback={fallback}
      what="clip"
      poster={clipPoster(event.id)}
      mayGrow={mayGrow}
    />
  );
}

/** Shown while it isn't known yet what to play. */
export function ClipLoading({ eventId }: { eventId: string }) {
  return (
    <div className="camera-feed-container rounded-xl overflow-hidden relative">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={clipPoster(eventId)} alt="" className="absolute inset-0 w-full h-full object-contain" />
      <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80">
        <Loader2 className="h-8 w-8 animate-spin drop-shadow" />
        <span className="text-xs px-2.5 py-1 rounded-full bg-black/60">Loading clip...</span>
      </div>
    </div>
  );
}

function clipPoster(eventId: string): string {
  return `/api/frigate/events/${encodeURIComponent(eventId)}/snapshot`;
}
