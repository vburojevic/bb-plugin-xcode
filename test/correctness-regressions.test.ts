/**
 * Regression tests for Wave 1 Track 1 correctness fixes.
 */
import BetterSqlite3 from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseStillsPath } from "../app/sim/SimulatorsPanel.js";
import { sectionDevices, type PickerDevice } from "../app/sim/picker-model.js";
import { Engine } from "../src/engine.js";
import { gitInfoFor } from "../src/git.js";
import { LocalMachine } from "../src/machine.js";
import { ProcessObserver } from "../src/observe.js";
import { parseXcodebuildArgv } from "../src/proc.js";
import { ScopeSync } from "../src/scope-sync.js";
import { pruneShimBundles, shimPaths, shimScript } from "../src/shim.js";
import { MIGRATIONS as SIM_MIGRATIONS, prepareConnection } from "../src/sim/store.js";
import { FrameStore } from "../src/sim/framestore.js";
import {
  getLookMeta,
  insertFrame,
  insertLook,
  latestThreadLink,
  linkThread,
  setIdentityBaseline,
  unlinkThread,
  updateLook,
} from "../src/sim/frames.js";
import { planPrune } from "../src/sim/prune.js";
import { dirOf } from "../src/sim/stills.js";
import { compareAgainstBaseline, summarizeLook } from "../src/sim/stills-rpc.js";
import type { Ctx } from "../src/sim/context.js";
import { MIGRATIONS, Store, type Db } from "../src/store.js";
import { ThreadSync } from "../src/thread-sync.js";
import { parseLocaleDuration, parseTestNodes, parseTestSummary } from "../src/xcresult.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

