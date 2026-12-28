"use client";

import { useEffect, useRef, useState } from "react";
import { Clock, Loader2, Play, RotateCw, VideoOff } from "lucide-react";
import { ZoomableVideoShell } from "@/components/video/zoomable-video-shell";
import { type VodProblem, type VodState, VodPlayback } from "@/lib/vod-playback";

interface VodPlayerProps {
  /**
   * Address of the folder with Frigate's playlists. A new one is used from the
   * next time that something is loaded; another video needs another `key`.
   */
  source: string | (() => string);
  /** Another stretch with the same video in it, for when the server can't send this one */
  fallback?: { source: () => string; startAt: number };
  /** "clip" or "recording" */
  what: string;
  title?: string;
  /** Shown until the video is there, and instead of a clip that is gone */
  poster?: string;
  sound?: boolean;
  /** Whether Frigate may still be saving the end of it */
  mayGrow?: () => boolean;
}

const INITIAL: VodState = {
  phase: "loading",
  problem: null,
  saving: false,
  buffering: false,
  needsTap: false,
  slow: false,
};

function explain(problem: VodProblem | null, what: string): string {
  switch (problem) {
    case "connection":
      return `The ${what} stopped loading. Check your connection.`;
    case "server":
      return `The server couldn't send this ${what}.`;
    case "signed-out":
      return "Your login has expired.";
    default:
      return `This browser can't play this ${what}.`;
  }
}

/** Player for event clips and recordings: they differ only in words. */
export function VodPlayer({ source, fallback, what, title, poster, sound = false, mayGrow }: VodPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const playbackRef = useRef<VodPlayback | null>(null);
  const latest = useRef({ source, fallback, mayGrow });
  const [state, setState] = useState(INITIAL);

  useEffect(() => {
    latest.current = { source, fallback, mayGrow };
  }, [source, fallback, mayGrow]);

  const address = typeof source === "string" ? source : null;
  const startAt = fallback?.startAt;
  useEffect(() => {
    if (!videoRef.current) return;
    const playback = new VodPlayback(videoRef.current, {
      source: () => address ?? (latest.current.source as () => string)(),
      fallback: startAt === undefined ? undefined : { source: () => latest.current.fallback!.source(), startAt },
      sound,
      mayGrow: () => latest.current.mayGrow?.() ?? false,
      onState: setState,
    });
    playbackRef.current = playback;
    return () => {
      playback.destroy();
      playbackRef.current = null;
    };
  }, [address, startAt, sound]);

  const { phase, problem, saving, buffering, needsTap, slow } = state;
  const spinning = phase === "loading" || buffering;

  return (
    <ZoomableVideoShell
      videoRef={videoRef}
      playing={phase === "ready"}
      poster={poster}
      startMuted={!sound}
      title={title}
    >
      {phase !== "ready" && poster && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={poster} alt="" className="absolute inset-0 w-full h-full object-contain" />
      )}
      {spinning && (
        <div
          role="status"
          className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80 pointer-events-none"
        >
          <Loader2 className="h-8 w-8 animate-spin drop-shadow" />
          <span className="text-xs px-2.5 py-1 rounded-full bg-black/60">
            {saving
              ? `This ${what} is still being saved...`
              : slow
                ? "Still loading, the connection is slow..."
                : `Loading ${what}...`}
          </span>
        </div>
      )}
      {needsTap && !spinning && (
        <button
          onClick={() => playbackRef.current?.play()}
          aria-label={`Play ${what}`}
          className="absolute inset-0 flex items-center justify-center"
        >
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white">
            <Play className="h-8 w-8 fill-current" />
          </span>
        </button>
      )}
      {phase === "failed" &&
        (problem === "missing" ? (
          <div className="absolute inset-x-0 bottom-2 flex justify-center" role="status">
            <span className="bg-black/60 text-white/80 text-[11px] px-2.5 py-1 rounded-full flex items-center gap-1.5">
              <Clock className="h-3 w-3" />
              {poster ? `This ${what} is no longer kept, showing its picture` : `No ${what} for this time`}
            </span>
          </div>
        ) : (
          <div
            role="alert"
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/60 px-4 text-center text-white/80"
          >
            <VideoOff className="h-8 w-8" />
            <span className="text-xs">{explain(problem, what)}</span>
            <button
              onClick={() =>
                problem === "signed-out" ? (window.location.href = "/login") : playbackRef.current?.retry()
              }
              className="flex items-center gap-1.5 rounded-full bg-white/20 px-4 py-2 text-sm font-medium text-white"
            >
              {problem === "signed-out" ? (
                "Log in"
              ) : (
                <>
                  <RotateCw className="h-4 w-4" />
                  Try again
                </>
              )}
            </button>
          </div>
        ))}
    </ZoomableVideoShell>
  );
}
