# stream-capture — Vitest test setup

Automated tests for the `stream-capture` component, for a React app tested with **Vitest 4.1.7,
jsdom 29.1.1, @testing-library/react 16.2.0, @testing-library/jest-dom 6.6.3,
@testing-library/user-event 14.6.1 and @vitest/coverage-v8 4.1.7**.

Every file below was run exactly as written against those versions:
**28 tests pass, plus 1 expected fail (a documented known bug)**. `tsc --noEmit` passes with `strict`
and `noUncheckedIndexedAccess`, and there are no console warnings. Line coverage of the component
is about 78%.

## 0. Before you start (read this)

- **Component version.** These tests are for the current `stream-capture` component: the one with
  `emitEvent`, `idPrefix`, `selectMainRearCamera`, `mapOverlayToSource`, and the transparent video
  `poster`. If the app has an older copy, replace it with the current `stream-capture/` folder
  first. Otherwise many tests will fail because the code they test does not exist.
- **Paths.** The component lives in `src/components/stream-capture/`, and tests live in
  `src/__tests__/` (the `setupFiles` path in `vite.config.ts`). If the component is somewhere else,
  change the import paths in the test files **and** the path in the `vi.mock(...)` call in
  `stream-capture.test.tsx`.
- **Do not change the component to make a test pass.** If a test fails, first check sections 0, 2
  and 7.

## 1. What this covers, and what it cannot

jsdom has no camera, no video playback and no canvas. `fake-camera.ts` fakes the camera hardware
(`navigator.mediaDevices`, streams and tracks), so the component's real code runs against a
pretend phone.

| Tested automatically | Needs a real phone (section 8) |
| --- | --- |
| Picking the main rear lens on multi-lens Android and iPhone | Whether that lens is really the main one on a given device |
| Remembering the choice; ignoring a corrupt cache | Grabbing real video frames; choosing the sharpest one |
| Permission refused; camera interrupted | Real JPEG encoding and image quality |
| Events: order, and exactly one `closed`/`abandoned` per open | Layout on real screens and toolbars |
| Shutter disabled until the picture plays; transparent poster | Android WebView and iOS Safari quirks |
| Crop geometry (screen box → source pixels) and the JPEG size budget | Focus distance on iPhone Pro models |

## 2. Install

Everything is already in the stack except, possibly, `@testing-library/dom`. `@testing-library/react`
16 needs it installed alongside it:

```sh
pnpm add -D @testing-library/dom
```

With `globals: true`, `tsconfig.json` needs Vitest's global types. Add them if they are missing:

```json
{ "compilerOptions": { "types": ["vitest/globals"] } }
```

## 3. `vite.config.ts`: measure the camera files

The coverage `exclude` list currently has entries under `// Stream capture camera files`. **Delete
those entries**, so the stream-capture files are measured. Keep excluding style files. The rest
stays as it is:

```ts
coverage: {
  include: ["**/src/components/**", "**/src/utils/**"],
  exclude: [
    "**/src/App.tsx",
    "**/src/main.tsx",
    "**/index.ts",
    "**/types.ts",
    "**/*.styles.tsx", // style files
  ],
  reporter: ["html", "lcov", "text", "json"],
},
```

## 4. Files

### 4.1 `src/__tests__/setup.ts`: **add** this to the existing file

Keep what is already there, including the jest-dom import. Append this block:

```ts
// ── Added for stream-capture ────────────────────────────────────────────────────────────────
// jsdom does not implement media playback: play() only logs "Not implemented" and returns
// undefined, and the sheet chains .catch() on it. Resolve instead, and fire "playing" the way a
// live camera preview does — the sheet waits for that event before it enables the shutter.
Object.defineProperty(HTMLMediaElement.prototype, "play", {
  configurable: true,
  value(this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event("playing")));
    return Promise.resolve();
  },
});
Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value() {} });

// jsdom logs "Not implemented" for scrollTo; the sheet restores the page's scroll on close.
window.scrollTo = (() => {}) as typeof window.scrollTo;

afterEach(() => {
  // Undo installFakeCamera() (see fake-camera.ts) and the remembered camera between tests.
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
  localStorage.clear();
});
```

### 4.2 `src/__tests__/fake-camera.ts`: new file

