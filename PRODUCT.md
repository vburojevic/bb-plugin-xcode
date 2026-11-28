# Xcode for bb — product context

## What it is

A bb plugin that keeps Xcode work visible and interactive inside bb with zero per-project setup:

1. **Build and test tracking** across local and enrolled remote Macs, capturing builds from Xcode.app, `xcodebuild`, agents, and CI scripts alike.
2. **Live simulator streaming** over hardware H.264 with full touch, gesture, keyboard, and clipboard input, both in the Xcode panel and beside any thread.
3. **Stills** visual regression diffs for SwiftUI previews, rendered on a real simulator and diffed against baselines with `odiff`.

## Register

**Product.** Design serves the task. The Builds tab and thread activity rows are monitoring surfaces a developer glances at mid-flow, often for under two seconds, while their real attention is in an editor, a terminal, or a thread. The Live and Stills tabs bring visual verification right next to the conversation without leaving bb.

## Who uses it, where

A developer working across one or more Macs (for example a laptop running bb and a remote build Mac), often driving builds and simulators through coding agents or remotely through bb's web client. Frequently they look at the panel *while* a build runs, so the surface must stay stable under change: a layout that reflows or flickers as builds start and stop destroys trust.

## The failure modes that matter

1. **State churn.** A build that appears, disappears, and reappears destroys trust in everything else on the panel. Live state must be hysteretic and monotonic: a run that starts stays visible until it resolves.
2. **Lying about outcomes.** Reporting "passed" or "unchanged" when tests failed or diffs did not run is the unrecoverable error. When the outcome is not yet known, say "finishing" or "not compared"; never guess green.
3. **Exposing the simulator.** Capture stays loopback-only inside bb's authenticated origin; the plugin never opens a public simulator listener or tunnel.

## Design constraints

- Inherits the host bb theme; all color comes from bb's live CSS variables. The panel must look correct in any user palette, light or dark.
- Restrained color. The accent carries running state and selection only.
- Density is a virtue in the Builds log; detail belongs beside the list, not in a modal on top of it.
- Motion conveys state only (something is running, something changed) and respects `prefers-reduced-motion`.

## Non-goals

- Not a team CI dashboard or build-performance profiler (per-file compile timings are out of scope).
- Not a replacement for Xcode's own issue navigator.
- Not a standalone public simulator viewer outside bb.
