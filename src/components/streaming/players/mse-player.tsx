"use client";

// Adapted from MsePlayer.tsx in Frigate's web app (MIT License, Copyright (c)
// 2026 Frigate, Inc.), see THIRD_PARTY_NOTICES.md. Kept close to the original
// on purpose, so that its fixes can be taken over. What differs: the address,
// `onWaiting`, `onStarved`, connecting again when the connection drops, giving
// up when the browser refuses to play or shows no picture, and what the app has
// no use for is gone (picture in picture, playing in the background,
// statistics).
/* eslint-disable react-hooks/exhaustive-deps */

import { RefObject, useCallback, useEffect, useRef, useState } from "react";
import { isSafari } from "@/lib/browser";
import type { LiveHealthSample, LivePlayerError } from "@/types/live-player";

type MSEPlayerProps = {
  /** go2rtc's name of the stream */
  stream: string;
  className?: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  muted: boolean;
  /** It has a picture */
  onPlaying: () => void;
  /** It has video, but the browser doesn't start playing it */
  onStarved: () => void;
  /** It lost its picture and is connecting again */
  onWaiting: () => void;
  onError: (error: LivePlayerError, description: string) => void;
  onHealthSample?: (sample: LiveHealthSample) => void;
};

// Seconds without new video before giving up; Frigate's default setting
const FALLBACK_TIMEOUT = 3;
// An iPhone can play a stream, clock and all, and decode nothing of it
const PICTURE_CHECK_MS = 4000;
// Tries after a connection that brought no video, in ms
const RETRY_DELAYS = [1000, 3000, 5000];

declare global {
  interface Window {
    ManagedMediaSource?: typeof MediaSource;
  }
}

