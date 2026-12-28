"use client";

// Adapted from LivePlayer.tsx and use-auto-live-stream.ts in Frigate's web app
// (MIT License, Copyright (c) 2026 Frigate, Inc.), see THIRD_PARTY_NOTICES.md.

import {
  RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cn } from "@/lib/utils";
import { liveLadder } from "@/lib/live-ladder";
import { liveTimings } from "@/lib/live-timings";
import { cameraLive } from "@/lib/startup";
import type { LiveHealthSample, LivePlayerError, LivePlayerMode } from "@/types/live-player";
import { CameraStill } from "./camera-still";
import { JsmpegPlayer } from "./jsmpeg-player";
import { MsePlayer } from "./mse-player";
import { WebRtcPlayer } from "./webrtc-player";

interface LivePlayerProps {
  camera: string;
  hasSubStream: boolean;
  /** The server says that the camera sends nothing */
  offline: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  muted: boolean;
  /** The player that shows moving video, or null while there is none */
  onLive: (mode: LivePlayerMode | null) => void;
}

// As in Frigate: five pictures a second until the video plays, and one a
// minute after that, to have a recent one when it stops
const STILL_UNTIL_LIVE_MS = 200;
const STILL_WHILE_LIVE_MS = 60_000;
// The players have their own, shorter limits. This is for one that says nothing.
const NO_PICTURE_MS = 15_000;

function useVisible(): boolean {
  return useSyncExternalStore(
    (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    () => document.visibilityState === "visible",
    () => true,
  );
}

/** False on the server, and in the first render of the page it made. */
function useInBrowser(): boolean {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
}

/** Live video of one camera, with stills of it until that plays. */
export function LivePlayer({
  camera,
  hasSubStream,
  offline,
  videoRef,
  muted,
  onLive,
}: LivePlayerProps) {
  const ladder = useMemo(() => liveLadder(camera, hasSubStream), [camera, hasSubStream]);
  const { mode, stream } = useSyncExternalStore(
    ladder.subscribe,
    ladder.getSnapshot,
    ladder.getServerSnapshot,
  );
  const visible = useVisible();
  // React doesn't mute a video element that came from the server
  const canPlay = useInBrowser() && !offline;

  // A change remounts the player in the same render, and the new one is
  // covered by the stills until it plays
  const player = `${mode}_${stream}`;
  const [shown, setShown] = useState({ player, ready: false, starved: false });
  if (shown.player !== player || ((!visible || offline) && shown.ready)) {
    setShown({ player, ready: false, starved: false });
  }
  const ready = shown.ready && shown.player === player && visible && !offline;

  useEffect(() => {
    onLive(ready ? mode : null);
  }, [ready, mode, onLive]);

  useEffect(() => {
    if (offline) return;
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        ladder.pause();
        liveTimings.left(performance.now());
      } else {
        ladder.resume(hiddenAt === null ? 0 : Date.now() - hiddenAt);
        liveTimings.ask(camera, performance.now());
      }
    };
    ladder.resume(0);
    if (!document.hidden) liveTimings.ask(camera, performance.now());
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(() => {
      if (document.hidden) ladder.pause();
      else ladder.tick();
    }, 1000);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(timer);
      liveTimings.left(performance.now());
    };
  }, [ladder, camera, offline]);

  useEffect(() => {
    if (mode !== "jsmpeg") return;
    const events = ["touchend", "click", "keydown"] as const;
    for (const event of events) document.addEventListener(event, ladder.touched, true);
    return () => {
      for (const event of events) document.removeEventListener(event, ladder.touched, true);
    };
  }, [ladder, mode]);

  // The camera is back: the higher quality gets another chance
  const wasOffline = useRef(offline);
  useEffect(() => {
    if (wasOffline.current && !offline) ladder.reset();
    wasOffline.current = offline;
  }, [offline, ladder]);

  const onPlaying = useCallback(
    (drawn = false) => {
      setShown({ player, ready: true, starved: false });
      cameraLive();
      liveTimings.live(camera, performance.now(), mode, stream === camera, drawn);
    },
    [player, mode, stream, camera],
  );
  const onWaiting = useCallback(
    () => setShown({ player, ready: false, starved: false }),
    [player],
  );
  const onStarved = useCallback(
    () => setShown((s) => (s.ready ? s : { player, ready: false, starved: true })),
    [player],
  );
  const onError = useCallback(
    (error: LivePlayerError, description: string) => {
      liveTimings.dropped(camera, `${mode}: ${error}, ${description}`);
      ladder.failed(error, !offline);
    },
    [ladder, camera, mode, offline],
  );
  const onHealthSample = useCallback((sample: LiveHealthSample) => ladder.sample(sample), [ladder]);

  useEffect(() => {
    if (ready || offline || !visible || mode === "jsmpeg") return;
    const timer = setTimeout(
      () => onError("stalled", `no picture after ${NO_PICTURE_MS / 1000} seconds.`),
      NO_PICTURE_MS,
    );
    return () => clearTimeout(timer);
  }, [ready, offline, visible, mode, player, onError]);

  // Hidden until it has a picture. One that has video but doesn't start may be
  // waiting to be seen, so that one goes under the stills.
  const className = cn(
    "absolute inset-0 h-full w-full object-contain",
    !ready && !shown.starved && "hidden",
  );
  const stillInterval =
    !visible || offline ? null : ready ? STILL_WHILE_LIVE_MS : STILL_UNTIL_LIVE_MS;
  const onPicture = useCallback(
    () => liveTimings.still(camera, performance.now()),
    [camera],
  );

  return (
    <>
      {canPlay && mode === "mse" && (
        <MsePlayer
          key={player}
          stream={stream}
          className={className}
          videoRef={videoRef}
          muted={muted}
          onPlaying={onPlaying}
          onStarved={onStarved}
          onWaiting={onWaiting}
          onError={onError}
          onHealthSample={onHealthSample}
        />
      )}
      {canPlay && mode === "webrtc" && (
        <WebRtcPlayer
          key={player}
          stream={stream}
          className={className}
          videoRef={videoRef}
          muted={muted}
          onPlaying={onPlaying}
          onError={onError}
          onHealthSample={onHealthSample}
        />
      )}
      {canPlay && mode === "jsmpeg" && (
        <JsmpegPlayer
          key={player}
          camera={camera}
          className={className}
          onPlaying={onPlaying}
          onWaiting={onWaiting}
        />
      )}
      <div className={cn("absolute inset-0", ready && "invisible")}>
        <CameraStill
          camera={camera}
          interval={stillInterval}
          onPicture={onPicture}
          className="absolute inset-0 h-full w-full bg-black object-contain"
        />
      </div>
    </>
  );
}
