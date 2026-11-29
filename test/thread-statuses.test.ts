import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Collector } from "../src/collector";
import { DtoMapper } from "../src/dto";
import { Engine } from "../src/engine";
import type { Run } from "../src/model";
import { createRpcHandlers } from "../src/rpc";
import { ScopeSync } from "../src/scope-sync";
import { MIGRATIONS, Store, type Db } from "../src/store";
import { installSimulators, type SimulatorHost } from "../src/sim/wire";
import { SETTINGS_DESCRIPTORS as SIM_SETTINGS } from "../src/sim/settings";
import { CLI_COMMANDS as SIM_VERBS } from "../src/sim/cli";
import { MIGRATIONS as SIM_MIGRATIONS } from "../src/sim/store";
import { insertLook, setBaseline } from "../src/sim/frames";
import { resolveScope } from "../src/sim/scope";
import { createFakePluginHost, type Harness } from "./sim/fake-plugin-host";

const dbs: BetterSqlite3.Database[] = [];
const harnesses: Harness[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.dispose();
    harness.cleanup();
  }
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const db = new BetterSqlite3(":memory:");
  dbs.push(db);
  for (const sql of MIGRATIONS) db.exec(sql);
  return new Store(db as unknown as Db);
}

function makeRun(over: Partial<Run> & { id: string }): Run {
  return {
    status: "passed",
    statusRank: 2,
    kind: "build",
    scheme: "App",
    container: "/repo/App.xcodeproj",
    configuration: "Debug",
    destination: null,
    projectId: "p1",
    root: "/dd/App",
    cwd: "/repo",
    pid: null,
    cmdline: null,
    startedAt: 1_000,
    endedAt: 2_000,
    errorCount: 0,
    warningCount: 0,
    analyzerCount: 0,
    testTotal: null,
    testFailed: null,
    testSkipped: null,
    bundlePath: null,
    detailed: true,
    branch: "main",
    worktree: "repo",
    threadId: null,
    hostId: null,
    ...over,
  };
}

