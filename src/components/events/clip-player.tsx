"use client";

import { useCallback } from "react";
import { Loader2 } from "lucide-react";
import { VodPlayer } from "@/components/video/vod-player";
import type { FrigateEvent } from "@/types/event";

/** Seconds shown before and after the event */
const PADDING_S = 5;
// The last recording of an event is there up to this long after its end
const SAVING_S = 60;

type ClipEvent = Pick<FrigateEvent, "id" | "camera" | "start_time" | "end_time">;

const address = (camera: string, start: number, end: number) =>
  `/api/frigate/vod/${encodeURIComponent(camera)}/start/${start.toFixed(3)}/end/${end.toFixed(3)}`;

/** An event that is still going on ends now. */
const until = ({ end_time }: ClipEvent) => (end_time ? end_time + PADDING_S : Math.ceil(Date.now() / 1000));

/** Where the recordings of an event are. */
export function clipSource(event: ClipEvent): string {
  return address(event.camera, event.start_time - PADDING_S, until(event));
}

/**
 * If the server can't send that: the same, but up to where its recording files
 * start and end, so that it doesn't have to cut any of them.
 */
export async function wholeClipSource(event: ClipEvent): Promise<{ source: string; startAt: number } | null> {
  const { camera } = event;
  const query = `from=${event.start_time - PADDING_S}&to=${until(event)}`;
  const res = await fetch(`/api/frigate/recordings/${encodeURIComponent(camera)}/whole?${query}`);
  if (!res.ok) return null;
  const { start, end, startAt } = await res.json();
  return { source: address(camera, start, end), startAt };
}

/**
 * Plays an event from its camera's recordings. Frigate also has an address for
 * the clip of an event, but nothing in its own app uses that one.
 * Needs a `key` per event.
 */
export function ClipPlayer({ event }: { event: ClipEvent }) {
  const source = useCallback(() => clipSource(event), [event]);
  const fallback = useCallback(() => wholeClipSource(event), [event]);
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
