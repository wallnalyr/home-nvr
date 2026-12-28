"use client";

import { useCallback } from "react";
import { VodPlayer } from "@/components/video/vod-player";
import type { FrigateEvent } from "@/types/event";

// The last recording of an event is there up to this long after its end
const SAVING_S = 60;

interface ClipPlayerProps {
  eventId: string;
  /** Not known yet when the page was opened from a link */
  event?: Pick<FrigateEvent, "end_time">;
}

export function ClipPlayer({ eventId, event }: ClipPlayerProps) {
  const mayGrow = useCallback(() => {
    const now = Date.now() / 1000;
    // Event IDs begin with the time that the event started
    if (!event) return Number(eventId.split("-")[0]) > now - 3600;
    return !event.end_time || event.end_time > now - SAVING_S;
  }, [event, eventId]);
  const id = encodeURIComponent(eventId);

  return (
    <VodPlayer
      source={`/api/frigate/vod/event/${id}`}
      what="clip"
      poster={`/api/frigate/events/${id}/snapshot`}
      mayGrow={mayGrow}
    />
  );
}