```ts
// Fake camera hardware for jsdom, which has no navigator.mediaDevices, MediaStream or
// MediaStreamTrack. A test describes the phone it wants; the fakes then behave like a browser on it.

export type FakeCameraSpec = {
  deviceId: string;
  label: string;
  facing: "environment" | "user";
  /** Largest capture size the camera reports. */
  width: number;
  height: number;
  /** Minimum zoom the camera reports; above 1 marks a telephoto lens. */
  zoomMin?: number;
};

export type FakePhone = {
  cameras: FakeCameraSpec[];
  /** The camera `facingMode: "environment"` opens: what the browser picks on its own. */
  defaultRear: string;
  /** Chromium reports capabilities from enumerateDevices(); Safari and Firefox do not. */
  deviceInfoCapabilities: boolean;
  /** Fail every getUserMedia call with this DOMException name, e.g. "NotAllowedError". */
  failWith?: string;
};

const capabilitiesOf = (camera: FakeCameraSpec) => ({
  width: { min: 1, max: camera.width },
  height: { min: 1, max: camera.height },
  facingMode: [camera.facing],
  ...(camera.zoomMin === undefined ? {} : { zoom: { min: camera.zoomMin, max: 10 } }),
});

class FakeTrack extends EventTarget {
  readonly kind = "video";
  readyState: "live" | "ended" = "live";

  constructor(readonly camera: FakeCameraSpec) {
    super();
  }

  get label() {
    return this.camera.label;
  }

  // Like a real track, stop() does not fire "ended" — only the OS taking the camera away does.
  stop() {
    this.readyState = "ended";
  }

  getSettings() {
    return { deviceId: this.camera.deviceId };
  }

  getCapabilities() {
    return capabilitiesOf(this.camera);
  }
}

class FakeStream {
  constructor(private readonly track: FakeTrack) {}
  getTracks() {
    return [this.track];
  }
  getVideoTracks() {
    return [this.track];
  }
}

export const installFakeCamera = (phone: FakePhone) => {
  const tracks: FakeTrack[] = [];
  const open = (camera: FakeCameraSpec): MediaStream => {
    const track = new FakeTrack(camera);
    tracks.push(track);
    return new FakeStream(track) as unknown as MediaStream;
  };

  const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints): Promise<MediaStream> => {
    if (phone.failWith) throw new DOMException("Fake camera failure", phone.failWith);
    const video = typeof constraints.video === "object" ? constraints.video : {};
    const wanted = video.deviceId as ConstrainDOMStringParameters | undefined;
    if (typeof wanted?.exact === "string") {
      const camera = phone.cameras.find((c) => c.deviceId === wanted.exact);
      if (!camera) throw new DOMException("No such camera", "OverconstrainedError");
      return open(camera);
    }
    const camera = phone.cameras.find((c) => c.deviceId === phone.defaultRear) ?? phone.cameras[0];
    if (!camera) throw new DOMException("No camera", "NotFoundError");
    return open(camera);
  });

  const enumerateDevices = vi.fn(async () =>
    phone.cameras.map((camera) => ({
      deviceId: camera.deviceId,
      groupId: "",
      kind: "videoinput",
      label: camera.label,
      ...(phone.deviceInfoCapabilities ? { getCapabilities: () => capabilitiesOf(camera) } : {}),
    })),
  );

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia, enumerateDevices },
  });
  // The selection code checks MediaStreamTrack.prototype.getCapabilities before probing cameras.
  vi.stubGlobal("MediaStreamTrack", FakeTrack);

  return {
    getUserMedia,
    enumerateDevices,
    /** Cameras still switched on. One while a preview is open; none once the sheet is gone. */
    liveTracks: () => tracks.filter((track) => track.readyState === "live"),
    /** The OS takes the camera away, as iOS does when the app is backgrounded. */
    interrupt: () => {
      for (const track of tracks) {
        if (track.readyState !== "live") continue;
        track.readyState = "ended";
        track.dispatchEvent(new Event("ended"));
      }
    },
  };
};

// ── Phones ──────────────────────────────────────────────────────────────────────────────────

/** Chrome on a multi-lens Android phone whose browser default is, wrongly, the ultra-wide. */
export const ANDROID_MULTI_LENS: FakePhone = {
  cameras: [
    { deviceId: "front", label: "camera2 1, facing front", facing: "user", width: 3264, height: 2448 },
    { deviceId: "ultra", label: "camera2 2, facing back", facing: "environment", width: 3264, height: 2448 },
    { deviceId: "main", label: "camera2 0, facing back", facing: "environment", width: 4000, height: 3000 },
    { deviceId: "tele", label: "camera2 3, facing back", facing: "environment", width: 4000, height: 3000, zoomMin: 3 },
  ],
  defaultRear: "ultra",
  deviceInfoCapabilities: true,
};

/** Safari on an iPhone Pro: nothing is known until a camera is opened, so the rest get probed. */
export const IPHONE_PRO: FakePhone = {
  cameras: [
    { deviceId: "front", label: "Front Camera", facing: "user", width: 4032, height: 3024 },
    { deviceId: "ultra", label: "Back Ultra Wide Camera", facing: "environment", width: 4032, height: 3024 },
    { deviceId: "main", label: "Back Camera", facing: "environment", width: 4032, height: 3024 },
    { deviceId: "tele", label: "Back Telephoto Camera", facing: "environment", width: 4032, height: 3024 },
  ],
  defaultRear: "ultra", // wrong on purpose, so the test proves selection corrects it
  deviceInfoCapabilities: false,
};

/** A phone with one rear camera. */
export const SINGLE_CAMERA: FakePhone = {
  cameras: [{ deviceId: "only", label: "camera2 0, facing back", facing: "environment", width: 4000, height: 3000 }],
  defaultRear: "only",
  deviceInfoCapabilities: true,
};

/** A laptop whose two cameras both face the user (an RGB and an IR camera). */
export const LAPTOP_TWO_FRONT: FakePhone = {
  cameras: [
    { deviceId: "rgb", label: "Integrated Camera", facing: "user", width: 1920, height: 1080 },
    { deviceId: "ir", label: "Integrated IR Camera", facing: "user", width: 640, height: 480 },
  ],
  defaultRear: "rgb",
  deviceInfoCapabilities: true,
};
```

