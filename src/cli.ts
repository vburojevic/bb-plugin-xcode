/**
 * `bb xcode …`.
 *
 * The CLI is the agent-facing surface as much as the human one, so its output
 * is the same text `xcode_status` returns — see `present.ts`. Everything here
 * is thin: the work belongs to the store, the collector and `wrapped.ts`.
 */

import {
  cliCommand,
  defineCli,
  PLUGIN_CLI_OUTPUT_MAX_BYTES,
  type PluginCliCommand,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { realpath } from "node:fs/promises";
import { posix, resolve } from "node:path";

import type { Collector } from "./collector";
import { destinationLabel } from "./destination";
import { formatDuration } from "./duration";
import {
  readProcessIdentity,
  START_TIME_TOLERANCE_MS,
  type ReadIdentity,
} from "./host/identity";
import type { BuildLauncher } from "./launcher";
import { durationMs, type Run } from "./model";
import { describeRun, type PresentOptions } from "./present";
import {
  installShim,
  isShimInstalled,
  pathExportLine,
  shimPaths,
  uninstallShim,
} from "./shim";
import { isHostBuildRun, type Store } from "./store";
import type { BuildPhase } from "./types";
import { pathIsUnder, runMatchesScope, type ThreadScope } from "./scopes";
import { resolveBuildArgv, waitForVerdict } from "./wrapped";

export interface CliResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface CliContext {
  cwd?: string;
  threadId?: string;
  projectId?: string;
  signal?: AbortSignal;
}

export interface CliDeps {
  store: Store;
  collector: Collector;
  dataDir: string;
  projectName(id: string): string | null;
  /** What a live run is doing right now; null for anything settled. */
  phaseFor(run: Run): BuildPhase | null;
  refreshProjectNames(): void;
  /** Resolve the invoking thread's checkout before host-side execution. */
  scopeFor(threadId: string): Promise<ThreadScope | null>;
  /** Starts tracked builds on whichever Mac holds the thread's checkout. */
  launcher: BuildLauncher;
  /** Display name of an enrolled Mac, when known. */
  machineName(hostId: string): string | null;
  onShimStateKnown(installed: boolean): void;
  confirmHostAction(
    threadId: string,
    consent: { title: string; facts: string[]; confirmLabel: string },
    signal?: AbortSignal,
  ): Promise<boolean>;
  /** Process identity reader for local `stop`; defaults to `/bin/ps`. */
  readIdentity?: ReadIdentity;
}

/**
 * Longest a `--wait` may block.
 *
 * The build is detached either way, so a timeout here abandons the *watching*,
 * never the build. Twenty minutes covers a cold archive; past that, `bb xcode
 * status` is the right tool.
 */
const MAX_WAIT_MS = 20 * 60_000;

export const CLI_COMMANDS = [
  {
    name: "status",
    summary: "What Xcode is doing right now",
    usage: "bb xcode status",
  },
  {
    name: "runs",
    summary: "Recent builds and test runs",
    usage: "bb xcode runs [--project <id>] [--kind build|test] [--limit N]",
  },
  { name: "show", summary: "Detail for one run", usage: "bb xcode show <run-id>" },
  { name: "roots", summary: "Discovered DerivedData roots", usage: "bb xcode roots" },
  {
    name: "run",
    summary: "Start xcodebuild with live tracking, detached from this command",
    usage: "bb xcode run [--wait] -- xcodebuild -scheme App build",
  },
  {
    name: "wait",
    summary: "Block until a tracked run reports its verdict",
    usage: "bb xcode wait <run-id> [--timeout <seconds>]",
  },
  {
    name: "stop",
    summary: "Stop a running tracked build",
    usage: "bb xcode stop <run-id>",
  },
  {
    name: "shim",
    summary: "PATH shim so every xcodebuild records real pass/fail",
    usage: "bb xcode shim [status|install|uninstall]",
  },
] as const;

export function createCli(deps: CliDeps) {
  const present: PresentOptions = {
    projectName: (id: string) => deps.projectName(id),
    phaseFor: (run: Run) => deps.phaseFor(run),
    machineName: (hostId: string) => deps.machineName(hostId),
  };

  /** `undefined` is reserved for direct, internal calls such as showRun. */
  type InvocationScope = ThreadScope | null | undefined;

  const scopeForInvocation = async (
    ctx: CliContext,
  ): Promise<ThreadScope | null> => {
    // PluginCliContext is forwarded from the invoking process. Treat its ids as
    // routing hints, not as identity: a claimed thread must agree with the
    // checkout the process is actually standing in before it can read that
    // thread's build history or signal one of its processes.
    if (ctx.threadId === undefined || ctx.cwd === undefined) return null;
    const scope = await deps.scopeFor(ctx.threadId);
    if (scope === null) return null;
    if (ctx.projectId !== undefined && scope.projectId !== ctx.projectId) return null;
    // Compare real paths. The OS reports the invoking process's cwd
    // physically, so a checkout bb knows through a symlink (`/tmp` on macOS,
    // a symlinked `~/Git`) never matched its own builds. A path that does not
    // exist on this machine (a checkout on another host) keeps its resolved
    // form, exactly as before.
    const resolved = await resolveScopePair(ctx.cwd, scope.path, scope.hostId !== null);
    if (resolved === null) return null;
    return pathIsUnder(resolved.cwd, resolved.root) ? scope : null;
  };

  const confirm = (
    threadId: string,
    consent: { title: string; facts: string[]; confirmLabel: string },
    signal?: AbortSignal,
  ): Promise<boolean> =>
    signal === undefined
      ? deps.confirmHostAction(threadId, consent)
      : deps.confirmHostAction(threadId, consent, signal);

  const mayReadRun = (run: Run | null, scope: InvocationScope): run is Run =>
    run !== null &&
    (scope === undefined ||
      (scope !== null && runMatchesScope(run, scope)));

  function show(
    id: string | undefined,
    scope: InvocationScope = undefined,
  ): CliResult {
    if (!id) return { exitCode: 1, stderr: "Usage: bb xcode show <run-id>\n" };
    const run = deps.store.getRun(id);
    // Deliberately do not distinguish an absent run from one outside the
    // invoking thread. The distinction is itself a cross-thread oracle.
    if (!mayReadRun(run, scope)) {
      return { exitCode: 1, stderr: `No run with id '${id}'.\n` };
    }

    const lines = [
      `id           ${run.id}`,
      `status       ${run.status}`,
      `kind         ${run.kind}`,
      `scheme       ${run.scheme ?? "—"}`,
      `project      ${run.projectId ? (deps.projectName(run.projectId) ?? run.projectId) : "—"}`,
      `destination  ${destinationLabel(run.destination, deps.collector.getSimulators()) ?? "—"}`,
      `branch       ${run.branch ?? "—"}${run.worktree ? ` (${run.worktree})` : ""}`,
      ...(run.hostId !== null
        ? [`machine      ${deps.machineName(run.hostId) ?? run.hostId}`]
        : []),
      `root         ${run.root ?? "—"}`,
      `started      ${new Date(run.startedAt).toISOString()}`,
      `duration     ${formatDuration(durationMs(run))}`,
      `counts       ${run.errorCount}E ${run.warningCount}W ${run.analyzerCount}A`,
    ];
    if (run.testTotal !== null) {
      lines.push(
        `tests        ${run.testTotal} total, ${run.testFailed ?? 0} failed, ${run.testSkipped ?? 0} skipped`,
      );
    }
    if (run.cmdline) lines.push(`command      ${run.cmdline.slice(0, 500)}`);

    const findings = deps.store.listFindings(id).slice(0, 50);
    if (findings.length) {
      lines.push("", "issues:");
      for (const finding of findings) {
        const where = finding.filePath
          ? `${finding.filePath}${finding.line ? `:${finding.line}` : ""}`
          : "";
        lines.push(`  ${finding.severity.padEnd(8)} ${where} ${finding.message}`);
      }
    }
    const failures = deps.store
      .listTests(id)
      .filter((test) => test.status === "failed")
      .slice(0, 50);
    if (failures.length) {
      lines.push("", "failed tests:");
      for (const test of failures) {
        lines.push(
          `  ${test.suite ? `${test.suite}/` : ""}${test.name}${test.failureMessage ? ` — ${test.failureMessage}` : ""}`,
        );
      }
    }
    const recorded = deps.store.countTestsByStatus(id, "recorded");
    if (recorded > 0) {
      lines.push(
        "",
        `${recorded} snapshot baseline(s) were RECORDED, not failed — record mode`,
        "reports a written baseline by failing the test. They are excluded from",
        "the failure count above.",
      );
    }
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  }

  async function run(
    input: { wait: boolean; commandArgs: readonly string[] },
    ctx: CliContext,
  ): Promise<CliResult> {
    const { wait, commandArgs } = input;
    if (commandArgs.length === 0) {
      return {
        exitCode: 1,
        stderr: "Usage: bb xcode run [--wait] -- xcodebuild -scheme App build\n",
      };
    }

    let argv: string[];
    try {
      argv = resolveBuildArgv(commandArgs);
    } catch (error) {
      return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
    }

    let root: string;
    let workingDir: string;
    let scope: ThreadScope;
    let target: Awaited<ReturnType<BuildLauncher["targetFor"]>>;
    try {
      if (ctx.threadId === undefined) {
        return {
          exitCode: 1,
          stderr:
            "Tracked builds require a bb thread so the checkout security boundary can be enforced.\n",
        };
      }
      const resolved = await scopeForInvocation(ctx);
      if (resolved === null) {
        return {
          exitCode: 1,
          stderr: "The invoking checkout does not match this thread, so xcodebuild was not started.\n",
        };
      }
      scope = resolved;
      // The thread's environment decides the machine: a checkout on another
      // enrolled Mac is validated and built there, by its host worker.
      target = await deps.launcher.targetFor(scope);
      root = scope.path;
      workingDir = await deps.launcher.prepare(target, {
        argv,
        root,
        ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
      });
      const machine = target.machineName;
      const approved = await confirm(
        ctx.threadId,
        {
          title: machine ? `Run xcodebuild on ${machine}?` : "Run xcodebuild on the host?",
          facts: [
            ...(machine ? [`Machine: ${machine}`] : []),
            `Checkout: ${root}`,
            `Command: ${argv.join(" ").slice(0, 500)}`,
            `Xcode projects can run build phases, package plugins, compiler plugins, and tests as your user on ${machine ?? "the host"}.`,
          ],
          confirmLabel: "Run xcodebuild",
        },
        ctx.signal,
      );
      if (!approved || ctx.signal?.aborted) {
        return {
          exitCode: 1,
          stderr: "The host xcodebuild run was not confirmed.\n",
        };
      }
    } catch (error) {
      return { exitCode: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
    }
    const started = await deps.launcher.start(
      target,
      { argv, root, workingDir, ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}) },
      scope,
    );
    if (typeof started === "string") return { exitCode: 1, stderr: `${started}\n` };

    if (!wait) {
      const lines =
        target.kind === "remote"
          ? [
              `Build started on ${target.machineName} as ${started.runId}.`,
              "It keeps running if this command disconnects.",
              `Wait for it with: bb xcode wait ${started.runId} (stop it with: bb xcode stop ${started.runId}).`,
              "It also appears in the live row above the composer.",
              "",
              `result bundle (on ${target.machineName}): ${started.bundlePath}`,
            ]
          : [
              "Build started; the background probe will assign its run id.",
              "It keeps running if this command disconnects.",
              "Watch it with: bb xcode status (then stop it with: bb xcode stop <run-id>).",
              "It also appears in the live row above the composer.",
              "",
              `result bundle: ${started.bundlePath}`,
            ];
      return { exitCode: 0, stdout: capOutput(`${lines.join("\n")}\n`) };
    }

    // Waiting never owns the build: if this request disconnects, or the wait
    // runs long, the build carries on and only the watching stops.
    await raceWait(started.completed, MAX_WAIT_MS, ctx.signal);
    const settled = await waitForVerdict(
      deps.store,
      // A build on another Mac is found by its run id: its bundle path names
      // a file on that Mac, and the same path could exist here.
      started.runId !== null ? { runId: started.runId } : { bundlePath: started.bundlePath },
      {
        timeoutMs: 20_000,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      },
    );
    if (!settled) {
      return {
        exitCode: 0,
        stdout: capOutput(
          `Build finished, but no tracked run matched it yet.\nresult bundle: ${started.bundlePath}\n`,
        ),
      };
    }
    const detail = show(settled.id);
    return {
      exitCode: settled.status === "failed" ? 1 : 0,
      stdout: capOutput(detail.stdout ?? `${describeRun(settled, present)}\n`),
    };
  }

  async function waitFor(
    input: { id: string | undefined; timeoutSec: number | undefined },
    ctx: CliContext,
  ): Promise<CliResult> {
    const { id, timeoutSec } = input;
    if (!id) {
      return {
        exitCode: 1,
        stderr: "Usage: bb xcode wait <run-id> [--timeout <seconds>]\n",
      };
    }
    const scope = await scopeForInvocation(ctx);
    if (!mayReadRun(deps.store.getRun(id), scope)) {
      return { exitCode: 1, stderr: `No run with id '${id}'.\n` };
    }
    const timeoutMs =
      timeoutSec !== undefined && Number.isFinite(timeoutSec) && timeoutSec > 0
        ? Math.min(timeoutSec * 1000, MAX_WAIT_MS)
        : MAX_WAIT_MS;

    const settled = await waitForVerdict(
      deps.store,
      { runId: id },
      { timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) },
    );
    if (!settled) return { exitCode: 1, stderr: `No run with id '${id}'.\n` };
    if (settled.status === "running" || settled.status === "finishing") {
      return {
        exitCode: 2,
        stderr: `Timed out after ${Math.round(timeoutMs / 1000)}s; ${settled.id} is still ${settled.status}.\n`,
      };
    }
    const detail = show(settled.id, scope);
    return {
      exitCode: settled.status === "failed" ? 1 : 0,
      stdout: capOutput(detail.stdout ?? `${describeRun(settled, present)}\n`),
    };
  }

  async function stop(
    id: string | undefined,
    ctx: CliContext,
  ): Promise<CliResult> {
    if (!id) return { exitCode: 1, stderr: "Usage: bb xcode stop <run-id>\n" };
    const scope = await scopeForInvocation(ctx);
    const target = deps.store.getRun(id);
    if (!mayReadRun(target, scope)) {
      return { exitCode: 1, stderr: `No run with id '${id}'.\n` };
    }
    if (target.status !== "running" || target.pid === null) {
      return { exitCode: 1, stderr: `Run ${id} is not running.\n` };
    }
    if (target.hostId !== null) {
      if (isHostBuildRun(target)) return stopRemote(target, ctx);
      // Watched, not run: this plugin started nothing there to stop, and it
      // will not signal a process on another Mac it did not start.
      const machine = deps.machineName(target.hostId) ?? target.hostId;
      return {
        exitCode: 1,
        stderr: `Run ${id} is a build this plugin only watches on ${machine}; stop it there (Xcode's Stop button, or Ctrl-C in its terminal).\n`,
      };
    }
    /**
     * Only signal a pid the probe can still see.
     *
     * A row can say `running` while its process is long gone — bb killed
     * mid-build leaves exactly that — and by then the OS may have handed the
     * pid to something else entirely. Checking the live snapshot first means
     * the worst case is refusing to stop a build, not SIGTERMing a stranger.
     */
    const liveActivity = deps.collector
      .getLastActivities()
      .find((activity) => activity.pid === target.pid);
    if (!liveActivity) {
      return {
        exitCode: 1,
        stderr: `Run ${id} claims pid ${target.pid}, but no such Xcode process is running.\n`,
      };
    }
    if (liveActivity.isDaemon) {
      return {
        exitCode: 1,
        stderr: `Run ${id} is running inside Xcode's shared build service; stop it from Xcode instead.\n`,
      };
    }
    if (ctx.threadId === undefined) {
      return {
        exitCode: 1,
        stderr:
          "Stopping a host build requires a bb thread so a person can confirm it.\n",
      };
    }
    const approved = await confirm(
      ctx.threadId,
      {
        title: "Stop this host Xcode build?",
        facts: [
          `Run: ${target.id}`,
          `Process: ${target.pid}`,
          `Checkout: ${target.cwd ?? target.container ?? target.root ?? "unknown"}`,
        ],
        confirmLabel: "Stop build",
      },
      ctx.signal,
    );
    if (!approved || ctx.signal?.aborted) {
      return { exitCode: 1, stderr: `Stopping ${id} was not confirmed.\n` };
    }
    // Re-verify process identity after confirmation so a pid recycled during
    // the prompt window is never signalled.
    const readIdentity = deps.readIdentity ?? readProcessIdentity;
    let identity;
    try {
      identity = await readIdentity(target.pid);
    } catch {
      return {
        exitCode: 1,
        stderr: `Could not verify process ${target.pid} before stopping it.\n`,
      };
    }
    const expectedStart = liveActivity.startedAt ?? target.startedAt;
    if (
      identity === null ||
      identity.command === null ||
      identity.startedAt === null ||
      !/\bxcodebuild\b/.test(identity.command) ||
      Math.abs(identity.startedAt - expectedStart) > START_TIME_TOLERANCE_MS
    ) {
      return {
        exitCode: 1,
        stderr: `Process ${target.pid} is no longer the same xcodebuild process, so it was not signalled.\n`,
      };
    }
    try {
      process.kill(target.pid, "SIGTERM");
    } catch {
      return { exitCode: 1, stderr: `Process ${target.pid} is already gone.\n` };
    }
    return { exitCode: 0, stdout: `Sent SIGTERM to ${target.pid} (${id}).\n` };
  }

  /**
   * Stop a build on another Mac. Its worker proves the pid is still that
   * build (start time + marker) before it signals anything, which is the
   * remote equivalent of the live-snapshot check above.
   */
  async function stopRemote(target: Run, ctx: CliContext): Promise<CliResult> {
    if (ctx.threadId === undefined) {
      return {
        exitCode: 1,
        stderr:
          "Stopping a host build requires a bb thread so a person can confirm it.\n",
      };
    }
    const machine = deps.machineName(target.hostId!) ?? target.hostId!;
    const approved = await confirm(
      ctx.threadId,
      {
        title: `Stop this Xcode build on ${machine}?`,
        facts: [
          `Run: ${target.id}`,
          `Machine: ${machine}`,
          `Process: ${target.pid}`,
          `Checkout: ${target.cwd ?? target.container ?? target.root ?? "unknown"}`,
        ],
        confirmLabel: "Stop build",
      },
      ctx.signal,
    );
    if (!approved || ctx.signal?.aborted) {
      return { exitCode: 1, stderr: `Stopping ${target.id} was not confirmed.\n` };
    }
    const result = await deps.launcher.stopRemote(target);
    return result.stopped
      ? { exitCode: 0, stdout: `${result.message}\n` }
      : { exitCode: 1, stderr: `${result.message}\n` };
  }

  async function shim(action: string): Promise<CliResult> {
    const paths = shimPaths(deps.dataDir);
    switch (action) {
      case "install": {
        await installShim(deps.dataDir);
        deps.onShimStateKnown(true);
        return {
          exitCode: 0,
          stdout:
            `Shim installed at ${paths.script}\n\n` +
            `Add to your shell profile, then restart your shell:\n\n` +
            `  ${pathExportLine(paths.binDir)}\n\n` +
            `Every xcodebuild build/test then records a result bundle and this\n` +
            `plugin reports real pass/fail. Queries pass through untouched.\n`,
        };
      }
      case "uninstall": {
        const removed = await uninstallShim(deps.dataDir);
        deps.onShimStateKnown(false);
        return {
          exitCode: 0,
          stdout: removed
            ? "Shim removed. Drop the PATH line from your profile.\n"
            : "Shim was not installed.\n",
        };
      }
      default: {
        const installed = await isShimInstalled(deps.dataDir);
        deps.onShimStateKnown(installed);
        const active = (process.env.PATH ?? "").includes(paths.binDir);
        const lines = [
          `installed  ${installed ? "yes" : "no"}`,
          `on PATH    ${active ? "yes" : "no (add the export line and restart your shell)"}`,
          `script     ${paths.script}`,
          `bundles    ${paths.bundleDir}`,
        ];
        if (!installed) {
          lines.push(
            "",
            "Xcode writes no build log for CLI builds; pass/fail is only",
            "recoverable from a result bundle. Install with: bb xcode shim install",
          );
        }
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      }
    }
  }

  const statusCmd = cliCommand({
    summary: "What Xcode is doing right now",
    async run(_input, ctx: PluginCliContext): Promise<CliResult> {
      deps.refreshProjectNames();
      const scope = await scopeForInvocation(ctx);
      const open = deps.store
        .listUnresolved()
        .filter((entry) => mayReadRun(entry, scope));
      if (open.length === 0) {
        const last = scope === undefined
          ? deps.store.listRuns({ limit: 1 })[0]
          : scope
            ? deps.store.listRuns({ limit: 1, scope })[0]
            : undefined;
        return {
          exitCode: 0,
          stdout: `No Xcode activity running.${last ? `\nLast: ${describeRun(last, present)}` : ""}\n`,
        };
      }
      return {
        exitCode: 0,
        stdout: `${open.length} active:\n${open.map((entry) => describeRun(entry, present)).join("\n")}\n`,
      };
    },
  });

  const commands: Record<string, PluginCliCommand> = {
    status: statusCmd,
    runs: cliCommand({
      summary: "Recent builds and test runs",
      options: {
        project: { type: "string", description: "Filter by project id." },
        kind: {
          type: "enum",
          values: ["build", "test", "archive", "analyze", "index", "package", "unknown"] as const,
          description: "Filter by run kind.",
        },
        limit: {
          type: "integer",
          min: 1,
          max: 100,
          default: 25,
          description: "Maximum runs to show.",
        },
      },
      async run({ options }, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        const scope = await scopeForInvocation(ctx);
        const rows = scope === null
          ? []
          : deps.store.listRuns({
              projectId: options.project ?? null,
              kind: options.kind,
              limit: options.limit,
              ...(scope ? { scope } : {}),
            });
        return {
          exitCode: 0,
          stdout: rows.length
            ? `${rows.map((entry) => describeRun(entry, present)).join("\n")}\n`
            : "No runs recorded yet.\n",
        };
      },
    }),
    show: cliCommand({
      summary: "Detail for one run",
      positionals: [{ name: "runId", description: "Run id to inspect" }],
      async run({ positionals }, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        const scope = await scopeForInvocation(ctx);
        return show(positionals.runId, scope);
      },
    }),
    roots: cliCommand({
      summary: "Discovered DerivedData roots",
      async run(_input, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        const scope = await scopeForInvocation(ctx);
        const roots = deps.store.listRoots().filter((root) =>
          scope === undefined
            ? true
            : scope !== null &&
              scope.projectId !== null &&
              root.projectId === scope.projectId,
        );
        if (!roots.length) {
          return {
            exitCode: 0,
            stdout:
              "No DerivedData roots yet; they are learned from running builds.\n",
          };
        }
        const lines = roots.map(
          (root) =>
            `${root.discoveredVia.padEnd(13)} ${
              root.projectId
                ? (deps.projectName(root.projectId) ?? root.projectId)
                : "—"
            }`.padEnd(32) + root.path,
        );
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      },
    }),
    run: cliCommand({
      summary: "Start xcodebuild with live tracking, detached from this command",
      options: {
        wait: {
          type: "boolean",
          description: "Wait for the build to finish and print its verdict.",
        },
      },
      positionals: [
        { name: "command", description: "xcodebuild command arguments", variadic: true },
      ],
      passthrough: true,
      async run({ options, positionals, passthrough }, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        const commandArgs = [...positionals.command, ...passthrough];
        return run({ wait: Boolean(options.wait), commandArgs }, ctx);
      },
    }),
    wait: cliCommand({
      summary: "Block until a tracked run reports its verdict",
      options: {
        timeout: {
          type: "integer",
          min: 1,
          max: Math.floor(MAX_WAIT_MS / 1000),
          description: "Maximum seconds to wait.",
        },
      },
      positionals: [{ name: "runId", description: "Run id to wait for" }],
      async run({ options, positionals }, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        return waitFor({ id: positionals.runId, timeoutSec: options.timeout }, ctx);
      },
    }),
    stop: cliCommand({
      summary: "Stop a running tracked build",
      positionals: [{ name: "runId", description: "Run id to stop" }],
      async run({ positionals }, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        return stop(positionals.runId, ctx);
      },
    }),
    shim: cliCommand({
      summary: "PATH shim so every xcodebuild records real pass/fail",
      positionals: [{ name: "action", description: "status, install, or uninstall" }],
      async run({ positionals }, ctx: PluginCliContext): Promise<CliResult> {
        deps.refreshProjectNames();
        const action = positionals.action ?? "status";
        if ((action === "install" || action === "uninstall") && ctx.threadId === undefined) {
          return {
            exitCode: 1,
            stderr:
              "Shim changes require a bb thread so a person can confirm them.\n",
          };
        }
        if (action === "install" || action === "uninstall") {
          if ((await scopeForInvocation(ctx)) === null) {
            return {
              exitCode: 1,
              stderr: "The invoking checkout does not match this thread, so the host shim was not changed.\n",
            };
          }
          const approved = await confirm(
            ctx.threadId!,
            {
              title:
                action === "install"
                  ? "Install the host-wide xcodebuild shim?"
                  : "Remove the host-wide xcodebuild shim?",
              facts:
                action === "install"
                  ? [
                      "This writes a wrapper into the Xcode plugin data directory.",
                      "It affects xcodebuild only after you add the shown directory to PATH.",
                    ]
                  : [
                      "This removes the wrapper from the Xcode plugin data directory.",
                      "Existing builds keep running, but new shell builds will no longer be wrapped.",
                    ],
              confirmLabel:
                action === "install" ? "Install shim" : "Remove shim",
            },
            ctx.signal,
          );
          if (!approved || ctx.signal?.aborted) {
            return {
              exitCode: 1,
              stderr: `Shim ${action} was not confirmed.\n`,
            };
          }
        }
        return shim(action);
      },
    }),
  };

  const defined = defineCli({
    name: "xcode",
    summary: "Track Xcode builds and tests",
    root: statusCmd,
    commands,
    usageErrorExitCode: 1,
  });

  return {
    show,
    commands,
    async dispatch(argv: string[], ctx: CliContext): Promise<CliResult> {
      return defined.run(normalizeRunArgv(argv), ctx as PluginCliContext);
    },
  };
}

