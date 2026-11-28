import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import {
  Collector,
  SIM_REFRESH_BUSY_MS,
  SIM_REFRESH_IDLE_MS,
} from "../src/collector";
import type { SimulatorRef } from "../src/destination";
import { Engine } from "../src/engine";
import { run as execTool } from "../src/exec";
import { LocalMachine, parseBundleWith, type MachineIO } from "../src/machine";
import { ProcessObserver } from "../src/observe";
import { MIGRATIONS, Store, type Db } from "../src/store";
import type { LiveActivity } from "../src/types";

const NOW = 1_700_000_000_000;

function makeCollector(options: {
  activities?: () => LiveActivity[];
  listSimulators: (signal?: AbortSignal) => Promise<SimulatorRef[] | null>;
}): Collector {
  const db = new Database(":memory:") as unknown as Db;
  for (const statement of MIGRATIONS) db.prepare(statement).run();
  const store = new Store(db);
  const engine = new Engine(store, {
    projectFor: () => null,
    threadFor: () => null,
    log: () => undefined,
  });
  const io: MachineIO = {
    snapshot: async () => options.activities?.() ?? [],
    discoverRoots: async () => [],
    readManifests: async () => [],
    listBundles: async () => ({ candidates: [], finalized: new Set() }),
    parseBundle: async () => ({ status: "empty" }),
  };
  return new Collector(
    {
      store,
      engine,
      listProjects: async () => [],
      log: { debug: () => undefined, warn: () => undefined },
      dataDir: "",
      findTool: async () => null,
      listSimulators: options.listSimulators,
      io,
    },
    { scanProjects: false, extraRoots: [] },
  );
}

function simActivity(destination: string | null): LiveActivity {
  return {
    pid: 101,
    comm: "xcodebuild",
    args: `xcodebuild -scheme App ${destination ? `-destination ${destination}` : ""} build`,
    startedAt: NOW,
    roots: [],
    workerCount: 1,
    phase: "compiling",
    currentFile: null,
    isDaemon: false,
    kind: "build",
    scheme: "App",
    container: null,
    configuration: null,
    destination,
    derivedDataPath: null,
    resultBundlePath: null,
    cwd: "/tmp/app",
  };
}