### 4.3 `src/__tests__/stream-capture/camera-selection.test.ts`

```ts
import { describeCameraError, selectMainRearCamera } from "../../components/stream-capture/camera-selection";
import {
  ANDROID_MULTI_LENS,
  IPHONE_PRO,
  LAPTOP_TWO_FRONT,
  SINGLE_CAMERA,
  installFakeCamera,
} from "../fake-camera";

const CACHE_KEY = "camera-selection/v1";

describe("selectMainRearCamera", () => {
  it("picks the main lens even when the browser opens the ultra-wide", async () => {
    const camera = installFakeCamera(ANDROID_MULTI_LENS);

    const result = await selectMainRearCamera();

    expect(result.camera.deviceId).toBe("main");
    expect(result.strategy).toBe("scored");
    expect(result.browserDefaultDeviceId).toBe("ultra");
    // What the Switch button cycles through: rear cameras only, best first, never the front one.
    expect(result.allCameras.map((c) => c.deviceId)).toEqual(["main", "ultra", "tele"]);
    // Chrome reports every camera's capabilities up front, so nothing is probed: the browser
    // default is opened for permission, then the main lens.
    expect(camera.getUserMedia).toHaveBeenCalledTimes(2);
    // Only the chosen camera is left switched on.
    expect(camera.liveTracks().map((track) => track.camera.deviceId)).toEqual(["main"]);
  });

  it("opens each camera to read it on Safari, which reports nothing up front", async () => {
    const camera = installFakeCamera(IPHONE_PRO);

    const result = await selectMainRearCamera();

    expect(result.camera.label).toBe("Back Camera");
    for (const deviceId of ["front", "main", "tele"]) {
      expect(camera.getUserMedia).toHaveBeenCalledWith({ video: { deviceId: { exact: deviceId } } });
    }
    expect(camera.liveTracks().map((track) => track.camera.deviceId)).toEqual(["main"]);
  });

  it("remembers the choice, and skips scoring on the next visit", async () => {
    const camera = installFakeCamera(ANDROID_MULTI_LENS);
    const first = await selectMainRearCamera();
    first.stream.getTracks().forEach((track) => track.stop()); // the sheet closes: camera off
    expect(JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null")).toMatchObject({ deviceId: "main" });

    const second = await selectMainRearCamera();

    expect(second.strategy).toBe("cached");
    expect(second.camera.deviceId).toBe("main");
    // The alternatives are still offered, so a user can switch lenses — and switch back.
    expect(second.allCameras.map((c) => c.deviceId)).toEqual(["main", "ultra", "tele"]);
    expect(camera.liveTracks()).toHaveLength(1);
  });

  it("treats a corrupt cache as empty", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    localStorage.setItem(CACHE_KEY, "{not json");

    const result = await selectMainRearCamera();

    expect(result.strategy).toBe("scored");
    expect(result.camera.deviceId).toBe("main");
  });

  it("uses the only camera without reopening it", async () => {
    const camera = installFakeCamera(SINGLE_CAMERA);

    const result = await selectMainRearCamera();

    expect(result.strategy).toBe("single-camera");
    expect(camera.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("reports what every camera said and which one won", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    const onReport = vi.fn();

    await selectMainRearCamera({ onReport });

    expect(onReport).toHaveBeenCalledTimes(1);
    expect(onReport).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: "scored", selectedDeviceId: "main" }),
    );
    expect(onReport.mock.calls[0]?.[0].candidates).toHaveLength(4);
  });

  it("passes the browser's error through when permission is refused", async () => {
    installFakeCamera({ ...ANDROID_MULTI_LENS, failWith: "NotAllowedError" });

    const error = await selectMainRearCamera().catch((e: unknown) => e);

    expect(error).toMatchObject({ name: "NotAllowedError" });
    expect(describeCameraError(error)).toBe("Camera permission was denied.");
  });

  // KNOWN BUG. With two or more cameras and none facing the rear, selection throws without
  // stopping the camera it opened for permission, so the camera light stays on. `it.fails` passes
  // while the bug exists; once it is fixed this test starts failing — change it to a plain `it`.
  it.fails("switches the camera off again when no rear camera exists", async () => {
    const camera = installFakeCamera(LAPTOP_TWO_FRONT);

    await expect(selectMainRearCamera()).rejects.toMatchObject({ name: "NotFoundError" });

    expect(camera.liveTracks()).toHaveLength(0);
  });
});
```

