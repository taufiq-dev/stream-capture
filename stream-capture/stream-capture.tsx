// stream-capture.tsx
//
// Same flow as before: slides up on mount → user taps capture → captured image holds on screen
// while the sheet slides down → after the slide, uploadImage(dataUrl) and setStream(false).
// Cancel: onStreamCancel() → slide down → setStream(false).
//
// What changed underneath:
//   - the camera is chosen by capability scoring (useMainRearCamera), not by whichever rear lens
//     the browser happened to hand back — which is what fixes phones that hand back a telephoto
//     lens as their default rear camera;
//   - the crop is taken from the preview frame at the stream's full resolution (a 4K preview is
//     requested) in source pixels, not from a viewport-sized canvas, so it is ~1000–2000 px wide
//     instead of ~368 px — and it is exactly what the user framed;
//   - the guide box is a DOM element and the crop reads its rendered rect, so the two can't drift;
//   - the crop carries a margin around the box for the backend (cropMargin, default 8%), and
//     uploadImage also receives where the box sits inside it, so the viewer can be shown just the
//     box (see focused-image.tsx) while the backend gets the context.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import CaptureButton from "./capture-button";
import { readCameraPermission, type SelectionReport } from "./camera-selection";
import type { StreamCaptureEventPayload } from "./events";
import type { CapturedImageMeta, StreamCaptureProps } from "./types";
import { useMainRearCamera } from "./use-main-rear-camera";
import {
  blobToDataUrl,
  capturePhoto,
  cropSpecFromElements,
  mapSourceToOverlay,
} from "./capture-photo";
import {
  CameraContainer,
  CameraPlaceholder,
  CameraVideo,
  CancelButton,
  CapturedImage,
  CaptureControlsContainer,
  GuidelineTextTitle,
  GuideBox,
  GuidelineTextBox,
} from "./stream-capture.styles";

