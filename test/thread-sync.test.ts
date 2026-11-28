/**
 * Paging forward through a thread's history without losing a verdict.
 *
 * The cursor is the whole point of `ThreadSync`, and the failure it must not
 * have is silent: resume too far forward and a background task's exit arrives
 * with its launching command already behind the cursor, so the outcome parser
 * cannot interpret it and the build never gets its verdict. Nothing errors;
 * the run just sits at `ended` forever.
 */

import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";

import { Engine } from "../src/engine";
import { RANK, type Run } from "../src/model";
import { MIGRATIONS, Store, type Db } from "../src/store";
import { MAX_PAGES, PAGE_SIZE, REPLAY_WINDOW_MS, ThreadSync } from "../src/thread-sync";
import type { ThreadEventLike } from "../src/thread-outcome";

const NOW = 1_700_000_000_000;
const THREAD = "thr_build";

function makeStore(): Store {
  const db = new Database(":memory:") as unknown as Db;
  for (const statement of MIGRATIONS) db.prepare(statement).run();
  return new Store(db);
}

function buildRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "r:1:1",
    status: "ended",
    statusRank: RANK.observed,
    kind: "build",
    scheme: "App",
    container: null,
    configuration: null,
    destination: null,
    projectId: null,
    root: null,
    cwd: "/w/App",
    pid: 1,
    cmdline: null,
    startedAt: NOW,
    endedAt: NOW + 30_000,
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
    threadId: THREAD,
    hostId: null,
    ...overrides,
  };
}

function startEvent(seq: number, id: string, at: number): ThreadEventLike {
  return {
    id: `e${seq}`,
    seq,
    createdAt: at,
    type: "item/started",
    data: {
      item: {
        type: "commandExecution",
        id,
        command: "./scripts/build_app.sh build",
        cwd: "",
      },
    },
  };
}

function completedEvent(
  seq: number,
  taskId: string,
  parent: string,
  at: number,
): ThreadEventLike {
  return {
    id: `e${seq}`,
    seq,
    createdAt: at,
    type: "item/backgroundTask/completed",
    data: {
      item: {
        type: "backgroundTask",
        id: taskId,
        parentToolCallId: parent,
        status: "completed",
        summary: "Command finished with exit code 0",
      },
    },
  };
}

/** An unrelated event, so histories have bulk the cursor can skip. */
function noise(seq: number, at: number): ThreadEventLike {
  return {
    id: `e${seq}`,
    seq,
    createdAt: at,
    type: "item/completed",
    data: {},
  };
}

interface Harness {
  store: Store;
  sync: ThreadSync;
  /** Sequence numbers each `listEvents` call started after. */
  reads: Array<string | undefined>;
  /** `limit` strings passed to each `listEvents` call. */
  limits: string[];
  kv: Map<string, unknown>;
  setHistory(events: ThreadEventLike[]): void;
}

function harness(now = NOW + 60_000): Harness {
  const store = makeStore();
  const engine = new Engine(store, {
    projectFor: () => null,
    threadFor: () => THREAD,
    log: () => undefined,
  });
  let history: ThreadEventLike[] = [];
  const reads: Array<string | undefined> = [];
  const limits: string[] = [];
  const kv = new Map<string, unknown>();

  const sync = new ThreadSync({
    engine,
    async listEvents({ afterSeq, limit }) {
      reads.push(afterSeq);
      limits.push(limit);
      const parsedLimit = Number(limit);
      if (!Number.isFinite(parsedLimit) || parsedLimit > 100) {
        throw new Error("HTTP 400: Thread event limit cannot exceed 100");
      }
      const from = afterSeq === undefined ? -1 : Number(afterSeq);
      return history
        .filter((event) => event.seq > from)
        .slice(0, parsedLimit);
    },
    async kvGet<T>(key: string): Promise<T | undefined> {
      return kv.get(key) as T | undefined;
    },
    async kvSet(key: string, value: unknown): Promise<void> {
      kv.set(key, value);
    },
    log: () => undefined,
    isDisposed: () => false,
    onChanged: () => undefined,
    now: () => now,
  });

  return {
    store,
    sync,
    reads,
    limits,
    kv,
    setHistory: (events) => {
      history = events;
    },
  };
}

