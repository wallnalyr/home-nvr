"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Loader2, VideoOff, Volume2, VolumeX, X } from "lucide-react";
import { usePinchZoom } from "@/hooks/use-pinch-zoom";
import { useImmersive } from "@/hooks/use-immersive";
import type { LivePlayerMode } from "@/types/live-player";
import { LivePlayer } from "./players/live-player";

interface CameraFeedProps {
  cameraName: string;
  cameraSlug: string;
  className?: string;
  eventCount?: number;
  serverOffline?: boolean;
  /** The camera has a sub stream, for connections too slow for the main one */
  hasSubStream?: boolean;
}

export const CameraFeed = memo(function CameraFeed({
  cameraName,
  cameraSlug,
  className,
  eventCount,
  serverOffline,
  hasSubStream = false,
}: CameraFeedProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [mode, setMode] = useState<LivePlayerMode | null>(null);
  const isLive = mode !== null && !serverOffline;
  // Latched during render, so it is in sync with the render that shows video
  const [wasLive, setWasLive] = useState(false);
  if (isLive && !wasLive) setWasLive(true);
  if (serverOffline && wasLive) setWasLive(false);

  // --- Fullscreen with pinch-zoom ---
  //
  // iOS native video fullscreen (webkitEnterFullscreen) hands the video
  // to the system player, where CSS transforms — and therefore
  // pinch-zoom — cannot work. Instead the feed expands into a fixed
  // overlay that stays in the web rendering context. The video element
  // never moves in the DOM, so the WebRTC/MSE stream is not
  // interrupted. Where element fullscreen is supported (iPad, desktop)
  // the CONTAINER is additionally fullscreened natively — transforms
  // inside it keep working.
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [muted, setMuted] = useState(true);
  const {
    containerRef: zoomContainerRef,
    targetRef: zoomTargetRef,
    handlers: zoomHandlers,
  } = usePinchZoom(isFullscreen);
  useImmersive(isFullscreen);

  // iOS blocks play() on an unmuted video outside a user gesture, and the
  // player then mutes it to go on. Show that: the user can unmute again with
  // the sound button.
  const [prevMode, setPrevMode] = useState(mode);
  if (mode !== prevMode) {
    setPrevMode(mode);
    if (isFullscreen && mode === null && !muted) setMuted(true);
  }

  const muteIfRefused = useCallback((error: { name: string }) => {
    // The player gave the video something else to load, and plays that itself
    if (error.name === "AbortError") return;
    if (videoRef.current) videoRef.current.muted = true;
    setMuted(true);
  }, []);

  // The player may also mute the video itself, to be allowed to play it
  useEffect(() => {
    const video = videoRef.current;
    if (!isFullscreen || !video) return;
    const onVolume = () => setMuted(video.muted);
    video.addEventListener("volumechange", onVolume);
    return () => video.removeEventListener("volumechange", onVolume);
  }, [isFullscreen, mode]);

  const enterFullscreen = useCallback(() => {
    setIsFullscreen(true);

    // Unmute + play inside the tap gesture — required by the iOS
    // autoplay policy for any audio start. If it still rejects, fall
    // back to muted; the sound button retries inside its own gesture.
    const video = videoRef.current;
    if (video && mode !== null) {
      video.muted = false;
      setMuted(false);
      video.play().catch(muteIfRefused);
    }

    // Element fullscreen is unavailable on iPhone — the CSS overlay
    // alone is the fullscreen experience there.
    const el = zoomContainerRef.current;
    if (el?.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  }, [mode, zoomContainerRef, muteIfRefused]);

  const exitFullscreen = useCallback(() => {
    const video = videoRef.current;
    if (video) video.muted = true;
    setMuted(true);
    setIsFullscreen(false);
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }, []);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (muted) {
      video.muted = false;
      setMuted(false);
      video.play().catch(muteIfRefused);
    } else {
      video.muted = true;
      setMuted(true);
    }
  }, [muted, muteIfRefused]);

  // Follow native fullscreen exits (Escape key, system gesture)
  useEffect(() => {
    if (!isFullscreen) return;
    const onChange = () => {
      if (!document.fullscreenElement) exitFullscreen();
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [isFullscreen, exitFullscreen]);

  // The players disconnect while the app is in the background. Exit
  // fullscreen so the reconnect on return starts muted and is allowed to
  // autoplay.
  useEffect(() => {
    if (!isFullscreen) return;
    const onVis = () => {
      if (document.visibilityState === "hidden") exitFullscreen();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [isFullscreen, exitFullscreen]);

  // Keep grid scroll + pull-to-refresh blind to fullscreen gestures
  const stopTouch = useCallback((e: React.TouchEvent) => e.stopPropagation(), []);
  const stopPointer = useCallback((e: React.PointerEvent) => e.stopPropagation(), []);

  return (
    <div className={cn("flex flex-col", className)}>
      {/* Camera name and status indicator */}
      <div className="flex items-center justify-between px-1 pb-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-sm font-semibold text-foreground truncate">
            {cameraName}
          </span>
          {eventCount != null && eventCount > 0 && (
            <span className="shrink-0 min-w-[18px] h-[18px] rounded-full bg-muted text-muted-foreground text-[10px] font-bold flex items-center justify-center px-1 leading-none">
              {eventCount > 99 ? "99+" : eventCount}
            </span>
          )}
        </div>
        {serverOffline ? (
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="h-2 w-2 rounded-full bg-red-500" />
            <span className="text-[11px] font-semibold text-red-500 uppercase tracking-wider">
              Offline
            </span>
          </div>
        ) : isLive ? (
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="h-2 w-2 rounded-full bg-green-500 live-pulse" />
            <span className="text-[11px] font-semibold text-green-500 uppercase tracking-wider">
              Live
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 shrink-0">
            <Loader2
              className={cn("h-3 w-3 animate-spin", wasLive ? "text-amber-500" : "text-muted-foreground")}
            />
            <span
              className={cn(
                "text-[11px] font-medium",
                wasLive ? "text-amber-500" : "text-muted-foreground",
              )}
            >
              {wasLive ? "Reconnecting" : "Connecting"}
            </span>
          </div>
        )}
      </div>

      {/* Camera feed — expands into a fixed overlay in fullscreen */}
      <div
        ref={zoomContainerRef}
        className={cn(
          isFullscreen
            ? "fixed inset-0 z-[60] bg-black touch-none select-none overscroll-none"
            : "camera-feed-container shadow-sm rounded-xl overflow-hidden cursor-pointer"
        )}
        onClick={!isFullscreen && !serverOffline ? enterFullscreen : undefined}
        role={!isFullscreen && !serverOffline ? "button" : undefined}
        tabIndex={!isFullscreen && !serverOffline ? 0 : undefined}
        {...(isFullscreen
          ? {
              ...zoomHandlers,
              onTouchStart: stopTouch,
              onTouchMove: stopTouch,
              onTouchEnd: stopTouch,
            }
          : {})}
      >
        {/* Zoom target: the stills and the video transform together */}
        <div
          ref={zoomTargetRef}
          className={cn("absolute inset-0", isFullscreen && "will-change-transform")}
        >
          <LivePlayer
            camera={cameraSlug}
            hasSubStream={hasSubStream}
            offline={serverOffline === true}
            videoRef={videoRef}
            muted={muted}
            onLive={setMode}
          />
        </div>

        {!isLive && !serverOffline && (
          <div className="pointer-events-none absolute bottom-2 right-2">
            <Loader2 className="h-4 w-4 animate-spin text-white/70" />
          </div>
        )}

        {/* The server gets nothing from the camera. Goes on by itself when it does. */}
        {serverOffline && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/90">
            <VideoOff className="h-8 w-8 text-red-400/80" />
            <span className="text-xs font-medium text-red-400/80">Camera offline</span>
          </div>
        )}

        {/* Fullscreen chrome: name, sound toggle, close */}
        {isFullscreen && (
          <div
            className="absolute top-0 left-0 right-0 z-10 flex items-center justify-between gap-2 px-4 pb-8 bg-gradient-to-b from-black/60 to-transparent"
            style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 12px)" }}
            onPointerDown={stopPointer}
          >
            <span className="text-sm font-semibold text-white/90 truncate">
              {cameraName}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              {/* jsmpeg has no sound */}
              {mode !== "jsmpeg" && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleMute();
                  }}
                  aria-label={muted ? "Unmute" : "Mute"}
                  className="flex items-center justify-center h-10 w-10 rounded-full bg-black/50 text-white/80 backdrop-blur-sm"
                >
                  {muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
                </button>
              )}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  exitFullscreen();
                }}
                aria-label="Exit fullscreen"
                className="flex items-center justify-center h-10 w-10 rounded-full bg-black/50 text-white/80 backdrop-blur-sm"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
