// capture-photo.ts
//
// Takes a still from a live camera preview and returns a JPEG under the upload size limit.
// Default path is WYSIWYG: the sharpest of a few preview frames at the stream's full resolution,
// optionally cropped to an on-screen guide box mapped through the element's object-fit onto the
// source pixels — never through a display-sized canvas. ImageCapture.takePhoto() is available as an
// opt-in for full-frame captures where framing is loose.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Size = { width: number; height: number };
export type Rect = Size & { x: number; y: number };

export type CropSpec = {
  overlay: Rect; // guide box in CSS px, relative to the <video> element's box
  container: Size; // the <video> element's CSS size
  fit?: "cover" | "contain"; // the element's object-fit (default cover)
  margin?: number; // fraction of the box added on each side for context (default 0.08)
  mirrored?: boolean; // true if the preview is flipped with transform: scaleX(-1)
};

export type CaptureOptions = {
  maxBytes?: number; // hard upload limit
  maxLongEdge?: number; // cap resolution first — nobody needs a 50 MP selfie
  minQuality?: number; // never encode below this; downscale instead
  frames?: number; // frames sampled for sharpness (preview path)
  crop?: CropSpec; // crop to a guide box, computed in source pixels
  // Also encode the guide box on its own, cut from the same frame — see CaptureResult.focused.
  // Off by default: it is a second JPEG encode on the path the user waits on.
  focusedCrop?: boolean;
  // Use ImageCapture.takePhoto() where available. OFF by default: on Android it reconfigures the
  // camera, which visibly shifts the preview's field of view and returns a still whose framing
  // need not match what the user saw — so it must never be combined with a guide-box crop.
  nativeStill?: boolean;
  // Collect per-stage timings and attach them to CaptureResult. Off by default.
  collectTimings?: boolean;
};

// A sub-region of the encoded image as fractions (0–1) of its width and height. When the crop
// carries a margin, this is the guide box itself: the part to show the viewer, while the whole
// image — context included — goes to the backend.
export type FocusRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Encoded = {
  blob: Blob;
  width: number;
  height: number;
  quality: number;
};

export type CaptureResult = Encoded & {
  source: "takePhoto" | "canvas";
  cropped: boolean;
  cropRect: Rect | null; // the region that was cut, in source pixels
  sourceSize: Size; // the frame it was cut from
  focus: FocusRegion; // the guide box within the encoded image; the full image when uncropped
  // The guide box as a file of its own, when focusedCrop asked for one: the same region `focus`
  // describes, but with the margin gone rather than hidden — fewer pixels, so fewer bytes. Null
  // when it was not asked for, and also when the crop carries no margin and `blob` above already
  // is the box: there is nothing a second encode would add but artifacts.
  focused: Encoded | null;
  /** Per-stage timing collected during capture. Undefined on the takePhoto path. */
  timings?: CaptureTimings;
};

export type CaptureTimings = {
  videoWidth: number;
  videoHeight: number;
  maxBytes: number;
  sharpnessMs: number[];
  drawImageFullMs: number[];
  grabSharpestFrameMs: number;
  cropSourceMs: number | null;
  drawToCanvasMs: number[];
  encodeMs: number[];
  encodeCount: number;
  blobToDataUrlMs: number;
  userAgent: string;
};

const MB = 1024 * 1024;
const QUALITY_STEPS = [0.95, 0.92, 0.9, 0.88, 0.85, 0.82, 0.8];

// ImageCapture is Chromium-only and absent from lib.dom; type only what we use.
type PhotoRange = { min: number; max: number; step: number };
type ImageCaptureLike = {
  getPhotoCapabilities(): Promise<{
    imageWidth?: PhotoRange;
    imageHeight?: PhotoRange;
  }>;
  takePhoto(settings?: {
    imageWidth?: number;
    imageHeight?: number;
  }): Promise<Blob>;
};
type ImageCaptureWindow = Window & {
  ImageCapture?: new (track: MediaStreamTrack) => ImageCaptureLike;
};

// ---------------------------------------------------------------------------
// Canvas helpers
// ---------------------------------------------------------------------------

const fitLongEdge = (
  width: number,
  height: number,
  maxLongEdge: number,
): Size => {
  const scale = Math.min(1, maxLongEdge / Math.max(width, height));
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
  };
};

const drawToCanvas = (
  source: CanvasImageSource,
  width: number,
  height: number,
): HTMLCanvasElement => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
};

