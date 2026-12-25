/**
 * Is there really a picture? A video element can report that it is playing,
 * with its clock running and its size known, while the phone decodes nothing
 * for it: only the sound plays, or the stream describes itself wrongly. And a
 * decoder can hand out frames that are one flat color. So before a camera
 * counts as live, what is on it gets looked at.
 */

const W = 16;
const H = 9;
// More difference than this between two spots makes it a picture. Even a dark
// night scene has that; an empty frame has none.
const MIN_CONTRAST = 6;

let probe: CanvasRenderingContext2D | null | undefined;

/**
 * "picture", "flat" (one single color), or "none" (nothing drawn at all, or
 * the browser won't let us look).
 */
export function lookAt(source: CanvasImageSource): "picture" | "flat" | "none" {
  try {
    if (probe === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      probe = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!probe) return "none";
    probe.clearRect(0, 0, W, H);
    probe.drawImage(source, 0, 0, W, H);
    return judge(probe.getImageData(0, 0, W, H).data);
  } catch {
    return "none";
  }
}

/** How much the brightness varies over the picture; null if it can't be read. */
export function contrastOf(source: CanvasImageSource): number | null {
  try {
    if (lookAt(source) === "none" || !probe) return null;
    return spread(probe.getImageData(0, 0, W, H).data);
  } catch {
    return null;
  }
}

/** Standard deviation of the brightness of RGBA pixels; exported for tests. */
export function spread(pixels: ArrayLike<number>): number {
  let sum = 0;
  let squares = 0;
  const n = pixels.length / 4;
  for (let i = 0; i < pixels.length; i += 4) {
    const y = 0.3 * pixels[i] + 0.59 * pixels[i + 1] + 0.11 * pixels[i + 2];
    sum += y;
    squares += y * y;
  }
  return Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2));
}

/** The verdict on RGBA pixels; exported for tests. */
export function judge(pixels: ArrayLike<number>): "picture" | "flat" | "none" {
  let opaque = false;
  const min = [255, 255, 255];
  const max = [0, 0, 0];
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] === 0) continue;
    opaque = true;
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], pixels[i + c]);
      max[c] = Math.max(max[c], pixels[i + c]);
    }
  }
  if (!opaque) return "none";
  return max.some((v, c) => v - min[c] >= MIN_CONTRAST) ? "picture" : "flat";
}

const POLL_MS = 80;
// This many frames shown without the browser letting us look at them: it is
// the looking that doesn't work
const TRUST_FRAMES = 15;

/** Video frames shown so far, or null if the browser doesn't tell. */
export function framesShown(video: HTMLVideoElement): number | null {
  const quality = video.getVideoPlaybackQuality?.();
  return quality ? quality.totalVideoFrames - quality.droppedVideoFrames : null;
}

/**
 * Calls `onPicture` once the video element shows a picture. With `allowFlat`,
 * for when there is nothing left to try, a flat one will do. Returns a
 * function that stops looking.
 */
export function whenPictureShows(
  video: HTMLVideoElement,
  onPicture: () => void,
  allowFlat = false,
): () => void {
  let frames = 0;
  let stopped = false;
  let handle = 0;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (handle) video.cancelVideoFrameCallback?.(handle);
  };
  const look = () => {
    if (stopped || video.videoWidth === 0) return;
    const seen = lookAt(video);
    const ok =
      seen === "picture" ||
      (seen === "none" && frames >= TRUST_FRAMES) ||
      (seen === "flat" && allowFlat && frames >= TRUST_FRAMES);
    if (!ok) return;
    stop();
    onPicture();
  };
  const onFrame = () => {
    if (stopped) return;
    frames++;
    look();
    if (!stopped) handle = video.requestVideoFrameCallback(onFrame);
  };
  const timer = setInterval(look, POLL_MS);
  if (typeof video.requestVideoFrameCallback === "function") {
    handle = video.requestVideoFrameCallback(onFrame);
  }
  return stop;
}
