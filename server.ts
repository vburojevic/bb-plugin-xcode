/**
 * Xcode activity tracker — backend, v2.
 *
 * Pure wiring. The rules live in `src/model.ts`, state in `src/store.ts`,
 * reconciliation in `src/engine.ts`, I/O in `src/collector.ts`, and each
 * surface in its own module: `src/cli.ts`, `src/tools.ts`, `src/dto.ts`,
 * `src/scope-sync.ts`, `src/thread-sync.ts`, `src/wrapped.ts`.
 *
 * Tracked builds whose checkout lives on another enrolled Mac run there,
 * through this plugin's `bb.host` worker (`host.ts`); `src/launcher.ts` picks
 * the machine and `src/remote.ts` keeps the run rows of the ones elsewhere.
 * Builds on those Macs that nothing routed here — Xcode.app's, a terminal's —
 * are watched through the same worker by `src/remote-watch.ts`.
 */


import { cliCommand, defineCli, type BbPluginApi, type PluginCliCommand } from "@get-bb/plugin-sdk";

import { XCODE_CHANNEL } from "./src/channel";
import { createCli } from "./src/cli";
import { rpcContract } from "./src/contract";
import { Collector, type CollectorProject } from "./src/collector";
import { DtoMapper } from "./src/dto";
import { Engine } from "./src/engine";
import { VERDICT_STATUSES, type Run } from "./src/model";
import { createRpcHandlers } from "./src/rpc";
import { ScopeSync } from "./src/scope-sync";
import type { ThreadScope } from "./src/scopes";
import { pruneShimBundles, isShimInstalled } from "./src/shim";
import { safely, detach } from "./src/safe";
import { MIGRATIONS, Store, type Db } from "./src/store";
import { dataDirOf } from "./src/sim/context";
import { installSimulators } from "./src/sim/wire";
import { hostContract, hostSignals } from "./src/host/contract";
import { createLauncher, type HostSummary } from "./src/launcher";
import { RemoteBuilds } from "./src/remote";
import { RemoteWatch } from "./src/remote-watch";
import { SETTINGS_DESCRIPTORS as SIMULATOR_SETTINGS } from "./src/sim/settings";
import { ThreadSync } from "./src/thread-sync";
import { AGENT_INSTRUCTIONS, createTools } from "./src/tools";
import type { BuildPhase } from "./src/types";
import type { WrappedDeps } from "./src/wrapped";

/**
 * Share of wall-clock the process probe may consume. A tick costing 40s is
 * followed by an 80s pause, so the probe never exceeds a third of one core's
 * worth of the machine's attention no matter how slow `ps` becomes.
 */
const PROBE_DUTY_FACTOR = 2;
const PROBE_MAX_SLEEP_MS = 60_000;

/** Coalescing window for state-change publishes. */
const PUBLISH_THROTTLE_MS = 300;

/**
 * How often open builds on other Macs are asked about, and how often the
 * loop looks for any when there are none. Signals are the fast path; this is
 * what makes a dropped one (a reload, a Mac asleep at the wrong moment)
 * harmless.
 */
const REMOTE_RECONCILE_MS = 3_000;
const REMOTE_IDLE_MS = 15_000;
/** Host names change rarely; the list is re-read at most this often. */
const HOSTS_TTL_MS = 60_000;
/** How often the set of watched Macs is re-read. */
const REMOTE_WATCH_RECONCILE_MS = 2_000;
/** How often the probe loop refreshes projects and walks DerivedData roots. */
const DISCOVER_EVERY_MS = 10 * 60_000;
/** Backoff when `primaryHostId` is null or `system.config()` fails. */
const HOST_ID_RETRY_MS = 30_000;

