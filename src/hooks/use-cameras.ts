"use client";

import useSWR from "swr";
import { authFetcher } from "@/lib/fetcher";
import type { Camera } from "@/types/camera";

/**
 * `withConnection` also loads each camera's RTSP URLs. Only the camera edit
 * form needs them.
 */
export function useCameras(options?: {
  fallbackData?: Camera[];
  withConnection?: boolean;
}) {
  const { data, error, isLoading, mutate } = useSWR<Camera[]>(
    options?.withConnection ? "/api/cameras?connection=1" : "/api/cameras",
    authFetcher,
    {
      refreshInterval: 30000,
      revalidateOnFocus: true,
      errorRetryCount: 3,
      fallbackData: options?.fallbackData,
    }
  );

  return {
    cameras: data || [],
    isLoading,
    error,
    mutate,
  };
}