describe("execTool AbortSignal cancellation", () => {
  it("returns immediately without spawning when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const start = Date.now();
    const result = await execTool(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("kills an in-flight child process when aborted", async () => {
    const controller = new AbortController();
    const start = Date.now();
    const timer = setTimeout(() => controller.abort(), 80);
    try {
      const result = await execTool(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        timeoutMs: 30_000,
        signal: controller.signal,
      });
      expect(result.code).not.toBe(0);
      expect(Date.now() - start).toBeLessThan(3_000);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe("ProcessObserver and LocalMachine AbortSignal propagation", () => {
  it("forwards AbortSignal to ps and cwdOf and avoids caching aborted cwds", async () => {
    const controller = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    let cwdCalls = 0;

    const observer = new ProcessObserver({
      ps: async (signal) => {
        seenSignals.push(signal);
        return "  101     1 00:05 /usr/bin/xcodebuild -scheme App build\n";
      },
      cwdOf: async (_pid, signal) => {
        cwdCalls += 1;
        seenSignals.push(signal);
        if (cwdCalls === 1) {
          controller.abort();
          return null;
        }
        return "/tmp/app";
      },
    });

    // First snapshot aborts during cwdOf: returns null and must NOT cache null.
    expect(await observer.snapshot(NOW, controller.signal)).toBeNull();
    expect(seenSignals).toEqual([controller.signal, controller.signal]);

    // Second snapshot with a fresh signal resolves cwd cleanly.
    const fresh = new AbortController();
    const result = await observer.snapshot(NOW + 1_000, fresh.signal);
    expect(result).toHaveLength(1);
    expect(result![0]!.cwd).toBe("/tmp/app");
  });

  it("forwards AbortSignal through LocalMachine.parseBundle and parseBundleWith", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let resolveCalls = 0;
    const machine = new LocalMachine({
      dataDir: "",
      resolveTool: async () => {
        resolveCalls += 1;
        return "/usr/bin/xcresulttool";
      },
    });
    expect(await machine.parseBundle("/tmp/a.xcresult", preAborted.signal)).toEqual({
      status: "empty",
    });
    expect(resolveCalls).toBe(0);

    const midAbort = new AbortController();
    const queries: string[][] = [];
    const parsed = await parseBundleWith(
      "/usr/bin/xcresulttool",
      "/tmp/a.xcresult",
      async (_tool, args) => {
        queries.push([...args]);
        midAbort.abort();
        return { totalTestCount: 5, failedTests: 0, passedTests: 5, skippedTests: 0 };
      },
      midAbort.signal,
    );
    expect(parsed).toEqual({ status: "empty" });
    // Should bail after initial parallel build+summary queries without running tests query.
    expect(queries.some((args) => args.includes("tests"))).toBe(false);
  });
});

describe("Collector simulator refresh cadence and abort handling", () => {
  it("uses 60s busy cadence for simulator builds, 10m idle cadence otherwise, and forwards AbortSignal", async () => {
    expect(SIM_REFRESH_BUSY_MS).toBe(60_000);
    expect(SIM_REFRESH_IDLE_MS).toBe(10 * 60_000);

    const signals: Array<AbortSignal | undefined> = [];
    let activities: LiveActivity[] = [];
    const sim: SimulatorRef = {
      udid: "11111111-1111-1111-1111-111111111111",
      name: "iPhone 17 Pro",
      os: "iOS 26.5",
      state: "Booted",
    };

    const collector = makeCollector({
      activities: () => activities,
      listSimulators: async (signal) => {
        signals.push(signal);
        if (signal?.aborted) return null;
        return [sim];
      },
    });

    const ac = new AbortController();

    // Initial tick populates simulators and forwards the signal.
    await collector.probeTick(NOW, ac.signal);
    expect(signals).toEqual([ac.signal]);
    expect(collector.getBootedSimulators()).toEqual([sim]);

    // Idle macOS build after 65s: NOT simulator activity, so stays on 10m idle cadence.
    activities = [simActivity("platform=macOS")];
    await collector.probeTick(NOW + 65_000, ac.signal);
    expect(signals).toHaveLength(1);

    // Simulator build targeting known UDID at +30s: throttled below 60s.
    activities = [simActivity(`id=${sim.udid}`)];
    await collector.probeTick(NOW + 30_000, ac.signal);
    expect(signals).toHaveLength(1);

    // Simulator build at +60s: refreshes.
    await collector.probeTick(NOW + SIM_REFRESH_BUSY_MS, ac.signal);
    expect(signals).toHaveLength(2);

    // Simulator build targeting an UNKNOWN UDID triggers at most ONE prompt
    // refresh (10s floor), then stops forcing when simctl confirms it is absent.
    activities = [simActivity("id=22222222-2222-2222-2222-222222222222")];
    await collector.probeTick(NOW + SIM_REFRESH_BUSY_MS + 15_000, ac.signal);
    expect(signals).toHaveLength(3);
    await collector.probeTick(NOW + SIM_REFRESH_BUSY_MS + 30_000, ac.signal);
    await collector.probeTick(NOW + SIM_REFRESH_BUSY_MS + 45_000, ac.signal);
    expect(signals).toHaveLength(3);
  });

  it("never forces simctl polling for physical device destinations (platform=iOS,id=<UDID>)", async () => {
    let listCalls = 0;
    let activities: LiveActivity[] = [];
    const collector = makeCollector({
      activities: () => activities,
      listSimulators: async () => {
        listCalls += 1;
        return [
          {
            udid: "11111111-1111-1111-1111-111111111111",
            name: "iPhone 17 Pro",
            os: "iOS 26.5",
            state: "Booted",
          },
        ];
      },
    });

    // Initial tick loads simulators once.
    await collector.probeTick(NOW);
    expect(listCalls).toBe(1);

    // Physical iPhone destination: explicit non-simulator platform must NOT
    // trigger forced 10s refreshes or 60s busy refreshes.
    activities = [simActivity("platform=iOS,id=00008130-0011223344556677")];
    await collector.probeTick(NOW + 15_000);
    await collector.probeTick(NOW + 65_000);
    await collector.probeTick(NOW + 180_000);
    expect(listCalls).toBe(1);
  });

  it("does not cancel a shared xcresulttool lookup when only one of two callers aborts", async () => {
    let findSignal: AbortSignal | undefined;
    let resolveFind!: (value: string | null) => void;
    const db = new Database(":memory:") as unknown as Db;
    for (const statement of MIGRATIONS) db.prepare(statement).run();
    const store = new Store(db);
    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => null,
      log: () => undefined,
    });
    const collector = new Collector(
      {
        store,
        engine,
        listProjects: async () => [],
        log: { debug: () => undefined, warn: () => undefined },
        dataDir: "",
        findTool: (_name, signal) => {
          findSignal = signal;
          return new Promise((resolve) => {
            resolveFind = resolve;
          });
        },
        listSimulators: async () => [],
      },
      { scanProjects: false, extraRoots: [] },
    );

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = collector.isXcodeAvailable(ac1.signal);
    const p2 = collector.isXcodeAvailable(ac2.signal);

    // First caller aborts, but second caller is still waiting: shared lookup stays alive.
    ac1.abort();
    expect(await p1).toBe(false);
    expect(findSignal?.aborted).toBe(false);

    resolveFind("/usr/bin/xcresulttool");
    expect(await p2).toBe(true);
  });

  it("does not record lastSimRefreshAt when aborted before completing", async () => {
    const controller = new AbortController();
    let calls = 0;
    const collector = makeCollector({
      listSimulators: async (signal) => {
        calls += 1;
        if (calls === 1) {
          controller.abort();
          return null;
        }
        return signal?.aborted
          ? null
          : [{ udid: "AAA", name: "iPhone", os: "iOS 26", state: "Booted" }];
      },
    });

    const abortedChanged = await collector.refreshSimulators(NOW, {
      busy: true,
      signal: controller.signal,
    });
    expect(abortedChanged).toBe(false);

    // Immediate retry with a live signal is not suppressed by the aborted attempt.
    const recoveredChanged = await collector.refreshSimulators(NOW + 100, {
      busy: true,
    });
    expect(recoveredChanged).toBe(true);
    expect(collector.getSimulators()).toHaveLength(1);
  });
});
