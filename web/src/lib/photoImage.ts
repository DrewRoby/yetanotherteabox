// Turns a camera frame or a picked file into the two JPEGs the server stores
// (Docs/cv-intake-design.md §4.3): the photo, at most PHOTO_LONG_EDGE px on its long
// edge, and a THUMB_LONG_EDGE px thumbnail. Re-encoding through a canvas also applies
// the EXIF orientation and drops all metadata (phones put GPS in it). The server
// re-checks both files (server/src/services/photos.service.ts).

export const PHOTO_LONG_EDGE = 1600;
export const THUMB_LONG_EDGE = 320;

export interface PreparedPhoto {
  full: Blob;
  thumb: Blob;
  width: number;
  height: number;
}

function fit(w: number, h: number, longEdge: number) {
  const scale = Math.min(1, longEdge / Math.max(w, h));
  return { w: Math.round(w * scale), h: Math.round(h * scale) };
}

function encode(src: CanvasImageSource, sw: number, sh: number, longEdge: number, quality: number) {
  const { w, h } = fit(sw, sh, longEdge);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available in this browser");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, w, h);
  return new Promise<{ blob: Blob; w: number; h: number }>((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve({ blob: b, w, h }) : reject(new Error("Could not encode the photo"))),
      "image/jpeg",
      quality,
    ),
  );
}

export async function prepareFromBlob(file: Blob): Promise<PreparedPhoto> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("That file isn't an image this browser can read (try JPEG or PNG).");
  }
  try {
    return await prepareFromSource(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

export async function prepareFromSource(src: CanvasImageSource, width: number, height: number): Promise<PreparedPhoto> {
  const full = await encode(src, width, height, PHOTO_LONG_EDGE, 0.85);
  const thumb = await encode(src, width, height, THUMB_LONG_EDGE, 0.8);
  return { full: full.blob, thumb: thumb.blob, width: full.w, height: full.h };
}

// A still from a live camera. Chromium's ImageCapture.takePhoto() uses the sensor's full
// still resolution (often well above the video stream's); elsewhere, grab the frame.
export async function captureFromVideo(video: HTMLVideoElement, track?: MediaStreamTrack): Promise<PreparedPhoto> {
  const ImageCaptureCtor = (
    window as unknown as {
      ImageCapture?: new (t: MediaStreamTrack) => {
        takePhoto(): Promise<Blob>;
      };
    }
  ).ImageCapture;
  if (track && ImageCaptureCtor) {
    try {
      return await prepareFromBlob(await new ImageCaptureCtor(track).takePhoto());
    } catch {
      // some UVC cameras reject takePhoto — fall through to the frame grab
    }
  }
  if (!video.videoWidth) throw new Error("The camera isn't ready yet");
  return prepareFromSource(video, video.videoWidth, video.videoHeight);
}
