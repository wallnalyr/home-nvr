"use client";

import useSWR from "swr";
import { authFetcher } from "@/lib/fetcher";

export interface RecordingHour {
  hour: string;
  duration: number;
  events: number;
  motion: number;
}

export interface RecordingDay {
  day: string;
  events: number;
  hours: RecordingHour[];
}

/** After an update, Frigate can take minutes before it answers */
const RETRY_MS = [3000, 5000, 10000];

export function useRecordingSummary(camera: string | null) {
  const { data, error, isLoading } = useSWR<RecordingDay[]>(
    camera ? `/api/frigate/recordings/${encodeURIComponent(camera)}/summary` : null,
    authFetcher,
    {
      refreshInterval: 60000,
      revalidateOnFocus: true,
      // The library stops asking after a failure unless it's told to go on
      onErrorRetry: (_error, _key, _config, revalidate, options) => {
        setTimeout(() => void revalidate(options), RETRY_MS[Math.min(options.retryCount, RETRY_MS.length) - 1]);
      },
    }
  );

  return {
    summary: data || [],
    // Not while it asks again: that would take a playing recording off the page
    isLoading: isLoading && !error,
    /**
     * Why there is no list, not even an earlier one: Frigate doesn't answer, or
     * it does, but with an error of its own, as with a damaged database.
     */
    problem: !error || data ? null : error.message === "500" ? ("unreadable" as const) : ("unreachable" as const),
  };
}