describe("threadStatuses batched RPC", () => {
  it("returns active runs first, newest non-dismissed verdict second, and ignores noise", () => {
    const store = makeStore();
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
        dataDir: "/tmp",
      },
      { scanProjects: false, extraRoots: [] },
    );
    const scopeSync = new ScopeSync({
      store,
      getThread: async () => ({ environmentId: null }),
      getEnvironment: async () => ({}),
      serverHostId: async () => null,
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
    });
    const dismissedRuns = new Set<string>(["r_dismissed"]);
    const handlers = createRpcHandlers({
      store,
      collector,
      dto: new DtoMapper(store, engine, collector),
      scopeSync,
      dataDir: "/tmp",
      dismissedRuns,
      persistDismissedRuns: async () => undefined,
      shimInstalledCached: () => false,
      rescan: () => undefined,
      publishSoon: () => undefined,
      detach: () => undefined,
      showThreadActivity: () => true,
    });

    // Thread 1: older passed run + newer running run -> running wins.
    store.insertRun(makeRun({ id: "r1_old", threadId: "t1", status: "passed", startedAt: 100 }));
    store.insertRun(
      makeRun({
        id: "r1_live",
        threadId: "t1",
        status: "running",
        statusRank: 0,
        startedAt: 200,
        endedAt: null,
      }),
    );

    // Thread 2: failed run followed by package-resolve noise -> failed wins.
    store.insertRun(
      makeRun({
        id: "r2_fail",
        threadId: "t2",
        kind: "test",
        status: "failed",
        errorCount: 2,
        testFailed: 1,
        startedAt: 300,
      }),
    );
    store.insertRun(
      makeRun({
        id: "r2_noise",
        threadId: "t2",
        kind: "package",
        status: "passed",
        startedAt: 400,
      }),
    );

    // Thread 3: newest verdicted run was dismissed -> omitted.
    store.insertRun(makeRun({ id: "r_dismissed", threadId: "t3", status: "failed", startedAt: 500 }));

    // Thread 4: unattributed active run matched via cached thread scope.
    scopeSync.scopes.upsert(
      {
        threadId: "t4",
        projectId: "p1",
        environmentId: "env_4",
        path: "/repo/wt4",
        hostId: null,
        branch: "feat",
        active: true,
      },
      1_000,
    );
    store.insertRun(
      makeRun({
        id: "r4_scoped",
        threadId: null,
        cwd: "/repo/wt4",
        status: "running",
        statusRank: 0,
        startedAt: 600,
        endedAt: null,
      }),
    );

    const { statuses } = handlers.threadStatuses({ threadIds: ["t1", "t2", "t3", "t4", "t_empty"] });
    expect(statuses.t1).toMatchObject({ runId: "r1_live", status: "running", kind: "build" });
    expect(statuses.t2).toMatchObject({
      runId: "r2_fail",
      status: "failed",
      kind: "test",
      errorCount: 2,
      testFailed: 1,
    });
    expect(statuses.t3).toBeUndefined();
    expect(statuses.t4).toMatchObject({ runId: "r4_scoped", status: "running" });
    expect(statuses.t_empty).toBeUndefined();
  });

  it("returns empty statuses when showThreadActivity is turned off", () => {
    const store = makeStore();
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
        dataDir: "/tmp",
      },
      { scanProjects: false, extraRoots: [] },
    );
    const scopeSync = new ScopeSync({
      store,
      getThread: async () => ({ environmentId: null }),
      getEnvironment: async () => ({}),
      serverHostId: async () => null,
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
    });
    let enabled = true;
    const handlers = createRpcHandlers({
      store,
      collector,
      dto: new DtoMapper(store, engine, collector),
      scopeSync,
      dataDir: "/tmp",
      dismissedRuns: new Set(),
      persistDismissedRuns: async () => undefined,
      shimInstalledCached: () => false,
      rescan: () => undefined,
      publishSoon: () => undefined,
      detach: () => undefined,
      showThreadActivity: () => enabled,
    });

    store.insertRun(
      makeRun({
        id: "r_live",
        threadId: "t1",
        status: "running",
        statusRank: 0,
        startedAt: 200,
        endedAt: null,
      }),
    );

    expect(handlers.threadStatuses({ threadIds: ["t1"] }).statuses.t1).toMatchObject({
      runId: "r_live",
      status: "running",
    });
    expect(handlers.chatStatus({ threadId: "t1", runId: null }).showActivity).toBe(true);

    enabled = false;
    expect(handlers.threadStatuses({ threadIds: ["t1"] })).toEqual({ statuses: {} });
    expect(handlers.chatStatus({ threadId: "t1", runId: null }).showActivity).toBe(false);
  });
});

describe("ScopeSync host and environment invalidation", () => {
  it("removes deleted host scopes and immediately re-resolves invalidated environments", async () => {
    const store = makeStore();
    let now = 10_000;
    let branch = "main";
    const scopeSync = new ScopeSync({
      store,
      getThread: async () => ({ environmentId: "env_1" }),
      getEnvironment: async () => ({
        path: "/repo/wt1",
        projectId: "p1",
        branchName: branch,
        hostId: "host_remote",
      }),
      serverHostId: async () => "host_server",
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
      now: () => now,
    });

    const first = await scopeSync.refresh("t1", true);
    expect(first).toMatchObject({ branch: "main", hostId: "host_remote" });

    // Branch changes inside the 30s TTL: invalidating the environment allows an immediate refresh.
    branch = "feat/new-branch";
    now += 1_000;
    const affected = scopeSync.invalidateEnvironment("env_1");
    expect(affected).toEqual([{ threadId: "t1", active: true }]);
    const second = await scopeSync.refresh("t1", true);
    expect(second?.branch).toBe("feat/new-branch");

    // Host deletion drops the scope so remote watchers stop promptly.
    expect(scopeSync.removeHost("host_remote")).toBe(1);
    expect(scopeSync.get("t1")).toBeNull();
  });
});