// toBlob encodes in the page's idle time, and an Android WebView showing a live 4K camera
// preview has almost none: one 2 MP encode was measured at 13 s on a Pixel 8. toDataURL encodes
// immediately on the calling thread instead.
const encodeToBlob = (
  canvas: HTMLCanvasElement,
  quality: number,
  timings?: Pick<CaptureTimings, "encodeMs" | "encodeCount">,
): Promise<Blob> =>
  new Promise((resolve, reject) => {
    try {
      const start = timings ? performance.now() : 0;
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      if (!base64) throw new Error("canvas.toDataURL returned no data");
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      if (timings) {
        timings.encodeMs.push(Math.round(performance.now() - start));
        timings.encodeCount += 1;
      }
      resolve(new Blob([bytes], { type: "image/jpeg" }));
    } catch (error) {
      reject(error);
    }
  });

// ---------------------------------------------------------------------------
// Fitting under the budget without wrecking quality
// ---------------------------------------------------------------------------

// Keep quality high and shed pixels first: JPEG blocking artifacts hurt face and document checks
// far more than a modest downscale does.
export const encodeUnderBudget = async (
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  limits: { maxBytes: number; maxLongEdge: number; minQuality: number },
  timings?: Pick<
    CaptureTimings,
    "drawToCanvasMs" | "encodeMs" | "encodeCount"
  >,
): Promise<Encoded> => {
  let { width, height } = fitLongEdge(
    sourceWidth,
    sourceHeight,
    limits.maxLongEdge,
  );

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const drawStart = timings ? performance.now() : 0;
    const canvas = drawToCanvas(source, width, height);
    if (timings)
      timings.drawToCanvasMs.push(Math.round(performance.now() - drawStart));

    for (const quality of QUALITY_STEPS) {
      if (quality < limits.minQuality) break;
      const blob = await encodeToBlob(canvas, quality, timings);
      if (blob.size <= limits.maxBytes) return { blob, width, height, quality };
    }
    // Still too big at minQuality: drop ~28% of the pixels and try again.
    width = Math.round(width * 0.85);
    height = Math.round(height * 0.85);
  }
  throw new Error(`Could not encode image under ${limits.maxBytes} bytes`);
};

// ---------------------------------------------------------------------------
// Native still (Chromium)
// ---------------------------------------------------------------------------

const takeNativePhoto = async (
  track: MediaStreamTrack,
  maxLongEdge: number,
): Promise<Blob | null> => {
  const Ctor = (window as ImageCaptureWindow).ImageCapture;
  if (!Ctor) return null;
  try {
    const capture = new Ctor(track);
    const caps = await capture.getPhotoCapabilities();
    const settings: { imageWidth?: number; imageHeight?: number } = {};
    if (caps.imageWidth && caps.imageHeight) {
      // Sensor's native aspect, capped to what we need — no point decoding 50 MP to throw it away.
      const fit = fitLongEdge(
        caps.imageWidth.max,
        caps.imageHeight.max,
        maxLongEdge,
      );
      settings.imageWidth = fit.width;
      settings.imageHeight = fit.height;
    }
    return await capture.takePhoto(settings);
  } catch (error) {
    console.warn("[camera] takePhoto failed, falling back to canvas", error);
    return null;
  }
};

// ---------------------------------------------------------------------------
// Sharpest-of-N preview frames
// ---------------------------------------------------------------------------

// Relative sharpness (variance of a Laplacian) on a small grayscale copy. Only meaningful for
// comparing frames from the same camera moments apart — not as an absolute threshold.
const sharpness = (
  source: CanvasImageSource,
  width: number,
  height: number,
): number => {
  const w = 320;
  const h = Math.max(3, Math.round((height / width) * w));
  const ctx = drawToCanvas(source, w, h).getContext("2d");
  if (!ctx) return 0;
  const { data } = ctx.getImageData(0, 0, w, h);

  const gray = new Float32Array(w * h);
  for (let i = 0; i < gray.length; i += 1) {
    const r = data[i * 4] ?? 0;
    const g = data[i * 4 + 1] ?? 0;
    const b = data[i * 4 + 2] ?? 0;
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }

  const at = (i: number): number => gray[i] ?? 0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const lap = 4 * at(i) - at(i - 1) - at(i + 1) - at(i - w) - at(i + w);
      sum += lap;
      sumSq += lap * lap;
      n += 1;
    }
  }
  const mean = sum / n;
  return sumSq / n - mean * mean;
};