### 4.4 `src/__tests__/stream-capture/stream-capture.test.tsx`

```tsx
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import type { StreamCaptureEvent } from "../../components/stream-capture/events";
import StreamCapture from "../../components/stream-capture/stream-capture";
import { ANDROID_MULTI_LENS, installFakeCamera } from "../fake-camera";

// jsdom cannot grab video frames or encode JPEGs, so the capture itself is faked here. The crop
// and encode logic is covered in capture-photo.test.ts; real image quality needs a real phone.
vi.mock("../../components/stream-capture/capture-photo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/stream-capture/capture-photo")>()),
  capturePhoto: vi.fn(async () => ({
    blob: new Blob(["fake-jpeg"], { type: "image/jpeg" }),
    width: 1600,
    height: 1000,
    quality: 0.95,
    source: "canvas",
    cropped: true,
    cropRect: { x: 280, y: 700, width: 1600, height: 1000 },
    sourceSize: { width: 2160, height: 3840 },
    focus: { x: 0.069, y: 0.069, width: 0.862, height: 0.862 },
    focused: null,
  })),
}));

// The sheet waits this long for its slide-down before it calls setStream(false) and uploadImage.
const AFTER_SLIDE = { timeout: 2000 };

const renderSheet = (props: Partial<ComponentProps<typeof StreamCapture>> = {}) => {
  const events: StreamCaptureEvent[] = [];
  const setStream = vi.fn();
  const uploadImage = vi.fn(async () => {});
  const view = render(
    <StreamCapture
      cmsContent={{ instructionText: "Position your ID card inside the frame", cancelText: "Cancel" }}
      uploadImage={uploadImage}
      setStream={setStream}
      emitEvent={(event) => events.push(event)}
      {...props}
    />,
  );
  const types = () => events.map((event) => event.type);
  const endings = () => types().filter((type) => type === "closed" || type === "abandoned");
  const shutter = () => screen.getByTestId("stream_capture_capture_button");
  return { ...view, events, types, endings, shutter, setStream, uploadImage };
};

describe("<StreamCapture>", () => {
  it("enables the shutter only once the camera picture is playing", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    const sheet = renderSheet();

    expect(sheet.shutter()).toBeDisabled();
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());

    expect(sheet.types()).toEqual(["opened", "camera_ready"]);
    expect(sheet.events[1]).toMatchObject({
      type: "camera_ready",
      camera: { deviceId: "main" },
      selection: { strategy: "scored" },
    });
  });

  it("gives the preview a transparent poster, so an Android WebView can't draw its play button", () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    const { container } = renderSheet();

    expect(container.querySelector("video")).toHaveAttribute(
      "poster",
      expect.stringMatching(/^data:image\/gif;base64,/),
    );
  });

  it("names its elements from idPrefix, for existing automation", () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    renderSheet({ idPrefix: "kyc" });

    expect(document.getElementById("kyc_guide_box")).toBeInTheDocument();
    expect(document.getElementById("kyc_instruction_text")).toHaveTextContent(
      "Position your ID card inside the frame",
    );
    expect(screen.getByTestId("kyc_capture_button")).toBeInTheDocument();
    expect(screen.getByTestId("kyc_cancel_button")).toBeInTheDocument();
  });

  it("capture: hands the photo to uploadImage after the slide, then closes exactly once", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    const user = userEvent.setup();
    const sheet = renderSheet();
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());

    await user.click(sheet.shutter());
    await waitFor(() => expect(sheet.setStream).toHaveBeenCalledWith(false), AFTER_SLIDE);

    expect(sheet.uploadImage).toHaveBeenCalledTimes(1);
    expect(sheet.uploadImage).toHaveBeenCalledWith(
      expect.stringMatching(/^data:image\/jpeg;base64,/),
      expect.objectContaining({ width: 1600, height: 1000, focus: expect.any(Object) }),
    );
    expect(sheet.types()).toEqual(["opened", "camera_ready", "capture_clicked", "capture_succeeded", "closed"]);
    expect(sheet.events.at(-1)).toMatchObject({ type: "closed", outcome: "captured" });

    sheet.unmount();
    expect(sheet.endings()).toEqual(["closed"]); // unmounting after closing adds no "abandoned"
  });

  it("cancel: slides away and closes as cancelled", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    const user = userEvent.setup();
    const sheet = renderSheet();
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());

    await user.click(screen.getByTestId("stream_capture_cancel_button"));
    await waitFor(() => expect(sheet.setStream).toHaveBeenCalledWith(false), AFTER_SLIDE);

    expect(sheet.types()).toEqual(["opened", "camera_ready", "cancel_clicked", "closed"]);
    expect(sheet.events.at(-1)).toMatchObject({ type: "closed", outcome: "cancelled" });
    expect(sheet.uploadImage).not.toHaveBeenCalled();
  });

  it("reports abandoned, and switches the camera off, when removed without closing", async () => {
    const camera = installFakeCamera(ANDROID_MULTI_LENS);
    const sheet = renderSheet();
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());
    expect(camera.liveTracks()).toHaveLength(1);

    sheet.unmount(); // what a route change or the Android back button does

    expect(sheet.endings()).toEqual(["abandoned"]);
    expect(sheet.events.at(-1)).toMatchObject({ type: "abandoned", at: "preview" });
    expect(camera.liveTracks()).toHaveLength(0);
  });

  // The sheet has no error UI of its own: what the user is told after a refusal is the host's
  // decision, made from these two events.
  it("reports a refused camera permission as events, and shows nothing itself", async () => {
    installFakeCamera({ ...ANDROID_MULTI_LENS, failWith: "NotAllowedError" });
    const sheet = renderSheet({ cmsContent: { cancelText: "Cancel" } });

    // jsdom has no Permissions API, so what the browser has on record comes back "unknown".
    await waitFor(() =>
      expect(sheet.events.at(-1)).toMatchObject({ type: "camera_permission_denied", permission: "unknown" }),
    );
    expect(sheet.events.at(-2)).toMatchObject({ type: "camera_failed", reason: "NotAllowedError" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(sheet.shutter()).toBeDisabled();
  });

  it("reports it and disables the shutter, not a frozen picture, when the OS takes the camera away", async () => {
    const camera = installFakeCamera(ANDROID_MULTI_LENS);
    const sheet = renderSheet();
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());

    act(() => camera.interrupt()); // e.g. iOS backgrounding the app

    await waitFor(() => expect(sheet.shutter()).toBeDisabled());
    expect(sheet.events.at(-1)).toMatchObject({ type: "camera_failed", reason: "interrupted" });
  });

  it("switches to the next rear lens, never the front camera", async () => {
    const camera = installFakeCamera(ANDROID_MULTI_LENS);
    const user = userEvent.setup();
    const sheet = renderSheet({ enableCameraSwitch: true });
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());

    await user.click(screen.getByRole("button", { name: "Switch camera" }));
    await waitFor(() => expect(sheet.types().at(-1)).toBe("camera_ready"));

    expect(sheet.events.at(-2)).toMatchObject({ type: "camera_switched", from: "main", to: "ultra" });
    // A manual switch reopens a known camera; it does not re-run selection.
    expect(sheet.events.at(-1)).toMatchObject({ type: "camera_ready", camera: { deviceId: "ultra" }, selection: null });
    expect(camera.liveTracks().map((track) => track.camera.deviceId)).toEqual(["ultra"]);
  });

  it("still captures when the analytics handler throws", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    vi.spyOn(console, "error").mockImplementation(() => {}); // the sheet logs the handler's error
    const user = userEvent.setup();
    const sheet = renderSheet({
      emitEvent: () => {
        throw new Error("analytics is down");
      },
    });
    await waitFor(() => expect(sheet.shutter()).toBeEnabled());

    await user.click(sheet.shutter());

    await waitFor(() => expect(sheet.uploadImage).toHaveBeenCalledTimes(1), AFTER_SLIDE);
  });

  it("locks the page behind the sheet, and restores it on close", async () => {
    installFakeCamera(ANDROID_MULTI_LENS);
    const sheet = renderSheet();

    expect(document.body.style.position).toBe("fixed");
    expect(document.body.style.overflow).toBe("hidden");

    sheet.unmount();

    expect(document.body.style.position).toBe("");
    expect(document.body.style.overflow).toBe("");
  });
});
```

