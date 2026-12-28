"use client";

// Adapted from WebRTCPlayer.tsx in Frigate's web app (MIT License, Copyright
// (c) 2026 Frigate, Inc.), see THIRD_PARTY_NOTICES.md. Without two-way talk and
// statistics.

import { RefObject, useEffect, useRef } from "react";
import { useOwnVideo } from "@/hooks/use-own-video";
import type { LiveHealthSample, LivePlayerError } from "@/types/live-player";

interface WebRtcPlayerProps {
  /** go2rtc's name of the stream */
  stream: string;
  className?: string;
  /** Gets its video element; null when another player has taken over */
  outerRef: RefObject<HTMLVideoElement | null> | null;
  muted: boolean;
  onPlaying: () => void;
  onError: (error: LivePlayerError, description: string) => void;
  onHealthSample?: (sample: LiveHealthSample) => void;
}

const LOAD_TIMEOUT_MS = 5000;
const STALL_TIMEOUT_MS = 3000;

export function WebRtcPlayer({
  stream,
  className,
  outerRef,
  muted,
  onPlaying,
  onError,
  onHealthSample,
}: WebRtcPlayerProps) {
  const videoRef = useOwnVideo(outerRef);
  const callbacks = useRef({ onPlaying, onError, onHealthSample });
  useEffect(() => {
    callbacks.current = { onPlaying, onError, onHealthSample };
  }, [onPlaying, onError, onHealthSample]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let pc: RTCPeerConnection | null = null;
    let ws: WebSocket | null = null;
    let loadTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let failed = false;

    const fail = (error: LivePlayerError, description: string) => {
      if (failed) return;
      failed = true;
      console.error(`${stream}: WebRTC ${error}, ${description}`);
      callbacks.current.onError(error, description);
    };

    const disconnect = () => {
      clearTimeout(loadTimer);
      clearTimeout(stallTimer);
      ws?.close();
      ws = null;
      pc?.close();
      pc = null;
    };

    const connect = () => {
      if (pc) return;
      loadTimer = setTimeout(() => fail("stalled", "the connection timed out."), LOAD_TIMEOUT_MS);

      const peer = new RTCPeerConnection({
        bundlePolicy: "max-bundle",
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
      });
      pc = peer;
      video.srcObject = new MediaStream(
        ["video", "audio"].map(
          (kind) => peer.addTransceiver(kind, { direction: "recvonly" }).receiver.track,
        ),
      );

      const base = window.location.origin.replace(/^http/, "ws");
      const socket = new WebSocket(`${base}/go2rtc/api/ws?src=${encodeURIComponent(stream)}`);
      ws = socket;
      const send = (type: string, value?: string) => socket.send(JSON.stringify({ type, value }));

      socket.addEventListener("open", async () => {
        peer.addEventListener("icecandidate", (ev) => {
          if (ev.candidate && socket.readyState === WebSocket.OPEN) {
            send("webrtc/candidate", ev.candidate.candidate);
          }
        });
        try {
          await peer.setLocalDescription(await peer.createOffer());
          send("webrtc/offer", peer.localDescription?.sdp);
        } catch {
          // closed meanwhile, or the timeout deals with it
        }
      });

      socket.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data) as { type: string; value: string };
        if (msg.type === "webrtc/candidate") {
          peer.addIceCandidate({ candidate: msg.value, sdpMid: "0" }).catch(() => {});
        } else if (msg.type === "webrtc/answer") {
          peer.setRemoteDescription({ type: "answer", sdp: msg.value }).catch(() => {});
        }
      });
    };

    const onLoadedData = () => {
      clearTimeout(loadTimer);
      callbacks.current.onPlaying();
    };

    const onProgress = () => {
      if (video.paused) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (document.visibilityState === "visible" && pc) {
          fail("stalled", `no new video for ${STALL_TIMEOUT_MS / 1000} seconds.`);
        }
      }, STALL_TIMEOUT_MS);
    };

    const onVideoError = () => {
      if (video.error?.code === MediaError.MEDIA_ERR_NETWORK) {
        fail("startup", "the browser reported a network error.");
      }
    };

    const onVisibility = () => {
      if (document.hidden) disconnect();
      else connect();
    };

    let last: { bytes: number; at: number; frozen: number } | null = null;
    const sample = async () => {
      if (!pc || video.paused || document.visibilityState !== "visible") {
        last = null;
        return;
      }
      const report = await pc.getStats().catch(() => null);
      report?.forEach((stat) => {
        if (stat.type !== "inbound-rtp" || stat.kind !== "video") return;
        const now = {
          bytes: stat.bytesReceived ?? 0,
          at: stat.timestamp,
          frozen: stat.totalFreezesDuration ?? 0,
        };
        const seconds = last ? (now.at - last.at) / 1000 : 0;
        if (last && seconds > 0) {
          callbacks.current.onHealthSample?.({
            bytes: now.bytes - last.bytes,
            // A freeze is only counted when it ends, so this can be negative
            mediaSeconds: seconds - Math.max(0, now.frozen - last.frozen),
            wallSeconds: seconds,
          });
        }
        last = now;
      });
    };

    video.addEventListener("loadeddata", onLoadedData);
    video.addEventListener("progress", onProgress);
    video.addEventListener("error", onVideoError);
    document.addEventListener("visibilitychange", onVisibility);
    const sampler = setInterval(sample, 1000);
    if (!document.hidden) connect();

    return () => {
      video.removeEventListener("loadeddata", onLoadedData);
      video.removeEventListener("progress", onProgress);
      video.removeEventListener("error", onVideoError);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(sampler);
      disconnect();
      video.srcObject = null;
    };
  }, [stream, videoRef]);

  return <video ref={videoRef} className={className} autoPlay playsInline muted={muted} />;
}