describe("ThreadSync", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("folds a completed background command into its build", async () => {
    h.store.insertRun(buildRun());
    h.setHistory([
      startEvent(1, "call_1", NOW - 1_000),
      completedEvent(2, "task_1", "call_1", NOW + 40_000),
    ]);

    await h.sync.reconcile(THREAD);
    expect(h.store.getRun("r:1:1")!.status).toBe("passed");
  });

  it("resumes after the last read event once nothing is pending", async () => {
    h.setHistory([noise(1, NOW), noise(2, NOW), noise(3, NOW)]);

    await h.sync.reconcile(THREAD);
    await h.sync.reconcile(THREAD);

    // First pass reads from the beginning; the second resumes rather than
    // re-reading the whole history, which is the entire point.
    expect(h.reads).toEqual([undefined, "3"]);
  });

  /**
   * The regression this class exists to avoid. A launcher whose exit has not
   * arrived yet must still be readable on the next pass, or its verdict is
   * lost the moment the two events fall on opposite sides of a cursor.
   */
  it("does not advance past a launcher still awaiting its exit", async () => {
    h.store.insertRun(buildRun());
    h.setHistory([
      noise(1, NOW - 5_000),
      startEvent(2, "call_1", NOW - 1_000),
      noise(3, NOW),
    ]);

    await h.sync.reconcile(THREAD);
    expect(h.store.getRun("r:1:1")!.status).toBe("ended");

    // The build finishes and reports, on the far side of where a naive cursor
    // would have resumed.
    h.setHistory([
      noise(1, NOW - 5_000),
      startEvent(2, "call_1", NOW - 1_000),
      noise(3, NOW),
      completedEvent(4, "task_1", "call_1", NOW + 40_000),
    ]);
    await h.sync.reconcile(THREAD);

    // Resumed from just before the launcher, so both halves were in hand.
    expect(h.reads).toEqual([undefined, "1"]);
    expect(h.store.getRun("r:1:1")!.status).toBe("passed");
  });

  it("does not let an ancient unfinished command pin the cursor forever", async () => {
    // Most `commandExecution` items are ordinary foreground commands that
    // never report as background tasks. Without a horizon, the first one would
    // hold the cursor at the start of the thread for the rest of the session.
    h.setHistory([
      startEvent(1, "call_ancient", NOW - REPLAY_WINDOW_MS - 60_000),
      noise(2, NOW),
    ]);

    await h.sync.reconcile(THREAD);
    await h.sync.reconcile(THREAD);

    expect(h.reads).toEqual([undefined, "2"]);
  });

  it("never folds the same task twice", async () => {
    h.store.insertRun(buildRun());
    h.setHistory([
      startEvent(1, "call_1", NOW - 1_000),
      completedEvent(2, "task_1", "call_1", NOW + 40_000),
    ]);

    await h.sync.reconcile(THREAD);
    // A verified verdict lands afterwards; a replay of the same task must not
    // be able to talk over it.
    const run = h.store.getRun("r:1:1")!;
    run.status = "failed";
    run.statusRank = RANK.verified;
    h.store.updateRun(run);

    h.sync.forget(THREAD);
    await h.sync.reconcile(THREAD);
    expect(h.store.getRun("r:1:1")!.status).toBe("failed");
  });

  it("persists the cursor and the processed tasks", async () => {
    h.store.insertRun(buildRun());
    h.setHistory([
      startEvent(1, "call_1", NOW - 1_000),
      completedEvent(2, "task_1", "call_1", NOW + 40_000),
    ]);

    await h.sync.reconcile(THREAD);

    expect(h.kv.get("thread-cursors")).toEqual({ [THREAD]: "2" });
    expect(h.kv.get("processed-thread-tasks")).toEqual(["task_1"]);
  });

  it("requests pages within the API's 100-event cap and folds outcomes spanning multiple pages", async () => {
    expect(PAGE_SIZE).toBe(100);
    h.store.insertRun(buildRun());

    // 250 events: launcher on page 1 (seq 20), completion on page 3 (seq 240).
    const events: ThreadEventLike[] = [];
    for (let seq = 1; seq <= 250; seq += 1) {
      if (seq === 20) events.push(startEvent(seq, "call_cross", NOW - 1_000));
      else if (seq === 240)
        events.push(completedEvent(seq, "task_cross", "call_cross", NOW + 40_000));
      else events.push(noise(seq, NOW));
    }
    h.setHistory(events);

    await h.sync.reconcile(THREAD);

    expect(h.limits).toEqual(["100", "100", "100"]);
    expect(h.reads).toEqual([undefined, "100", "200"]);
    expect(h.store.getRun("r:1:1")!.status).toBe("passed");
    expect(h.kv.get("thread-cursors")).toEqual({ [THREAD]: "250" });
  });

  it("terminates cleanly when total events are an exact multiple of PAGE_SIZE", async () => {
    const events: ThreadEventLike[] = [];
    for (let seq = 1; seq <= PAGE_SIZE * 2; seq += 1) {
      events.push(noise(seq, NOW));
    }
    h.setHistory(events);

    await h.sync.reconcile(THREAD);

    expect(h.reads).toEqual([undefined, "100", "200"]);
    expect(h.kv.get("thread-cursors")).toEqual({ [THREAD]: "200" });
  });

  it("stops paging if an API returns a non-advancing page instead of looping to MAX_PAGES", async () => {
    const store = makeStore();
    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => THREAD,
      log: () => undefined,
    });
    const stuckPage = Array.from({ length: PAGE_SIZE }, (_, i) =>
      noise(i + 1, NOW),
    );
    let calls = 0;
    const sync = new ThreadSync({
      engine,
      async listEvents() {
        calls += 1;
        return stuckPage;
      },
      async kvGet() {
        return undefined;
      },
      async kvSet() {},
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
      now: () => NOW + 60_000,
    });

    await sync.reconcile(THREAD);
    expect(calls).toBe(2);
    expect(calls).toBeLessThan(MAX_PAGES);
  });

  it("caps a single reconciliation pass at MAX_PAGES", async () => {
    const events = Array.from(
      { length: PAGE_SIZE * (MAX_PAGES + 5) },
      (_, i) => noise(i + 1, NOW),
    );
    h.setHistory(events);

    await h.sync.reconcile(THREAD);
    expect(h.reads).toHaveLength(MAX_PAGES);
    expect(h.kv.get("thread-cursors")).toEqual({
      [THREAD]: String(PAGE_SIZE * MAX_PAGES),
    });
  });

  it("does not regress the saved cursor when page 0 returns stale or non-finite sequence numbers", async () => {
    const store = makeStore();
    const engine = new Engine(store, {
      projectFor: () => null,
      threadFor: () => THREAD,
      log: () => undefined,
    });
    const kv = new Map<string, unknown>([["thread-cursors", { [THREAD]: "50" }]]);
    let mode: "stale" | "nan" = "stale";
    let calls = 0;

    const sync = new ThreadSync({
      engine,
      async listEvents() {
        calls += 1;
        if (mode === "stale") {
          return [noise(10, NOW), noise(25, NOW)];
        }
        return [{ ...noise(60, NOW), seq: Number.NaN }];
      },
      async kvGet<T>(key: string) {
        return kv.get(key) as T | undefined;
      },
      async kvSet(key: string, value: unknown) {
        kv.set(key, value);
      },
      log: () => undefined,
      isDisposed: () => false,
      onChanged: () => undefined,
      now: () => NOW + 60_000,
    });

    await sync.reconcile(THREAD);
    expect(calls).toBe(1);
    expect(kv.get("thread-cursors")).toEqual({ [THREAD]: "50" });

    mode = "nan";
    await sync.reconcile(THREAD);
    expect(calls).toBe(2);
    expect(kv.get("thread-cursors")).toEqual({ [THREAD]: "50" });
  });
});