### 4.5 `src/__tests__/stream-capture/capture-photo.test.ts`

```ts
import {
  encodeUnderBudget,
  mapOverlayToSource,
  mapSourceToOverlay,
} from "../../components/stream-capture/capture-photo";

// A portrait phone: a 390×844 CSS px screen showing a 4K camera frame, rotated to 2160×3840.
const container = { width: 390, height: 844 };
const source = { width: 2160, height: 3840 };
// The guide box on screen, centred horizontally with a 16 px gutter.
const overlay = { x: 16, y: 120, width: 358, height: 217 };
// object-fit: cover scales the frame to fill the height and crops its sides.
const scale = Math.max(container.width / source.width, container.height / source.height);

describe("mapOverlayToSource", () => {
  it("maps the on-screen box onto full-resolution source pixels", () => {
    const rect = mapOverlayToSource({ overlay, container, margin: 0 }, source);

    expect(Math.abs(rect.width - overlay.width / scale)).toBeLessThanOrEqual(1);
    expect(Math.abs(rect.height - overlay.height / scale)).toBeLessThanOrEqual(1);
    // The box is centred on screen, so it must be centred in the frame too.
    expect(Math.abs(rect.x + rect.width / 2 - source.width / 2)).toBeLessThanOrEqual(1);
    // Far more pixels than the 358 px box on screen: this is the whole point of the component.
    expect(rect.width).toBeGreaterThan(1500);
  });

  it("adds the margin on every side without moving the centre", () => {
    const box = mapOverlayToSource({ overlay, container, margin: 0 }, source);
    const padded = mapOverlayToSource({ overlay, container, margin: 0.08 }, source);

    expect(padded.width / box.width).toBeCloseTo(1.16, 2);
    expect(padded.height / box.height).toBeCloseTo(1.16, 2);
    expect(Math.abs(padded.x + padded.width / 2 - (box.x + box.width / 2))).toBeLessThanOrEqual(1);
  });

  it("never reaches outside the frame, however large the margin", () => {
    const nearTheTop = { x: 0, y: 0, width: 390, height: 240 };
    const rect = mapOverlayToSource({ overlay: nearTheTop, container, margin: 0.5 }, source);

    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(source.width);
    expect(rect.y + rect.height).toBeLessThanOrEqual(source.height);
  });

  it("round-trips: the captured image can be laid back exactly over the box", () => {
    const rect = mapOverlayToSource({ overlay, container, margin: 0 }, source);
    const placed = mapSourceToOverlay(rect, { container }, source);

    expect(placed.x).toBeCloseTo(overlay.x, 0);
    expect(placed.y).toBeCloseTo(overlay.y, 0);
    expect(placed.width).toBeCloseTo(overlay.width, 0);
    expect(placed.height).toBeCloseTo(overlay.height, 0);
  });
});

describe("encodeUnderBudget", () => {
  // jsdom has no canvas. Fake one whose JPEG size grows with pixels and quality, so the budget
  // logic can be tested without real encoding.
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => {},
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
      this: HTMLCanvasElement,
      callback: BlobCallback,
      _type?: string,
      quality?: number,
    ) {
      callback({ size: Math.round(this.width * this.height * (quality ?? 0.92) * 0.5) } as Blob);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const frame = document.createElement("canvas");
  const limits = { maxBytes: 5 * 1024 * 1024, maxLongEdge: 3200, minQuality: 0.85 };

  it("keeps full size and top quality when the file already fits", async () => {
    const result = await encodeUnderBudget(frame, 2000, 1000, limits);
    expect(result).toMatchObject({ width: 2000, height: 1000, quality: 0.95 });
  });

  it("caps the long edge before anything else", async () => {
    const result = await encodeUnderBudget(frame, 4000, 3000, limits);
    expect(result).toMatchObject({ width: 3200, height: 2400 });
  });

  it("sheds pixels rather than dropping below the minimum quality", async () => {
    const result = await encodeUnderBudget(frame, 2000, 1000, { ...limits, maxBytes: 300_000 });

    expect(result.blob.size).toBeLessThanOrEqual(300_000);
    expect(result.quality).toBeGreaterThanOrEqual(0.85);
    expect(result.width).toBeLessThan(2000);
    expect(result.width / result.height).toBeCloseTo(2, 1);
  });

  it("gives up with an error when even the smallest attempt is too big", async () => {
    await expect(encodeUnderBudget(frame, 2000, 1000, { ...limits, maxBytes: 10 })).rejects.toThrow(
      "Could not encode image under 10 bytes",
    );
  });
});
```

