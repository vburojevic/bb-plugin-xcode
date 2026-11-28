/**
 * RPC contract shared by `server.ts` and `app.tsx`.
 *
 * The frontend imports only the *type* of `rpcContract`, so this module and
 * its zod dependency are erased from the app bundle.
 */

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export { XCODE_CHANNEL } from "./channel";

const runStatus = z.enum([
  "running",
  "finishing",
  "passed",
  "warnings",
  "failed",
  "cancelled",
  "ended",
]);

const runKind = z.enum([
  "build",
  "test",
  "archive",
  "clean",
  "analyze",
  "install",
  "export",
  "docbuild",
  "package",
  "index",
  "unknown",
]);

const runSchema = z.object({
  id: z.string(),
  status: runStatus,
  kind: runKind,
  scheme: z.string().nullable(),
  container: z.string().nullable(),
  configuration: z.string().nullable(),
  destination: z.string().nullable(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  root: z.string().nullable(),
  cwd: z.string().nullable(),
  pid: z.number().nullable(),
  cmdline: z.string().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  durationMs: z.number().nullable(),
  errorCount: z.number(),
  warningCount: z.number(),
  analyzerCount: z.number(),
  testTotal: z.number().nullable(),
  testFailed: z.number().nullable(),
  testSkipped: z.number().nullable(),
  bundlePath: z.string().nullable(),
  detailed: z.boolean(),
  branch: z.string().nullable(),
  worktree: z.string().nullable(),
  /** bb thread whose environment this build ran in, when attributable. */
  threadId: z.string().nullable(),
  /** The enrolled Mac a remote build ran on; null for this machine. */
  hostId: z.string().nullable(),
  /** That Mac's name, when bb knows it. */
  hostName: z.string().nullable(),
  /** Friendly destination ("iPhone 16 · iOS 26.0"), raw spec preserved above. */
  destinationLabel: z.string().nullable(),
  /** Live compiler processes right now; null unless running. */
  workerCount: z.number().nullable(),
  /** What the build is doing right now; null when no live worker says. */
  phase: z
    .enum([
      "preparing",
      "resolving",
      "compiling",
      "assets",
      "linking",
      "packaging",
      "signing",
      "testing",
    ])
    .nullable(),
  /** Source file a compiler is on, when one is unambiguously identifiable. */
  currentFile: z.string().nullable(),
  /** Median duration of recent successful runs of this scheme and kind. */
  typicalMs: z.number().nullable(),
});

const findingSchema = z.object({
  severity: z.enum(["error", "warning", "analyzer"]),
  message: z.string(),
  filePath: z.string().nullable(),
  line: z.number().nullable(),
  target: z.string().nullable(),
});

const testSchema = z.object({
  suite: z.string().nullable(),
  name: z.string(),
  /** `recorded` is a snapshot baseline written in record mode — see model.ts. */
  status: z.enum([
    "passed",
    "failed",
    "skipped",
    "expected-failure",
    "recorded",
    "unknown",
  ]),
  durationMs: z.number().nullable(),
  failureMessage: z.string().nullable(),
  target: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  overview: {
    input: z
      .object({
        projectId: z.string().nullable().optional(),
        kind: runKind.nullable().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      })
      .strict(),
    output: z.object({
      runs: z.array(runSchema),
      total: z.number(),
      projects: z.array(
        z.object({ id: z.string(), name: z.string(), path: z.string() }),
      ),
      rootCount: z.number(),
      lastScanAt: z.number().nullable(),
      xcodeAvailable: z.boolean(),
      /** The shim script exists on disk. */
      shimInstalled: z.boolean(),
      /** Installed AND on the server's PATH, i.e. actually intercepting. */
      shimActive: z.boolean(),
      /**
       * Runs in this page that ended without any source stating an outcome.
       *
       * The number the shim nudge is allowed to quote. A prompt that says "3
       * of these runs have no verdict" is a fact about the user's own history;
       * one that just recommends installing something is an advert.
       */
      verdictlessRuns: z.number(),
      simulators: z.array(
        z.object({
          udid: z.string(),
          name: z.string(),
          os: z.string(),
          state: z.string(),
        }),
      ),
    }),
  },

  runDetail: {
    input: z.object({ id: z.string() }).strict(),
    output: z.object({
      run: runSchema.nullable(),
      /** Host id for `experimental_FileLink` targets; null when unresolved. */
      fileHostId: z.string().nullable(),
      findings: z.array(findingSchema),
      tests: z.array(testSchema),
    }),
  },

  trends: {
    input: z
      .object({
        projectId: z.string().nullable().optional(),
        days: z.number().int().min(1).max(180).optional(),
      })
      .strict(),
    output: z.object({
      durations: z.array(
        z.object({
          at: z.number(),
          durationMs: z.number(),
          status: runStatus,
          scheme: z.string().nullable(),
          kind: runKind,
        }),
      ),
      daily: z.array(
        z.object({
          day: z.string(),
          total: z.number(),
          failed: z.number(),
          passed: z.number(),
          avgDurationMs: z.number().nullable(),
        }),
      ),
      flakyTests: z.array(
        z.object({
          name: z.string(),
          suite: z.string().nullable(),
          failures: z.number(),
          runs: z.number(),
        }),
      ),
    }),
  },

  rescan: {
    input: z.null(),
    output: z.object({ ok: z.boolean(), rootCount: z.number() }),
  },

  /**
   * Dismiss one settled run from the activity banner. Persisted, so it stays
   * dismissed across reloads and restarts; a newer run still appears normally.
   */
  dismissRun: {
    input: z.object({ runId: z.string() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },

  /**
   * Batched per-thread build status for sidebar thread-row metadata.
   *
   * Returns one compact summary per requested thread that has an active build
   * or a non-dismissed verdicted run, so `experimental_threadRowMetadata`
   * loads the whole sidebar in a single RPC.
   */
  threadStatuses: {
    input: z
      .object({
        threadIds: z.array(z.string().min(1).max(200)).max(200),
      })
      .strict(),
    output: z.object({
      statuses: z.record(
        z.string(),
        z.object({
          runId: z.string(),
          status: runStatus,
          kind: runKind,
          scheme: z.string().nullable(),
          errorCount: z.number(),
          warningCount: z.number(),
          testFailed: z.number().nullable(),
          startedAt: z.number(),
        }),
      ),
    }),
  },

  /**
   * Everything the live activity banner needs in one call. With `runId`
   * the card pins that run; otherwise it shows the thread's own activity
   * (scope resolved server-side from `threadId`), falling back to
   * machine-wide when the thread has no resolvable checkout.
   */
  chatStatus: {
    input: z
      .object({
        threadId: z.string().nullable().optional(),
        runId: z.string().nullable().optional(),
      })
      .strict(),
    output: z.object({
      /** Whether the thread banner should render at all. Data flows either way. */
      showActivity: z.boolean(),
      /** The pinned run, or the most relevant run in scope. */
      run: runSchema.nullable(),
      /** Other currently active runs in the same scope. */
      active: z.array(runSchema),
      /** Recent finished runs in the same scope (newest first). */
      recent: z.array(runSchema),
      /**
       * The newest settled run in scope, or null once dismissed.
       *
       * The banner shows this when nothing is building, so the answer to "how
       * did that go" survives the build it describes. Dismissing clears the
       * card outright rather than revealing the run before it — older news is
       * not what someone who just said "seen it" is asking for. A newer run
       * settling replaces it and makes the card reappear.
       */
      lastSettled: runSchema.nullable(),
      /** Resolved thread scope; null means the card is machine-wide. */
      scope: z
        .object({
          threadId: z.string(),
          path: z.string(),
          branch: z.string().nullable(),
          worktree: z.string().nullable(),
        })
        .nullable(),
      /**
       * Snapshot baselines this run wrote. Reported separately from failures
       * because swift-snapshot-testing signals a recording BY failing the
       * test — counting those as failures made a successful recording run
       * present as a broken one.
       */
      recordedSnapshots: z.number(),
      /** Resolved host id for `experimental_FileLink` targets on findings; null when unknown. */
      fileHostId: z.string().nullable(),
      /** Error findings for the pinned/relevant run when it has problems. */
      findings: z.array(findingSchema),
      /** Failed tests for the pinned/relevant run. */
      failedTests: z.array(testSchema),
    }),
  },
});
