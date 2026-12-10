Track every Xcode build and test run on your Mac with zero per-project setup, and stream, touch, record, and visually diff the iOS simulators they run on inside bb.

## What you get

- **Live build tracking in threads and the sidebar.** Builds from Xcode.app, `xcodebuild`, agents, and CI scripts show live compiler progress above the composer, surface compact status badges on sidebar thread rows, and settle into a dismissible verdict card with clickable `file:line` errors, failed tests, and 30-day trends.
- **Multi-Mac builds, simulators, and Stills.** Threads whose checkout lives on another enrolled Mac run `xcode_build`, `bb xcode run`, `wait`, and `stop` on that Mac through bb's host worker, watch Xcode.app and terminal builds there, and list, boot, capture frames, and diff SwiftUI previews on that Mac's simulators.
- **Full-touch live simulator streaming and MP4 recording.** Hardware H.264 mirroring inside the Xcode panel and beside any thread (**Open simulator**), with tap, drag, flick, pinch, keyboard, clipboard paste, native 60fps MP4 recording (`Record` button and `bb xcode sim record`), and a device picker that surfaces booted, recent, and enrolled remote Mac simulators.
- **Stills visual regression diffs.** Renders SwiftUI previews on a real simulator, diffs them against a baseline with a pooled `odiff` worker, opens full-resolution frames in bb's lightbox, and keeps per-preview history across commits.

## Agent surfaces

- **Build tools (always on, checkout-scoped):** `xcode_build`, `xcode_status`, `xcode_last_failure`, plus `bb xcode` (`status`, `runs`, `show`, `roots`, `run`, `wait`, `stop`, `shim`).
- **Simulator tools (off by default behind `allowAgentCapture`):** `simulator_capture`, `simulator_drive`, `simulator_stills`, `simulator_stream_status`, plus `bb xcode sim` (including `record` and `shot --host` for remote Mac frame capture).

## Requirements and limits

- Requires bb 0.51 or later and macOS with Xcode command-line tools for local build tracking, simulator streaming, MP4 recording, and Stills. Live mirroring is tested on Apple silicon.
- Plain `xcodebuild` commands only produce real pass/fail verdicts when a result bundle is written. Run `bb xcode shim install` once to add `-resultBundlePath` automatically to shell builds.
- Simulator streaming stays loopback-only inside bb's authenticated UI. No public viewer port is opened.
- Read the [security model](https://github.com/vburojevic/bb-plugin-xcode/blob/main/SECURITY.md) and [README](https://github.com/vburojevic/bb-plugin-xcode/blob/main/README.md) for architecture and retention budgets.
