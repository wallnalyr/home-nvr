"use client";

import { VodPlayer } from "@/components/video/vod-player";

interface RecordingPlayerProps {
  camera: string;
  startTime: number;
  endTime: number;
}

export function RecordingPlayer({ camera, startTime, endTime }: RecordingPlayerProps) {
  return (
    <VodPlayer
      source={`/api/frigate/vod/${encodeURIComponent(camera)}/start/${startTime}/end/${endTime}`}
      what="recording"
      title={camera}
      sound
    />
  );
}