### 4.6 `src/__tests__/stream-capture/focused-image.test.tsx`

```tsx
import { render, screen } from "@testing-library/react";
import FocusedImage from "../../components/stream-capture/focused-image";

describe("<FocusedImage>", () => {
  it("scales and shifts the image so only the guide-box region shows", () => {
    render(
      <FocusedImage
        src="data:image/jpeg;base64,AAAA"
        alt="Captured card"
        focus={{ x: 0.1, y: 0.2, width: 0.5, height: 0.5 }}
        imageWidth={1000}
        imageHeight={800}
      />,
    );

    // Region is half the image each way, so the image is drawn at 200% and moved up and left by
    // the region's offset: x 0.1 ÷ 0.5 = 20%, y 0.2 ÷ 0.5 = 40%.
    expect(screen.getByAltText("Captured card")).toHaveStyle({
      width: "200%",
      height: "200%",
      left: "-20%",
      top: "-40%",
    });
  });

  it("shows the whole image when the region is the whole image", () => {
    render(
      <FocusedImage
        src="data:image/jpeg;base64,AAAA"
        alt="Captured card"
        focus={{ x: 0, y: 0, width: 1, height: 1 }}
        imageWidth={1000}
        imageHeight={800}
      />,
    );

    expect(screen.getByAltText("Captured card")).toHaveStyle({ width: "100%", height: "100%" });
  });
});
```