describe("xcresult parsing fixes", () => {
  it("parses compound durations and numeric durationInSeconds", () => {
    expect(parseLocaleDuration("1m 12s")).toBe(72_000);
    expect(parseLocaleDuration("1h 2m 3.5s")).toBe(3_723_500);
    expect(parseLocaleDuration("1m 0,55s")).toBe(60_550);
  });

  it("collects nested Swift Testing failure messages and nested suite names", () => {
    const rows = parseTestNodes({
      testNodes: [
        {
          nodeType: "Unit test bundle",
          name: "AppTests",
          children: [
            {
              nodeType: "Test Suite",
              name: "OuterSuite",
              children: [
                {
                  nodeType: "Test Suite",
                  name: "InnerSuite",
                  children: [
                    {
                      nodeType: "Test Case",
                      name: "parameterized(_:)",
                      result: "Failed",
                      durationInSeconds: 1.25,
                      duration: "0,01s",
                      children: [
                        {
                          nodeType: "Arguments",
                          name: "case A",
                          children: [
                            {
                              nodeType: "Failure Message",
                              name: "Expectation failed: a == b",
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      suite: "OuterSuite/InnerSuite",
      target: "AppTests",
      durationMs: 1250,
      failureMessage: "Expectation failed: a == b",
    });
  });

  it("maps Skipped / Expected Failure test summaries with 0 failures to passed when total > 0", () => {
    expect(
      parseTestSummary({ result: "Skipped", totalTestCount: 3, failedTests: 0, skippedTests: 3 })?.status,
    ).toBe("passed");
    expect(
      parseTestSummary({
        result: "Expected Failure",
        totalTestCount: 1,
        failedTests: 0,
        expectedFailures: 1,
      })?.status,
    ).toBe("passed");
  });

  it("marks 0-test bundles detailed in Engine.foldBundle so they do not trigger re-parse loops", () => {
    const db = new BetterSqlite3(":memory:") as unknown as Db;
    for (const statement of MIGRATIONS) db.prepare(statement).run();
    const store = new Store(db);
    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => null,
      log: () => undefined,
    });
    const now = 1_700_000_000_000;
    store.insertRun({
      id: "r:1:1",
      status: "finishing",
      statusRank: 0,
      kind: "test",
      scheme: "App",
      container: null,
      configuration: null,
      destination: null,
      projectId: null,
      root: null,
      cwd: "/repo",
      pid: 1,
      cmdline: "xcodebuild test",
      startedAt: now,
      endedAt: now + 1000,
      errorCount: 0,
      warningCount: 0,
      analyzerCount: 0,
      testTotal: null,
      testFailed: null,
      testSkipped: null,
      bundlePath: "/tmp/empty.xcresult",
      detailed: false,
      branch: null,
      worktree: null,
      threadId: null,
      hostId: null,
    });
    const folded = engine.foldBundle(
      "/tmp/empty.xcresult",
      null,
      {
        status: "ended",
        startedAt: now,
        endedAt: now + 1000,
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        expectedFailures: 0,
        destination: null,
        tests: [],
      },
      [],
      now + 2000,
    );
    expect(folded).toBe(true);
    const updated = store.getRun("r:1:1")!;
    expect(updated.detailed).toBe(true);
    expect(updated.testTotal).toBe(0);
    expect(updated.testFailed).toBe(0);
  });
});

describe("Stills correctness fixes", () => {
  it("persists meta.diffed = false when odiffPath is null and resolves per-identity base frames", async () => {
    const dir = makeTempDir("xcsim-corr-");
    const db = new BetterSqlite3(join(dir, "data.db"));
    prepareConnection(db);
    for (const statement of SIM_MIGRATIONS) db.exec(statement);
    const store = new FrameStore(join(dir, "frames"));

    const seed = (id: string, hash: string, startedAt: number) => {
      insertLook(db, {
        id,
        projectId: "proj",
        scopeKey: "scope",
        kind: "stills",
        status: "ok",
        commitSha: id,
        branch: "main",
        deviceKey: "dev",
        deviceUdid: "u1",
        deviceName: "iPhone",
        osVersion: "26.5",
        scale: 3,
        startedAt,
      });
      insertFrame(db, {
        id: `fr_${id}`,
        lookId: id,
        identity: "preview:A.png",
        source: "preview",
        displayName: "A",
        groupName: "",
        relPath: "A.png",
        thumbRelPath: null,
        width: 100,
        height: 200,
        contentHash: hash,
        bytes: 1000,
        diffThreshold: null,
        sidecarJson: null,
        foregroundBundleId: null,
        capturedAt: startedAt,
      });
    };

    seed("lk_base1", "h1", 10);
    seed("lk_base2", "h2", 20);
    seed("lk_head", "h3", 30);
    setIdentityBaseline(db, "scope", "dev", "preview:A.png", "lk_base2", "user", 25);

    const ctx = {
      pluginId: "xcode",
      db,
      framesRoot: join(dir, "frames"),
      store,
      settings: () => ({ diffThreshold: 0.001 }),
    } as unknown as Ctx;

    await compareAgainstBaseline(ctx, "lk_head", [], {
      scopeKey: "scope",
      projectId: "proj",
      checkoutPath: "/repo",
      device: { udid: "u1", name: "iPhone", osVersion: "26.5" },
      scale: 3,
      commitSha: "lk_head",
      branch: "main",
      target: {
        projectRelPath: "App.xcodeproj",
        shape: "xcodeproj",
        scheme: "App",
        destination: "",
        derivedDataPath: "/tmp",
        resultBundlePath: "/tmp",
      },
      testTargetName: "AppTests",
      odiffPath: null,
      globalThreshold: 0.001,
    });

    expect(getLookMeta(db, "lk_head").diffed).toBe(false);
    expect(getLookMeta(db, "lk_head").threshold).toBe(0.001);

    const summary = await summarizeLook(ctx, {
      id: "lk_head",
      projectId: "proj",
      scopeKey: "scope",
      kind: "stills",
      status: "ok",
      commitSha: "lk_head",
      branch: "main",
      deviceKey: "dev",
      deviceUdid: "u1",
      deviceName: "iPhone",
      osVersion: "26.5",
      scale: 3,
      startedAt: 30,
      endedAt: 31,
      frameCount: 1,
      expectedCount: 1,
      manifestRan: true,
      bytesTotal: 1000,
      error: null,
    });
    expect(summary.undiffed).toBe(true);
    expect(summary.rows[0]?.baseUrl).toContain("look=lk_base2");
    expect(summary.rows[0]?.baseUrl).toContain("frame=fr_lk_base2");
    db.close();
  });

  it("keeps only one thread_links row per thread, unlinks on archive, and skips running looks in planPrune", () => {
    const dir = makeTempDir("xcsim-links-");
    const db = new BetterSqlite3(join(dir, "data.db"));
    prepareConnection(db);
    for (const statement of SIM_MIGRATIONS) db.exec(statement);

    const seed = (id: string, status: "ok" | "running", startedAt: number) => {
      insertLook(db, {
        id,
        projectId: "p",
        scopeKey: "s",
        kind: "stills",
        status,
        commitSha: null,
        branch: null,
        deviceKey: "d",
        deviceUdid: "u",
        deviceName: "iPhone",
        osVersion: "26.5",
        scale: 3,
        startedAt,
      });
      updateLook(db, id, { bytesTotal: 1024 * 1024 });
    };

    seed("lk_1", "ok", 1);
    seed("lk_2", "ok", 2);
    seed("lk_running", "running", 0);

    linkThread(db, "th_1", "lk_1", 10);
    linkThread(db, "th_1", "lk_2", 20);
    expect(latestThreadLink(db, "th_1")?.lookId).toBe("lk_2");

    // lk_1 is no longer protected because th_1 moved to lk_2; lk_running is skipped.
    const plan = planPrune({ db, retainLooks: 0, diskBudgetBytes: 0 });
    expect(plan.evict.map((l) => l.id)).toEqual(["lk_1"]);

    unlinkThread(db, "th_1");
    expect(latestThreadLink(db, "th_1")).toBeNull();
    const afterUnlink = planPrune({ db, retainLooks: 0, diskBudgetBytes: 0 });
    expect(afterUnlink.evict.map((l) => l.id).sort()).toEqual(["lk_1", "lk_2"]);
    db.close();
  });

  it("handles both file manifest paths and bare directory paths in dirOf", () => {
    const base = {
      scheme: "App",
      destination: "",
      derivedDataPath: "/tmp",
      resultBundlePath: "/tmp",
    };
    expect(dirOf({ ...base, shape: "spm", projectRelPath: "packages/Kit/Package.swift" })).toBe(
      "packages/Kit",
    );
    expect(dirOf({ ...base, shape: "spm", projectRelPath: "packages/Kit" })).toBe("packages/Kit");
    expect(dirOf({ ...base, shape: "xcodeproj", projectRelPath: "ios/App.xcodeproj" })).toBe("ios");
  });
});

describe("path, git, proc, shim, observer, and sync fixes", () => {
  it("resolves relative gitdir pointers in linked worktrees", async () => {
    const dir = makeTempDir("bb-git-rel-");
    const repo = join(dir, "repo");
    const realGitDir = join(dir, "main", ".git", "worktrees", "wt1");
    mkdirSync(repo, { recursive: true });
    mkdirSync(realGitDir, { recursive: true });
    writeFileSync(join(repo, ".git"), "gitdir: ../main/.git/worktrees/wt1\n");
    writeFileSync(join(realGitDir, "HEAD"), "ref: refs/heads/feat/rel-gitdir\n");

    const info = await gitInfoFor(repo);
    expect(info?.branch).toBe("feat/rel-gitdir");
    expect(info?.isLinkedWorktree).toBe(true);
  });

  it("preserves spaces inside argv tokens in parseXcodebuildArgv", () => {
    const parsed = parseXcodebuildArgv([
      "/usr/bin/xcodebuild",
      "-scheme",
      "My App",
      "-workspace",
      "/Users/me/My App/My App.xcworkspace",
      "-derivedDataPath",
      "Derived Data",
      "test",
    ]);
    expect(parsed.scheme).toBe("My App");
    expect(parsed.container).toBe("/Users/me/My App/My App.xcworkspace");
    expect(parsed.derivedDataPath).toBe("Derived Data");
    expect(parsed.kind).toBe("test");
  });

  it("resolves relative paths against cwd and does not cache null cwd or stale git branch", async () => {
    let cwdCalls = 0;
    let branch = "main";
    const observer = new ProcessObserver({
      ps: async () =>
        "  123     1 00:05 /usr/bin/xcodebuild -scheme App -derivedDataPath .dd -resultBundlePath out.xcresult -project App.xcodeproj build\n",
      cwdOf: async () => {
        cwdCalls += 1;
        return cwdCalls === 1 ? null : "/Users/me/App";
      },
      gitOf: async () => ({ root: "/Users/me/App", branch, worktree: "App", isLinkedWorktree: false }),
    });

    const first = await observer.snapshot(100_000);
    expect(first?.[0]?.cwd).toBeNull();

    const second = await observer.snapshot(101_000);
    expect(second?.[0]?.cwd).toBe("/Users/me/App");
    expect(second?.[0]?.derivedDataPath).toBe("/Users/me/App/.dd");
    expect(second?.[0]?.resultBundlePath).toBe("/Users/me/App/out.xcresult");
    expect(second?.[0]?.container).toBe("/Users/me/App/App.xcodeproj");
    expect(second?.[0]?.branch).toBe("main");

    branch = "feat/switched";
    const third = await observer.snapshot(120_000);
    expect(third?.[0]?.branch).toBe("feat/switched");
  });

  it("ignores non-absolute roots in Store.upsertRoot", () => {
    const db = new BetterSqlite3(":memory:") as unknown as Db;
    for (const statement of MIGRATIONS) db.prepare(statement).run();
    const store = new Store(db);
    expect(store.upsertRoot(".dd", null, "process", 1)).toBe(false);
    expect(store.listRoots()).toEqual([]);
  });

  it("skips flag values and query flags in shimScript and protects active/unfinalized bundles in pruneShimBundles", async () => {
    const dir = makeTempDir("bb-shim-");
    const fakeReal = join(dir, "real-xcodebuild");
    writeFileSync(fakeReal, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(fakeReal, 0o755);

    const scriptPath = join(dir, "shim");
    const bundleDir = join(dir, "bundles");
    writeFileSync(scriptPath, shimScript(bundleDir).replace("/usr/bin/xcodebuild", fakeReal));
    chmodSync(scriptPath, 0o755);

    // `-scheme test` with `-list` must NOT be instrumented.
    const queryOut = execFileSync(scriptPath, ["-scheme", "test", "-list"], { encoding: "utf8" });
    expect(queryOut).not.toContain("-resultBundlePath");

    // `-scheme test` with no build verb must NOT be instrumented.
    const flagValOut = execFileSync(scriptPath, ["-scheme", "test", "-showBuildSettings"], {
      encoding: "utf8",
    });
    expect(flagValOut).not.toContain("-resultBundlePath");

    // Inline `-resultBundlePath=...` must NOT add a second bundle.
    const inlineOut = execFileSync(scriptPath, ["-resultBundlePath=/tmp/x.xcresult", "build"], {
      encoding: "utf8",
    });
    expect(inlineOut.match(/-resultBundlePath/g)).toHaveLength(1);

    // Real build IS instrumented.
    const buildOut = execFileSync(scriptPath, ["-scheme", "test", "build"], { encoding: "utf8" });
    expect(buildOut).toContain("-resultBundlePath");

    // pruneShimBundles skips active bundles and recent unfinalized bundles.
    const dataDir = join(dir, "data");
    const bundles = shimPaths(dataDir).bundleDir;
    const active = join(bundles, "active.xcresult");
    const unfinalized = join(bundles, "writing.xcresult");
    const oldFinalized = join(bundles, "old.xcresult");
    mkdirSync(active, { recursive: true });
    mkdirSync(unfinalized, { recursive: true });
    mkdirSync(oldFinalized, { recursive: true });
    writeFileSync(join(active, "Info.plist"), "x");
    writeFileSync(join(oldFinalized, "Info.plist"), "x");
    const now = Date.now();
    const oldDate = new Date(now - 10 * 86_400_000);
    utimesSync(oldFinalized, oldDate, oldDate);

    const pruned = await pruneShimBundles(
      dataDir,
      { maxAgeMs: 2 * 86_400_000, maxTotalBytes: 0 },
      now,
      new Set([active]),
    );
    expect(pruned.removed).toBe(1);
  });

  it("filters old manifest entries with LocalMachine notBefore", async () => {
    const dir = makeTempDir("bb-manifest-cutoff-");
    const root = join(dir, "DerivedData", "App");
    mkdirSync(join(root, "Logs", "Build"), { recursive: true });
    const oldApple = 100; // year 2001
    const freshEpoch = 1_700_000_000_000;
    const freshApple = (freshEpoch - Date.UTC(2001, 0, 1)) / 1000;
    writeFileSync(
      join(root, "Logs", "Build", "LogStoreManifest.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>logs</key><dict>
  <key>old</key><dict><key>uniqueIdentifier</key><string>old</string><key>title</key><string>Build App</string><key>timeStartedRecording</key><real>${oldApple}</real><key>timeStoppedRecording</key><real>${oldApple + 5}</real></dict>
  <key>new</key><dict><key>uniqueIdentifier</key><string>new</string><key>title</key><string>Build App</string><key>timeStartedRecording</key><real>${freshApple}</real><key>timeStoppedRecording</key><real>${freshApple + 5}</real></dict>
</dict></dict></plist>`,
    );
    const machine = new LocalMachine({
      dataDir: dir,
      resolveTool: async () => null,
      notBefore: () => freshEpoch - 60_000,
    });
    const manifests = await machine.readManifests([{ path: root, ifModifiedSince: null }]);
    expect(manifests[0]?.domains[0]?.entries.map((e) => e.uniqueIdentifier)).toEqual(["new"]);
  });

  it("does not pin ThreadSync cursor on foreground non-build commands and re-runs when marked dirty", async () => {
    const db = new BetterSqlite3(":memory:") as unknown as Db;
    for (const statement of MIGRATIONS) db.prepare(statement).run();
    const store = new Store(db);
    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => "th_1",
      log: () => undefined,
    });
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const sync = new ThreadSync({
      engine,
      listEvents: async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
          return [
            {
              id: "e1",
              seq: 1,
              createdAt: 1_700_000_000_000,
              type: "item/started",
              data: { item: { type: "commandExecution", id: "c1", command: "git status", cwd: "" } },
            },
            { id: "e2", seq: 2, createdAt: 1_700_000_001_000, type: "item/completed", data: {} },
          ];
        }
        return [];
      },
      kvGet: async () => undefined,
      kvSet: async () => undefined,
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
      now: () => 1_700_000_002_000,
    });

    const first = sync.reconcile("th_1");
    await sync.reconcile("th_1"); // triggers dirty while first is in-flight
    releaseFirst();
    await first;
    // Ran once for initial pass and once more for dirty flag, and cursor advanced past `git status`.
    expect(calls).toBe(2);
  });

  it("deduplicates concurrent ScopeSync.refresh calls per thread", async () => {
    const db = new BetterSqlite3(":memory:") as unknown as Db;
    for (const statement of MIGRATIONS) db.prepare(statement).run();
    const store = new Store(db);
    const getThread = vi.fn(async () => ({ environmentId: "env_1" }));
    const sync = new ScopeSync({
      store,
      getThread,
      getEnvironment: async () => ({ path: "/repo", projectId: "p", branchName: "main", hostId: null }),
      serverHostId: async () => null,
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
    });
    await Promise.all([sync.refresh("th_1", true), sync.refresh("th_1", true)]);
    expect(getThread).toHaveBeenCalledTimes(1);
  });

  it("excludes Booting devices from recentRows and handles malformed percent-encoding in parseStillsPath", () => {
    const booting: PickerDevice = {
      udid: "u1",
      name: "iPhone 17 Pro",
      state: "Booting",
      osVersion: "26.5",
      platform: "iOS",
      family: "iphone",
      isAvailable: true,
      lastBootedAt: 1000,
      lastBuiltAt: null,
    };
    const unknownPlat: PickerDevice = {
      udid: "u2",
      name: "Mystery",
      state: "Shutdown",
      osVersion: "1.0",
      platform: "carOS",
      family: "other",
      isAvailable: true,
      lastBootedAt: null,
      lastBuiltAt: null,
    };
    const ios: PickerDevice = {
      udid: "u3",
      name: "iPhone 16",
      state: "Shutdown",
      osVersion: "26.5",
      platform: "iOS",
      family: "iphone",
      isAvailable: true,
      lastBootedAt: null,
      lastBuiltAt: null,
    };
    const sections = sectionDevices([booting, unknownPlat, ios], {
      bootedUdids: [],
      query: "",
      now: 2000,
    });
    expect(sections.booted.map((d) => d.udid)).toEqual(["u1"]);
    expect(sections.recent).toEqual([]);
    expect(sections.groups.map((g) => g.label)).toEqual(["iOS 26.5", "carOS 1.0"]);

    expect(parseStillsPath("stills/lk_1/bad%ZZname")).toEqual({
      lookId: "lk_1",
      identity: "bad%ZZname",
    });
  });
});