/**
 * Preserve `bb xcode run [--wait] xcodebuild -scheme App build` without
 * requiring an explicit `--` separator before flags meant for `xcodebuild`.
 */
export function normalizeRunArgv(argv: readonly string[]): string[] {
  if (argv[0] !== "run" || argv.includes("--")) return [...argv];
  let index = 1;
  while (index < argv.length) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") return [...argv];
    if (token === "--wait") {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) return [...argv];
    return [...argv.slice(0, index), "--", ...argv.slice(index)];
  }
  return [...argv];
}

/**
 * Compose the single `bb xcode` CLI registration from the tracker and simulator
 * command tables, preserving `sim`/`sims` group help, alias normalization, and
 * unavailable-simulator messaging regardless of trailing flags.
 */
export function buildMergedCli(
  buildCommands: Record<string, PluginCliCommand>,
  simCommands: Record<string, PluginCliCommand> | null,
) {
  const mergedCommands: Record<string, PluginCliCommand> = {
    ...buildCommands,
  };
  if (simCommands !== null) {
    for (const [verb, cmd] of Object.entries(simCommands)) {
      const verbAliases = (cmd.aliases ?? []).flatMap((alias) => [
        `sim ${alias}`,
        `sims ${alias}`,
      ]);
      mergedCommands[`sim ${verb}`] = {
        ...cmd,
        aliases: [`sims ${verb}`, ...verbAliases],
      };
    }
  } else {
    mergedCommands.sim = cliCommand({
      summary: "Look at, and touch, an iOS simulator",
      aliases: ["sims"],
      positionals: [
        { name: "args", description: "Simulator subcommand", variadic: true },
      ],
      run() {
        return {
          exitCode: 1,
          stderr: "Simulators are not available on this server.\n",
        };
      },
    });
  }

  const defined = defineCli({
    name: "xcode",
    summary: "Track Xcode builds and tests, and drive the simulators they run on",
    root: buildCommands.status,
    commands: mergedCommands,
    usageErrorExitCode: 1,
  });

  return {
    ...defined,
    async run(argv: string[], ctx: PluginCliContext): Promise<CliResult> {
      const first = argv[0];
      const second = argv[1];
      if (first === "sim" || first === "sims") {
        if (simCommands === null) {
          return {
            exitCode: 1,
            stderr: "Simulators are not available on this server.\n",
          };
        }
        if (argv.length === 1) {
          return defined.run(["sim", "--help"], ctx);
        }
        if (first === "sims") {
          return defined.run(["sim", ...argv.slice(1)], ctx);
        }
      } else if (first === "help" && (second === "sim" || second === "sims")) {
        if (simCommands === null) {
          return {
            exitCode: 1,
            stderr: "Simulators are not available on this server.\n",
          };
        }
        if (second === "sims") {
          return defined.run(["help", "sim", ...argv.slice(2)], ctx);
        }
      }
      return defined.run(normalizeRunArgv(argv), ctx);
    },
  };
}