## 5. Run

```sh
pnpm test                                   # all tests, with coverage
pnpm vitest run src/__tests__/stream-capture  # just these
```

Expected summary line: `Tests  28 passed | 1 expected fail (29)`.

## 6. The expected fail

`camera-selection.test.ts` has one `it.fails(...)` test. It describes a real bug: on a device with
two or more cameras and none facing the rear, the camera light stays on after the error.
`it.fails` **passes while the bug exists**. When someone fixes the bug, that test starts failing;
then change `it.fails(` to `it(` and it passes normally. Do not delete it.

## 7. Rules for writing more tests

1. Call `installFakeCamera(<phone>)` **before** `render(...)` or `selectMainRearCamera()`. Without
   it, `navigator.mediaDevices` is undefined.
2. After rendering the sheet, wait for the camera before touching anything:
   `await waitFor(() => expect(sheet.shutter()).toBeEnabled())`.
3. Use **real timers**, not `vi.useFakeTimers()`. The sheet waits 600 ms for its slide before it
   calls `setStream(false)` and `uploadImage`, so wait with `{ timeout: 2000 }` (`AFTER_SLIDE`).
4. Fake the hardware, not the component's logic. Never mock `selectMainRearCamera` or
   `useMainRearCamera`. Only `capturePhoto` is mocked, because jsdom cannot read video frames.
