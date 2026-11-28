import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isLiveProgressPayload } from "../src/channel.js";
import { Collector } from "../src/collector.js";
import { Engine } from "../src/engine.js";
import { LocalMachine } from "../src/machine.js";
import { RANK, type Run } from "../src/model.js";
import { MIGRATIONS, Store, type Db } from "../src/store.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeStore(): Store {
  const db = new BetterSqlite3(":memory:");
  for (const stmt of MIGRATIONS) db.exec(stmt);
  return new Store(db as unknown as Db);
}

const SAMPLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>logs</key>
  <dict>
    <key>UUID-1</key>
    <dict>
      <key>title</key><string>Build App</string>
      <key>timeStartedRecording</key><real>790000000</real>
      <key>timeStoppedRecording</key><real>790000010</real>
      <key>uniqueIdentifier</key><string>UUID-1</string>
    </dict>
  </dict>
</dict>
</plist>`;

describe("Track 3 performance guards", () => {
  it("identifies live-progress realtime payloads accurately", () => {
    expect(isLiveProgressPayload({ at: 1, kind: "live-progress", live: { errors: 0 } })).toBe(true);
    expect(isLiveProgressPayload({ at: 1, live: { section: "Compile" } })).toBe(true);
    expect(isLiveProgressPayload({ at: 1 })).toBe(false);
    expect(isLiveProgressPayload(null)).toBe(false);
    expect(isLiveProgressPayload("ping")).toBe(false);
  });

  it("skips re-reading unchanged LocalMachine manifests via ifModifiedSince", async () => {
    const root = mkdtempSync(join(tmpdir(), "bb-xcode-manifest-"));
    temps.push(root);
    const buildLogs = join(root, "Logs", "Build");
    mkdirSync(buildLogs, { recursive: true });
    const manifestPath = join(buildLogs, "LogStoreManifest.plist");
    writeFileSync(manifestPath, SAMPLE_PLIST);
    const fixedTime = new Date(1_700_000_000_000);
    utimesSync(manifestPath, fixedTime, fixedTime);

    const machine = new LocalMachine({
      dataDir: root,
      resolveTool: async () => null,
    });

    const first = await machine.readManifests([{ path: root, ifModifiedSince: null }]);
    expect(first).toHaveLength(1);
    expect(first[0]!.domains).toHaveLength(1);
    const mtimeMs = first[0]!.domains[0]!.mtimeMs;
    expect(mtimeMs).not.toBeNull();

    // Passing the reported mtime short-circuits without returning domains.
    const unchanged = await machine.readManifests([{ path: root, ifModifiedSince: mtimeMs }]);
    expect(unchanged).toHaveLength(1);
    expect(unchanged[0]!.domains).toEqual([]);

    // Updating the manifest mtime triggers a fresh read.
    const newerTime = new Date(1_700_000_010_000);
    utimesSync(manifestPath, newerTime, newerTime);
    const modified = await machine.readManifests([{ path: root, ifModifiedSince: mtimeMs }]);
    expect(modified[0]!.domains).toHaveLength(1);
    expect(modified[0]!.domains[0]!.mtimeMs).toBeGreaterThan(mtimeMs!);
  });

  it("returns false on repeated unchanged tooEarly manifest entries without rewriting SQLite", () => {
    const store = makeStore();
    const updateSpy = vi.spyOn(store, "updateRun");
    const now = 1_700_000_000_000;
    const running: Run = {
      id: "r:100:1",
      status: "running",
      statusRank: RANK.observed,
      kind: "build",
      scheme: "App",
      container: "/repo/App.xcworkspace",
      configuration: "Debug",
      destination: null,
      projectId: null,
      root: "/DerivedData/App",
      cwd: "/repo",
      pid: 100,
      cmdline: "xcodebuild",
      startedAt: now,
      endedAt: null,
      errorCount: 0,
      warningCount: 1,
      analyzerCount: 0,
      testTotal: null,
      testFailed: null,
      testSkipped: null,
      bundlePath: null,
      detailed: false,
      branch: null,
      worktree: null,
      threadId: "t1",
      hostId: null,
    };
    store.insertRun(running);

    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => "t1",
      log: () => {},
    });

    const entry = {
      uniqueIdentifier: "M-1",
      title: "Build App",
      scheme: "App",
      startedAt: now + 1000,
      endedAt: now + 5000,
      status: "passed" as const,
      errorCount: 0,
      warningCount: 1,
      analyzerCount: 0,
      testFailureCount: 0,
    };

    // First pass: nothing on `running` changed and it is still running (`tooEarly`),
    // so it must not perform a no-op SQLite update or mark the entry seen.
    expect(engine.foldManifestEntry("/DerivedData/App", "build", entry, now + 6000)).toBe(false);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(store.hasSeen("manifest:M-1")).toBe(false);

    // If warningCount increases, it DOES write once, then goes quiet on repeat.
    expect(
      engine.foldManifestEntry("/DerivedData/App", "build", { ...entry, warningCount: 3 }, now + 7000),
    ).toBe(true);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(
      engine.foldManifestEntry("/DerivedData/App", "build", { ...entry, warningCount: 3 }, now + 8000),
    ).toBe(false);
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it("coalesces overlapping fullScan calls into a single pass and supports sweepOnly", async () => {
    const store = makeStore();
    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => null,
      log: () => {},
    });
    let releaseList!: () => void;
    const listProjects = vi.fn(
      () =>
        new Promise<Array<{ id: string; name: string; path: string }>>((resolve) => {
          releaseList = () => resolve([]);
        }),
    );
    const discoverRoots = vi.fn(async () => []);
    const readManifests = vi.fn(async () => []);
    const listBundles = vi.fn(async () => ({ candidates: [], finalized: new Set<string>() }));

    const collector = new Collector(
      {
        store,
        engine,
        listProjects,
        log: { debug: () => {}, warn: () => {} },
        dataDir: "/tmp/unused",
        io: {
          snapshot: async () => [],
          discoverRoots,
          readManifests,
          listBundles,
          parseBundle: async () => ({ status: "empty" }),
        },
      },
      { scanProjects: true, extraRoots: [] },
    );

    const a = collector.fullScan(1000);
    const b = collector.fullScan(1000);
    releaseList();
    await Promise.all([a, b]);

    expect(listProjects).toHaveBeenCalledTimes(1);
    expect(discoverRoots).toHaveBeenCalledTimes(1);

    // sweepOnly runs sweeps without calling listProjects or discoverRoots again.
    await collector.sweepOnly(2000);
    expect(listProjects).toHaveBeenCalledTimes(1);
    expect(discoverRoots).toHaveBeenCalledTimes(1);
    expect(listBundles).toHaveBeenCalledTimes(2);
  });
});
