Track every Xcode build and test run on your Mac with zero per-project setup, and stream, touch, and visually diff the iOS simulators they run on inside bb.

## What you get

- **Live build tracking in threads and the sidebar.** Builds from Xcode.app, `xcodebuild`, agents, and CI scripts show live compiler progress above the composer and settle into a dismissible verdict card with errors, failed tests, `file:line` locations, and 30-day trends.
- **Multi-Mac build tracking and remote execution.** Threads whose checkout lives on another enrolled Mac run `xcode_build`, `bb xcode run`, `wait`, and `stop` on that Mac through bb's host worker, and watch Xcode.app and terminal builds there too.
- **Full-touch live simulator streaming.** Hardware H.264 mirroring inside the Xcode panel and beside any thread (**Open simulator**), with tap, drag, flick, pinch, keyboard, clipboard paste, and a device picker that surfaces booted and recently built-against simulators first.
- **Stills visual regression diffs.** Renders SwiftUI previews on a real simulator, diffs them against a baseline with `odiff`, highlights changed pixels, and keeps per-preview history across commits.

## Agent surfaces

- **Build tools (always on, checkout-scoped):** `xcode_build`, `xcode_status`, `xcode_last_failure`, plus `bb xcode` (`status`, `runs`, `show`, `roots`, `run`, `wait`, `stop`, `shim`).
- **Simulator tools (off by default behind `allowAgentCapture`):** `simulator_capture`, `simulator_drive`, `simulator_stills`, `simulator_stream_status`, plus `bb xcode sim`.

## Requirements and limits

- Requires macOS with Xcode command-line tools for local build tracking, simulator streaming, and Stills. Live mirroring is tested on Apple silicon.
- Plain `xcodebuild` commands only produce real pass/fail verdicts when a result bundle is written. Run `bb xcode shim install` once to add `-resultBundlePath` automatically to shell builds.
- Simulator streaming stays loopback-only inside bb's authenticated UI. No public viewer port is opened.
- Read the [security model](https://github.com/vburojevic/bb-plugin-xcode/blob/main/SECURITY.md) and [README](https://github.com/vburojevic/bb-plugin-xcode/blob/main/README.md) for architecture and retention budgets.
