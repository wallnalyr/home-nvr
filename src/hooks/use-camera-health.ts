"use client";

import useSWR from "swr";
import { useStartupSettled } from "@/lib/startup";
import type { CameraHealth, CameraStreams } from "@/lib/stream-warmer";

const fetcher = async (url: string) => {
  const res = await fetch(url);
  if (!res.ok) return {};
  return res.json();
};

export function useCameraHealth(): Record<string, CameraHealth & Partial<CameraStreams>> {
  const settled = useStartupSettled();
  const { data } = useSWR<Record<string, CameraHealth & Partial<CameraStreams>>>(
    settled ? "/api/system/camera-health" : null,
    fetcher,
    { refreshInterval: 10000, revalidateOnFocus: true }
  );

  return data || {};
}