// Scores each frame from a small copy and only draws the full-resolution frame when it beats the
// best so far, into a single reused canvas. With a 4K preview a full-res canvas is ~30-50 MB, so
// holding one instead of N keeps mobile Safari well inside its canvas memory budget.
const grabSharpestFrame = async (
  video: HTMLVideoElement,
  frames: number,
  intervalMs = 120,
  timings?: Pick<CaptureTimings, "sharpnessMs" | "drawImageFullMs">,
): Promise<HTMLCanvasElement> => {
  // The stream's real size — never the element's CSS size.
  const width = video.videoWidth;
  const height = video.videoHeight;

  const best = document.createElement("canvas");
  best.width = width;
  best.height = height;
  const ctx = best.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");

  let bestScore = -Infinity;
  for (let i = 0; i < frames; i += 1) {
    const sharpStart = timings ? performance.now() : 0;
    const score = sharpness(video, width, height);
    if (timings)
      timings.sharpnessMs.push(Math.round(performance.now() - sharpStart));

    if (score > bestScore) {
      bestScore = score;
      const drawStart = timings ? performance.now() : 0;
      ctx.drawImage(video, 0, 0, width, height);
      if (timings)
        timings.drawImageFullMs.push(Math.round(performance.now() - drawStart));
    }
    if (i < frames - 1)
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return best;
};

// ---------------------------------------------------------------------------
// Cropping to the guide box in source pixels
// ---------------------------------------------------------------------------

// Maps the guide box from the element's CSS pixels onto the source's pixels.
// Works for both object-fit values: with `contain` the overflow is negative (letterboxing).
export const mapOverlayToSource = (spec: CropSpec, source: Size): Rect => {
  const {
    overlay,
    container,
    fit = "cover",
    margin = 0.08,
    mirrored = false,
  } = spec;
  const pick = fit === "cover" ? Math.max : Math.min;
  const scale = pick(
    container.width / source.width,
    container.height / source.height,
  );
  const overflowX = (source.width * scale - container.width) / 2;
  const overflowY = (source.height * scale - container.height) / 2;

  let x = (overlay.x + overflowX) / scale;
  let y = (overlay.y + overflowY) / scale;
  let width = overlay.width / scale;
  let height = overlay.height / scale;

  // Context around the card lets the backend's own detection and perspective correction work.
  const padX = width * margin;
  const padY = height * margin;
  x -= padX;
  y -= padY;
  width += 2 * padX;
  height += 2 * padY;

  if (mirrored) x = source.width - x - width;

  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(source.width, Math.round(x + width));
  const y1 = Math.min(source.height, Math.round(y + height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

const FULL_FRAME: FocusRegion = { x: 0, y: 0, width: 1, height: 1 };

// Where `inner` sits within `outer`, as fractions of `outer`. Fractions survive the downscale in
// encodeUnderBudget, so the same numbers apply to the encoded image at any resolution.
const focusWithin = (outer: Rect, inner: Rect): FocusRegion => ({
  x: (inner.x - outer.x) / outer.width,
  y: (inner.y - outer.y) / outer.height,
  width: inner.width / outer.width,
  height: inner.height / outer.height,
});

// 1:1 copy of the source pixels inside `rect` — no resampling, nothing lost.
export const cropSource = (
  source: CanvasImageSource,
  rect: Rect,
): HTMLCanvasElement => {
  const canvas = document.createElement("canvas");
  canvas.width = rect.width;
  canvas.height = rect.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  ctx.drawImage(
    source,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    0,
    0,
    rect.width,
    rect.height,
  );
  return canvas;
};

// Inverse of mapOverlayToSource: where a source-pixel rect sits on the element, in CSS px.
// Use it to lay the captured image exactly over the spot it was taken from.
export const mapSourceToOverlay = (
  rect: Rect,
  spec: Pick<CropSpec, "container" | "fit" | "mirrored">,
  source: Size,
): Rect => {
  const { container, fit = "cover", mirrored = false } = spec;
  const pick = fit === "cover" ? Math.max : Math.min;
  const scale = pick(
    container.width / source.width,
    container.height / source.height,
  );
  const overflowX = (source.width * scale - container.width) / 2;
  const overflowY = (source.height * scale - container.height) / 2;
  const x = mirrored ? source.width - rect.x - rect.width : rect.x;
  return {
    x: x * scale - overflowX,
    y: rect.y * scale - overflowY,
    width: rect.width * scale,
    height: rect.height * scale,
  };
};

// Builds the CropSpec from the live DOM, so the guide box can be styled freely in CSS and the crop
// always matches exactly what is on screen — including after viewport or URL-bar resizes.
export const cropSpecFromElements = (
  box: HTMLElement,
  video: HTMLVideoElement,
  extra: Omit<CropSpec, "overlay" | "container"> = {},
): CropSpec => {
  const b = box.getBoundingClientRect();
  const v = video.getBoundingClientRect();
  return {
    overlay: {
      x: b.left - v.left,
      y: b.top - v.top,
      width: b.width,
      height: b.height,
    },
    container: { width: v.width, height: v.height },
    ...extra,
  };
};

// ---------------------------------------------------------------------------
// The capture entry point
// ---------------------------------------------------------------------------

// Whether the padded crop and the box inside it came out as the same pixels — margin 0, or a margin
// that clamping at the frame edge swallowed. The second encode is skipped then: it would be a
// byte-for-byte rerun of the first.
const sameRect = (a: Rect, b: Rect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

export const capturePhoto = async (
  video: HTMLVideoElement,
  stream: MediaStream,
  options: CaptureOptions = {},
): Promise<CaptureResult> => {
  const {
    maxBytes = 5 * MB,
    maxLongEdge = 3200,
    minQuality = 0.85,
    frames = 4,
    crop,
    focusedCrop = false,
    nativeStill = false,
    collectTimings = false,
  } = options;
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    throw new Error("Video has no frame to capture yet");
  }
  const limits = { maxBytes, maxLongEdge, minQuality };
  const preview: Size = { width: video.videoWidth, height: video.videoHeight };

  const timings: CaptureTimings | undefined = collectTimings ? {
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    maxBytes,
    sharpnessMs: [],
    drawImageFullMs: [],
    grabSharpestFrameMs: 0,
    cropSourceMs: null,
    drawToCanvasMs: [],
    encodeMs: [],
    encodeCount: 0,
    blobToDataUrlMs: 0,
    userAgent: navigator.userAgent,
  } : undefined;

  const finish = async (
    frame: CanvasImageSource,
    frameSize: Size,
    source: CaptureResult["source"],
  ): Promise<CaptureResult> => {
    const cropRect = crop ? mapOverlayToSource(crop, frameSize) : null;

    const cropStart = timings ? performance.now() : 0;
    const region = cropRect ? cropSource(frame, cropRect) : frame;
    if (cropRect && timings)
      timings.cropSourceMs = Math.round(performance.now() - cropStart);

    const regionSize = cropRect ?? frameSize;
    const encoded = await encodeUnderBudget(
      region,
      regionSize.width,
      regionSize.height,
      limits,
      timings,
    );

    // The margin-less box in source pixels. Identical to the crop when margin is 0.
    const boxRect =
      crop && cropRect ?
        mapOverlayToSource({ ...crop, margin: 0 }, frameSize)
      : null;
    const focus =
      cropRect && boxRect ? focusWithin(cropRect, boxRect) : FULL_FRAME;

    // Cut from the same full-resolution frame as the image above — never from the JPEG it produced.
    // A crop of an encode carries that encode's blocking artifacts into the one image a document
    // check actually reads, and no amount of quality on the second pass takes them back out.
    // Timed into the same arrays as the encode above, so drawToCanvasMs, encodeMs and encodeCount
    // cover both files when this one is made.
    const focused =
      focusedCrop && cropRect && boxRect && !sameRect(cropRect, boxRect) ?
        await encodeUnderBudget(
          cropSource(frame, boxRect),
          boxRect.width,
          boxRect.height,
          limits,
          timings,
        )
      : null;

    return {
      ...encoded,
      source,
      cropped: cropRect !== null,
      cropRect,
      sourceSize: frameSize,
      focus,
      focused,
      timings,
    };
  };

  // Opt-in native still. Only usable when it frames the same scene as the preview, and never a
  // safe assumption when a guide box is involved (see CaptureOptions.nativeStill).
  if (nativeStill && !crop) {
    const track = stream.getVideoTracks()[0];
    const native = track ? await takeNativePhoto(track, maxLongEdge) : null;
    if (native) {
      // Decode once, honouring EXIF orientation so the backend never receives a rotated image.
      const bitmap = await createImageBitmap(native, {
        imageOrientation: "from-image",
      });
      try {
        return await finish(bitmap, bitmap, "takePhoto");
      } finally {
        bitmap.close();
      }
    }
  }

  // WYSIWYG path: the frame the user is looking at, at the stream's full resolution. Resolution
  // comes from asking for a large preview when the camera is opened (see camera-selection.ts).
  const grabStart = timings ? performance.now() : 0;
  const frame = await grabSharpestFrame(video, frames, 120, timings);
  if (timings) timings.grabSharpestFrameMs = Math.round(performance.now() - grabStart);

  return finish(frame, preview, "canvas");
};

// ---------------------------------------------------------------------------
// Interop
// ---------------------------------------------------------------------------

// For callers that still take a data URL. The string is ~4/3 the size of the blob; if a limit is
// enforced on the base64 form, pass `maxBytes: limit * 3 / 4` to capturePhoto.
export const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () =>
      reject(reader.error ?? new Error("Could not read blob"));
    reader.readAsDataURL(blob);
  });
