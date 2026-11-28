/**
 * Xcode tracker — host worker.
 *
 * bb runs this on every enrolled Mac, lazily, when the server first calls it.
 * It is how a thread whose checkout lives on another Mac gets its builds
 * tracked: the server routes `xcode_build`, `bb xcode run` and `bb xcode
 * stop` here, keyed by the thread environment's host, and it asks here about
 * the builds on that Mac nobody routed — Xcode.app's, a terminal's, Xcode's
 * own agent tools'. Pure wiring — the work lives in `src/host/builds.ts` and
 * `src/host/watch.ts`, the wire shape in `src/host/contract.ts`.
 */

import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
} from "@get-bb/plugin-sdk";

import { hostContract, hostSignals, type HostSignals } from "./src/host/contract";
import { HostBuilds, type HostBuildsDeps, type WorkerHooks } from "./src/host/builds";
import { HostSim, type HostSimDeps } from "./src/host/sim";
import { HostWatch, type HostWatchDeps } from "./src/host/watch";

type HostContext = ExperimentalHostRpcContext<HostSignals>;

function hooksFor(context: HostContext): WorkerHooks {
  return {
    emitProgress: (buildId, progress) =>
      context.experimental_emitSignal("progress", { buildId, progress }),
    emitExited: (state) => context.experimental_emitSignal("exited", { state }),
    retainWorker: () => context.experimental_retainWorker(),
    watchDir: (rootPath, onEvent) =>
      context.experimental_watch({ rootPath, debounceMs: 50, maxWaitMs: 200 }, () => onEvent()),
  };
}

/**
 * The entry, with its build manager's collaborators injectable.
 *
 * bb loads the default export, which takes none. Tests pass a fake xcodebuild
 * and short poll intervals; nothing else may, because the binary is the one
 * thing the checkout boundary does not cover.
 */
export function createHostEntry(
  options: Omit<HostBuildsDeps, "dataDir"> & {
    watch?: Omit<HostWatchDeps, "dataDir">;
    sim?: Omit<HostSimDeps, "dataDir">;
  } = {},
) {
  const { watch: watchOptions, sim: simOptions, ...buildOptions } = options;
  let builds: HostBuilds | null = null;
  let watch: HostWatch | null = null;
  let sim: HostSim | null = null;
  /** One manager per worker; the data dir is the same for every call. */
  const buildsFor = (context: HostContext): HostBuilds =>
    (builds ??= new HostBuilds({ ...buildOptions, dataDir: context.experimental_paths.dataDir }));
  const watchFor = (context: HostContext): HostWatch =>
    (watch ??= new HostWatch({
      findTool: buildOptions.findTool,
      xcresult: buildOptions.xcresult,
      ...watchOptions,
      dataDir: context.experimental_paths.dataDir,
    }));
  const simFor = (context: HostContext): HostSim =>
    (sim ??= new HostSim({
      ...simOptions,
      dataDir: context.experimental_paths.dataDir,
    }));
  const now = buildOptions.now ?? Date.now;

  return experimental_defineHostEntry({
    contract: hostContract,
    experimental_signals: hostSignals,
    handlers: {
      validateBuild: (input, context) => buildsFor(context).validate(input, context.signal),
      startBuild: (input, context) => buildsFor(context).start(input, hooksFor(context), context.signal),
      buildStates: async ({ buildIds }, context) => ({
        states: await buildsFor(context).states(buildIds, hooksFor(context), context.signal),
      }),
      summarize: ({ buildId }, context) => buildsFor(context).summarize(buildId, context.signal),
      stop: ({ buildId, graceMs }, context) => buildsFor(context).stop(buildId, graceMs, context.signal),
      prune: (retention, context) => buildsFor(context).prune(retention, context.signal),
      probe: (_input, context) => watchFor(context).probe(now(), context.signal),
      discoverRoots: (input, context) => watchFor(context).discoverRoots(input, context.signal),
      readManifests: (input, context) => watchFor(context).readManifests(input, context.signal),
      inspectBundles: (input, context) => watchFor(context).inspectBundles(input, context.signal),
      summarizeBundle: ({ path }, context) => watchFor(context).summarizeBundle(path, context.signal),
      simDevices: (_input, context) => simFor(context).devices(context.signal),
      simBoot: ({ udid }, context) => simFor(context).boot(udid, context.signal),
      simShutdown: ({ udid }, context) => simFor(context).shutdown(udid, context.signal),
      simCapture: ({ udid, maxEdge }, context) => simFor(context).capture(udid, maxEdge, context.signal),
      stillsStart: (input, context) => simFor(context).stillsStart(input, context.signal),
      stillsReadFrames: (input, context) => simFor(context).stillsReadFrames(input, context.signal),
      stillsCleanup: ({ runId }, context) => simFor(context).stillsCleanup(runId),
    },
    // Stops watching only. Builds carry on through a worker stop by design.
    dispose: async () => {
      const current = builds;
      builds = null;
      sim = null;
      await current?.dispose();
    },
  });
}

export default createHostEntry();
