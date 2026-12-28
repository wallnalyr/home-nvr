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
import { type LiveChoice, liveLadder } from "@/lib/live-ladder";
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

const noop = () => {};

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
  const { mode, stream, keep } = useSyncExternalStore(
    ladder.subscribe,
    ladder.getSnapshot,
    ladder.getServerSnapshot,
  );
  const visible = useVisible();
  // React doesn't mute a video element that came from the server
  const canPlay = useInBrowser() && !offline;

  // A change remounts the player in the same render, and the new one is
  // covered until it plays: by the stills, or by the player before it if that
  // still has a picture
  const player = `${mode}_${stream}`;
  const [shown, setShown] = useState({
    ...{ player, mode, stream, ready: false, starved: false },
    run: 0, // one player after the other, also when it's the same one again
  });
  const [kept, setKept] = useState<(LiveChoice & { run: number }) | null>(null);
  if (shown.player !== player || ((!visible || offline) && shown.ready)) {
    if (shown.player !== player && keep && shown.ready) {
      setKept({ mode: shown.mode, stream: shown.stream, run: shown.run });
    }
    const next = shown.player === player ? shown.run : shown.run + 1;
    setShown({ player, mode, stream, run: next, ready: false, starved: false });
  }
  const ready = shown.ready && shown.player === player && visible && !offline;
  if (kept && (ready || !visible || offline)) setKept(null);
  const showing = ready || kept !== null;
  const { run } = shown;

  useEffect(() => {
    onLive(showing ? mode : null);
  }, [showing, mode, onLive]);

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
      setShown((s) => (s.run === run ? { ...s, ready: true, starved: false } : s));
      cameraLive();
      liveTimings.live(camera, performance.now(), mode, stream === camera, drawn);
    },
    [run, mode, stream, camera],
  );
  const onWaiting = useCallback(
    () => setShown((s) => (s.run === run ? { ...s, ready: false, starved: false } : s)),
    [run],
  );
  const onStarved = useCallback(
    () => setShown((s) => (s.ready || s.run !== run ? s : { ...s, starved: true })),
    [run],
  );
  const onError = useCallback(
    (error: LivePlayerError, description: string, stillShown = false) => {
      liveTimings.dropped(camera, `${mode}: ${error}, ${description}`);
      ladder.failed(error, !offline, stillShown);
    },
    [ladder, camera, mode, offline],
  );
  const dropKept = useCallback(() => setKept(null), []);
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
  const place = "absolute inset-0 h-full w-full object-contain";
  const className = cn(place, !ready && !shown.starved && "hidden");
  const stillInterval =
    !visible || offline ? null : showing ? STILL_WHILE_LIVE_MS : STILL_UNTIL_LIVE_MS;
  const onPicture = useCallback(
    () => liveTimings.still(camera, performance.now()),
    [camera],
  );

  return (
    <>
      {canPlay && (kept ? [kept, shown] : [shown]).map((choice) => {
        const key = choice.run;
        const now = choice === shown;
        const props = {
          className: now ? className : place,
          onPlaying: now ? onPlaying : noop,
        };
        if (choice.mode === "jsmpeg") {
          return (
            <JsmpegPlayer
              key={key}
              camera={camera}
              {...props}
              onWaiting={now ? onWaiting : dropKept}
            />
          );
        }
        const video = {
          ...props,
          stream: choice.stream,
          outerRef: now ? videoRef : null,
          muted: now ? muted : true,
          onError: now ? onError : dropKept,
          onHealthSample: now ? onHealthSample : undefined,
        };
        return choice.mode === "webrtc" ? (
          <WebRtcPlayer key={key} {...video} />
        ) : (
          <MsePlayer
            key={key}
            {...video}
            onStarved={now ? onStarved : noop}
            onWaiting={now ? onWaiting : dropKept}
          />
        );
      })}
      <div className={cn("absolute inset-0", showing && "invisible")}>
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
