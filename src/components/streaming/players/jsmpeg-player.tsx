"use client";

// Adapted from JSMpegPlayer.tsx in Frigate's web app (MIT License, Copyright
// (c) 2026 Frigate, Inc.), see THIRD_PARTY_NOTICES.md.

import { useEffect, useRef } from "react";
import type { JSMpegDestination, JSMpegSource } from "@cycjimmy/jsmpeg-player";

interface JsmpegPlayerProps {
  camera: string;
  className?: string;
  onPlaying: () => void;
  /** No new picture for a while; it goes on trying */
  onWaiting: () => void;
}

const SILENCE_MS = 6000;
const RECONNECT_MS = 2000;

/** Video from the app's own address, so it needs no route of its own. */
class HttpSource implements JSMpegSource {
  streaming = true;
  established = false;
  completed = false;
  progress = 0;
  private destination: JSMpegDestination | null = null;
  private abort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;

  constructor(private readonly url: string) {}

  connect(destination: JSMpegDestination) {
    this.destination = destination;
  }

  start() {
    void this.run();
  }

  resume() {}

  destroy() {
    this.destroyed = true;
    clearTimeout(this.timer);
    this.abort?.abort();
  }

  private async run() {
    const abort = new AbortController();
    this.abort = abort;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const expectMore = () => {
      clearTimeout(silence);
      silence = setTimeout(() => abort.abort(), SILENCE_MS);
    };
    try {
      expectMore();
      const response = await fetch(this.url, { signal: abort.signal, cache: "no-store" });
      const reader = response.ok ? response.body?.getReader() : undefined;
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        expectMore();
        this.established = true;
        this.progress = 1;
        this.destination?.write(value);
      }
    } catch {
      // aborted, or the connection is gone
    }
    clearTimeout(silence);
    if (!this.destroyed) this.timer = setTimeout(() => void this.run(), RECONNECT_MS);
  }
}

/**
 * The camera as Frigate itself sees it, turned into a video format old and
 * simple enough to be decoded in JavaScript. Low quality and no sound, but it
 * doesn't depend on what the browser makes of the camera's own video.
 */
export function JsmpegPlayer({ camera, className, onPlaying, onWaiting }: JsmpegPlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const callbacks = useRef({ onPlaying, onWaiting });
  useEffect(() => {
    callbacks.current = { onPlaying, onWaiting };
  }, [onPlaying, onWaiting]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let player: { destroy(): void } | null = null;
    let wanted = false;
    let silence: ReturnType<typeof setTimeout> | undefined;

    const connect = async () => {
      wanted = true;
      const { default: JSMpeg } = await import("@cycjimmy/jsmpeg-player");
      if (!wanted || player) return;
      let playing = false;
      player = new JSMpeg.Player(`/api/frigate/jsmpeg/${encodeURIComponent(camera)}`, {
        canvas,
        source: HttpSource,
        audio: false,
        disableGl: true,
        disableWebAssembly: true,
        videoBufferSize: 1024 * 1024 * 4,
        pauseWhenHidden: false,
        onVideoDecode: () => {
          clearTimeout(silence);
          silence = setTimeout(() => {
            playing = false;
            callbacks.current.onWaiting();
          }, SILENCE_MS);
          if (playing) return;
          playing = true;
          callbacks.current.onPlaying();
        },
      });
    };

    const disconnect = () => {
      wanted = false;
      clearTimeout(silence);
      player?.destroy();
      player = null;
    };

    const onVisibility = () => {
      if (document.hidden) disconnect();
      else void connect();
    };
    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) void connect();

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      disconnect();
    };
  }, [camera]);

  return <canvas ref={canvasRef} className={className} />;
}
