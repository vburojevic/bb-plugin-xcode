/**
 * The reconciler — the single writer.
 *
 * Sources (process probe, log-store manifests, result bundles) are reduced to
 * plain observations; this engine folds them into the store under one set of
 * rules. Nothing else writes runs, which is precisely what v1 lacked: with
 * three writers and a correlator, every source could contradict another.
 *
 * The rules live in `model.ts` (rank lattice, monotonic lifecycle). This file
 * applies them.
 */

import {
  FINISHING_TIMEOUT_MS,
  isSnapshotRecording,
  RANK,
  type Run,
  type RunKind,
  type RunStatus,
  VERDICT_STATUSES,
  statusTransitionAllowed,
} from "./model";
import { isHostBuildRun, type Store } from "./store";
import type { LiveActivity, ServicePresence } from "./types";
import type { BuildResults, TestResults } from "./types";
import type { BackgroundCommandOutcome } from "./thread-outcome";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { MAX_ACTION_AGE_MS, parseTestBundleName } from "./xcode-actions";

/**
 * Consecutive probe misses before a running process is considered gone.
 * One skipped `ps` sample must never end a run (the v1 flicker bug).
 */
export const MISSES_BEFORE_FINISHING = 3;

/** Window for matching an outcome artifact to a run, either side. */
export const MATCH_SLACK_MS = 90_000;

/**
 * How far before its launcher's own start a run may begin and still count as
 * launched by it. Process start times come from `ps` etime, which is only
 * second-resolution, so a build that really did start after the command can
 * read as a shade earlier.
 */
export const LAUNCH_SLACK_MS = 5_000;

/**
 * Commands that WATCH a build rather than run one. Their exit status describes
 * the poll loop and must never become a build's verdict — the shapes here are
 * taken from real agent transcripts (`until ! bb xcode status …; do sleep 5;
 * done`, `until pgrep -f xcodebuild; …`).
 */
const WATCHER_RE =
  /\b(?:until|while)\s|\bpgrep\b|\bpkill\b|\bbb\s+xcode\s+(?:status|show|runs|stop)\b|\bsleep\s+\d/i;

/**
 * Commands that plausibly LAUNCH one. Deliberately broad — agents build via
 * bare xcodebuild, wrapper scripts, make, swift, fastlane and xcrun — because
 * the temporal containment check is what does the real narrowing. Its only job
 * is to keep an unrelated long-running command (a dev server, a watch task)
 * from adopting a build that happened to run inside it.
 */
const BUILDER_RE =
  /\bxcodebuild(?:mcp)?\b|\bbb\s+xcode\s+run\b|\.sh\b|\bmake\b|\bswift\s+(?:build|test)\b|\bfastlane\b|\bxcrun\b/i;

/** A command whose exit code is allowed to speak for a build's outcome. */
export function looksLikeBuildLauncher(command: string): boolean {
  return BUILDER_RE.test(command) && !WATCHER_RE.test(command);
}

export interface EngineHooks {
  /**
   * Resolve which bb project owns a path, most specific wins. `hostId` is the
   * machine the path is on (null: this one); a path means nothing elsewhere.
   */
  projectFor(
    signals: {
      root?: string | null;
      cwd?: string | null;
      container?: string | null;
    },
    hostId: string | null,
  ): string | null;
  /** Resolve which bb thread's environment, on that machine, contains a path. */
  threadFor(
    signals: {
      root?: string | null;
      cwd?: string | null;
      container?: string | null;
    },
    hostId: string | null,
  ): string | null;
  /** Notify the host when a newly observed process becomes a tracked run. */
  onRunStarted?(run: Run): void;
  log(message: string): void;
}

/**
 * How far an observed start time may sit from the start time of the run we
 * adopted for that pid and still be the same process.
 *
 * `ps etime` has whole-second resolution and `startedAt` is derived as
 * `now - elapsed`, so the same process reports a start time that jitters by a
 * second or so between samples. Ten seconds is far beyond that jitter and far
 * below any plausible pid recycle, which always happens after a restart.
 */
export const ADOPTION_SLACK_MS = 10_000;

/** Two actions starting this close are one (a test action's bundle, then its build). */
const ACTION_SLACK_MS = 5_000;

/**
 * A `running` row older than this cannot be believed.
 *
 * Nothing should reach it — the miss counter retires a process that stops
 * being observed, and the identity check below retires one whose pid was
 * reused. It is the backstop for whatever comes next, because the one state
 * this plugin must never present is a build that has been "running" for a day.
 */
export const RUNNING_MAX_AGE_MS = 12 * 3_600_000;

/**
 * How recently a sweep must have found a run's bundle still being written for
 * the run to be held out of `ended`: a few sweeps' worth.
 */
const AWAITING_FRESH_MS = 90_000;

interface LiveEntry {
  runId: string;
  /** The machine whose process table this pid is in; null for this one. */
  hostId: string | null;
  pid: number;
  /**
   * What the run was building: its DerivedData root and workspace. Xcode.app's
   * build service keeps its pid from one build to the next, so for it a
   * change of these is a new build.
   */
  root: string | null;
  container: string | null;
  /** For a build service: when the Xcode action it serves began. */
  actionStartedAt?: number | null;
  /**
   * When the run began as far as it knows: its row's start. Its action, once
   * named, cannot have begun after it — the run was already that action when
   * it was first seen — so an action that did is the next one.
   */
  runStartedAt: number;
  /** The result bundle the run is known to write, once it is. */
  bundlePath?: string | null;
  misses: number;
  lastSeenAt: number;
  /**
   * The start time this pid is expected to report, set only when the entry was
   * adopted from the store at hydrate rather than observed directly.
   *
   * A pid is a stable identity *within* one instance's lifetime, because the
   * tracker drops a pid the moment it leaves the snapshot. Across a restart it
   * is not: a run left `running` by a killed bb server keeps its pid in the
   * store, and macOS hands pids out again. Re-adopting blind meant the first
   * unrelated process to land on that pid kept the old run alive forever —
   * `hasOpenRuns` stayed true, so the 30s sweep became a 4s sweep for the life
   * of the process — while the build that was actually running never got a row
   * at all. Cleared once the identity is confirmed.
   */
  expectedStartedAt?: number;
  /**
   * This run has been observed doing something more than preparing. Latches
   * on, and is what stops `preparing` being reported again on the way out.
   */
  sawWork?: boolean;
}