export function capOutput(text: string): string {
  return Buffer.byteLength(text, "utf8") <= PLUGIN_CLI_OUTPUT_MAX_BYTES - 1024
    ? text
    : `${text.slice(0, 200_000)}\n… truncated …\n`;
}

/**
 * Compare cwd against the scope root.
 *
 * Remote checkouts do not live on this Mac's disk, so they compare lexically
 * with POSIX normalization. Local checkouts resolve through `realpath` so
 * symlink aliases match and broken/looping symlinks fail closed instead of
 * falling back to lexical comparison against a real checkout.
 */
async function resolveScopePair(
  rawCwd: string,
  rawRoot: string,
  isRemote: boolean,
): Promise<{ cwd: string; root: string } | null> {
  if (isRemote) {
    return { cwd: posix.resolve(rawCwd), root: posix.resolve(rawRoot) };
  }
  const resolvedCwd = resolve(rawCwd);
  const resolvedRoot = resolve(rawRoot);
  const [cwdResult, rootResult] = await Promise.all([
    tryRealpath(resolvedCwd),
    tryRealpath(resolvedRoot),
  ]);
  if (cwdResult.kind === "error" || rootResult.kind === "error") return null;
  if (rootResult.kind === "ok") {
    return cwdResult.kind === "ok" ? { cwd: cwdResult.path, root: rootResult.path } : null;
  }
  // Both paths are absent on disk (e.g., synthetic fixtures in unit tests).
  return cwdResult.kind === "enoent" ? { cwd: resolvedCwd, root: resolvedRoot } : null;
}

async function tryRealpath(
  path: string,
): Promise<{ kind: "ok"; path: string } | { kind: "enoent" } | { kind: "error" }> {
  try {
    return { kind: "ok", path: await realpath(path) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "enoent" }
      : { kind: "error" };
  }
}

async function raceWait(
  completed: Promise<unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    await Promise.race([
      completed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
        if (signal) {
          onAbort = () => resolve();
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
