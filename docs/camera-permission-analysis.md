# Camera permission and stream hook: analysis

Written 2026-12-01 from a read of the code at `c90cbef`, then updated the same day when the error
overlay was removed (section 3) and the hook fixes went in (section 7). Nothing here was run on a
device. The statements about this repo's
code were read from source; the statements about browser and WebView behaviour describe how those
platforms are documented to work and need confirming on real phones before anyone relies on them.

Contents:

1. [How the stream hook works](#1-how-the-stream-hook-works)
2. [How camera permission works here](#2-how-camera-permission-works-here)
3. [What the sheet does when the camera fails](#3-what-the-sheet-does-when-the-camera-fails)
4. [What happens when the user refuses](#4-what-happens-when-the-user-refuses)
5. [What brings the prompt back](#5-what-brings-the-prompt-back)
6. [Recovery options for the host design](#6-recovery-options-for-the-host-design)
7. [Gaps: fixed and open](#7-gaps-fixed-and-open)

## 1. How the stream hook works

`stream-capture/use-main-rear-camera.ts` owns the camera stream for the sheet.

- **State.** `loading` → `ready` (stream, chosen camera, every scored camera) or `error` (a message
  plus a `reason`). The `reason` is the browser's DOMException name where there is one, or one of
  three the hook defines: `interrupted` (a live track ended), `playback_blocked` (the `<video>` was
  refused permission to play) and `playback_failed` (it could not play for any other reason).
- **Stale runs are ignored.** Each open gets an id from `runRef`. A result from a run that a newer
  run or an unmount has replaced is stopped straight away, and errors and `ended` events only apply
  if the run is still current.
- **Two kinds of readiness.** `state.status === "ready"` means the stream is open. `playing` means
  the `<video>` is showing frames. The UI waits for `playing` because Android WebView shows a grey
  poster in between.
- **Attaching.** An effect sets `srcObject` and calls `play()`. A `NotAllowedError` from `play()`
  becomes `playback_blocked`, any other rejection becomes `playback_failed`, and the `AbortError`
  its own cleanup causes is ignored.
- **`retry`** runs camera selection again with `useCache: false`. The sheet no longer calls it
  (section 3); it stays on the hook for whatever recovery design comes next.
- **`switchTo`** opens a chosen device id directly, then saves it with `rememberCamera`. If the
  chosen camera will not open, it reopens the camera that was working.

## 2. How camera permission works here

There is no separate permission check. The code finds out by trying to open the camera.

1. `selectMainRearCamera` starts by opening the default rear camera
   (`camera-selection.ts`, "1. Permission"). If the browser has not decided yet, that
   `getUserMedia` call shows the prompt. It has no timeout on purpose: the user may sit on the
   prompt.
2. A refusal rejects with `NotAllowedError`, before cameras are listed or scored. No
   `SelectionReport` is sent for a refusal, because reporting starts after this step.
3. The hook turns it into `status: "error"`, `reason: "NotAllowedError"`, with the message from
   `describeCameraError`: "Camera permission was denied."
4. The sheet emits `camera_failed { reason: "NotAllowedError" }`, then
   `camera_permission_denied` (next section). It shows nothing itself.

The sheet opens the camera as soon as it mounts, so the prompt appears with no explanation
beforehand.

## 3. What the sheet does when the camera fails

### Before: a Try again / Cancel overlay

Until this change, every error state rendered one full-sheet overlay: the error message, a
**Try again** button (`retry_clicked`, then a full reselection) and a **Cancel** button. That
overlay is not part of the DBS UI design, and what should happen after a refusal has not been
decided there, so it was removed along with `retry_clicked`, `retryText` and its styles.

### Now: events only

The sheet shows no error UI of its own. On any camera failure:

- the preview stays dark, the shutter is disabled, and the Cancel button in the bottom controls
  still closes the sheet (`cancel_clicked { from: "error" }`, then `closed { outcome: "cancelled" }`);
- `camera_failed { reason, message }` is emitted. `message` is a plain-English description for the
  host to log or show; the sheet does not display it.

When the reason is `NotAllowedError`, a second event follows:

```ts
{ type: "camera_permission_denied"; permission: "denied" | "prompt" | "granted" | "unknown" }
```

`permission` is what the Permissions API reports after the refusal, as a hint for what the host
should do next:

| Value | Meaning |
|---|---|
| `denied` | The refusal is saved. Asking again fails without a prompt; the user has to change a setting. |
| `prompt` | Nothing is saved. Opening the sheet again asks again. |
| `granted` | The site is allowed and something above it refused: an OS setting or the WebView host. |
| `unknown` | This browser does not report camera permission. |

The event does not prove the user tapped "don't allow". A WebView host that never forwards the
request, and a camera switched off in OS settings, produce it too. It is not emitted after the
sheet has closed or unmounted, so `closed` / `abandoned` stay terminal.

There is no retry inside the sheet. To try again, the host closes the sheet and opens it again.

## 4. What happens when the user refuses

The code does the same thing everywhere. What differs is whether the user ever sees a prompt and
whether asking again can work.

### Normal browser

- **Chrome on Android.** "Don't allow" is saved for the site. Every later call rejects straight
  away with `NotAllowedError` and no prompt. The user has to unblock the
  camera in site settings. Dismissing the prompt without answering is not saved the first few
  times, but repeated dismissals get the site blocked for a while.
- **Safari on iOS.** The default setting is "Ask" and a refusal is usually remembered only for the
  current page. A user can also set Camera to "Deny" for the site or for all sites, and then no
  prompt ever appears.
- **The browser app has no OS camera access** (iOS Settings → the browser → Camera off, or Android
  app permissions). The page gets `NotAllowedError` with no prompt. Only OS settings fix it.

### WebView

The page gets no prompt of its own. The host app decides.

- **Android WebView.** `getUserMedia` calls the host's `WebChromeClient.onPermissionRequest`. If
  the app does not override it, the request is denied silently: the user sees no prompt and still
  gets "Camera permission was denied". The app must hold the runtime `CAMERA` permission and call
  `request.grant(...)` with `RESOURCE_VIDEO_CAPTURE`. If the user refused the app's Android camera
  permission, the web request fails too; which exception name the page sees depends on the WebView
  version.
- **iOS WKWebView.** The app needs `NSCameraUsageDescription` in Info.plist; without it the app
  crashes when the camera is requested. iOS shows its app-level camera prompt once. On iOS 15 and
  later the host can implement `requestMediaCapturePermissionFor` to grant, deny or prompt per
  site; otherwise WebKit shows its own prompt. If the user refuses the app-level prompt, every
  later call fails with `NotAllowedError`.

## 5. What brings the prompt back

A page cannot force the prompt back. Once a "no" is saved, `getUserMedia` rejects instantly and no
web API resets it. What is possible depends on where the "no" was saved.

| Where | After a refusal | How the prompt comes back |
|---|---|---|
| Chrome (Android) | "Don't allow" is saved for the site. Dismissing the prompt is not saved, at least the first few times. | After a dismissal, calling `getUserMedia` again re-prompts. After a block, the user must change it in site settings (icon beside the URL → Permissions → Camera). |
| Safari (iOS) | Usually remembered only for the current page. | A reload re-prompts. A retry from a tap may also re-prompt; unconfirmed, test on a device. |
| Firefox (Android) | Temporary unless the user ticked "remember". | Calling `getUserMedia` again. |
| Android WebView | Nothing is saved by the WebView. The host app decides on every call. | The host re-requests the Android `CAMERA` permission. After two refusals Android stops asking, and the host must deep-link to the app's settings page. |
| iOS WKWebView | The OS prompt for the app appears once, ever. | Only Settings → the app → Camera. The host can deep-link there. |

In this table, "calling `getUserMedia` again" means the host closing the sheet and opening it
again, since the sheet has no retry of its own.

## 6. Recovery options for the host design

None of these are built. They are inputs for whoever designs what happens after a refusal.

1. **Branch on `camera_permission_denied.permission`.** On `prompt`, reopening the sheet asks
   again, so "try again" is honest. On `denied`, show how to unblock the camera instead, since
   asking again cannot work. Support is uneven, so treat the value as a hint.
2. **Reopen automatically when the user unblocks.** The Permissions API fires a `change` event when
   the setting flips. Where it does not fire, try again when the page becomes visible.
3. **Offer a reload on Safari** when a second attempt fails instantly, since a reload is the
   reliable way to get the prompt back there.
4. **Drive recovery natively in a WebView.** On `camera_permission_denied`, the host app runs its
   native permission request or deep-links to settings, then reopens the sheet.
5. **Avoid the first "no".** Show a one-line reason ("we need the camera to photograph your ID")
   before opening the sheet, so the prompt does not arrive unexplained.
6. **A fallback that needs no permission.**
   `<input type="file" accept="image/*" capture="environment">` opens the phone's own camera app.
   The user loses the guide box and the crop, so it is a last resort.

## 7. Gaps: fixed and open

### Fixed in `use-main-rear-camera.ts`

Type-checked only. None of these were exercised on a device.

1. **A `play()` failure other than `NotAllowedError` left the user stuck.** Any other rejection was
   ignored, so `playing` never became true and the placeholder stayed. Now every rejection except
   `AbortError` becomes an error state, reported as `playback_blocked` or `playback_failed`.
2. **A failed `switchTo` threw away the working camera.** The working stream is still released
   before the new device opens, because a phone cannot be relied on to hold two rear cameras open.
   But when the new one fails, the hook now reopens the previous camera. Only if that fails too
   does the sheet go to an error, reporting the first failure.
3. **`switchTo` from a non-ready state emptied `allCameras`,** and its identity changed on every
   state change. The last camera and list are now kept in a ref.

### Checked, no change needed

4. **The stream only attaches when `state` changes.** This would matter if the `<video>` mounted
   after `state` turned ready. The sheet renders the `<video>` unconditionally, so it does not.
5. **A replaced run still sends `onReport`.** The only way to replace a running selection was the
   Try again button, which is gone. An unmount mid-selection can still deliver a late report to the
   deprecated `onCameraReport` callback; it never reaches `emitEvent`.

### Open, in the permission flow

6. **A failure leaves a dark sheet until the host acts.** With the overlay gone, a user whose
   camera fails sees a dark preview, a disabled shutter and Cancel, with no explanation. This is
   deliberate while the DBS design is open, but a host that ignores `camera_failed` strands the
   user there.
7. **The event cannot tell kinds of refusal apart.** A tap on "don't allow", OS-level access being
   off, and a WebView host that never asked all arrive as `camera_permission_denied`. The
   `permission` value separates some cases. Recording how long `getUserMedia` took would separate
   more: a near-instant rejection means no prompt was shown.
8. **A failed switch is silent.** When `switchTo` falls back to the previous camera, no failure
   event is sent. It can be seen only by comparing `camera_switched.to` with the `deviceId` on the
   `camera_ready` that follows.

### Outside this repo

- An Android host app has to implement `onPermissionRequest`, and an iOS host app needs
  `NSCameraUsageDescription`. This repo can only document that, and add a manual test case for a
  host app that leaves `onPermissionRequest` out.