/**
 * A live process's identity: its pid, on its machine.
 *
 * A pid alone stopped being enough once other Macs' process tables were folded
 * in: two Macs hand out the same numbers, and keyed by pid, one Mac's build
 * would have adopted — or retired — the other's.
 */
function liveKey(hostId: string | null, pid: number): string {
  return `${hostId ?? ""}#${pid}`;
}

/**
 * A process-observed run's id. This machine's keep the form they always had;
 * another Mac's carry its host, because the same pid can start in the same
 * second on two Macs.
 */
export function observedRunId(hostId: string | null, pid: number, startedAt: number): string {
  const seconds = Math.round(startedAt / 1000);
  return hostId === null ? `r:${pid}:${seconds}` : `r:${hostId}:${pid}:${seconds}`;
}

/** Is a build service now serving another root or workspace than its run's? */
function switchedBuild(
  entry: Pick<LiveEntry, "root" | "container" | "actionStartedAt" | "bundlePath" | "runStartedAt">,
  activity: LiveActivity,
): boolean {
  // Another test action: every one writes a bundle of its own.
  const bundle = activity.resultBundlePath;
  if (bundle !== null && entry.bundlePath && bundle !== entry.bundlePath) return true;
  // Another action began: back to back in one workspace, with no quiet
  // snapshot between them to end the first.
  const began = activity.actionStartedAt ?? null;
  const was = entry.actionStartedAt ?? null;
  if (began !== null && was !== null && Math.abs(began - was) > ACTION_SLACK_MS) return true;
  // A run that has not learned its action's start yet — first seen through
  // children alone, or adopted after a restart with nothing on disk to name
  // it — still knows when it was already running. An action that began after
  // that is not its own, whichever snapshot shows it first. (Should Xcode
  // name a build's journal only after its first compilers are seen, one
  // build reads as two runs; never two builds as one.)
  if (began !== null && was === null && began > entry.runStartedAt + ACTION_SLACK_MS) return true;
  const root = activity.derivedDataPath ?? activity.roots[0] ?? null;
  if (entry.root !== null && root !== null) return !activity.roots.includes(entry.root) && root !== entry.root;
  if (entry.container !== null && activity.container !== null) {
    return entry.container !== activity.container;
  }
  return false;
}

/**
 * Is the process in a snapshot the one a run adopted at boot was started by?
 *
 * An `xcodebuild` must report the start time the run recorded. Xcode.app's
 * build service cannot: the run started when the service picked up work, long
 * after the service itself started. What a recycled pid cannot do is predate
 * the run — a process that took over the number after a restart started after
 * the build did — so for the service that is the test.
 */
function sameProcess(activity: LiveActivity, expectedStartedAt: number): boolean {
  if (activity.isDaemon) return activity.startedAt <= expectedStartedAt + ADOPTION_SLACK_MS;
  return Math.abs(activity.startedAt - expectedStartedAt) <= ADOPTION_SLACK_MS;
}

