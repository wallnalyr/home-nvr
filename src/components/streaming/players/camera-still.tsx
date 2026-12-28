"use client";

// Adapted from AutoUpdatingCameraImage.tsx in Frigate's web app (MIT License,
// Copyright (c) 2026 Frigate, Inc.), see THIRD_PARTY_NOTICES.md.

import { useEffect, useRef, useState } from "react";

interface CameraStillProps {
  camera: string;
  className?: string;
  /** Time between pictures, null for none */
  interval: number | null;
  onPicture?: () => void;
}

const AFTER_ERROR_MS = 2000;

/**
 * What the camera sees now, again and again. At the shortest interval that is
 * a slow moving picture, which is there long before the video is.
 */
export function CameraStill({ camera, className, interval, onPicture }: CameraStillProps) {
  const imageRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const callback = useRef(onPicture);
  useEffect(() => {
    callback.current = onPicture;
  }, [onPicture]);

  useEffect(() => {
    const image = imageRef.current;
    if (interval === null || !image) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let askedAt = 0;
    const load = () => {
      askedAt = Date.now();
      const height = Math.round((image.parentElement?.clientHeight || 288) * 1.25);
      image.src = `/api/frigate/latest/${encodeURIComponent(camera)}?h=${height}&t=${askedAt}`;
    };
    // One at a time: the next is asked for when this one is there
    const onLoad = () => {
      setLoaded(true);
      callback.current?.();
      clearTimeout(timer);
      timer = setTimeout(load, Math.max(1, interval - (Date.now() - askedAt)));
    };
    const onError = () => {
      clearTimeout(timer);
      timer = setTimeout(load, Math.max(interval, AFTER_ERROR_MS));
    };
    image.addEventListener("load", onLoad);
    image.addEventListener("error", onError);
    load();
    return () => {
      clearTimeout(timer);
      image.removeEventListener("load", onLoad);
      image.removeEventListener("error", onError);
    };
  }, [camera, interval]);

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img ref={imageRef} alt="" className={className} style={loaded ? undefined : { visibility: "hidden" }} />
  );
}
