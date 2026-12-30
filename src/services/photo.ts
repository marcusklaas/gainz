// Client-side photo downscaling and JPEG encoding before sending to a vision
// model. Phone cameras produce 3-12 MB photos (often HEIC); resizing to a
// 1024 px long edge cuts payloads to ~100 KB, stays well under Anthropic's
// 5 MB image limit, and converts browser-decoded formats into plain JPEG.
import type { FoodImage } from "./llm.js";

/** Long-edge ceiling in pixels: detailed enough for portion and ingredient
 *  cues while keeping upload latency and vision token cost small on mobile. */
export const PHOTO_MAX_EDGE = 1024;
export const PHOTO_JPEG_QUALITY = 0.82;

export interface Dimensions {
  width: number;
  height: number;
}

/**
 * Scales (width, height) proportionally so neither edge exceeds `maxEdge`,
 * never upscaling smaller images. Pure so tests can verify orientation and
 * rounding without a browser canvas.
 */
export function fitDimensions(width: number, height: number, maxEdge = PHOTO_MAX_EDGE): Dimensions {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("Could not read photo dimensions.");
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Splits a canvas data URL into the media type and raw base64 bytes both
 *  providers accept. */
export function parseDataUrl(dataUrl: string): FoodImage {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m?.[1] || !m[2]) {
    throw new Error("Could not encode that photo. Try again.");
  }
  return {
    mediaType: m[1] as FoodImage["mediaType"],
    base64: m[2],
  };
}

export function toDataUrl(img: FoodImage): string {
  return `data:${img.mediaType};base64,${img.base64}`;
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read that photo. Try again."));
    };
    img.src = url;
  });
}

/**
 * Decodes a captured or chosen image blob, scales it down to `maxEdge`, and
 * encodes it as a JPEG ready for `estimateFood()`.
 */
export async function preparePhoto(
  blob: Blob,
  maxEdge = PHOTO_MAX_EDGE,
  quality = PHOTO_JPEG_QUALITY,
): Promise<FoodImage> {
  let source: CanvasImageSource;
  let srcWidth: number;
  let srcHeight: number;
  let bitmap: ImageBitmap | null = null;

  if (typeof createImageBitmap === "function") {
    try {
      bitmap = await createImageBitmap(blob);
      source = bitmap;
      srcWidth = bitmap.width;
      srcHeight = bitmap.height;
    } catch {
      const img = await loadImageElement(blob);
      source = img;
      srcWidth = img.naturalWidth;
      srcHeight = img.naturalHeight;
    }
  } else {
    const img = await loadImageElement(blob);
    source = img;
    srcWidth = img.naturalWidth;
    srcHeight = img.naturalHeight;
  }

  const canvas = document.createElement("canvas");
  try {
    const { width, height } = fitDimensions(srcWidth, srcHeight, maxEdge);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not prepare that photo. Try again.");
    ctx.drawImage(source, 0, 0, width, height);
    return parseDataUrl(canvas.toDataURL("image/jpeg", quality));
  } finally {
    bitmap?.close();
    // Release backing store immediately so repeated phone snaps do not linger
    // against mobile Safari's canvas memory cap.
    canvas.width = 0;
    canvas.height = 0;
  }
}