export class Engine {
  /** Keyed by `liveKey` — the probe's identity for a live activity. */
  private readonly live = new Map<string, LiveEntry>();
  /**
   * The build services each machine's last answered snapshot saw alive (key:
   * host id, "" for this one); a machine missing or null is not known.
   */
  private readonly presence = new Map<string, readonly ServicePresence[] | null>();
  /**
   * Runs whose bundle the last sweeps found still being written while their
   * service lived, with when that was last seen.
   */
  private readonly awaiting = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly hooks: EngineHooks,
  ) {}

  /**
   * Re-adopt unresolved runs after a reload instead of killing them.
   *
   * Adoption is provisional: the pid is remembered together with the start
   * time it must report to prove it is still the same process. See
   * `LiveEntry.expectedStartedAt`.
   */
  hydrate(now: number): void {
    for (const run of this.store.listUnresolved()) {
      // A tracked build on another Mac is `src/remote.ts`'s to settle; no
      // process table speaks for it. A watched one is adopted under its own
      // Mac, so only that Mac's snapshots can confirm or retire it.
      if (isHostBuildRun(run)) continue;
      // An Xcode.app action left `finishing` by a stretch it could not be
      // seen through, its bundle still to come: held as the sweeps held it,
      // until its machine has answered again and the sweeps can say.
      if (
        run.status === "finishing" &&
        run.bundlePath !== null &&
        isBuildServiceCommand(run.cmdline) &&
        now - run.startedAt < MAX_ACTION_AGE_MS
      ) {
        this.awaiting.set(run.id, now);
      }
      if (run.status === "running" && run.pid !== null) {
        this.live.set(liveKey(run.hostId, run.pid), {
          runId: run.id,
          hostId: run.hostId,
          pid: run.pid,
          root: run.root,
          container: run.container,
          // A test action's bundle names the second it began: the identity
          // the next action is told apart by survives a restart with it.
          actionStartedAt: isBuildServiceCommand(run.cmdline)
            ? (parseTestBundleName(basename(run.bundlePath ?? ""))?.startedAt ?? null)
            : null,
          bundlePath: run.bundlePath,
          runStartedAt: run.startedAt,
          misses: 0,
          lastSeenAt: now,
          expectedStartedAt: run.startedAt,
          // A run that predates this instance has a history we do not have, so
          // it never gets to claim `preparing`. Observed live: a fresh engine
          // adopting a test run mid-flight reported "preparing" for a minute
          // straight, because the sample it happened to start on was a lull
          // between targets and nothing had latched `sawWork` yet.
          sawWork: true,
        });
      }
    }
  }

  /**
   * What one machine's last answered snapshot saw of its build services.
   * Kept until the next answer: a machine out of reach is no evidence that
   * a process there has gone.
   */
  notePresence(hostId: string | null, services: readonly ServicePresence[] | null): void {
    this.presence.set(hostId ?? "", services);
  }

  /**
   * Is the build service that ran this run still alive on its machine, by
   * the last snapshot there? False when that is not known, or the pid now
   * belongs to a process started after the run began.
   */
  producerAlive(run: Pick<Run, "hostId" | "pid" | "startedAt">): boolean {
    const present = this.presence.get(run.hostId ?? "") ?? null;
    if (present === null || run.pid === null) return false;
    return present.some(
      (service) =>
        service.pid === run.pid &&
        (service.startedAt === null || service.startedAt <= run.startedAt + ADOPTION_SLACK_MS),
    );
  }

  /**
   * The bundle sweep found this run's bundle still being written, and the
   * service that writes it alive. See `awaitingBundle`.
   */
  noteAwaitingBundle(runId: string, now: number): void {
    this.awaiting.set(runId, now);
  }

  /**
   * An Xcode.app action left `running` because it could not be seen, whose
   * bundle the sweeps keep finding unfinished while its service lives: still
   * going, as far as anything can tell, so not yet `ended`. Lapses as soon as
   * the sweeps stop saying so — the bundle was finalized (it is read, or
   * cannot be here), or the service went — and is bounded by how long an
   * action can be believed to last.
   */
  private awaitingBundle(run: Run, now: number): boolean {
    const at = this.awaiting.get(run.id);
    if (at === undefined) return false;
    if (now - at > AWAITING_FRESH_MS || now - run.startedAt >= MAX_ACTION_AGE_MS) {
      this.awaiting.delete(run.id);
      return false;
    }
    // Restored at boot, and its machine has not answered since: nothing yet
    // says its service has gone.
    if (!this.presence.has(run.hostId ?? "")) return true;
    return this.producerAlive(run);
  }

  /**
   * True while anything is running or awaiting its verdict, on one machine
   * (null: this one).
   */
  hasOpenRuns(hostId: string | null = null): boolean {
    return this.store.hasUnresolved(hostId);
  }

  liveWorkerCount(runId: string, activities: readonly LiveActivity[]): number | null {
    return this.liveActivity(runId, activities)?.workerCount ?? null;
  }

  /**
   * The phase a surface should SHOW, which is not always the phase observed.
   *
   * "A build service with no workers" is what `preparing` is derived from, and
   * that snapshot looks identical before the first compiler spawns and after
   * the last one exits. Only the first is preparing; the second is a build
   * between phases or on its way out. Once this run has been seen doing real
   * work, the claim is withdrawn rather than restated — the row goes back to
   * showing elapsed time, which is honest about not knowing.
   */
  livePhase(
    runId: string,
    activity: LiveActivity | null,
  ): LiveActivity["phase"] {
    const phase = activity?.phase ?? null;
    if (phase !== "preparing") return phase;
    for (const entry of this.live.values()) {
      if (entry.runId === runId && entry.sawWork) return null;
    }
    return phase;
  }

  /**
   * The live process snapshot backing a run, for phase and current file.
   * `activities` is the latest snapshot of the run's own machine.
   */
  liveActivity(
    runId: string,
    activities: readonly LiveActivity[],
  ): LiveActivity | null {
    for (const entry of this.live.values()) {
      if (entry.runId !== runId) continue;
      return activities.find((a) => a.pid === entry.pid) ?? null;
    }
    return null;
  }

  /** Forget the live process behind a run that has been settled. */
  private dropLive(runId: string): void {
    for (const [key, entry] of this.live) {
      if (entry.runId === runId) this.live.delete(key);
    }
  }

  // ------------------------------------------------------------- probe fold

  /**
   * Fold one machine's probe snapshot (`hostId` null: this machine). Returns
   * true when persisted state changed.
   *
   * A snapshot is complete for its own machine only: a pid missing from it
   * ends a run on that machine and nowhere else. Each Mac is folded on its
   * own, at its own pace, and a slow or unreachable one simply sends nothing.
   */
  foldSnapshot(
    activities: readonly LiveActivity[],
    now: number,
    hostId: string | null = null,
  ): boolean {
    let changed = false;
    const seenKeys = new Set<string>();

    for (const activity of activities) {
      const key = liveKey(hostId, activity.pid);
      seenKeys.add(key);
      const tracked = this.live.get(key);
      if (tracked) {
        // A provisionally adopted pid has to prove it is still the process the
        // stored run described. A mismatch means the pid was recycled while
        // this plugin was down: retire the orphan and let the loop fall
        // through to mint a run for the build that is genuinely there.
        const expected = tracked.expectedStartedAt;
        if (expected !== undefined && !sameProcess(activity, expected)) {
          this.live.delete(key);
          this.retire(tracked, now, "pid reused across a restart");
          changed = true;
        } else if (activity.isDaemon && switchedBuild(tracked, activity)) {
          // The same build service, now building another workspace: the build
          // it was serving is over, however briefly it went quiet (or however
          // long the Mac was out of reach) in between.
          this.live.delete(key);
          this.retire(tracked, now, "the build service moved to another workspace");
          changed = true;
        } else {
          // Identity confirmed; it is an ordinary tracked pid from here on.
          delete tracked.expectedStartedAt;
          tracked.misses = 0;
          tracked.lastSeenAt = now;
          if (this.learn(tracked, activity, hostId)) changed = true;
          if (activity.phase && activity.phase !== "preparing") {
            tracked.sawWork = true;
          }
          continue;
        }
      }

      const root = activity.derivedDataPath ?? activity.roots[0] ?? null;
      /**
       * When this build began, as far as anyone can tell.
       *
       * For `xcodebuild` that is the process's own start. Xcode.app's build
       * service is different: it stays resident for the whole Xcode session
       * and serves build after build, so its start time is when Xcode was
       * opened. Used as the run's start, a build began hours ago; used in the
       * run's id, every build after the first in a session minted the id the
       * first one already had, and was silently dropped. The service shows up
       * here only while it has work, so the first sighting is the start.
       */
      const startedAt = activity.isDaemon
        ? (activity.actionStartedAt ?? Math.max(now, activity.startedAt))
        : activity.startedAt;
      const id = observedRunId(hostId, activity.pid, startedAt);
      // The same process — or the same Xcode action — as a run already
      // stored: it is that run seen again, not a new one.
      const known = this.store.getRun(id);
      if (known) {
        if (this.resume(known, key, activity, now, hostId)) changed = true;
        continue;
      }
      const run: Run = {
        id,
        status: "running",
        statusRank: RANK.observed,
        kind: activity.kind,
        scheme: activity.scheme,
        container: activity.container,
        configuration: activity.configuration,
        destination: activity.destination,
        projectId: this.hooks.projectFor(
          {
            root,
            cwd: activity.cwd,
            container: activity.container,
          },
          hostId,
        ),
        root,
        cwd: activity.cwd,
        pid: activity.pid,
        cmdline: activity.args.slice(0, 4000),
        startedAt,
        endedAt: null,
        errorCount: 0,
        warningCount: 0,
        analyzerCount: 0,
        testTotal: null,
        testFailed: null,
        testSkipped: null,
        bundlePath: activity.resultBundlePath,
        detailed: false,
        branch: activity.branch ?? null,
        worktree: activity.worktree ?? null,
        threadId: this.hooks.threadFor(
          {
            root,
            cwd: activity.cwd,
            container: activity.container,
          },
          hostId,
        ),
        // The machine whose process table this came from.
        hostId,
      };
      this.store.insertRun(run);
      this.live.set(key, {
        runId: run.id,
        hostId,
        pid: activity.pid,
        root,
        container: activity.container,
        actionStartedAt: activity.actionStartedAt ?? null,
        bundlePath: activity.resultBundlePath,
        runStartedAt: startedAt,
        misses: 0,
        lastSeenAt: now,
        sawWork: Boolean(activity.phase && activity.phase !== "preparing"),
      });
      this.hooks.log(`run started: ${run.kind} ${run.scheme ?? "?"} (${run.id})`);
      this.hooks.onRunStarted?.(run);
      changed = true;
    }

    // Hysteresis: only repeated absence moves a run to `finishing`, and the
    // end time is when the process was last SEEN — our detection grace is
    // never billed to the build.
    for (const [key, entry] of this.live) {
      if (entry.hostId !== hostId || seenKeys.has(key)) continue;
      entry.misses += 1;
      if (entry.misses < MISSES_BEFORE_FINISHING) continue;

      this.live.delete(key);
      if (this.retire(entry, now)) changed = true;
    }

    return changed;
  }

  /**
   * A stored run's process or action, showing again after it was taken out
   * of `running`.
   *
   * Leaving `running` is only ever inferred: a process missing from three
   * snapshots. For Xcode.app's service that is often a stretch in which its
   * build could not be seen, not one in which it stopped — and when it is
   * seen again, with the same identity, it is the same run, back to
   * `running`. Only an outcome stated by evidence (a log entry, a bundle)
   * closes a run for good; such a run is not followed again.
   */
  private resume(
    run: Run,
    key: string,
    activity: LiveActivity,
    now: number,
    hostId: string | null,
  ): boolean {
    if (run.statusRank > RANK.observed) return false;
    // Retired for running longer than can be believed: not brought back to
    // be retired again on the next tick.
    if (now - run.startedAt >= RUNNING_MAX_AGE_MS) return false;
    let changed = false;
    if (run.status !== "running") {
      this.hooks.log(`run resumed: ${run.id} (was ${run.status})`);
      run.status = "running";
      run.endedAt = null;
      this.store.updateRun(run);
      changed = true;
    }
    const entry: LiveEntry = {
      runId: run.id,
      hostId,
      pid: activity.pid,
      root: run.root,
      container: run.container,
      actionStartedAt: activity.actionStartedAt ?? null,
      bundlePath: run.bundlePath,
      runStartedAt: run.startedAt,
      misses: 0,
      lastSeenAt: now,
      sawWork: true,
    };
    this.live.set(key, entry);
    if (this.learn(entry, activity, hostId)) changed = true;
    return changed;
  }

  /**
   * What a later snapshot of a run's process knows that its first did not.
   *
   * Xcode.app's build service is often first seen through children that name
   * no project — SDK modules compiled before any of the project's — and only
   * a few probes later through its action on disk: the action's start, its
   * bundle, its root and so its workspace. All of it is kept the moment it
   * arrives: the start and bundle tell the next action from this one, and
   * the root and workspace put the run on its project and thread while it is
   * still running. Only what is missing is filled; nothing known is replaced.
   */
  private learn(tracked: LiveEntry, activity: LiveActivity, hostId: string | null): boolean {
    tracked.actionStartedAt ??= activity.actionStartedAt ?? null;
    const root = activity.derivedDataPath ?? activity.roots[0] ?? null;
    const bundle = !tracked.bundlePath ? activity.resultBundlePath : null;
    const newRoot = tracked.root === null ? root : null;
    const newContainer = tracked.container === null ? activity.container : null;
    if (!bundle && !newRoot && !newContainer) return false;
    tracked.bundlePath ||= bundle;
    tracked.root ??= newRoot;
    tracked.container ??= newContainer;

    const run = this.store.getRun(tracked.runId);
    if (!run) return false;
    let changed = false;
    // A test action's bundle can be named after the run began: claim it, so
    // its verdict is read from that bundle when the action ends.
    if (bundle && run.bundlePath === null) {
      run.bundlePath = bundle;
      if (activity.kind === "test") run.kind = "test";
      run.scheme ??= activity.scheme;
      changed = true;
    }
    if ((newRoot && run.root === null) || (newContainer && run.container === null)) {
      run.root ??= newRoot;
      run.container ??= newContainer;
      run.cwd ??= activity.cwd;
      run.branch ??= activity.branch ?? null;
      run.worktree ??= activity.worktree ?? null;
      const signals = { root: run.root, cwd: run.cwd, container: run.container };
      run.projectId ??= this.hooks.projectFor(signals, hostId);
      run.threadId ??= this.hooks.threadFor(signals, hostId);
      changed = true;
    }
    if (changed) this.store.updateRun(run);
    return changed;
  }

  /**
   * Move a run out of `running` because its process is no longer there.
   *
   * The end time is when the process was last SEEN, never "now", so the
   * detection grace is not billed to the build. For a run orphaned by a
   * restart that moment is the boot, which is the latest instant anything can
   * honestly vouch for.
   */
  private retire(entry: LiveEntry, now: number, why?: string): boolean {
    const run = this.store.getRun(entry.runId);
    if (!run) return false;
    if (
      !statusTransitionAllowed(
        { status: run.status, rank: run.statusRank },
        { status: "finishing", rank: RANK.observed },
      )
    ) {
      return false;
    }
    run.status = "finishing";
    run.statusRank = RANK.observed;
    run.endedAt ??= Math.min(entry.lastSeenAt, now);
    // An Xcode.app build-service action with a bundle still being written
    // should not expire on the very same probe tick under load before the
    // bundle sweep has had a chance to check it (mirrors `hydrate`).
    if (
      run.bundlePath !== null &&
      isBuildServiceCommand(run.cmdline) &&
      now - run.startedAt < MAX_ACTION_AGE_MS &&
      this.producerAlive(run)
    ) {
      this.awaiting.set(run.id, now);
    }
    this.store.updateRun(run);
    this.hooks.log(`run finishing: ${run.id}${why ? ` (${why})` : ""}`);
    return true;
  }

  /**
   * Time out `finishing` runs into the terminal, verdict-less `ended`, and
   * retire any `running` run too old to be believed.
   *
   * The panel then says "Ended" (with the shim hint) instead of spinning. The
   * age cap is a backstop, not the main defence — see `RUNNING_MAX_AGE_MS`.
   */
  expireFinishing(now: number): boolean {
    let changed = false;
    for (const run of this.store.listUnresolved()) {
      if (run.status === "running") {
        if (now - run.startedAt < RUNNING_MAX_AGE_MS) continue;
        this.dropLive(run.id);
        run.status = "ended";
        run.statusRank = RANK.observed;
        run.endedAt ??= now;
        this.store.updateRun(run);
        this.hooks.log(`run abandoned after ${RUNNING_MAX_AGE_MS}ms: ${run.id}`);
        changed = true;
        continue;
      }
      if (run.status !== "finishing") continue;
      const since = run.endedAt ?? run.startedAt;
      if (now - since < FINISHING_TIMEOUT_MS) continue;
      // Not "ended" — which a waiter takes as the outcome — while its
      // outcome is still on its way.
      if (this.awaitingBundle(run, now)) continue;
      run.status = "ended";
      run.statusRank = RANK.observed;
      this.store.updateRun(run);
      changed = true;
    }
    return changed;
  }

  // ------------------------------------------------------ wrapped-exit fold

  /**
   * Fold the exit of a build the plugin itself spawned (`bb xcode run`).
   *
   * The exit status plus the live stream's tallies are an honest RANK.logged
   * verdict the moment the process dies — a `.xcresult` parse can still
   * upgrade it to verified later, but a killed or bundle-less build no longer
   * dangles in "finishing" (or worse, reads as passed: a signaled child's
   * `code` is null, which once mapped to 0).
   */
  foldWrappedExit(
    bundlePath: string,
    outcome: {
      exitCode: number | null;
      signal: string | null;
      errors: number;
      warnings: number;
    },
    now: number,
    hostId: string | null = null,
  ): boolean {
    const target = this.store.getRunByBundlePath(bundlePath, hostId);
    if (!target) return false;

    const verdict: RunStatus =
      outcome.signal !== null || outcome.exitCode === null
        ? "cancelled"
        : outcome.exitCode === 0
          ? outcome.warnings > 0
            ? "warnings"
            : "passed"
          : "failed";

    target.errorCount = Math.max(target.errorCount, outcome.errors);
    target.warningCount = Math.max(target.warningCount, outcome.warnings);
    if (
      !statusTransitionAllowed(
        { status: target.status, rank: target.statusRank },
        { status: verdict, rank: RANK.logged },
      )
    ) {
      this.store.updateRun(target);
      return false;
    }
    target.status = verdict;
    target.statusRank = RANK.logged;
    target.endedAt ??= now;
    this.dropLive(target.id);
    this.store.updateRun(target);
    this.hooks.log(`verdict from wrapped exit: ${verdict} (${target.id})`);
    return true;
  }

  /**
   * Fold BB's terminal background-command exit into the Xcode children that
   * ran inside it. This is the only verdict source for agent-launched shell
   * and XcodeBuildMCP builds, which never write an `.xcresult` of their own.
   *
   * The previous implementation matched by string archaeology — it looked for
   * an absolute path from the run inside `${cwd}\n${command}`, or for the
   * literal word `xcodebuild`. Measured against production data, both arms
   * failed:
   *
   *  - bb reports `cwd: ""` on every `commandExecution` item, and agents write
   *    relative commands (`./scripts/build_app.sh build …`), so the haystack
   *    contained no absolute path at all and the path arm could never match.
   *    The same build resolved or not purely on whether the agent happened to
   *    prefix `cd /abs/path &&` — a verdict decided by shell style.
   *  - the `xcodebuild` arm skipped the path check entirely, so a *watcher*
   *    ("wait until my worktree's xcodebuild processes exit") was one
   *    single-candidate window away from stamping its own exit 0 onto a build
   *    that had actually failed.
   *
   * So the discriminator is no longer "does this text mention the run" but
   * "could this command have LAUNCHED a build, and does the run sit wholly
   * inside its lifetime":
   *
   *  - watchers are rejected outright; their exit code describes the poll
   *    loop, never the build;
   *  - a launched build cannot predate its launcher, so the run must start
   *    after the command did;
   *  - a build whose verdict this command can speak for must also have ENDED
   *    before it did. This is what keeps a `foo &`-style backgrounded build,
   *    still running after its launcher returned, from being called passed.
   *
   * The cost matrix is deliberately lopsided. A missed verdict leaves a run at
   * the honest "ended"; a wrong one reports a failed build as green. Every
   * ambiguity here resolves toward silence.
   */
  foldThreadCommandExit(
    outcome: BackgroundCommandOutcome & { threadId: string },
    now: number,
  ): boolean {
    if (!looksLikeBuildLauncher(outcome.command)) return false;

    const contained = this.store
      // Attribution in SQL against `run_thread_idx`, not a scan of the newest
      // 500 rows machine-wide: a thread whose build sat outside that window
      // simply never got its verdict.
      .listRuns({ limit: 200, includeNoise: true, threadId: outcome.threadId })
      .filter((run) => !VERDICT_STATUSES.has(run.status))
      // Xcode.app's builds — its build service, or a row only its log store
      // knows — are attributed to a thread through their workspace, but no
      // command launched them, so no command's exit speaks for them.
      .filter((run) => !run.id.startsWith("m:") && !isBuildServiceCommand(run.cmdline))
      .filter((run) => run.startedAt >= outcome.startedAt - LAUNCH_SLACK_MS)
      .filter(
        (run) =>
          run.endedAt !== null &&
          run.endedAt <= outcome.endedAt + MATCH_SLACK_MS,
      )
      .sort((a, b) => a.startedAt - b.startedAt);
    if (contained.length === 0) return false;

    // A zero exit vouches for every build the command ran; a failure or a kill
    // only tells us about the one it died on, which is the last to have run.
    const last = contained[contained.length - 1]!;
    const verdicts: Array<[Run, RunStatus]> = outcome.interrupted
      ? [[last, "cancelled"]]
      : outcome.exitCode === 0
        ? contained.map((run): [Run, RunStatus] => [run, "passed"])
        : [[last, "failed"]];

    let changed = false;
    for (const [target, verdict] of verdicts) {
      if (
        !statusTransitionAllowed(
          { status: target.status, rank: target.statusRank },
          { status: verdict, rank: RANK.logged },
        )
      ) {
        continue;
      }
      target.status = verdict;
      target.statusRank = RANK.logged;
      target.endedAt ??= Math.min(outcome.endedAt, now);
      this.dropLive(target.id);
      this.store.updateRun(target);
      this.hooks.log(
        `verdict from thread command exit: ${verdict} (${target.id})`,
      );
      changed = true;
    }
    return changed;
  }

  /**
   * A run whose process is gone but whose declared result bundle never got a
   * root Info.plist was killed or crashed: xcodebuild finalizes the bundle on
   * every normal exit, including failures (verified on disk 2026-08-10 — a
   * SIGTERM'd build leaves only Data/). "Cancelled" is the honest verdict,
   * and it replaces the verdict-less "ended" that read as tracker confusion.
   */
  foldAbandonedBundle(runId: string, now: number): boolean {
    const run = this.store.getRun(runId);
    if (!run) return false;
    if (
      !statusTransitionAllowed(
        { status: run.status, rank: run.statusRank },
        { status: "cancelled", rank: RANK.observed },
      )
    ) {
      return false;
    }
    run.status = "cancelled";
    run.statusRank = RANK.observed;
    run.endedAt ??= now;
    this.store.updateRun(run);
    this.hooks.log(`verdict from abandoned bundle: cancelled (${run.id})`);
    return true;
  }

  /**
   * A build on another Mac whose wrapper is gone without having written how
   * it ended — SIGKILLed, the Mac rebooted, or its record was deleted.
   *
   * "ended", not "cancelled": nobody here knows whether it was stopped, and
   * the verdict-less status says exactly that. A finalized bundle read later
   * still upgrades it through the rank lattice.
   */
  foldUnaccountedExit(runId: string, now: number, why: string): boolean {
    const run = this.store.getRun(runId);
    if (!run) return false;
    if (
      !statusTransitionAllowed(
        { status: run.status, rank: run.statusRank },
        { status: "ended", rank: RANK.observed },
      )
    ) {
      return false;
    }
    run.status = "ended";
    run.statusRank = RANK.observed;
    run.endedAt ??= now;
    this.store.updateRun(run);
    this.hooks.log(`run ended without an exit status: ${run.id} (${why})`);
    return true;
  }

  // ---------------------------------------------------------- manifest fold

  /**
   * Fold one log-store entry (Build or Test domain only — measured on a real
   * machine, the Package domain carries no build outcomes, only "Resolve
   * Packages" noise that v1 famously mis-correlated).
   *
   * A manifest entry ENRICHES the overlapping run. It creates a standalone
   * run only when nothing overlaps — an IDE build from before the plugin
   * loaded, for example.
   *
   * `context` says where the entry was read: the machine (null: this one),
   * and the workspace or project the root belongs to, from the root's own
   * `info.plist`. That workspace is what ties an Xcode.app build to a
   * thread: nothing else about it names the checkout, because its build
   * service runs from `/` and its DerivedData lives in `~/Library`.
   */
  foldManifestEntry(
    root: string,
    domainKind: "build" | "test",
    entry: {
      uniqueIdentifier: string;
      title: string | null;
      scheme: string | null;
      startedAt: number | null;
      endedAt: number | null;
      status: RunStatus;
      errorCount: number;
      warningCount: number;
      analyzerCount: number;
      testFailureCount: number;
    },
    now: number,
    context: { hostId?: string | null; container?: string | null } = {},
  ): boolean {
    if (entry.startedAt === null) return false;
    const key = `manifest:${entry.uniqueIdentifier}`;
    if (this.store.hasSeen(key)) return false;
    const hostId = context.hostId ?? null;
    const container = context.container ?? null;

    const owner: ArtifactOwner = { root, workspace: container };
    const candidates = this.store
      .findVerdictCandidates(entry.startedAt, MATCH_SLACK_MS, hostId)
      .filter((run) => ownedBy(run, owner))
      .filter((run) => domainCompatible(domainKind, run.kind))
      // A tracked build on another Mac claims only its own scheme's entry; an
      // Xcode.app build of something else alongside it keeps its own row.
      .filter(
        (run) =>
          !isHostBuildRun(run) || !run.scheme || !entry.scheme || run.scheme === entry.scheme,
      );

    // A tracked build stops being a verdict candidate once its own bundle has
    // been read (rank verified), but its log entry still lands here, often
    // later: look for it whatever its rank before filing a standalone row.
    const target =
      candidates[0] ??
      (hostId === null
        ? null
        : (this.store
            .findHostBuildsAround(entry.startedAt, MATCH_SLACK_MS, hostId)
            .find(
              (run) =>
                ownedBy(run, owner) &&
                (!run.scheme || !entry.scheme || run.scheme === entry.scheme),
            ) ??
          null));

    if (target && isHostBuildRun(target)) {
      // The build the host worker ran writes this entry too. Its verdict
      // comes from its exit and its own bundle (`src/remote.ts`), so the
      // entry is absorbed, never folded — and never becomes a second row.
      if (target.status !== "running") this.store.markSeen(key, now);
      return false;
    }

    if (target) {
      // A test run's compile phase writes a Build entry whose status covers
      // only that phase — adopt its counts, and its verdict only when it is
      // a failure (compile failed ⇒ the whole run failed) or when the run
      // really is a plain build.
      const isCompilePhaseOfTest = target.kind === "test" && domainKind === "build";
      const prevErrorCount = target.errorCount;
      const prevWarningCount = target.warningCount;
      const prevAnalyzerCount = target.analyzerCount;
      const prevScheme = target.scheme;
      const prevRoot = target.root;
      const prevContainer = target.container;
      const prevThreadId = target.threadId;

      target.errorCount = Math.max(target.errorCount, entry.errorCount);
      target.warningCount = Math.max(target.warningCount, entry.warningCount);
      target.analyzerCount = Math.max(target.analyzerCount, entry.analyzerCount);
      target.scheme ??= entry.scheme;
      target.root ??= root;
      target.container ??= container;
      target.threadId ??= this.hooks.threadFor({ root, container }, hostId);

      // A live process has not finished, whatever a log entry claims. One
      // invocation writes an entry per action, so the clean phase of
      // `clean build` — or the compile phase of a test run — would otherwise
      // finalize the whole run as passed while it is still compiling.
      // A failure is different: a phase that failed sinks the run for real.
      const stillAlive = target.status === "running";
      const verdict: RunStatus | null =
        isCompilePhaseOfTest || stillAlive
          ? entry.status === "failed"
            ? "failed"
            : null
          : entry.status;

      /**
       * Look, decline, come back.
       *
       * Xcode writes the manifest the instant xcodebuild exits — routinely a
       * few seconds BEFORE this plugin's `ps` hysteresis concedes the process
       * is gone. Consuming the entry at that moment (which is what `markSeen`
       * at the top of this function used to do) threw away the only
       * launcher-independent verdict the plugin has: the run was still
       * `running`, so `stillAlive` suppressed the outcome, the entry was
       * marked seen, and no later sweep looked at it again. The run then timed
       * out of `finishing` into a permanent, verdict-less `ended`.
       *
       * Measured before the fix: ZERO manifest verdicts had ever been
       * recorded on this machine, against 10 from abandoned bundles and 3 from
       * launcher exits. The entry that would have resolved the run in the bug
       * report was consumed 2.9 seconds before that run left `running`.
       *
       * Counts are still adopted on the early pass — they are only ever
       * revised upward, so re-reading is harmless — but the entry stays
       * unseen until its verdict could actually be applied. That converges
       * within seconds, because the probe always moves a dead process out of
       * `running`.
       */
      const tooEarly = stillAlive && verdict === null;
      if (!tooEarly) this.store.markSeen(key, now);

      let verdictApplied = false;
      if (
        verdict &&
        VERDICT_STATUSES.has(verdict) &&
        statusTransitionAllowed(
          { status: target.status, rank: target.statusRank },
          { status: verdict, rank: RANK.logged },
        )
      ) {
        target.endedAt = settledEnd(target, entry.endedAt, now);
        target.status = verdict;
        target.statusRank = RANK.logged;
        this.dropLive(target.id);
        this.hooks.log(`verdict from manifest: ${verdict} (${target.id})`);
        verdictApplied = true;
      }

      const mutated =
        verdictApplied ||
        target.errorCount !== prevErrorCount ||
        target.warningCount !== prevWarningCount ||
        target.analyzerCount !== prevAnalyzerCount ||
        target.scheme !== prevScheme ||
        target.root !== prevRoot ||
        target.container !== prevContainer ||
        target.threadId !== prevThreadId;

      if (tooEarly && !mutated) return false;
      this.store.updateRun(target);
      return mutated || !tooEarly;
    }

    // Standalone: nothing observed overlaps. Historical or IDE-origin.
    this.store.markSeen(key, now);
    const run: Run = {
      id: `m:${entry.uniqueIdentifier}`,
      status: VERDICT_STATUSES.has(entry.status) ? entry.status : "ended",
      statusRank: RANK.logged,
      kind: domainKind,
      scheme: entry.scheme,
      container,
      configuration: null,
      destination: null,
      projectId: this.hooks.projectFor({ root, container }, hostId),
      root,
      cwd: null,
      pid: null,
      cmdline: null,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      errorCount: entry.errorCount,
      warningCount: entry.warningCount,
      analyzerCount: entry.analyzerCount,
      testTotal: null,
      testFailed: domainKind === "test" ? entry.testFailureCount : null,
      testSkipped: null,
      bundlePath: null,
      detailed: false,
      branch: null,
      worktree: null,
      threadId: this.hooks.threadFor({ root, container }, hostId),
      hostId,
    };
    this.store.insertRun(run);
    return true;
  }

  // ------------------------------------------------------------ bundle fold

  /**
   * Fold a parsed `.xcresult`. The bundle is ground truth (rank: verified):
   * it attaches to the overlapping run, or the run that already claims the
   * bundle path, and sets the final verdict, findings, and per-test rows.
   *
   * `hostId` is the machine the bundle was read on (null: this one); only
   * that machine's runs can have written it.
   */
  foldBundle(
    bundlePath: string,
    build: BuildResults | null,
    tests: TestResults | null,
    testCases: readonly {
      suite: string | null;
      name: string;
      status:
        | "passed"
        | "failed"
        | "skipped"
        | "expected-failure"
        | "recorded"
        | "unknown";
      durationMs: number | null;
      failureMessage: string | null;
      target: string | null;
    }[],
    now: number,
    hostId: string | null = null,
    /** Where an unclaimed bundle was found; only that checkout's runs may take it. */
    owner: ArtifactOwner | null = null,
  ): boolean {
    if (!build && !tests) return false;
    const anchor =
      tests?.startedAt ?? build?.startedAt ?? tests?.endedAt ?? build?.endedAt;
    if (!anchor) return false;

    // Prefer the run that already recorded this bundle path (wrapper/`bb
    // xcode run` case), else window-match.
    const byPath = this.store.getRunByBundlePath(bundlePath, hostId);
    const target =
      byPath ??
      this.store
        .findVerdictCandidates(anchor, MATCH_SLACK_MS, hostId)
        // A tracked build on another Mac is folded only from its own bundle,
        // by path; a bundle Xcode left nearby must not take it over.
        .filter(
          (run) =>
            run.kind !== "index" && !isHostBuildRun(run) && (owner === null || ownedBy(run, owner)),
        )[0] ??
      null;
    if (!target) return false;

    const key = `bundle:${bundlePath}:${target.id}`;
    if (!this.store.markSeen(key, now)) return false;

    /**
     * Re-reading an artifact this run already recorded is the SAME authority
     * speaking again — not a second source contradicting the first.
     *
     * The rank lattice refuses same-rank terminal flips, and it is right to:
     * that rule is what stops the probe, the manifest and a bundle fighting
     * over one run. But it also froze verdicts this plugin had itself derived
     * WRONGLY, so fixing the interpretation could never repair the rows the
     * bug produced. A recording run stayed red forever, on screen, as the
     * thread's latest result.
     *
     * A re-read is narrow and safe: it requires the run to already carry this
     * exact bundle path, and it only happens when the seen key was explicitly
     * cleared. Nothing else gains the right to overwrite a verified verdict.
     */
    const reread = target.bundlePath === bundlePath;

    target.bundlePath = bundlePath;

    if (build) {
      target.errorCount = build.errorCount;
      target.warningCount = build.warningCount;
      target.analyzerCount = build.analyzerCount;
      target.destination ??= build.destination;
      this.store.replaceFindings(
        target.id,
        build.issues
          .filter((issue) => issue.severity !== "note")
          .map((issue) => ({
            runId: target.id,
            severity: issue.severity as "error" | "warning" | "analyzer",
            message: issue.message,
            filePath: issue.filePath,
            line: issue.line,
            target: issue.target,
          })),
      );
      target.detailed = true;
    }

    let verdict: RunStatus | null = build ? build.status : null;

    if (tests && tests.total > 0) {
      target.kind = "test";

      /**
       * Recording a snapshot baseline is not a failing test.
       *
       * swift-snapshot-testing fails every test it records, because in record
       * mode there is nothing to assert against yet. xcodebuild duly exits
       * non-zero and the xcresult duly says `failedTests: N` — all truthful,
       * all misleading. Reclassifying those rows to `recorded` keeps the fact
       * (the baseline was written, and the message says which file) while
       * taking it out of the failure count, so a recording run stops being
       * presented as a broken one. A run that also has REAL assertion
       * failures still fails on those.
       */
      const classified = testCases.map((test) =>
        test.status === "failed" && isSnapshotRecording(test.failureMessage)
          ? { ...test, status: "recorded" as const }
          : test,
      );
      const recorded = classified.filter(
        (test) => test.status === "recorded",
      ).length;
      const realFailed = Math.max(0, tests.failed - recorded);

      target.testTotal = tests.total;
      target.testFailed = realFailed;
      target.testSkipped = tests.skipped;
      target.destination ??= tests.destination;
      // test outcome outranks the compile phase — unless every "failure" was
      // a recording, in which case the suite did what it was asked.
      verdict =
        tests.status === "failed" && realFailed === 0 && recorded > 0
          ? target.warningCount > 0
            ? "warnings"
            : "passed"
          : tests.status;
      this.store.replaceTests(
        target.id,
        classified.map((test) => ({ ...test, runId: target.id })),
      );
      target.detailed = true;
    } else if (tests && !build) {
      target.testTotal = 0;
      target.testFailed = 0;
      target.testSkipped = tests.skipped;
      target.destination ??= tests.destination;
      target.detailed = true;
    }

    // Same rule as the manifest fold: a bundle written by one action of a
    // still-running invocation describes that action, not the whole run.
    // Only a failure is allowed to speak early.
    if (target.status === "running" && verdict !== "failed") {
      verdict = null;
      // Its outcome is not applied yet, so this bundle is not done with: the
      // run now claims it, which keeps every sweep off it while the run is
      // live, and the first sweep after it ends reads it again and settles it.
      this.store.clearSeen(key);
    }

    if (
      verdict &&
      VERDICT_STATUSES.has(verdict) &&
      (reread ||
        statusTransitionAllowed(
          { status: target.status, rank: target.statusRank },
          { status: verdict, rank: RANK.verified },
        ))
    ) {
      target.endedAt = settledEnd(target, tests?.endedAt ?? build?.endedAt ?? null, now);
      target.status = verdict;
      target.statusRank = RANK.verified;
      this.dropLive(target.id);
    }

    this.store.updateRun(target);
    this.hooks.log(`verdict from bundle: ${target.status} (${target.id})`);
    return true;
  }
}

