---
name: xcode-builds
description: Run, wait on, and inspect Xcode builds and tests through bb's Xcode plugin. Use when building or testing an iOS, iPadOS, macOS, tvOS, or watchOS project with xcodebuild, checking build status, or reading the last build failure instead of parsing raw xcodebuild output.
---

# Xcode Builds

Use the Xcode plugin tools so builds produce structured `.xcresult` verdicts instead of scraped logs.

## Prefer `xcode_build` over shell `xcodebuild`

- Call `xcode_build` with the arguments after `xcodebuild`, for example `["-scheme", "App", "-destination", "platform=macOS", "test"]`.
- `xcode_build` waits until the build finishes and returns the real pass/fail verdict from the `.xcresult` bundle, including compiler errors with `file:line` and failed tests. Do not poll `xcode_status` after calling it.
- Multi-Mac checkouts route automatically: when a thread's checkout lives on another enrolled Mac, `xcode_build` validates and runs on that Mac without extra flags.
- `cwd` defaults to the thread's checkout and must stay inside it.

## Checking status and failures

- Call `xcode_status` to check whether a build is currently running or how recent runs in this checkout finished, instead of grepping logs.
- Call `xcode_last_failure` to read the compiler errors and failed tests from the most recent failed run in this checkout.
- Live builds render themselves above the composer, so never announce that a build started or paste raw status tables into chat.

## CLI commands

```
bb xcode status                                  active builds and last run in this checkout
bb xcode runs [--kind build|test] [--limit N]    recent builds and test runs
bb xcode show <run-id>                           errors, failed tests, and metadata for one run
bb xcode roots                                   discovered DerivedData roots
bb xcode run [--wait] -- xcodebuild ...          start a tracked detached build
bb xcode wait <run-id> [--timeout <seconds>]     wait for a tracked build to finish
bb xcode stop <run-id>                           stop a running tracked build (with confirmation)
bb xcode shim [status|install|uninstall]         PATH shim for shell-launched xcodebuild
```

Use `bb xcode run -- xcodebuild ...` followed by `bb xcode wait <run-id>` when starting a build from a shell script instead of writing a manual poll loop.
