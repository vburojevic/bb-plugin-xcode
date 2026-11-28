---
name: xcode-simulators
description: Look at, touch, and diff an iOS simulator. Use when you have changed SwiftUI and want to show the result rather than describe it, when you need to demonstrate a flow on a simulator, or when you want to check whether a change moved any SwiftUI preview. Also covers `bb xcode sim` commands.
---

# Xcode Simulators

You can see and drive the simulator directly.

## Show, do not describe

When you have changed SwiftUI and want to report the result, call `simulator_capture` or `simulator_drive`. Never claim a screen "looks correct" without a frame: a passing build proves the code compiles and a passing test proves your assertions hold, and neither has looked at pixels.

- `simulator_capture` takes one frame and names the foreground app. Pass `udid` when more than one simulator is booted.
- `simulator_drive` runs up to 24 gestures and ends in one frame. Combine multi-tap flows into one call instead of taking five round trips.
- `simulator_stream_status` reports active viewer decode health and host encoder counters when diagnosing stream stalls or drops.

Prefer naming an element over guessing coordinates:

```json
{ "steps": [{ "kind": "tap", "at": { "element": { "label": "Sign in" } } }] }
```

Element lookups match `AXLabel`, `AXValue`, and SwiftUI `accessibilityIdentifier` (`AXUniqueId`). `tap "Sign in"` survives layout changes; `tap 0.5,0.87` breaks on the next padding tweak. Coordinates are fractions of the screen from 0 to 1.

## The simulator is shared

Captures and drives take a short lease. If a call reports that another thread is driving the device, wait rather than retrying. Interleaving gestures across threads produces screenshots of another thread's navigation.

## Preview renders report themselves

`simulator_stills` renders every SwiftUI preview and reports what moved. It blocks and is bounded.

Do not paste a list of changed previews into chat. The run reports itself in the Xcode panel and in the prompt stack above the composer, where the user is already looking. Say what you changed and why, and let the panel show the pixels.

On a project with no snapshot target, `simulator_stills` returns an error whose message is the onboarding text. Offer to run `bb xcode sim onboard` (which prints the exact changes and writes nothing) rather than inventing a reason.

## Never expose the simulator

Do not share or tunnel any port this plugin uses, and do not ask the user to expose the simulator remotely. The capture host is loopback-only, there is no exposure command or public viewer URL, and remote viewing stays inside the main bb panel.

## The commands

```
bb xcode sim doctor                               every prerequisite, its state, and the fix
bb xcode sim devices                              simulators on this Mac and enrolled remote Macs
bb xcode sim live [<device>]                      start watching one
bb xcode sim shot [--host <mac>] [--udid <id>]    capture one frame (local or remote Mac)
bb xcode sim record [status|start|stop]           record the live simulator screen to MP4
bb xcode sim drive "<script>"                     tap 0.5,0.9; type hello; swipe up; rotate landscape-left
bb xcode sim stills                               render every preview and diff it (local or remote Mac)
bb xcode sim look [<lookId>]                      one run's verdict
bb xcode sim history <identity>                   one preview's frames over time, with commits
bb xcode sim baseline                             show, set or clear what runs compare against
bb xcode sim onboard [--apply]                    what Stills needs from this repo
bb xcode sim card <lookId>                        the directive for a run (never hand-write one)
bb xcode sim purge [--dry-run]                    report, then remove, every stored frame
```

Run `bb xcode sim doctor` first when something does not work. Every line it prints includes the fix.

## Remote Macs and MP4 recordings

- **Remote Mac simulators and Stills run over `bb.host`.** When a thread's checkout lives on another enrolled Mac, `simulator_stills` and `bb xcode sim stills` build and render previews inside that Mac's `bb.host` worker and transfer bounded PNG frames back to the server for baseline diffing. Use `bb xcode sim shot --host <mac>` or click a remote device in the device picker to capture a frame without opening any port or tunnel.
- **MP4 screen recording stays local and private.** Use the Record button in the live control bar or `bb xcode sim record start` / `bb xcode sim record stop` to capture a native 60fps MP4 via `serve-sim` (`h264` or `hevc`, auto-capped at 5 minutes and 128 MiB). Clips download through bb's local-auth `/recording` route.

## Things that will surprise you

- **A green preview run with zero previews means the test target is not hosted.** An unhosted logic test never loads the app binary, so the preview scan finds nothing and the run passes. The verdict says so rather than claiming agreement.
- **`missing` and `removed` are opposite facts.** `missing` means a preview was in the manifest and produced no PNG (it crashed, or the runner stopped early). `removed` means someone deleted it.
- **Home relaunches SpringBoard.** Xcode 26+ silently drops the Indigo HID home button, so serve-sim relaunches SpringBoard instead.
- **Preview renders have a pinned clock.** `gettimeofday` is pinned to 2024-08-13 07:00 UTC, while `time()`, `mach_absolute_time()`, and some `Date()` paths are not, so views mixing both can look flaky between runs.
- **Async content is never awaited.** `.task`, `.onAppear`, and `URLSession` results are not present in a preview render.
