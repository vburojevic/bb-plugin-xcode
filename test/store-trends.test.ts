/**
 * Flaky tests in `Store.trends`.
 *
 * The query only aggregates test names that failed in the window, because
 * grouping every test row held the event loop for seconds on a real month of
 * history. These fixtures pin what it must still answer: a test is flaky when
 * it both failed and passed in the window, per (name, suite), for the project
 * asked about.
 */

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { RANK, type Run, type TestCase } from "../src/model";
import { MIGRATIONS, Store, type Db } from "../src/store";

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

function makeStore(): Store {
  const db = new Database(":memory:") as unknown as Db;
  for (const statement of MIGRATIONS) db.prepare(statement).run();
  return new Store(db);
}

function run(id: string, startedAt: number, projectId: string | null): Run {
  return {
    id,
    status: "passed",
    statusRank: RANK.verified,
    kind: "test",
    scheme: "App",
    container: null,
    configuration: null,
    destination: null,
    projectId,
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
    detailed: true,
    branch: null,
    worktree: null,
    threadId: null,
    hostId: null,
  };
}

function test(
  runId: string,
  name: string,
  status: TestCase["status"],
  suite: string | null = "Suite",
): TestCase {
  return { runId, suite, name, status, durationMs: 1, failureMessage: null, target: null };
}

/** Four runs in the window, one before it; tests named by what they show. */
function seed(store: Store): void {
  const runs = [
    run("old", NOW - 40 * DAY, "p1"),
    run("r1", NOW - 3 * DAY, "p1"),
    run("r2", NOW - 2 * DAY, "p1"),
    run("r3", NOW - 1 * DAY, "p1"),
    run("other", NOW - 1 * DAY, "p2"),
  ];
  for (const entry of runs) store.insertRun(entry);
  store.replaceTests("old", [
    test("old", "failedOnlyBeforeWindow", "failed"),
    test("old", "flaky", "failed"),
  ]);
  for (const id of ["r1", "r2", "r3"]) {
    store.replaceTests(id, [
      test(id, "flaky", id === "r3" ? "passed" : "failed"),
      test(id, "alwaysFails", "failed"),
      test(id, "alwaysPasses", "passed"),
      test(id, "failedOnlyBeforeWindow", "passed"),
      // Same name, two suites: only the suite that failed is flaky.
      test(id, "shared", id === "r1" ? "failed" : "passed", "A"),
      test(id, "shared", "passed", "B"),
      // A null suite groups on its own.
      test(id, "nullSuite", id === "r2" ? "failed" : "passed", null),
    ]);
  }
  store.replaceTests("other", [
    test("other", "flaky", "passed"),
    test("other", "otherProjectFlaky", "failed"),
  ]);
  store.insertRun(run("other2", NOW - 1 * DAY + 1, "p2"));
  store.replaceTests("other2", [test("other2", "otherProjectFlaky", "passed")]);
}

const names = (rows: Array<{ name: string; suite: string | null }>) =>
  rows.map((row) => `${row.suite ?? "-"}/${row.name}`).sort();

describe("Store.trends flaky tests", () => {
  it("lists tests that both failed and passed in the window, per suite", () => {
    const store = makeStore();
    seed(store);
    const { flakyTests } = store.trends(null, NOW - 30 * DAY);
    expect(names(flakyTests)).toEqual([
      "-/nullSuite",
      "A/shared",
      "Suite/flaky",
      "Suite/otherProjectFlaky",
    ]);
    const flaky = flakyTests.find((row) => row.name === "flaky")!;
    // r1 and r2 failed; r3 and the other project's run passed.
    expect(flaky).toMatchObject({ failures: 2, runs: 4 });
    expect(flakyTests[0]!.name).toBe("flaky");
  });

  it("scopes failures and runs to the project asked about", () => {
    const store = makeStore();
    seed(store);
    const p1 = store.trends("p1", NOW - 30 * DAY).flakyTests;
    expect(names(p1)).toEqual(["-/nullSuite", "A/shared", "Suite/flaky"]);
    expect(p1.find((row) => row.name === "flaky")).toMatchObject({ failures: 2, runs: 3 });
    expect(names(store.trends("p2", NOW - 30 * DAY).flakyTests)).toEqual([
      "Suite/otherProjectFlaky",
    ]);
  });

  it("counts a failure only inside the window", () => {
    const store = makeStore();
    seed(store);
    const wide = store.trends("p1", NOW - 60 * DAY).flakyTests;
    expect(names(wide)).toContain("Suite/failedOnlyBeforeWindow");
    expect(wide.find((row) => row.name === "flaky")).toMatchObject({ failures: 3, runs: 4 });
    const narrow = store.trends("p1", NOW - 30 * DAY).flakyTests;
    expect(names(narrow)).not.toContain("Suite/failedOnlyBeforeWindow");
  });
});