5. To test another phone, add a `FakePhone` preset to `fake-camera.ts`.
6. Check events with `sheet.types()`. Check "exactly one ending" with `sheet.endings()`.
7. Check the camera is off with `camera.liveTracks()`: 1 while the sheet is open, 0 after it is gone.

**Troubleshooting**

| Error | Cause |
| --- | --- |
| `Cannot read properties of undefined (reading 'catch')` | The `play()` override from 4.1 is missing from `setup.ts`. |
| `Cannot read properties of undefined (reading 'getUserMedia')` | `installFakeCamera(...)` was not called in that test. |
| `Cannot find module '@testing-library/dom'` | Install it (section 2). |
| `requestAnimationFrame is not defined` / `document is not defined` | The test is not running in jsdom; check `environment: "jsdom"`. |
| Shutter never becomes enabled | Same as the first row, or the component is an old copy without the `playing` wait (section 0). |
| `Failed to resolve import` | The component is not in `src/components/stream-capture/`; fix the imports and the `vi.mock` path. |

## 8. On real phones (what jsdom cannot test)

Demo: https://stream-capture-demo.taufiq-dev.workers.dev. It shows the camera choice, every event,
and the captured file. Use a specimen ID card, or a bank card with the number covered.

**Devices:** a Pixel; a Samsung Galaxy with 3 or more rear lenses (Chrome **and** Samsung
Internet); one other Android brand; an older Android (9–11); an iPhone Pro (13 Pro or later); a
non-Pro iPhone; an iPhone set to a non-English language; and the host app's WebView on Android.

**Checks:**
1. **Right lens.** The picture has the same field of view as the phone's own Camera app at 1×: not
   the ultra-wide (0.5×), a telephoto or a macro lens.
2. **No play icon.** No grey square with a play button appears before the picture (Android WebView
   especially).
3. **Framing.** After the shutter, the frozen card inside the box does not jump or shift. The
   uploaded file is roughly 900–1900 px wide; under 800 px is a bug.
4. **Sharpness.** Zoomed in, the card's small print is readable. On an iPhone Pro, record whether
   the card is in focus at the distance the box asks for (about 15 cm).
5. **Permission.** Denying it leaves a dark preview with the shutter disabled and Cancel working;
   the sheet shows no message of its own. The demo's event log shows `camera_failed`
   (`NotAllowedError`) followed by `camera_permission_denied`. Record the `permission` value it
   carries on each device.
6. **Background.** Leaving the app and coming back gives either a live picture or a dark preview
   with `camera_failed` (`interrupted`) in the event log. A frozen picture is a bug.
7. **Camera off.** The green camera dot disappears after close, cancel, or navigating away.
8. **Layout.** The box is never cut off at the top, including when the sheet is opened from a
   scrolled page and right after the first permission prompt on iPhone.
9. **Events.** In the demo's event log, every `opened` is followed by exactly one `closed` or
   `abandoned`.

For each run, record: device, OS version, browser version (and WebView version), phone language,
pass or fail, and a screenshot of the demo's Sessions entry and Event log.
