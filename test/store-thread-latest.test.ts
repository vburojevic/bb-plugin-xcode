/**
 * `Store.listLatestRunsByThreads`, the sidebar's batch read.
 *
 * It reads each thread's open runs from the unresolved set and its settled
 * ones through `run_thread_started_idx` with a LIMIT. These fixtures pin the
 * contract the window function it replaced had: per thread, open runs first,
 * then the newest settled ones, `perThread` in all, never a package resolve
 * or an index build; all threads together, newest first.
 */

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { RANK, type Run } from "../src/model";
import { MIGRATIONS, Store, type Db } from "../src/store";

const NOW = 1_700_000_000_000;

function makeStore(): Store {
  const db = new Database(":memory:") as unknown as Db;
  for (const statement of MIGRATIONS) db.prepare(statement).run();
  return new Store(db);
}

function run(id: string, threadId: string | null, startedAt: number, overrides: Partial<Run> = {}): Run {
  return {
    id,
    status: "passed",
    statusRank: RANK.verified,
    kind: "build",
    scheme: "App",
    container: null,
    configuration: null,
    destination: null,
    projectId: null,
    root: null,
    cwd: null,
    pid: null,
    cmdline: null,
    startedAt,
    endedAt: startedAt + 1_000,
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
    threadId,
    hostId: null,
    ...overrides,
  };
}

describe("Store.listLatestRunsByThreads", () => {
  it("puts a thread's open runs first, then its newest settled ones", () => {
    const store = makeStore();
    // An old build still running, under eight newer settled ones.
    store.insertRun(run("open", "t1", NOW - 100_000, { status: "running", statusRank: RANK.observed, endedAt: null }));
    store.insertRun(run("finishing", "t1", NOW - 90_000, { status: "finishing", statusRank: RANK.observed }));
    for (let index = 0; index < 8; index++) store.insertRun(run(`s${index}`, "t1", NOW - index * 1_000));
    store.insertRun(run("resolve", "t1", NOW + 5_000, { kind: "package" }));
    store.insertRun(run("index", "t1", NOW + 6_000, { kind: "index", status: "running", statusRank: RANK.observed }));

    const ids = store.listLatestRunsByThreads(["t1"], 5).map((entry) => entry.id);
    expect(ids).toEqual(["s0", "s1", "s2", "finishing", "open"]);
  });

  it("limits each thread separately and sorts every thread's rows newest first", () => {
    const store = makeStore();
    for (let index = 0; index < 4; index++) {
      store.insertRun(run(`a${index}`, "ta", NOW - index * 10_000));
      store.insertRun(run(`b${index}`, "tb", NOW - index * 10_000 - 5_000));
    }
    store.insertRun(run("none", null, NOW + 1));
    store.insertRun(run("c0", "tc", NOW + 2));

    const rows = store.listLatestRunsByThreads(["ta", "tb", "ta", "", "missing"], 2);
    expect(rows.map((entry) => entry.id)).toEqual(["a0", "b0", "a1", "b1"]);
    expect(store.listLatestRunsByThreads([], 2)).toEqual([]);
  });

  it("gives every slot to open runs when a thread has that many", () => {
    const store = makeStore();
    for (let index = 0; index < 3; index++) {
      store.insertRun(run(`o${index}`, "t1", NOW - index, { status: "running", statusRank: RANK.observed, endedAt: null }));
    }
    store.insertRun(run("settled", "t1", NOW + 10));
    expect(store.listLatestRunsByThreads(["t1"], 2).map((entry) => entry.id)).toEqual(["o0", "o1"]);
  });
});