const SLIDE_MS = 600; // must match the slide animations in stream-capture.styles
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_CROP_MARGIN = 0.08;
// Prefix for the element ids and test ids the sheet renders. Neutral here; an app that already has
// automation or analytics bound to its own names passes them in via idPrefix.
const DEFAULT_ID_PREFIX = "stream_capture";
// A <video> without a poster attribute shows the browser's own until it plays, and Android WebView's
// is a grey play button (WebChromeClient.getDefaultVideoPoster, unless the host app overrides it).
// A 1×1 transparent GIF makes the poster nothing, whichever app the sheet is embedded in.
const TRANSPARENT_POSTER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const newSessionId = (): string =>
  globalThis.crypto?.randomUUID?.() ??
  `sc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

// Guide box shapes, as width ÷ height. The crop reads the box's rendered rect, so changing the
// shape needs nothing else: the capture follows whatever is on screen.
export const GUIDE_ASPECT = {
  /** 330 × 200, the box from the original design. The default, so existing callers are unchanged. */
  DESIGN: 330 / 200,
  /** ISO/IEC 7810 ID-1 (85.6 × 53.98 mm): the size of national ID cards, licences and bank cards. */
  ID_CARD: 85.6 / 53.98,
  /** ISO/IEC 7810 ID-3 (125 × 88 mm): the passport data page. */
  PASSPORT: 125 / 88,
} as const;

const StreamCapture: React.FC<StreamCaptureProps> = ({
  cmsContent,
  uploadImage,
  setStream,
  cropMargin = DEFAULT_CROP_MARGIN,
  guideAspectRatio, // ✅ NO default - undefined means no frame
  idPrefix = DEFAULT_ID_PREFIX,
  emitEvent,
  onClickCapture,
  onStreamCancel,
  onCameraReport,
  enableCameraSwitch = false,
  encodeFocused = false,
  isPortal = false,
  collectTimings = false,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const guideRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  // Held in refs so an inline `emitEvent={(e) => …}` at the call site — which is how it will be
  // written — does not re-run effects or reopen the camera on every parent render.
  const emitRef = useRef(emitEvent);
  emitRef.current = emitEvent;
  const onCameraReportRef = useRef(onCameraReport);
  onCameraReportRef.current = onCameraReport;

  const sessionIdRef = useRef("");
  if (!sessionIdRef.current) sessionIdRef.current = newSessionId();
  const openedAtRef = useRef(performance.now());
  const closedRef = useRef(false);
  const phaseRef = useRef<"loading" | "preview" | "error" | "capturing">(
    "loading",
  );
  // The last selection report, handed to `camera_ready`. Cleared once used, so a manual switch that
  // follows does not re-report a selection that did not run again.
  const reportRef = useRef<SelectionReport | null>(null);

  const emit = useCallback((event: StreamCaptureEventPayload) => {
    const handler = emitRef.current;
    if (!handler) return;
    try {
      handler({
        ...event,
        sessionId: sessionIdRef.current,
        elapsedMs: Math.round(performance.now() - openedAtRef.current),
      });
    } catch (error) {
      // A throwing analytics handler must never cost the user their capture.
      console.error("[stream-capture] emitEvent handler threw", error);
    }
  }, []);

  const handleReport = useCallback((report: SelectionReport) => {
    reportRef.current = report;
    onCameraReportRef.current?.(report);
  }, []);

  const { videoRef, state, playing, switchTo } = useMainRearCamera({
    onReport: handleReport,
  });

  const [isCapturing, setIsCapturing] = useState(false); // tap acknowledged: controls hidden
  const [isClosing, setIsClosing] = useState(false); // slide-down running
  // The captured card plus where it sits on screen, so it can be laid exactly over the spot it was
  // taken from while the sheet slides away.
  const [capturedImage, setCapturedImage] = useState<{
    src: string;
    style: React.CSSProperties;
  } | null>(null);

  // An open stream is not yet a preview: until the first frame plays, the <video> has only its
  // poster to show. Fade in, and allow capture, once it is actually playing.
  const isReady = state.status === "ready" && playing;

  phaseRef.current =
    isCapturing ? "capturing"
    : state.status === "ready" ? "preview"
    : state.status === "error" ? "error"
    : "loading";

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null)
        window.clearTimeout(closeTimerRef.current);
    },
    [],
  );

  // A full-screen sheet over a page that scrolls. Locking the page is not only politeness: on iOS a
  // fixed overlay above a scrolled document is offset by the visual viewport, which crops the sheet
  // off the top of the screen. Freezing the body at its current offset keeps the two in step, and
  // the position is restored on the way out.
  useEffect(() => {
    const { body } = document;
    const scrollY = window.scrollY;
    const previous = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      overflow: body.style.overflow,
    };
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.left = "0";
    body.style.right = "0";
    body.style.overflow = "hidden";
    return () => {
      body.style.position = previous.position;
      body.style.top = previous.top;
      body.style.left = previous.left;
      body.style.right = previous.right;
      body.style.overflow = previous.overflow;
      window.scrollTo(0, scrollY);
    };
  }, []);

  // The sheet pins itself to the *visual* viewport, and the guide geometry derives from its measured
  // size rather than from vh/dvh.
  //
  // `position: fixed` is laid out against the layout viewport, and on iOS the two viewports fall out
  // of step — most reliably right after the camera permission prompt, which leaves the page offset
  // by however far the toolbars moved. A fixed sheet then sits above the screen, and stays there
  // across reopens, because nothing recomputes it until the user scrolls. Reading visualViewport
  // directly is that recomputation, so the sheet lands correctly without being nudged.
  const measureRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const viewport = window.visualViewport;

    const measure = () => {
      if (viewport) {
        // Assign only on change: this element is under a ResizeObserver that calls back here.
        const pinned: Record<string, string> = {
          top: `${viewport.offsetTop}px`,
          left: `${viewport.offsetLeft}px`,
          width: `${viewport.width}px`,
          height: `${viewport.height}px`,
        };
        for (const [property, value] of Object.entries(pinned)) {
          if (element.style.getPropertyValue(property) !== value) {
            element.style.setProperty(property, value);
          }
        }
      }
      const rect = element.getBoundingClientRect();
      element.style.setProperty("--sc-viewport-width", `${rect.width}px`);
      element.style.setProperty("--sc-viewport-height", `${rect.height}px`);
    };
    measureRef.current = measure;
    // When using portal, defer initial measurement to ensure portal is attached to DOM
    // Use requestAnimationFrame to wait for layout to complete
    if (isPortal) {
      requestAnimationFrame(() => {
        requestAnimationFrame(measure);
      });
    } else {
      measure();
    }

    const observer =
      typeof ResizeObserver === "undefined" ? null : (
        new ResizeObserver(measure)
      );
    observer?.observe(element);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure); // toolbar slides arrive here, not as a resize
    window.addEventListener("orientationchange", measure);
    if (!observer) window.addEventListener("resize", measure);

    return () => {
      measureRef.current = null;
      observer?.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      window.removeEventListener("orientationchange", measure);
      if (!observer) window.removeEventListener("resize", measure);
    };
  }, [isPortal]);

  // Permission prompts are dismissed between frames, and iOS reports the settled viewport late, so
  // the transition out of "loading" is measured again on the next frame and once more after it.
  useEffect(() => {
    const remeasure = () => measureRef.current?.();
    remeasure();
    const frame = requestAnimationFrame(remeasure);
    const timer = window.setTimeout(remeasure, 350);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [state.status]);

  // `opened` once per mount, and `abandoned` if the parent tears the sheet down without it closing —
  // between them every session is accounted for exactly once.
  useEffect(() => {
    emit({
      type: "opened",
      config: {
        guideAspectRatio,
        cropMargin,
        cameraSwitchEnabled: enableCameraSwitch,
      },
    });
    return () => {
      if (!closedRef.current) emit({ type: "abandoned", at: phaseRef.current });
    };
    // The config is a snapshot of what the sheet opened with; later prop changes do not reopen it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emit]);

  // Fires again after a manual switch, which is a second camera becoming ready.
  //
  // A failure is reported and nothing more: the sheet shows no error UI of its own. The preview
  // stays dark with the shutter disabled and Cancel working, and what the user is told — or
  // whether the sheet is closed for them — is the host's decision, made from these events.
  useEffect(() => {
    if (state.status === "ready") {
      const { deviceId, label, megapixels } = state.camera;
      emit({
        type: "camera_ready",
        camera: { deviceId, label, megapixels },
        selection: reportRef.current,
      });
      reportRef.current = null;
      return undefined;
    }
    if (state.status !== "error") return undefined;
    emit({
      type: "camera_failed",
      reason: state.reason,
      message: state.message,
    });
    if (state.reason !== "NotAllowedError") return undefined;

    // A refusal gets an event of its own, carrying whether the browser will ask again. Reading
    // that is asynchronous, so the sheet may have closed or unmounted by the time it resolves —
    // and nothing may follow the terminal `closed` / `abandoned`.
    let stale = false;
    void readCameraPermission().then((permission) => {
      if (!stale && !closedRef.current)
        emit({ type: "camera_permission_denied", permission });
    });
    return () => {
      stale = true;
    };
  }, [state, emit]);

  // Slide the sheet down, then hand off to the parent — the same 600 ms handshake as before.
  const closeAfterSlide = useCallback(
    (outcome: "captured" | "cancelled", then?: () => void) => {
      setIsClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        closedRef.current = true;
        emit({ type: "closed", outcome });
        then?.();
        setStream(false);
      }, SLIDE_MS);
    },
    [emit, setStream],
  );

  const handleCancel = () => {
    if (isClosing) return;
    emit({
      type: "cancel_clicked",
      from: state.status === "error" ? "error" : "preview",
    });
    onStreamCancel?.();
    setIsCapturing(true);
    closeAfterSlide("cancelled");
  };

  const handleCapture = async () => {
    const video = videoRef.current;
    const guide = guideRef.current;

    // For NO_FRAME mode (guideAspectRatio undefined), guide will be null - that's OK
    const hasGuideBox = guideAspectRatio !== undefined;
    if (isCapturing || state.status !== "ready" || !playing || !video) return;
    // Only check guide if we're in WITH_FRAME mode
    if (hasGuideBox && !guide) return;

    emit({ type: "capture_clicked" });
    onClickCapture?.();
    setIsCapturing(true);
    const startedAt = performance.now();

    try {
      // NO_FRAME mode: capture full frame without cropping
      // WITH_FRAME mode: crop to guide box
      const crop =
        hasGuideBox && guide ?
          cropSpecFromElements(guide, video, { margin: cropMargin })
        : undefined;
      const result = await capturePhoto(video, state.stream, {
        maxBytes: MAX_UPLOAD_BYTES,
        crop,
        focusedCrop: encodeFocused && hasGuideBox, // Only encode focused if we have a guide box
        collectTimings,
      });
      const blobToDataUrlStart = performance.now();
      const dataUrl = await blobToDataUrl(result.blob);
      if (result.timings) {
        result.timings.blobToDataUrlMs = Math.round(
          performance.now() - blobToDataUrlStart,
        );
      }
      // capturePhoto skips the second encode when there is no margin to remove, because the file
      // above already is the box. The caller still gets a `focused` either way, so a call site that
      // sends it does not have to care which of the two happened.
      const focused =
        !encodeFocused ? undefined
        : result.focused ?
          {
            dataUrl: await blobToDataUrl(result.focused.blob),
            width: result.focused.width,
            height: result.focused.height,
            bytes: result.focused.blob.size,
          }
        : {
            dataUrl,
            width: result.width,
            height: result.height,
            bytes: result.blob.size,
          };
      const meta: CapturedImageMeta = {
        focus: result.focus,
        width: result.width,
        height: result.height,
        bytes: result.blob.size,
        focused,
      };

      // Where the cut region sits on the element, in CSS px — exact, including the crop margin
      // and any clamping at the frame edge.
      // Only calculate placement when we have both cropRect and crop spec (WITH_FRAME mode)
      const placed =
        result.cropRect && crop ?
          mapSourceToOverlay(result.cropRect, crop, result.sourceSize)
        : null;
      const style: React.CSSProperties =
        placed ?
          {
            left: placed.x,
            top: placed.y,
            width: placed.width,
            height: placed.height,
          }
        : { left: 0, top: 0, width: "100%", height: "100%" };

      emit({
        type: "capture_succeeded",
        durationMs: Math.round(performance.now() - startedAt),
        image: {
          width: result.width,
          height: result.height,
          bytes: result.blob.size,
          quality: result.quality,
          cropped: result.cropped,
        },
        focused:
          focused ?
            {
              width: focused.width,
              height: focused.height,
              bytes: focused.bytes,
            }
          : null,
        source: result.source,
        timings: result.timings,
      });

      video.pause(); // freeze the rest of the preview while the sheet slides away
      setCapturedImage({ src: dataUrl, style });
      closeAfterSlide("captured", () => {
        void uploadImage(dataUrl, meta);
      });
    } catch (error) {
      console.error("[stream-capture] capture failed", error);
      emit({
        type: "capture_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      setIsCapturing(false); // give the controls back so the user can try again
    }
  };

  const canSwitch =
    enableCameraSwitch &&
    state.status === "ready" &&
    state.allCameras.length > 1;
  const handleSwitch = () => {
    if (state.status !== "ready" || isCapturing) return;
    const index = state.allCameras.findIndex(
      (c) => c.deviceId === state.camera.deviceId,
    );
    const next = state.allCameras[(index + 1) % state.allCameras.length];
    if (!next) return;
    emit({
      type: "camera_switched",
      from: state.camera.deviceId,
      to: next.deviceId,
      label: next.label,
    });
    switchTo(next);
  };

  const cameraContent = (
    <CameraContainer
      ref={containerRef}
      className="camera-container"
      data-capturing={isCapturing}
      data-closing={isClosing}
      // The whole guide geometry derives from this one number; see stream-capture.styles.
      style={{ "--sc-guide-ratio": guideAspectRatio } as React.CSSProperties}
    >
      <CameraPlaceholder data-ready={isReady} />
      <CameraVideo
        ref={videoRef}
        className="camera"
        autoPlay
        playsInline
        muted
        poster={TRANSPARENT_POSTER}
        data-ready={isReady}
      />

      {capturedImage && (
        <CapturedImage
          src={capturedImage.src}
          alt="captured"
          className="captured-image"
          style={capturedImage.style}
        />
      )}

      {/* Only show guide box and overlay when guideAspectRatio is defined */}
      {guideAspectRatio !== undefined && (
        <>
          <GuideBox ref={guideRef} id={`${idPrefix}_guide_box`} />
          <GuidelineTextBox
            id={`${idPrefix}_guidelines_text_box`}
            className="container"
          >
            <GuidelineTextTitle id={`${idPrefix}_instruction_text`}>
              {cmsContent.instructionText}
            </GuidelineTextTitle>
          </GuidelineTextBox>
        </>
      )}

      <CaptureControlsContainer>
        <CancelButton
          type="button"
          onClick={handleCancel}
          data-testid={`${idPrefix}_cancel_button`}
        >
          {cmsContent.cancelText}
        </CancelButton>
        <CaptureButton
          id={`${idPrefix}_capture_button`}
          data-testid={`${idPrefix}_capture_button`}
          onClick={() => void handleCapture()}
          disabled={!isReady || isCapturing}
        />
        {/* Third slot keeps the layout symmetrical, as before; doubles as the optional switcher. */}
        <CancelButton
          type="button"
          $invisible={!canSwitch}
          disabled={!canSwitch}
          aria-hidden={!canSwitch}
          onClick={handleSwitch}
        >
          {canSwitch ?
            (cmsContent.switchCameraText ?? "Switch camera")
          : cmsContent.cancelText}
        </CancelButton>
      </CaptureControlsContainer>
    </CameraContainer>
  );

  // Render via portal to document.body when isPortal is true
  // This escapes parent overflow/stacking contexts (like FocusOverlay)
  return isPortal ? createPortal(cameraContent, document.body) : cameraContent;
};

export default StreamCapture;