export function MsePlayer({
  stream,
  className,
  videoRef,
  muted,
  onPlaying,
  onStarved,
  onWaiting,
  onError,
  onHealthSample,
}: MSEPlayerProps) {
  const BUFFERING_COOLDOWN_TIMEOUT: number = 5000;

  const CODECS: string[] = [
    "avc1.640029", // H.264 high 4.1 (Chromecast 1st and 2nd Gen)
    "avc1.64002A", // H.264 high 4.2 (Chromecast 3rd Gen)
    "avc1.640033", // H.264 high 5.1 (Chromecast with Google TV)
    "hvc1.1.6.L153.B0", // H.265 main 5.1 (Chromecast Ultra)
    "mp4a.40.2", // AAC LC
    "mp4a.40.5", // AAC HE
    "flac", // FLAC (PCM compatible)
    "opus", // OPUS Chrome, Firefox
  ];

  const [isPlaying, setIsPlaying] = useState(false);
  const lastJumpTimeRef = useRef(0);

  const MAX_BUFFER_ENTRIES = 10; // Size of the rolling window  of buffered times
  const bufferTimes = useRef<number[]>([]);
  const bufferIndex = useRef(0);

  const [bufferTimeout, setBufferTimeout] = useState<NodeJS.Timeout>();
  const [errorCount, setErrorCount] = useState<number>(0);
  const totalBytesLoaded = useRef(0);
  const appendingRef = useRef(false);
  const gotVideoRef = useRef(false);
  const failedConnectsRef = useRef(0);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTIDRef = useRef<number | null>(null);
  const intentionalDisconnectRef = useRef<boolean>(false);
  const onCloseRef = useRef<(() => void) | null>(null);
  const ondataRef = useRef<((data: ArrayBufferLike) => void) | null>(null);
  const onmessageRef = useRef<{
    [key: string]: (msg: { value: string; type: string }) => void;
  }>({});
  const msRef = useRef<MediaSource | null>(null);
  const mseCodecRef = useRef<string | null>(null);
  const mseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mseResponseReceivedRef = useRef<boolean>(false);

  // socket handlers are bound once per connection, so they reach the
  // current callbacks through a ref
  const callbacks = useRef({ onPlaying, onStarved, onWaiting, onError });
  useEffect(() => {
    callbacks.current = { onPlaying, onStarved, onWaiting, onError };
  }, [onPlaying, onStarved, onWaiting, onError]);

  const handleError = useCallback(
    (error: LivePlayerError, description: string) => {
      console.error(
        `${stream}: MSE ${error}, ${description} Negotiated codecs: ${mseCodecRef.current ?? "none"}`,
      );
      callbacks.current.onError(error, description);
    },
    [stream],
  );

  const play = () => {
    const currentVideo = videoRef.current;
    if (!currentVideo) return;

    // iPhones in Low Power Mode refuse this even without sound
    const refused = (er: { name: string }) => {
      if (er.name !== "NotAllowedError" || !wsRef.current) return;
      onDisconnect();
      handleError("startup", "The browser refused to start playing by itself.");
    };
    currentVideo.play().catch((er: { name: string }) => {
      if (er.name === "NotAllowedError" && !currentVideo.muted) {
        currentVideo.muted = true;
        currentVideo.play().catch(refused);
      } else {
        refused(er);
      }
    });
  };

  const send = useCallback(
    (value: object) => {
      if (wsRef.current) wsRef.current.send(JSON.stringify(value));
    },
    [wsRef],
  );

  const codecs = useCallback((isSupported: (type: string) => boolean) => {
    return CODECS.filter((codec) =>
      isSupported(`video/mp4; codecs="${codec}"`),
    ).join();
  }, []);

  const onConnect = useCallback(() => {
    if (!videoRef.current?.isConnected || wsRef.current) {
      return false;
    }

    intentionalDisconnectRef.current = false;

    gotVideoRef.current = false;
    // Not worked out while rendering, which happens on the server too
    const base = window.location.origin.replace(/^http/, "ws");
    wsRef.current = new WebSocket(`${base}/go2rtc/api/ws?src=${encodeURIComponent(stream)}`);
    wsRef.current.binaryType = "arraybuffer";
    wsRef.current.addEventListener("open", onOpen);
    // Capture current onClose identity so removeEventListener can find it later
    onCloseRef.current = onClose;
    wsRef.current.addEventListener("close", onClose);
  }, [stream]);

  const onDisconnect = useCallback(() => {
    if (bufferTimeout) {
      clearTimeout(bufferTimeout);
      setBufferTimeout(undefined);
    }

    // Clear any pending MSE timeout
    if (mseTimeoutRef.current !== null) {
      clearTimeout(mseTimeoutRef.current);
      mseTimeoutRef.current = null;
    }

    // Clear any pending reconnect attempts
    if (reconnectTIDRef.current !== null) {
      clearTimeout(reconnectTIDRef.current);
      reconnectTIDRef.current = null;
    }

    setIsPlaying(false);

    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      const currentReadyState = ws.readyState;

      intentionalDisconnectRef.current = true;

      // Remove event listeners to prevent them firing during close.
      // Use onCloseRef to remove the exact function that was attached in onConnect,
      // since onClose may have been recreated by React since then.
      try {
        ws.removeEventListener("open", onOpen);
        if (onCloseRef.current) {
          ws.removeEventListener("close", onCloseRef.current);
          onCloseRef.current = null;
        }
      } catch {
        // Ignore errors removing listeners
      }

      // Close the socket in any non-CLOSED state, including CONNECTING.
      // A CONNECTING socket that is not closed will complete its handshake
      // and remain open, leaking a browser connection.
      if (currentReadyState !== WebSocket.CLOSED) {
        try {
          ws.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }, [bufferTimeout]);

  // Not in Frigate's player: see PICTURE_CHECK_MS. Two independent signs have
  // to agree, since either may be missing in some browser.
  const pictureCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const checkPicture = () => {
    const video = videoRef.current;
    if (!video?.requestVideoFrameCallback || !video.getVideoPlaybackQuality) return;
    if (pictureCheckRef.current) clearTimeout(pictureCheckRef.current);
    const ws = wsRef.current;
    const startedAt = video.currentTime;
    let shown = false;
    video.requestVideoFrameCallback(() => {
      shown = true;
    });
    pictureCheckRef.current = setTimeout(() => {
      if (shown || document.hidden || !wsRef.current || wsRef.current !== ws) return;
      if (video.getVideoPlaybackQuality().totalVideoFrames > 0) return;
      if (video.currentTime - startedAt < PICTURE_CHECK_MS / 2000) return;
      onDisconnect();
      handleError("mse-decode", "It plays, but no picture gets decoded.");
    }, PICTURE_CHECK_MS);
  };
  useEffect(
    () => () => {
      if (pictureCheckRef.current) clearTimeout(pictureCheckRef.current);
    },
    [],
  );

  const handlePause = useCallback(() => {
    // don't let the user pause the live stream
    if (isPlaying) {
      videoRef.current?.play();
    }
  }, [isPlaying]);

  const onOpen = useCallback(() => {
    // If we were marked for intentional disconnect while connecting, close immediately
    if (intentionalDisconnectRef.current) {
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }

    wsRef.current?.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        const msg = JSON.parse(ev.data);
        for (const mode in onmessageRef.current) {
          onmessageRef.current[mode](msg);
        }
      } else {
        ondataRef.current?.(ev.data);
      }
    });

    ondataRef.current = null;
    onmessageRef.current = {};

    // Reset the MSE response flag for this new connection
    mseResponseReceivedRef.current = false;

    // Create a fresh MediaSource for this connection to avoid stale sourceopen events
    // from previous connections interfering with this one
    const MediaSourceConstructor = window.ManagedMediaSource ?? MediaSource;
    msRef.current = new MediaSourceConstructor();

    onMse();
  }, []);

  const reconnect = (delay: number) => {
    // Don't reconnect if intentional disconnect was flagged
    if (intentionalDisconnectRef.current) {
      return;
    }

    wsRef.current = null;

    reconnectTIDRef.current = window.setTimeout(() => {
      reconnectTIDRef.current = null;
      onConnect();
    }, delay);
  };

  const onClose = useCallback(() => {
    // Don't reconnect if this was an intentional disconnect
    if (intentionalDisconnectRef.current) {
      // Reset the flag so future connects are allowed
      intentionalDisconnectRef.current = false;
      return;
    }

    callbacks.current.onWaiting();
    if (gotVideoRef.current) {
      failedConnectsRef.current = 0;
      reconnect(0);
      return;
    }
    // Refused, as while the server restarts: that says nothing about the stream
    const delay = RETRY_DELAYS[failedConnectsRef.current++];
    if (delay !== undefined) {
      reconnect(delay);
    } else {
      onDisconnect();
      handleError("startup", "The connection keeps closing before any video comes.");
    }
  }, []);

  const sendWithTimeout = (value: object, timeout: number) => {
    return new Promise<void>((resolve, reject) => {
      // Don't start timeout if WS isn't connected - this can happen when
      // sourceopen fires from a previous connection after we've already disconnected
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        // Reject so caller knows this didn't work
        reject(new Error("WebSocket not connected"));
        return;
      }

      // If we've already received an MSE response for this connection, don't start another timeout
      if (mseResponseReceivedRef.current) {
        resolve();
        return;
      }

      // Clear any existing MSE timeout from a previous attempt
      if (mseTimeoutRef.current !== null) {
        clearTimeout(mseTimeoutRef.current);
        mseTimeoutRef.current = null;
      }

      const timeoutId = setTimeout(() => {
        // Only reject if we haven't received a response yet
        if (!mseResponseReceivedRef.current) {
          mseTimeoutRef.current = null;
          reject(new Error("Timeout waiting for response"));
        }
      }, timeout);

      mseTimeoutRef.current = timeoutId;

      // Override the onmessageRef handler for mse type to resolve the promise on response
      const originalHandler = onmessageRef.current["mse"];
      onmessageRef.current["mse"] = (msg) => {
        if (msg.type === "mse") {
          // Mark that we've received the response
          mseResponseReceivedRef.current = true;

          // Clear the timeout (use ref to clear the current one, not closure)
          if (mseTimeoutRef.current !== null) {
            clearTimeout(mseTimeoutRef.current);
            mseTimeoutRef.current = null;
          }

          // Call original handler in try-catch so errors don't prevent promise resolution
          if (originalHandler) {
            try {
              originalHandler(msg);
            } catch {
              // Don't reject - we got the response, just let the error bubble
            }
          }

          resolve();
        }
      };

      send(value);
    });
  };

  const onMse = () => {
    if (window.ManagedMediaSource) {
      // safari
      const MediaSource = window.ManagedMediaSource;

      msRef.current?.addEventListener(
        "sourceopen",
        () => {
          sendWithTimeout(
            {
              type: "mse",
              value: codecs(MediaSource.isTypeSupported),
            },
            FALLBACK_TIMEOUT * 1000,
          ).catch(() => {
            // Without a connection this comes from an earlier one. Frigate
            // calls it a decoding problem on Safari, but it is only a camera
            // or a connection that takes long to answer.
            if (wsRef.current) {
              onDisconnect();
              handleError("startup", "No answer to the request for video.");
            }
          });
        },
        { once: true },
      );

      if (videoRef.current) {
        videoRef.current.disableRemotePlayback = true;
        videoRef.current.srcObject = msRef.current;
      }
    } else {
      // non safari
      msRef.current?.addEventListener(
        "sourceopen",
        () => {
          URL.revokeObjectURL(videoRef.current?.src || "");
          sendWithTimeout(
            {
              type: "mse",
              value: codecs(MediaSource.isTypeSupported),
            },
            FALLBACK_TIMEOUT * 1000,
          ).catch(() => {
            // Only report errors if we actually had a connection that failed
            // If WS wasn't connected, this is a stale sourceopen event from a previous connection
            if (wsRef.current) {
              onDisconnect();
              handleError("startup", "No answer to the request for video.");
            }
          });
        },
        { once: true },
      );
      if (videoRef.current && msRef.current) {
        videoRef.current.src = URL.createObjectURL(msRef.current);
        videoRef.current.srcObject = null;
      }
    }
    play();

    onmessageRef.current["mse"] = (msg) => {
      if (msg.type !== "mse") return;

      // Store the codec value for error logging
      mseCodecRef.current = msg.value;

      let sb: SourceBuffer | undefined;
      try {
        sb = msRef.current?.addSourceBuffer(msg.value);
        if (sb?.mode) {
          sb.mode = "segments";
        }
      } catch (e) {
        if (wsRef.current) {
          onDisconnect();
        }
        // Safari sometimes throws this error
        if (e instanceof DOMException && e.name === "InvalidStateError") {
          handleError("startup", "The browser closed the video player (InvalidStateError).");
        } else {
          const name = e instanceof Error ? e.name : "unknown";
          handleError("mse-decode", `The browser refused this video (${name}).`);
        }
        return;
      }

      sb?.addEventListener("updateend", () => {
        if (sb.updating) return;

        try {
          if (bufLen > 0) {
            const data = buf.slice(0, bufLen);
            bufLen = 0;
            sb.appendBuffer(data);
            return;
          }

          appendingRef.current = false;

          if (sb.buffered && sb.buffered.length) {
            const end = sb.buffered.end(sb.buffered.length - 1) - 15;
            const start = sb.buffered.start(0);
            if (end - start > 1) {
              sb.remove(start, end);
              msRef.current?.setLiveSeekableRange(end, end + 15);
            }
          }
        } catch {
          // no-op
        }
      });

      const buf = new Uint8Array(2 * 1024 * 1024);
      let bufLen = 0;

      ondataRef.current = (data) => {
        totalBytesLoaded.current += data.byteLength;
        appendingRef.current = true;
        gotVideoRef.current = true;

        if (sb?.updating || bufLen > 0) {
          const b = new Uint8Array(data);
          buf.set(b, bufLen);
          bufLen += b.byteLength;
          // console.debug("VideoRTC.buffer", b.byteLength, bufLen);
        } else {
          try {
            sb?.appendBuffer(data as ArrayBuffer);
          } catch {
            // no-op
          }
        }
      };
    };

    // go2rtc answers a codec it cannot provide with an error message
    // instead of a negotiation reply
    onmessageRef.current["error"] = (msg) => {
      if (msg.type !== "error" || !msg.value?.includes("codecs not matched")) {
        return;
      }

      if (wsRef.current) {
        onDisconnect();
      }
      handleError("mse-codec", msg.value);
    };
  };

  const getBufferedTime = (video: HTMLVideoElement | null) => {
    if (!video || video.buffered.length === 0) return 0;
    return video.buffered.end(video.buffered.length - 1) - video.currentTime;
  };

  const jumpToLive = () => {
    if (!videoRef.current) return;

    const buffered = videoRef.current.buffered;
    if (buffered.length > 0) {
      const liveEdge = buffered.end(buffered.length - 1);
      // Jump to the live edge
      videoRef.current.currentTime = liveEdge - 0.75;
      lastJumpTimeRef.current = Date.now();
    }
  };

  const calculateAdaptiveBufferThreshold = () => {
    const filledEntries = bufferTimes.current.length;
    const sum = bufferTimes.current.reduce((a, b) => a + b, 0);
    const averageBufferTime = filledEntries ? sum / filledEntries : 0;
    return averageBufferTime * (isSafari() ? 3 : 1.5);
  };

  const calculateAdaptivePlaybackRate = (
    bufferTime: number,
    bufferThreshold: number,
  ) => {
    const alpha = 0.2; // aggressiveness of playback rate increase
    const beta = 0.5; // steepness of exponential growth

    // don't adjust playback rate if we're close enough to live
    // or if we just started streaming
    if (
      ((bufferTime <= bufferThreshold && bufferThreshold < 3) ||
        bufferTime < 3) &&
      bufferTimes.current.length <= MAX_BUFFER_ENTRIES
    ) {
      return 1;
    }
    const rate = 1 + alpha * Math.exp(beta * bufferTime - bufferThreshold);
    return Math.min(rate, 2);
  };

  const onProgress = useCallback(() => {
    const bufferTime = getBufferedTime(videoRef.current);

    if (
      videoRef.current &&
      (videoRef.current.playbackRate === 1 || bufferTime < 3)
    ) {
      if (bufferTimes.current.length < MAX_BUFFER_ENTRIES) {
        bufferTimes.current.push(bufferTime);
      } else {
        bufferTimes.current[bufferIndex.current] = bufferTime;
        bufferIndex.current = (bufferIndex.current + 1) % MAX_BUFFER_ENTRIES;
      }
    }

    const bufferThreshold = calculateAdaptiveBufferThreshold();

    // if we have > 3 seconds of buffered data and we're still not playing,
    // something might be wrong - maybe codec issue, no audio, etc
    // so mark the player as playing so that error handlers will fire
    if (!isPlaying && bufferTime > 3) {
      setIsPlaying(true);
      lastJumpTimeRef.current = Date.now();
      callbacks.current.onStarved();
    }

    // if we have more than 10 seconds of buffer, something's wrong so error out
    if (
      isPlaying &&
      (bufferThreshold > 10 || bufferTime > 10)
    ) {
      onDisconnect();
      handleError(
        "stalled",
        "Buffer time (10 seconds) exceeded, browser may not be playing media correctly.",
      );
    }

    const playbackRate = calculateAdaptivePlaybackRate(
      bufferTime,
      bufferThreshold,
    );

    // if we're above our rolling average threshold or have > 3 seconds of
    // buffered data and we're playing, we may have drifted from actual live
    // time
    if (videoRef.current && isPlaying) {
      if (
        isSafari() &&
        bufferTime > 3 &&
        Date.now() - lastJumpTimeRef.current > BUFFERING_COOLDOWN_TIMEOUT
      ) {
        // Jump to live on Safari/iOS due to a change of playback rate causing re-buffering
        jumpToLive();
      } else {
        // increase/decrease playback rate to compensate - non Safari/iOS only
        if (videoRef.current.playbackRate !== playbackRate) {
          videoRef.current.playbackRate = playbackRate;
        }
      }
    }

    if (videoRef.current?.paused) {
      return;
    }

    if (bufferTimeout) {
      clearTimeout(bufferTimeout);
      setBufferTimeout(undefined);
    }

    const timeoutDuration =
      bufferTime == 0 ? FALLBACK_TIMEOUT * 2 * 1000 : FALLBACK_TIMEOUT * 1000;
    setBufferTimeout(
      setTimeout(() => {
        if (document.visibilityState === "visible" && wsRef.current != null && videoRef.current) {
          onDisconnect();
          handleError(
            "stalled",
            `Media playback has stalled after ${timeoutDuration / 1000} seconds due to insufficient buffering or a network interruption.`,
          );
        }
      }, timeoutDuration),
    );
  }, [bufferTimeout, isPlaying, onDisconnect, handleError]);

  useEffect(() => {
    onConnect();

    return () => {
      onDisconnect();
    };
  }, []);

  // check visibility

  useEffect(() => {
    const listener = () => {
      if (document.hidden) {
        onDisconnect();
      } else if (videoRef.current?.isConnected) {
        onConnect();
      }
    };

    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  }, [onConnect, onDisconnect]);

  // health samples

  const onHealthSampleRef = useRef(onHealthSample);
  useEffect(() => {
    onHealthSampleRef.current = onHealthSample;
  }, [onHealthSample]);
  const sampleHealth = onHealthSample !== undefined;

  useEffect(() => {
    const video = videoRef.current;
    let healthBytes = totalBytesLoaded.current;
    let healthTimestamp = Date.now();
    // a restart mid-stream must not count the existing buffer as new media
    let lastBufferedEnd =
      video && video.buffered.length > 0
        ? video.buffered.end(video.buffered.length - 1)
        : 0;
    let deferred = false;

    if (!sampleHealth) return;

    const update = () => {
      if (!video) {
        return;
      }

      const now = Date.now();
      const bytesLoaded = totalBytesLoaded.current;

      // a sample taken mid-append would count the bytes without their
      // media, so it waits one tick for the append to land
      if (appendingRef.current && !deferred) {
        deferred = true;
        return;
      }
      deferred = false;

      // the buffered end tracks delivered media, so playback-rate
      // catch-up does not skew it
      const bufferedEnd =
        video.buffered.length > 0
          ? video.buffered.end(video.buffered.length - 1)
          : 0;
      const mediaSeconds = bufferedEnd - lastBufferedEnd;
      const bytes = bytesLoaded - healthBytes;
      const wallSeconds = (now - healthTimestamp) / 1000;

      lastBufferedEnd = bufferedEnd;
      healthBytes = bytesLoaded;
      healthTimestamp = now;

      // a reconnect starts a new MediaSource timeline
      if (mediaSeconds < 0) {
        return;
      }

      if (
        document.visibilityState !== "visible" ||
        (video.paused && bufferedEnd > 0)
      ) {
        return;
      }

      onHealthSampleRef.current?.({ bytes, mediaSeconds, wallSeconds });
    };

    const interval = setInterval(update, 1000);

    return () => clearInterval(interval);
  }, [sampleHealth]);

  return (
    <video
      ref={videoRef}
      className={className}
      playsInline
      preload="auto"
      onLoadedData={() => {
        callbacks.current.onPlaying();
        checkPicture();
        setIsPlaying(true);
        lastJumpTimeRef.current = Date.now();
      }}
      muted={muted}
      onPause={handlePause}
      onProgress={onProgress}
      onError={(e) => {
        if (
          e.currentTarget.error?.code == MediaError.MEDIA_ERR_NETWORK
        ) {
          if (wsRef.current) {
            onDisconnect();
          }
          handleError("startup", "Browser reported a network error.");
        }

        if (
          (e.currentTarget.error?.code == MediaError.MEDIA_ERR_DECODE ||
            // what a stream it can't make sense of from the start gets
            e.currentTarget.error?.code == MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) &&
          isSafari()
        ) {
          if (wsRef.current) {
            onDisconnect();
          }
          handleError("mse-decode", "Safari reported decoding errors.");
        }

        setErrorCount((prevCount) => prevCount + 1);

        if (wsRef.current) {
          onDisconnect();
          if (errorCount >= 3) {
            // too many mse errors, try jsmpeg
            handleError("startup", `Max error count ${errorCount} exceeded.`);
          } else {
            // onDisconnect flags the close as intentional, which would
            // stop this reconnect
            callbacks.current.onWaiting();
            intentionalDisconnectRef.current = false;
            reconnect(5000);
          }
        }
      }}
    />
  );
}