const OPPORTUNISTIC_PRUNE_MS = 6 * 3_600_000;

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define({
    scanIntervalSeconds: {
      type: "string",
      label: "Process scan interval (seconds)",
      default: "2",
    },
    retentionDays: {
      type: "string",
      label: "Keep history for (days)",
      default: "30",
    },
    bundleRetentionDays: {
      type: "string",
      label: "Keep result bundles for (days)",
      description:
        "Result bundles are directories, not rows: a test run's can be hundreds of megabytes, and one is written per build. Everything the tracker needs is extracted on the first sweep, so these only have to outlive that.",
      default: "2",
    },
    bundleBudgetGb: {
      type: "string",
      label: "Result bundle disk budget (GB)",
      description:
        "Hard ceiling on the bundle directory; the oldest are deleted first. Age alone cannot hold a line — an afternoon of snapshot tests can pass any sane budget well inside the age window.",
      default: "5",
    },
    scanProjects: {
      type: "boolean",
      label: "Scan project worktrees for DerivedData",
      default: true,
    },
    showThreadActivity: {
      type: "boolean",
      label: "Show build activity in threads",
      description:
        "Live builds appear as rows above the composer while they run. Tracking continues either way; this only decides whether threads show it.",
      default: true,
    },
    extraRoots: {
      type: "string",
      label: "Extra DerivedData roots (comma separated)",
      default: "",
    },
    watchMachines: {
      type: "string",
      label: "Always watch builds on these Macs (names, comma separated)",
      description:
        "Builds on another Mac — in Xcode, a terminal, or Xcode's own agent tools — are watched while a thread whose checkout is there is active or was in the last 30 minutes. Name a Mac here to watch it all the time. Watching means a process scan there every few seconds.",
      default: "",
    },
    // `bb.settings.define` is one call per plugin, so the Simulators half's
    // descriptors are spread in here rather than declared where they are read.
    // The key spaces are disjoint and asserted to be, in `test/sim/merge.test.ts`.
    ...SIMULATOR_SETTINGS,
  });

  const database = bb.storage.database();
  // This bb's folder for the plugin, next to its database. Never a guessed
  // `~/.bb`: a dev or test bb keeps its data elsewhere, and guessing would
  // put its result bundles and shim into the main bb's folder.
  const dataDir = dataDirOf(database);
  const db = database as unknown as Db;
  bb.storage.migrate(db as never, [...MIGRATIONS]);
  const store = new Store(db);

  const positive = (raw: string, fallback: number, max = Infinity): number => {
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
  };

  const readSettings = async () => {
    const values = await settings.get();
    const interval = Number(values.scanIntervalSeconds);
    return {
      scanIntervalMs:
        Number.isFinite(interval) && interval >= 1
          ? Math.min(interval, 60) * 1000
          : 2000,
      retentionDays: positive(values.retentionDays, 30),
      bundleRetentionDays: positive(values.bundleRetentionDays, 2),
      bundleBudgetBytes: positive(values.bundleBudgetGb, 5) * 1024 ** 3,
      scanProjects: values.scanProjects,
      showThreadActivity: values.showThreadActivity,
      extraRoots: values.extraRoots
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
      watchMachines: values.watchMachines
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean),
    };
  };

  let current = await readSettings();

  /**
   * Retention bookkeeping. Persisted so a string of short-lived instances
   * (dev reloads) does not re-prune on every boot; 0 when never pruned, which
   * makes the first probe pass after load prune immediately — the cron-only
   * schedule below fires at 04:23 and on a laptop that mostly never happens.
   */
  let lastPruneAt = (await bb.storage.kv.get<number>("last-prune-at")) ?? 0;

  let disposed = false;
  const isDisposed = (): boolean => disposed;
  /** Aborted on dispose: stops tailing live builds without killing them. */
  const detachRuns = new AbortController();

  /**
   * Every publish funnels through here, because most of them fire from work
   * that outlives this plugin instance: the tail loop of a wrapped build, the
   * continuation that folds its exit, the collector sweep. Publishing through
   * a disposed handle throws PluginContextStaleError, and from a detached
   * continuation Node raises that as an uncaughtException — which takes the
   * whole bb server down, not just this plugin. The collector loop already
   * re-checks its own abort signal for this reason; the wrapped-build paths
   * had no equivalent and crashed the server on 2026-08-10.
   */
  const publish = safely(isDisposed, (payload?: Record<string, unknown>) => {
    bb.realtime.publish(XCODE_CHANNEL, payload ?? { at: Date.now() });
  });

  /**
   * Coalesced state-change publish. Every bare publish means each open panel
   * refetches the full overview, and several sources fire in bursts (a probe
   * tick, a sweep and a scope backfill can all land within one second).
   * Collapsing them to at most one publish per 300ms bounds that
   * amplification without a subscriber ever seeing stale state for longer
   * than the throttle. The live-progress publish keeps its own payload path.
   */
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPublishAt = 0;
  const publishSoon = (): void => {
    if (disposed || publishTimer) return;
    const wait = Math.max(0, PUBLISH_THROTTLE_MS - (Date.now() - lastPublishAt));
    publishTimer = setTimeout(() => {
      publishTimer = null;
      lastPublishAt = Date.now();
      publish();
    }, wait);
  };

  /**
   * Logging carries the same guard, and for a sharper reason: `bb.log` throws
   * once stale, including from inside the very `catch` that was containing a
   * failure — turning a handled error into an unhandled rejection. Nothing in
   * this plugin calls `bb.log` directly.
   */
  const log = {
    debug: safely(isDisposed, (m: string) => bb.log.debug(m)),
    info: safely(isDisposed, (m: string) => bb.log.info(m)),
    warn: safely(isDisposed, (m: string) => bb.log.warn(m)),
    error: safely(isDisposed, (m: string) => bb.log.error(m)),
  };

  const listProjects = async (
    signal?: AbortSignal,
  ): Promise<CollectorProject[]> => {
    const projects = await bb.sdk.projects.list({
      includePersonal: true,
      signal,
    });
    // A source on another Mac names a path there; it scans and matches only
    // that Mac's builds. When this machine's identity is unknown every source
    // reads as this machine's, as all of them did before.
    const server = await resolveHostId().catch(() => null);
    const out: CollectorProject[] = [];
    for (const project of projects) {
      const sources =
        (project as { sources?: Array<{ path?: string; hostId?: string | null }> }).sources ?? [];
      for (const source of sources) {
        if (source.path) {
          const hostId =
            server === null || !source.hostId || source.hostId === server ? null : source.hostId;
          out.push({ id: project.id, name: project.name, path: source.path, hostId });
        }
      }
    }
    return out;
  };

  // ------------------------------------------------------------------ core

  // Engine and collector reference each other (engine asks the collector for
  // project attribution); a late-bound holder breaks the cycle for TS.
  let collectorRef: Collector | null = null;
  const scopeSync = new ScopeSync({
    store,
    getThread: (threadId) => bb.sdk.threads.get({ threadId }),
    getEnvironment: (environmentId) =>
      bb.sdk.environments.get({ environmentId }),
    // Late-bound: only called during a refresh, after the factory has run.
    serverHostId: () => resolveHostId(),
    log: (message) => log.debug(message),
    isDisposed,
    onChanged: publishSoon,
  });

  /**
   * Which machine is this plugin running on?
   *
   * bb's own answer, `primaryHostId`. This replaced a nonce file written here
   * and looked for on every host, which predates bb exposing it. Only needed
   * when a scope names a host, so it is resolved lazily. A failed read is not
   * cached: it routes the build here (as the old check failed open) and the
   * next build asks again.
   */
  let serverHostId: string | null = null;
  let hostIdRetryAt = 0;
  const resolveHostId = async (): Promise<string | null> => {
    if (serverHostId !== null) return serverHostId;
    const now = Date.now();
    if (now < hostIdRetryAt) return null;
    try {
      serverHostId = (await bb.sdk.system.config()).primaryHostId ?? null;
      if (serverHostId === null) hostIdRetryAt = now + HOST_ID_RETRY_MS;
      return serverHostId;
    } catch (error) {
      hostIdRetryAt = now + HOST_ID_RETRY_MS;
      throw error;
    }
  };

  /**
   * Enrolled machines, for naming them: the confirmation sheet, `bb xcode
   * show`, `xcode_status` and the live row all say which Mac a build is on.
   * Cached, and refreshed off the handler path when stale.
   */
  let hosts: HostSummary[] = [];
  let hostsAt = 0;
  const listHosts = async (): Promise<HostSummary[]> => {
    if (Date.now() - hostsAt < HOSTS_TTL_MS) return hosts;
    const listed = await bb.sdk.hosts.list();
    hosts = listed.map((entry) => ({ id: entry.id, name: entry.name }));
    hostsAt = Date.now();
    return hosts;
  };
  /**
   * A thread's scope, with the host names warm when it names another Mac, so
   * the first answer about a remote build already says which one.
   */
  const scopeFor = async (threadId: string): Promise<ThreadScope | null> => {
    const scope = await scopeSync.bounded(threadId);
    if (scope?.hostId) {
      await listHosts().catch((error: unknown) => log.debug(`host list failed: ${String(error)}`));
    }
    return scope;
  };
  const machineName = (hostId: string): string | null => {
    if (Date.now() - hostsAt >= HOSTS_TTL_MS) {
      detach(listHosts, (error) => log.debug(`host list failed: ${String(error)}`));
    }
    return hosts.find((entry) => entry.id === hostId)?.name ?? null;
  };

  const engine: Engine = new Engine(store, {
    projectFor: (signals, hostId): string | null =>
      collectorRef ? collectorRef.projectFor(signals, hostId) : null,
    threadFor: (signals, hostId): string | null => scopeSync.scopes.threadFor(signals, hostId),
    log: (message) => log.debug(message),
  });
  const collector = new Collector(
    {
      store,
      engine,
      listProjects,
      log,
      dataDir,
      notBefore: () => Date.now() - current.retentionDays * 86_400_000,
      now: Date.now,
    },
    current,
  );
  collectorRef = collector;
  engine.hydrate(Date.now());

  // Late-bound: the watcher needs the host client, created further down.
  let remoteWatchRef: RemoteWatch | null = null;
  let remoteWatchSignal: AbortSignal | null = null;
  const activitiesOn = (hostId: string) => remoteWatchRef?.activitiesOn(hostId) ?? [];
  const dto = new DtoMapper(store, engine, collector, machineName, activitiesOn);

  const runRescan = (): void => {
    if (disposed) return;
    detach(
      async () => {
        if (disposed) return;
        if (await collector.fullScan(Date.now(), detachRuns.signal)) {
          if (!disposed) publishSoon();
        }
      },
      (error) => log.warn(`scan failed: ${String(error)}`),
    );
  };

  // ------------------------------------------------------ thread reconciling

  const threadSync = new ThreadSync({
    engine,
    listEvents: (args) => bb.sdk.threads.events.list(args),
    kvGet: (key) => bb.storage.kv.get(key),
    kvSet: (key, value) => bb.storage.kv.set(key, value),
    log: (message) => log.debug(message),
    isDisposed,
    onChanged: publishSoon,
  });

  const unsubscribeRealtime = [
    bb.sdk.subscribe({
      event: "thread:changed",
      callback(event) {
        if (
          disposed ||
          !event.id ||
          !(
            event.metadata?.eventTypes?.includes(
              "item/backgroundTask/completed",
            ) || event.metadata?.backgroundActivityChanged
          )
        ) {
          return;
        }
        detach(() => threadSync.reconcile(event.id!));
      },
    }),
    bb.sdk.subscribe({
      event: "host:changed",
      callback() {
        if (disposed) return;
        hostsAt = 0;
        detach(async () => {
          await listHosts();
          if (disposed) return;
          if (remoteWatchRef && remoteWatchSignal && !remoteWatchSignal.aborted) {
            remoteWatchRef.reconcile(remoteWatchSignal);
          }
          publishSoon();
        }, (error) => log.debug(`host refresh failed: ${String(error)}`));
      },
    }),
    bb.sdk.subscribe({
      event: "project:changed",
      callback() {
        if (disposed) return;
        detach(async () => {
          await collector.refreshProjects(Date.now(), detachRuns.signal);
          if (!disposed) publishSoon();
        }, (error) => log.debug(`project refresh failed: ${String(error)}`));
      },
    }),
    bb.sdk.subscribe({
      event: "environment:changed",
      callback(event) {
        if (disposed || !event.id) return;
        const affected = scopeSync.invalidateEnvironment(event.id);
        for (const entry of affected) {
          detach(async () => {
            if (!disposed) await scopeSync.refresh(entry.threadId, entry.active);
          });
        }
      },
    }),
  ];

  // Backfill recent verdict-less runs, including cards already rendered in an
  // existing thread before this event consumer was installed.
  for (const threadId of new Set(
    store
      .listRuns({ limit: 500, includeNoise: true })
      .filter(
        (run) =>
          run.threadId &&
          !VERDICT_STATUSES.has(run.status) &&
          run.startedAt >= Date.now() - 24 * 3_600_000,
      )
      .map((run) => run.threadId!),
  )) {
    detach(() => threadSync.reconcile(threadId));
  }

  settings.onChange(async () => {
    if (disposed) return;
    const next = await readSettings();
    if (disposed) return;
    current = next;
    collector.updateSettings(current);
    // A toggled banner must not wait for the next build event to disappear:
    // the publish makes every mounted banner re-ask chatStatus now.
    publishSoon();
  });

  // -------------------------------------------------------- thread scopes
  //
  // There is no event for "an agent ran xcodebuild"; what bb DOES tell us is
  // when a thread starts a turn, and its environment names the exact checkout
  // any build it launches will run from. Registering that path as a scope
  // lets the probe attribute a new build to its thread on first sighting, and
  // lets the banner / agent tools answer for "this thread's build" instead of
  // the whole machine.

  bb.events.on("thread.active", ({ thread }) => {
    if (disposed) return;
    scopeSync.markActive(thread.id);
    detach(async () => {
      if (!disposed) await scopeSync.refresh(thread.id, true);
    });
  });
  bb.events.on("thread.idle", ({ thread }) => scopeSync.deactivate(thread.id));
  bb.events.on("thread.failed", ({ thread }) => scopeSync.deactivate(thread.id));
  bb.events.on("thread.archived", ({ thread }) => {
    scopeSync.remove(thread.id);
    threadSync.forget(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    scopeSync.remove(thread.id);
    threadSync.forget(thread.id);
  });
  bb.events.on("experimental_host.deleted", ({ host }) => {
    if (disposed) return;
    hosts = hosts.filter((entry) => entry.id !== host.id);
    hostsAt = 0;
    scopeSync.removeHost(host.id);
    if (remoteWatchRef && remoteWatchSignal && !remoteWatchSignal.aborted) {
      remoteWatchRef.reconcile(remoteWatchSignal);
    }
    publishSoon();
  });

  // -------------------------------------------------------------- shim state

  /**
   * Shim install state, cached. `isShimInstalled` reads the shim script off
   * disk; `overview` is the panel's polling endpoint and must not do fs I/O
   * per call. Served from cache, refreshed detached when stale; the install/
   * uninstall CLI paths update it directly since they just learned the truth.
   */
  let shimInstalled: boolean | null = null;
  let shimCheckedAt = 0;
  const onShimStateKnown = (installed: boolean): void => {
    const changed = installed !== shimInstalled;
    shimInstalled = installed;
    shimCheckedAt = Date.now();
    if (changed) publishSoon();
  };
  const shimInstalledCached = (): boolean => {
    const now = Date.now();
    if (now - shimCheckedAt > 60_000) {
      shimCheckedAt = now;
      detach(async () => {
        const value = await isShimInstalled(dataDir);
        if (disposed) return;
        onShimStateKnown(value);
      });
    }
    return shimInstalled ?? false;
  };

  // Warm caches off the handler path. Overview answers optimistically
  // until these land; the publish corrects any panel that asked too early.
  shimInstalledCached();
  detach(async () => {
    await resolveHostId().catch(() => null);
  });
  detach(async () => {
    const available = await collector.isXcodeAvailable();
    if (disposed) return;
    if (!available) publishSoon();
  });

  // ---------------------------------------------------------- build wrapper

  const wrapped: WrappedDeps = {
    store,
    engine,
    collector,
    dataDir,
    detachSignal: detachRuns.signal,
    publishLive: (payload) => publish(payload),
    publishSoon,
    log,
    isDisposed,
  };

  // ------------------------------------------------- builds on other Macs

  const hostClient = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });
  const remote = new RemoteBuilds({
    store,
    engine,
    host: hostClient,
    publishLive: (payload) => publish(payload),
    publishSoon,
    log,
    isDisposed,
  });
  const reconcileRemote = (onlyHost?: string): void => {
    detach(
      () => remote.reconcile(onlyHost),
      (error) => log.warn(`remote reconcile failed: ${String(error)}`),
    );
  };
  const unsubscribeHost = [
    hostClient.experimental_onSignal("progress", (event) => remote.onProgress(event)),
    hostClient.experimental_onSignal("exited", (event) => remote.onExited(event)),
    // A crashed worker dropped whatever it was about to signal. Ask again.
    hostClient.experimental_onWorkerExit(({ hostId }) => {
      if (disposed) return;
      remote.onWorkerExit(hostId);
      reconcileRemote(hostId);
    }),
  ];

  /**
   * Builds on other Macs that nothing routed through this plugin. See
   * `src/remote-watch.ts` for which Macs, and when.
   */
  const remoteWatch = new RemoteWatch({
    store,
    engine,
    host: hostClient,
    scopeHosts: (now) => scopeSync.scopes.watchedHosts(now),
    scopePaths: (hostId) => scopeSync.scopes.pathsOn(hostId),
    optInHosts: () => {
      if (current.watchMachines.length === 0) return [];
      if (Date.now() - hostsAt >= HOSTS_TTL_MS) {
        detach(listHosts, (error) => log.debug(`host list failed: ${String(error)}`));
      }
      return hosts
        .filter(
          (entry) =>
            current.watchMachines.includes(entry.name.toLowerCase()) ||
            current.watchMachines.includes(entry.id.toLowerCase()),
        )
        .map((entry) => entry.id);
    },
    serverHostId: () => serverHostId,
    projects: () => collector.getProjects(),
    settings: () => ({
      scanIntervalMs: current.scanIntervalMs,
      scanProjects: current.scanProjects,
      retentionDays: current.retentionDays,
    }),
    publishSoon,
    log,
    isDisposed,
  });
  remoteWatchRef = remoteWatch;

  const launcher = createLauncher({
    wrapped,
    remote,
    serverHostId: resolveHostId,
    listHosts,
    log,
  });

  /**
   * Runs the user has dismissed from the activity banner.
   *
   * The banner keeps the last settled run on screen so "how did that go"
   * outlives the build itself; this is the other half of that contract — an
   * explicit way to say "seen it". Persisted, because a dismissal that came
   * back on the next window reload would be worse than no dismissal at all.
   *
   * Loaded BEFORE the RPC handlers are registered: a handler that closed over
   * a `const` still in its temporal dead zone would throw if a call landed in
   * the await between the two.
   */
  const dismissedRuns = new Set(
    (await bb.storage.kv.get<string[]>("dismissed-runs")) ?? [],
  );
  const persistDismissedRuns = async (): Promise<void> => {
    const retained = [...dismissedRuns].slice(-500);
    if (retained.length !== dismissedRuns.size) {
      dismissedRuns.clear();
      for (const id of retained) dismissedRuns.add(id);
    }
    await bb.storage.kv.set("dismissed-runs", retained);
  };

  /**
   * What a live run is doing right now, for the text surfaces.
   *
   * The panel gets this through the DTO; the CLI and the agent tools deal in
   * `Run` rows, which carry no phase because it is derived from the process
   * tree rather than stored. Without it, `bb xcode status` on a build that is
   * seven minutes into a dependency fetch reads as a build that is seven
   * minutes into nothing.
   */
  const phaseFor = (run: Run): BuildPhase | null =>
    run.status === "running"
      ? engine.livePhase(
          run.id,
          engine.liveActivity(
            run.id,
            run.hostId === null ? collector.getLastActivities() : activitiesOn(run.hostId),
          ),
        )
      : null;

  const cli = createCli({
    store,
    collector,
    dataDir,
    projectName: (id) => dto.projectName(id),
    phaseFor,
    refreshProjectNames: () => dto.refreshProjectNames(),
    scopeFor,
    launcher,
    machineName,
    onShimStateKnown,
    confirmHostAction: async (threadId, consent, signal) => {
      try {
        const result = await bb.ui.requestInput(
          {
            threadId,
            rendererId: "server-confirm",
            title: consent.title,
            payload: {
              facts: consent.facts,
              confirmLabel: consent.confirmLabel,
            },
            timeoutMs: 120_000,
          },
          signal ? { signal } : undefined,
        );
        return result.outcome === "submitted" && result.value === true;
      } catch {
        return false;
      }
    },
  });

  // ------------------------------------------------------------------- RPC

  bb.rpc.register(
    rpcContract,
    createRpcHandlers({
      store,
      collector,
      dto,
      scopeSync,
      dataDir,
      dismissedRuns,
      persistDismissedRuns,
      shimInstalledCached,
      rescan: runRescan,
      publishSoon,
      detach: (work) => detach(work),
      showThreadActivity: () => current.showThreadActivity,
      serverHostIdSync: () => serverHostId,
    }),
  );

  // ------------------------------------------------------------- simulators

  /**
   * The Simulators half, installed with everything it cannot own itself.
   *
   * It registers its own RPC contract, HTTP routes, agent tools, live service
   * and prune schedule; the four things below are the ones the SDK allows only
   * one of per plugin, plus the simulator list the tracker is already polling.
   *
   * A failure here is contained on purpose. Live mirroring is not what this
   * plugin is for — a Mac with no simulator runtimes, or a `serve-sim` addon
   * that will not load, must not stop builds from being tracked.
   */
  const simCli: { commands: Record<string, PluginCliCommand> | null } = { commands: null };
  let simulatorInstructions: string | null = null;
  try {
    await installSimulators(bb, {
      db,
      settings,
      mountCli: (_run, commands) => {
        simCli.commands = commands ?? null;
      },
      contributeInstructions: (text) => {
        simulatorInstructions = text;
      },
      // The tracker polls `simctl list` anyway, to turn `id=<UDID>` in a build
      // row into "iPhone 17 Pro · iOS 26.5". Reusing that answer is why the
      // merged plugin spawns one simctl poller instead of two.
      bootedSimulators: () =>
        collector.getBootedSimulators().map((sim) => ({
          udid: sim.udid,
          name: sim.name,
          os: sim.os,
        })),
      // The same rows the panel renders as build history, read for the one
      // field the simulator picker cares about. No new query shape, no new
      // index, and it is already sorted newest-first.
      recentDestinations: (limit) =>
        store.listRuns({ limit, includeNoise: true }).map((run) => ({
          destination: run.destination,
          startedAt: run.startedAt,
          threadId: run.threadId,
          projectId: run.projectId,
          hostId: run.hostId,
        })),
    });
  } catch (error) {
    log.warn(`simulators unavailable: ${String(error)}`);
  }

  // -------------------------------------------------------------- services

  bb.background.service("probe", {
    async start(signal) {
      await collector.isXcodeAvailable().catch(() => false);
      await collector.fullScan(Date.now(), signal).catch((error: unknown) => {
        log.warn(`initial scan failed: ${String(error)}`);
      });
      if (signal.aborted) return;
      publishSoon();

      let sinceSweep = 0;
      let lastDiscoverAt = Date.now();
      // The moment a run leaves `running`, sweep soon after: the log store and
      // shim bundle land within a couple of seconds of process exit.
      let pendingVerdicts = false;

      let failures = 0;
      let backedOff = false;
      while (!signal.aborted) {
        const tickStartedAt = Date.now();
        let probeElapsed = 0;
        try {
          const changed = await collector.probeTick(Date.now(), signal);
          // Measure duty-cycle backoff strictly on `probeTick`, never on the
          // sweep/bundle-parse step below, so a slow `xcresulttool` parse does
          // not push the process probe to a 60s sleep.
          probeElapsed = Date.now() - tickStartedAt;
          // A sweep can run for a minute; without these re-checks a reload
          // mid-sweep lets the publish below fire on a disposed handle.
          if (signal.aborted) break;
          if (changed) publishSoon();

          const open = engine.hasOpenRuns();
          sinceSweep += current.scanIntervalMs;
          const due = pendingVerdicts
            ? sinceSweep >= 4_000
            : sinceSweep >= 30_000;
          if (due) {
            sinceSweep = 0;
            const now = Date.now();
            const needsDiscover = now - lastDiscoverAt >= DISCOVER_EVERY_MS;
            const swept = needsDiscover
              ? await collector.fullScan(now, signal)
              : await collector.sweepOnly(now, signal);
            if (needsDiscover) lastDiscoverAt = now;
            if (signal.aborted) break;
            if (swept) publishSoon();
            pendingVerdicts = engine.hasOpenRuns();
          } else if (open) {
            pendingVerdicts = true;
          }
          // Opportunistic retention: the 04:23 cron only fires if bb happens
          // to be awake then, which on this machine it never was — the db held
          // fourteen MONTHS of runs against a 30-day retention setting. The
          // probe loop is already background work, so piggyback on it.
          if (Date.now() - lastPruneAt > OPPORTUNISTIC_PRUNE_MS) {
            lastPruneAt = Date.now();
            detach(runPrune, (error) =>
              log.warn(`opportunistic prune failed: ${String(error)}`),
            );
          }
          failures = 0;
        } catch (error: unknown) {
          probeElapsed = Date.now() - tickStartedAt;
          failures = Math.min(failures + 1, 5);
          log.warn(`probe tick failed: ${String(error)}`);
        }
        /**
         * Sleep proportionally to what the probe tick just cost.
         *
         * The old rule backed off only on thrown errors, so a tick that
         * SUCCEEDED slowly reset the counter and slept the flat 2s interval.
         * On a machine at load average 795 — four parallel snapshot suites and
         * a pile of orphaned simulator runtimes — a single `ps -A` took tens
         * of seconds, so the probe ran a ~100% duty cycle against a host that
         * could least afford it, and its own handlers were measured at 38.3s.
         * The plugin then goes `degraded`, which deactivates its frontend and
         * makes the activity row vanish: starved by the very builds it exists
         * to report on.
         *
         * Holding the probe to a fixed share of wall-clock makes it
         * self-limiting — the busier the machine, the quieter the plugin gets,
         * with no threshold to tune and no health check to get wrong.
         */
        const cooldown =
          failures > 0
            ? Math.min(current.scanIntervalMs * 2 ** failures, PROBE_MAX_SLEEP_MS)
            : Math.min(
                Math.max(current.scanIntervalMs, probeElapsed * PROBE_DUTY_FACTOR),
                PROBE_MAX_SLEEP_MS,
              );
        if (cooldown > current.scanIntervalMs && failures === 0) {
          if (!backedOff) {
            backedOff = true;
            log.info(
              `probe tick took ${probeElapsed}ms; backing off to ${cooldown}ms while the host is loaded`,
            );
          }
        } else if (backedOff && failures === 0) {
          backedOff = false;
          log.info("probe tick back to normal cadence");
        }
        await sleep(cooldown, signal);
      }
    },
  });

  /**
   * Builds on other Macs: fold what has ended, summarize what has not been
   * read. Cheap when there are none — one indexed query per idle tick — so the
   * single-machine setup pays nothing it would notice.
   */
  bb.background.service("remote-builds", {
    async start(signal) {
      while (!signal.aborted) {
        let busy = false;
        try {
          busy = remote.hasWork();
          if (busy) await remote.reconcile();
        } catch (error: unknown) {
          log.warn(`remote reconcile failed: ${String(error)}`);
        }
        await sleep(busy ? REMOTE_RECONCILE_MS : REMOTE_IDLE_MS, signal);
      }
    },
  });

  /**
   * Watching other Macs. The set of Macs is re-read every couple of seconds,
   * so a thread turning active on a MacBook has its Xcode.app build on the
   * row within moments; each Mac then runs its own loop (`RemoteWatch`).
   */
  bb.background.service("remote-watch", {
    async start(signal) {
      remoteWatchSignal = signal;
      try {
        while (!signal.aborted) {
          try {
            // `serverHostId` is read synchronously by the watcher.
            await resolveHostId();
            remoteWatch.reconcile(signal);
            // Rows from a watched Mac name it; keep the names warm (cached).
            if (remoteWatch.hosts().length > 0) await listHosts();
          } catch (error: unknown) {
            log.debug(`remote watch reconcile failed: ${String(error)}`);
          }
          await sleep(REMOTE_WATCH_RECONCILE_MS, signal);
        }
      } finally {
        remoteWatchSignal = null;
        await remoteWatch.stop();
      }
    },
  });

  bb.background.schedule("discover", "*/10 * * * *", () => {
    // A sweep may spend up to 60s in xcresulttool for each bundle. Keeping
    // that work inside the schedule callback made the host measure a 27s
    // handler and could push the whole plugin into an error state. The
    // schedule only triggers the sweep; the collector owns its lifetime.
    runRescan();
  });

  const runPrune = async (): Promise<void> => {
    if (disposed) return;
    const now = Date.now();
    lastPruneAt = now;
    const activeBundles = new Set(
      store
        .listUnresolved()
        .map((run) => run.bundlePath)
        .filter((bundle): bundle is string => bundle !== null),
    );
    const bundles = await pruneShimBundles(
      dataDir,
      {
        maxAgeMs: current.bundleRetentionDays * 86_400_000,
        maxTotalBytes: current.bundleBudgetBytes,
      },
      now,
      activeBundles,
    );
    if (disposed) return;
    const cutoff = now - current.retentionDays * 86_400_000;
    const removed = store.prune(cutoff);
    const orphans = store.pruneOrphans();
    // Roots were never pruned (stale ones make every sweep slower forever),
    // and the WAL was never checkpointed — the visible "4.8MB db" was 82% WAL.
    store.pruneRoots(cutoff);
    store.checkpoint();
    await bb.storage.kv.set("last-prune-at", now);
    if (bundles.removed > 0) {
      log.info(
        `pruned ${bundles.removed} result bundle(s), freeing ${formatBytes(bundles.bytesFreed)} (${formatBytes(bundles.bytesRetained)} retained)`,
      );
    }
    if (removed > 0 || orphans > 0) {
      log.info(
        `pruned ${removed} run(s) and ${orphans} orphaned row(s) past retention`,
      );
    }
    if (removed > 0 || orphans > 0 || bundles.removed > 0) publishSoon();
    // The same bundle policy on every Mac a build ran on; each holds its own.
    // Last, so a Mac that is slow to answer never holds up this machine's.
    const remoteBuilds = await remote.prune({
      maxAgeMs: current.bundleRetentionDays * 86_400_000,
      maxTotalBytes: current.bundleBudgetBytes,
    });
    if (remoteBuilds > 0 && !disposed) {
      log.info(`pruned ${remoteBuilds} build(s) left on other Macs`);
    }
  };

  bb.background.schedule("prune", "23 4 * * *", () => {
    if (disposed) return;
    // Detached like discover: pruning a large backlog plus a WAL checkpoint
    // is real work, and schedule callbacks are measured as handlers.
    detach(runPrune, (error) => log.warn(`scheduled prune failed: ${String(error)}`));
  });

  // ------------------------------------------------------------------- CLI

  const mergedCommands: Record<string, PluginCliCommand> = {
    ...cli.commands,
  };
  if (simCli.commands !== null) {
    for (const [verb, cmd] of Object.entries(simCli.commands)) {
      mergedCommands[`sim ${verb}`] = {
        ...cmd,
        aliases: [`sims ${verb}`, ...(cmd.aliases ?? [])],
      };
    }
  } else {
    mergedCommands.sim = cliCommand({
      summary: "Look at, and touch, an iOS simulator",
      aliases: ["sims"],
      positionals: [{ name: "args", description: "Simulator subcommand", variadic: true }],
      run() {
        return {
          exitCode: 1,
          stderr: "Simulators are not available on this server.\n",
        };
      },
    });
  }

  bb.cli.register(
    defineCli({
      name: "xcode",
      summary: "Track Xcode builds and tests, and drive the simulators they run on",
      root: cli.commands.status,
      commands: mergedCommands,
      usageErrorExitCode: 1,
    }),
  );

  // ----------------------------------------------------------- agent tools

  // Tool instructions only reach sessions where the provider is given that
  // native tool. Builds also arrive through repo scripts, xcodebuildmcp, and
  // provider-native shell tools, so make the card contract part of every
  // ordinary thread's resolved instructions as well.
  // One call per plugin, so both halves are joined here. The simulator half
  // contributes only when its tools were actually registered, which is why this
  // reads the variable rather than the module constant.
  bb.agents.contributeInstructions(() =>
    simulatorInstructions === null
      ? AGENT_INSTRUCTIONS
      : `${AGENT_INSTRUCTIONS}\n\n${simulatorInstructions}`,
  );

  const tools = createTools({
    store,
    collector,
    dataDir,
    launcher,
    machineName,
    refreshProjectNames: () => dto.refreshProjectNames(),
    projectName: (id) => dto.projectName(id),
    phaseFor,
    scopeFor,
    showRun: (id) => cli.show(id),
  });

  bb.agents.registerTool(tools.status);
  bb.agents.registerTool(tools.lastFailure);
  bb.agents.registerTool(tools.build);

  bb.onDispose(() => {
    // Order matters: flip the flag before detaching, so anything the tail
    // loop has already queued finds `disposed` true when it lands.
    log.debug("xcode tracker disposed");
    for (const unsubscribe of unsubscribeRealtime) unsubscribe();
    for (const unsubscribe of unsubscribeHost) unsubscribe();
    disposed = true;
    // Releases anyone waiting on a remote build. The builds themselves keep
    // running on their Macs; the next instance's reconcile folds them.
    remote.dispose();
    if (publishTimer) {
      clearTimeout(publishTimer);
      publishTimer = null;
    }
    detachRuns.abort();
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)}${units[unit]}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
