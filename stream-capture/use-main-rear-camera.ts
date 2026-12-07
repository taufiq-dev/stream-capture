// use-main-rear-camera.ts
//
// Owns the camera stream for a component: selects the main rear camera on mount, attaches the
// stream to a <video>, cleans up on unmount, and exposes retry / switchTo for the UI.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  describeCameraError,
  openCamera,
  rememberCamera,
  selectMainRearCamera,
  stopStream,
  type CameraCandidate,
  type CameraSelectionResult,
  type ScoredCandidate,
  type SelectionReport,
} from "./camera-selection";

export type CameraState =
  | { status: "loading" }
  | {
      status: "ready";
      stream: MediaStream;
      camera: CameraCandidate;
      allCameras: ScoredCandidate[];
    }
  // `reason` is the DOMException name where the browser gave one — NotAllowedError (refused),
  // NotReadableError (another app holds the camera), OverconstrainedError (stale device id) — so a
  // parent can tell a permission problem from a hardware one without parsing the message. Three
  // are ours: "interrupted" (a live track ended), "playback_blocked" (the <video> was refused
  // permission to play) and "playback_failed" (it could not play for any other reason).
  | { status: "error"; message: string; reason: string };

export type UseMainRearCameraOptions = {
  // Where to send what each device reported and which camera was picked. Wire this to analytics:
  // it is how problem devices get identified and fixed.
  onReport?: (report: SelectionReport) => void;
};

export type UseMainRearCamera = {
  // Structural, so it satisfies the <video ref> prop on both React 18 and 19 typings.
  videoRef: { current: HTMLVideoElement | null };
  state: CameraState;
  // True once the <video> is rendering frames — later than `state` turning ready, which only means
  // the stream is open. Reveal the preview on this: in the gap between the two, the element shows
  // its poster, and Android WebView's default poster is a grey play button.
  playing: boolean;
  retry: () => void;
  switchTo: (camera: CameraCandidate) => void;
};

export const useMainRearCamera = (
  options: UseMainRearCameraOptions = {},
): UseMainRearCamera => {
  const { onReport } = options;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const runRef = useRef(0);
  // The last camera that opened and the list it was chosen from. `switchTo` reads these rather than
  // `state`, so it has a known-good camera to go back to and the list survives a failed attempt.
  const lastReadyRef = useRef<{
    camera: CameraCandidate;
    allCameras: ScoredCandidate[];
  } | null>(null);
  const onReportRef = useRef(onReport);
  onReportRef.current = onReport;
  const [state, setState] = useState<CameraState>({ status: "loading" });
  const [playing, setPlaying] = useState(false);

  const releaseStream = useCallback(() => {
    if (streamRef.current) stopStream(streamRef.current);
    streamRef.current = null;
  }, []);

  const run = useCallback(
    async (open: () => Promise<CameraSelectionResult>) => {
      const runId = ++runRef.current;
      releaseStream();
      setState({ status: "loading" });

      try {
        const result = await open();
        if (runId !== runRef.current) {
          stopStream(result.stream); // superseded by a newer run or unmount
          return;
        }
        streamRef.current = result.stream;
        lastReadyRef.current = {
          camera: result.camera,
          allCameras: result.allCameras,
        };

        // iOS ends the track when the app is backgrounded; surface it instead of a frozen frame.
        result.stream.getVideoTracks()[0]?.addEventListener("ended", () => {
          if (runId === runRef.current) {
            setState({
              status: "error",
              message: "The camera was interrupted.",
              reason: "interrupted",
            });
          }
        });

        setState({
          status: "ready",
          stream: result.stream,
          camera: result.camera,
          allCameras: result.allCameras,
        });
      } catch (error) {
        if (runId === runRef.current) {
          const reason = (error as { name?: unknown } | null)?.name;
          setState({
            status: "error",
            message: describeCameraError(error),
            reason: typeof reason === "string" ? reason : "unknown",
          });
        }
      }
    },
    [releaseStream],
  );

  useEffect(() => {
    void run(() =>
      selectMainRearCamera({
        onReport: (report) => onReportRef.current?.(report),
      }),
    );
    return () => {
      runRef.current += 1;
      releaseStream();
    };
  }, [run, releaseStream]);

  // Attach the stream to whichever <video> is mounted, and report when it is actually playing.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || state.status !== "ready") return;
    let attached = true;
    const onPlaying = () => setPlaying(true);
    video.addEventListener("playing", onPlaying);
    video.srcObject = state.stream;
    void video.play().catch((error: unknown) => {
      // An AbortError is this effect's own cleanup detaching the stream mid-play. Any other
      // rejection means the preview will not start, and since it is only revealed once it plays,
      // staying silent would leave the user looking at an empty placeholder. The usual one is
      // NotAllowedError: muted + playsInline normally prevents it, but a WebView whose host app
      // requires a gesture for media playback may still refuse. That case keeps its own reason,
      // because the fix for it is a setting in the host app.
      const name = (error as { name?: unknown } | null)?.name;
      if (!attached || name === "AbortError") return;
      releaseStream();
      setState(
        name === "NotAllowedError" ?
          {
            status: "error",
            message: "The camera preview was blocked from playing.",
            reason: "playback_blocked",
          }
        : {
            status: "error",
            message: "The camera preview couldn't start.",
            reason: "playback_failed",
          },
      );
    });
    return () => {
      attached = false;
      video.removeEventListener("playing", onPlaying);
      video.srcObject = null;
      setPlaying(false);
    };
  }, [state, releaseStream]);

  const retry = useCallback(() => {
    void run(() =>
      selectMainRearCamera({
        useCache: false,
        onReport: (report) => onReportRef.current?.(report),
      }),
    );
  }, [run]);

  const switchTo = useCallback(
    (camera: CameraCandidate) => {
      const last = lastReadyRef.current;
      const allCameras = last?.allCameras ?? [];
      void run(async () => {
        try {
          const stream = await openCamera(camera.deviceId);
          rememberCamera(camera);
          return {
            stream,
            camera,
            allCameras,
            browserDefaultDeviceId: null,
            strategy: "manual",
          };
        } catch (error) {
          // A phone cannot be relied on to hold two rear cameras open, so the working one was
          // released before this attempt, the same way selection stops each probe before the next.
          // When the new camera will not open, go back to the one that did: a failed switch should
          // cost the user nothing. If that fails too, report the first error, which is the one
          // that says what went wrong.
          if (!last || last.camera.deviceId === camera.deviceId) throw error;
          console.warn(
            `[camera] switch to ${camera.deviceId} failed; reopening the previous camera`,
            error,
          );
          try {
            const stream = await openCamera(last.camera.deviceId);
            return {
              stream,
              camera: last.camera,
              allCameras,
              browserDefaultDeviceId: null,
              strategy: "manual",
            };
          } catch {
            throw error;
          }
        }
      });
    },
    [run],
  );

  return { videoRef, state, playing, retry, switchTo };
};
