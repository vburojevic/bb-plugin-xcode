import Database from "better-sqlite3";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RANK, type Run } from "../src/model";
import { MIGRATIONS, Store, type Db } from "../src/store";

const NOW = 1_700_000_000_000;
const DAY_MS = 86_400_000;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    status: "ended",
    statusRank: RANK.observed,
    kind: "unknown",
    scheme: null,
    container: null,
    configuration: null,
    destination: null,
    projectId: null,
    root: null,
    cwd: null,
    pid: 1,
    cmdline: "xcodebuild -find swiftc",
    startedAt: NOW - 10 * DAY_MS,
    endedAt: NOW - 10 * DAY_MS + 100,
    errorCount: 0,
    warningCount: 0,
    analyzerCount: 0,
    testTotal: null,
    testFailed: null,
    testSkipped: null,
    bundlePath: null,
    detailed: false,
    branch: null,
    worktree: null,
    threadId: null,
    hostId: null,
    ...overrides,
  };
}

function openTempStore(): { db: Database.Database; store: Store; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "bb-xcode-store-maint-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "xcode.db");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  for (const statement of MIGRATIONS) db.prepare(statement).run();
  return { db, store: new Store(db as unknown as Db), dbPath };
}

describe("Store WAL checkpoint and incremental vacuum", () => {
  it("checkpoints passively, truncates on full checkpoint, and restores busy_timeout", () => {
    const { db, store, dbPath } = openTempStore();
    try {
      db.pragma("busy_timeout = 5000");
      for (let i = 0; i < 40; i += 1) {
        store.insertRun(
          makeRun(`r:wal:${i}`, {
            kind: "build",
            scheme: "App",
            status: "passed",
            cmdline: "x".repeat(2048),
          }),
        );
      }

      const walPath = `${dbPath}-wal`;
      expect(statSync(walPath).size).toBeGreaterThan(0);

      // Passive checkpoint succeeds without error.
      store.checkpointPassive();

      // Truncate checkpoint folds and zeroes the WAL file and restores busy_timeout.
      store.checkpoint("TRUNCATE");
      expect(statSync(walPath).size).toBe(0);
      expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    } finally {
      db.close();
    }
  });

  it("converts auto_vacuum = 0 to INCREMENTAL and reclaims all requested pages via incremental_vacuum", () => {
    const { db, store } = openTempStore();
    try {
      expect(db.pragma("auto_vacuum", { simple: true })).toBe(0);

      // First call converts the DB header from 0 (NONE) to 2 (INCREMENTAL).
      store.incrementalVacuum(200);
      expect(db.pragma("auto_vacuum", { simple: true })).toBe(2);

      // Insert and delete enough rows to create >200 freelist pages, then reclaim incrementally.
      for (let i = 0; i < 300; i += 1) {
        store.insertRun(
          makeRun(`r:vac:${i}`, {
            kind: "unknown",
            status: "ended",
            cmdline: "y".repeat(4096),
          }),
        );
      }
      store.pruneNoiseRuns(NOW);
      const freelistBefore = db.pragma("freelist_count", { simple: true }) as number;
      expect(freelistBefore).toBeGreaterThanOrEqual(200);

      store.incrementalVacuum(200);
      const freelistAfter = db.pragma("freelist_count", { simple: true }) as number;
      expect(freelistBefore - freelistAfter).toBe(Math.min(freelistBefore, 200));
    } finally {
      db.close();
    }
  });
});

describe("Store.pruneNoiseRuns", () => {
  it("prunes only old unknown/ended noise rows and their children while preserving real runs", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.prepare(statement).run();
    const store = new Store(db as unknown as Db);
    try {
      const cutoff = NOW - 7 * DAY_MS;

      // Should be pruned: unknown + ended + scheme null + root null + older than cutoff.
      store.insertRun(makeRun("r:old-noise", { startedAt: cutoff - 1_000 }));
      store.replaceFindings("r:old-noise", [
        {
          runId: "r:old-noise",
          severity: "warning",
          message: "noise warning",
          filePath: null,
          line: null,
          target: null,
        },
      ]);
      store.replaceTests("r:old-noise", [
        {
          runId: "r:old-noise",
          suite: "S",
          name: "t",
          status: "passed",
          durationMs: 1,
          failureMessage: null,
          target: null,
        },
      ]);

      // Should be KEPT: recent noise row inside the 7-day window.
      store.insertRun(makeRun("r:recent-noise", { startedAt: cutoff + 1_000 }));
      // Should be KEPT: real build that ended without a verdict (kind !== 'unknown').
      store.insertRun(
        makeRun("r:old-build-ended", {
          kind: "build",
          scheme: "App",
          status: "ended",
          startedAt: cutoff - 5 * DAY_MS,
        }),
      );
      // Should be KEPT: unknown run that has a DerivedData root (not noise).
      store.insertRun(
        makeRun("r:old-unknown-root", {
          root: "/tmp/DerivedData/App-abc",
          startedAt: cutoff - 5 * DAY_MS,
        }),
      );
      // Should be KEPT: unknown run that received a real verdict.
      store.insertRun(
        makeRun("r:old-unknown-passed", {
          status: "passed",
          statusRank: RANK.logged,
          startedAt: cutoff - 5 * DAY_MS,
        }),
      );

      const removed = store.pruneNoiseRuns(cutoff);
      expect(removed).toBe(1);
      expect(store.getRun("r:old-noise")).toBeNull();
      expect(store.listFindings("r:old-noise")).toEqual([]);
      expect(store.listTests("r:old-noise")).toEqual([]);

      expect(store.getRun("r:recent-noise")).not.toBeNull();
      expect(store.getRun("r:old-build-ended")).not.toBeNull();
      expect(store.getRun("r:old-unknown-root")).not.toBeNull();
      expect(store.getRun("r:old-unknown-passed")).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