/**
 * Where an artifact (a log entry, a test bundle) came from: the DerivedData
 * root it was found in, and the workspace that root belongs to.
 */
export interface ArtifactOwner {
  root: string | null;
  workspace: string | null;
}

/**
 * Could this run have written an artifact from that owner?
 *
 * Time overlap alone is not enough once two checkouts on one Mac build at
 * once — two worktrees of one repo routinely share a scheme too. A known root
 * decides; otherwise the workspace, against the run's container or the
 * directory it built in. Only when the artifact names no workspace is it left
 * to time, as it always was; when it does and the run cannot be shown to own
 * it, the artifact stays unmatched.
 */
export function ownedBy(
  run: Pick<Run, "root" | "container" | "cwd">,
  owner: ArtifactOwner,
): boolean {
  if (run.root !== null && owner.root !== null) return run.root === owner.root;
  const workspace = owner.workspace;
  if (workspace === null) return true;
  const container =
    run.container !== null && !isAbsolute(run.container) && run.cwd !== null
      ? resolve(run.cwd, run.container)
      : run.container;
  if (container !== null && isAbsolute(container)) return container === workspace;
  // No workspace named: xcodebuild builds the one in its working directory,
  // so that directory must be the workspace's own. Ancestry proves nothing —
  // a worktree nested in a checkout (`/w/App/.worktrees/feature`) is another
  // checkout — and a run that says nothing about where it built cannot claim
  // an artifact that does. A Swift package is its own workspace: Xcode names
  // the package directory itself.
  if (run.cwd !== null && isAbsolute(run.cwd)) {
    const dir = resolve(run.cwd);
    return dir === dirname(workspace) || dir === workspace;
  }
  return false;
}

/**
 * A run's end once an outcome is stated: the end it has, unless that was
 * only inferred — the last snapshot it was seen in, before a stretch it could
 * not be seen through — and the evidence says it went on later.
 */
function settledEnd(
  run: Pick<Run, "endedAt" | "statusRank">,
  stated: number | null,
  now: number,
): number {
  if (run.endedAt === null) return stated ?? now;
  if (run.statusRank === RANK.observed && stated !== null && stated > run.endedAt) {
    return Math.min(stated, now);
  }
  return run.endedAt;
}

/** Is this the command line of Xcode.app's resident build service? */
function isBuildServiceCommand(cmdline: string | null): boolean {
  return cmdline !== null && /\/(?:SWB|XCB)BuildService(?:\s|$)/.test(cmdline);
}

/** Which log domain may speak about which run kind. */
export function domainCompatible(
  domain: "build" | "test",
  kind: RunKind,
): boolean {
  if (domain === "test") return kind === "test" || kind === "unknown";
  return kind !== "index" && kind !== "package";
}