describe("simulator host id and scoped RPC hints", () => {
  it("prefers bb.sdk.system.config().primaryHostId and honours threadId/projectId on read RPCs", async () => {
    const base = mkdtempSync(join(tmpdir(), "xcode-sim-scope-"));
    tempDirs.push(base);
    const projA = join(base, "proj-a");
    const projB = join(base, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    let pathsExistCalled = 0;
    const { bb, harness } = createFakePluginHost({
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
        projects: {
          list: async () => [
            {
              id: "proj_A",
              name: "Alpha",
              sources: [{ id: "src_A", isDefault: true, hostId: "host_primary", path: projA }],
            },
            {
              id: "proj_B",
              name: "Beta",
              sources: [{ id: "src_B", isDefault: true, hostId: "host_remote", path: projB }],
            },
          ],
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            threadId === "th_B"
              ? { id: "th_B", projectId: "proj_B", environmentId: "env_B" }
              : { id: "th_A", projectId: "proj_A", environmentId: "env_A" },
        },
        environments: {
          get: async ({ environmentId }: { environmentId: string }) =>
            environmentId === "env_B"
              ? { id: "env_B", path: projB, hostId: "host_remote" }
              : { id: "env_A", path: projA, hostId: "host_primary" },
        },
        hosts: {
          list: async () => [
            { id: "host_primary", name: "Studio Mac" },
            { id: "host_remote", name: "MacBook Pro" },
          ],
          pathsExist: async () => {
            pathsExistCalled += 1;
            return { existence: {} };
          },
        },
      },
    });
    harnesses.push(harness);

    const host: SimulatorHost = {
      db: harness.db,
      settings: (bb as { settings: { define(d: Record<string, unknown>): SimulatorHost["settings"] } }).settings.define(
        SIM_SETTINGS as never,
      ),
      mountCli: (run) => {
        (bb as { cli: { register(r: unknown): void } }).cli.register({
          name: "sim",
          summary: "Simulators",
          commands: SIM_VERBS,
          run,
        });
      },
      contributeInstructions: () => undefined,
      recentDestinations: () => [],
      bootedSimulators: () => [],
    };

    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      for (const sql of SIM_MIGRATIONS) harness.db.exec(sql);
      await installSimulators(bb as never, host);
    } finally {
      Object.defineProperty(process, "platform", original);
    }

    const scopeA = await resolveScope({ checkoutPath: projA, projectPath: null, projectId: "proj_A" });
    const scopeB = await resolveScope({ checkoutPath: projB, projectPath: null, projectId: "proj_B" });
    insertLook(harness.db, {
      id: "lk_A1",
      projectId: "proj_A",
      scopeKey: scopeA.scopeKey,
      kind: "stills",
      status: "ok",
      commitSha: "aaaaaaa",
      branch: "main",
      deviceKey: "dev",
      deviceUdid: null,
      deviceName: null,
      osVersion: null,
      scale: null,
      startedAt: 1,
    });
    insertLook(harness.db, {
      id: "lk_B1",
      projectId: "proj_B",
      scopeKey: scopeB.scopeKey,
      kind: "stills",
      status: "ok",
      commitSha: "bbbbbbb",
      branch: "main",
      deviceKey: "dev",
      deviceUdid: null,
      deviceName: null,
      osVersion: null,
      scale: null,
      startedAt: 2,
    });
    setBaseline(harness.db, scopeA.scopeKey, "dev", "lk_A1", "user", 10);
    setBaseline(harness.db, scopeB.scopeKey, "dev", "lk_B1", "user", 20);

    // Doctor reports checkoutElsewhere for th_B (remote host) without touching pathsExist.
    const docB = (await harness.callRpc("doctor", { threadId: "th_B" })) as {
      checkoutElsewhere: string | null;
    };
    expect(docB.checkoutElsewhere).toContain("MacBook Pro");
    expect(pathsExistCalled).toBe(0);

    // stillsLatest and baselineShow respect explicit threadId/projectId hints.
    const latestB = (await harness.callRpc("stillsLatest", { threadId: "th_B" })) as { lookId: string | null };
    expect(latestB.lookId).toBe("lk_B1");
    const baseB = (await harness.callRpc("baselineShow", { projectId: "proj_B" })) as { lookId: string | null };
    expect(baseB.lookId).toBe("lk_B1");
    // Backwards-compatible null input still works.
    const baseDefault = (await harness.callRpc("baselineShow", null)) as { lookId: string | null };
    expect(baseDefault.lookId).toBe("lk_A1");
  });
});
