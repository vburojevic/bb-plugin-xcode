/**
 * Persistence, v2.
 *
 * The MIGRATIONS array continues the v1 list — the host applies statements by
 * array index, so the first ten entries must remain byte-identical forever.
 * The v2 statements drop the v1 tables (correlation-era data is what the old
 * bugs left behind; a clean slate is a feature of this rewrite) and create the
 * new schema.
 */

import type { Finding, Rank, Run, RunKind, RunStatus, TestCase } from "./model";
import { MIGRATIONS as SIMULATOR_MIGRATIONS } from "./sim/store";

export const MIGRATIONS: readonly string[] = [
  // ---- v1 (frozen; never edit) -------------------------------------------
  `CREATE TABLE IF NOT EXISTS derived_roots (
     root           TEXT PRIMARY KEY,
     host_id        TEXT,
     project_id     TEXT,
     discovered_via TEXT NOT NULL,
     first_seen_at  INTEGER NOT NULL,
     last_seen_at   INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS runs (
     id              TEXT PRIMARY KEY,
     correlation_key TEXT NOT NULL,
     host_id         TEXT,
     project_id      TEXT,
     root            TEXT,
     kind            TEXT NOT NULL,
     scheme          TEXT,
     container       TEXT,
     configuration   TEXT,
     destination     TEXT,
     status          TEXT NOT NULL,
     started_at      INTEGER NOT NULL,
     ended_at        INTEGER,
     duration_ms     INTEGER,
     error_count     INTEGER NOT NULL DEFAULT 0,
     warning_count   INTEGER NOT NULL DEFAULT 0,
     analyzer_count  INTEGER NOT NULL DEFAULT 0,
     test_total      INTEGER,
     test_failed     INTEGER,
     test_skipped    INTEGER,
     pid             INTEGER,
     cmdline         TEXT,
     cwd             TEXT,
     xcresult_path   TEXT,
     manifest_uuid   TEXT,
     source          TEXT NOT NULL,
     enriched        INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS runs_started_idx ON runs (started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS runs_correlation_idx ON runs (correlation_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS runs_manifest_idx
     ON runs (manifest_uuid) WHERE manifest_uuid IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS issues (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id    TEXT NOT NULL,
     severity  TEXT NOT NULL,
     message   TEXT NOT NULL,
     file_path TEXT,
     line      INTEGER,
     col       INTEGER,
     target    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS issues_run_idx ON issues (run_id)`,
  `CREATE TABLE IF NOT EXISTS tests (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id          TEXT NOT NULL,
     suite           TEXT,
     name            TEXT NOT NULL,
     identifier      TEXT,
     status          TEXT NOT NULL,
     duration_ms     INTEGER,
     failure_message TEXT,
     target          TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS tests_run_idx ON tests (run_id)`,
  `CREATE INDEX IF NOT EXISTS tests_name_idx ON tests (name, status)`,
  // ---- v2 ----------------------------------------------------------------
  `DROP TABLE IF EXISTS runs`,
  `DROP TABLE IF EXISTS issues`,
  `DROP TABLE IF EXISTS tests`,
  `DROP TABLE IF EXISTS derived_roots`,
  `CREATE TABLE IF NOT EXISTS run (
     id             TEXT PRIMARY KEY,
     status         TEXT NOT NULL,
     status_rank    INTEGER NOT NULL DEFAULT 0,
     kind           TEXT NOT NULL,
     scheme         TEXT,
     container      TEXT,
     configuration  TEXT,
     destination    TEXT,
     project_id     TEXT,
     root           TEXT,
     cwd            TEXT,
     pid            INTEGER,
     cmdline        TEXT,
     started_at     INTEGER NOT NULL,
     ended_at       INTEGER,
     error_count    INTEGER NOT NULL DEFAULT 0,
     warning_count  INTEGER NOT NULL DEFAULT 0,
     analyzer_count INTEGER NOT NULL DEFAULT 0,
     test_total     INTEGER,
     test_failed    INTEGER,
     test_skipped   INTEGER,
     bundle_path    TEXT,
     detailed       INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS run_started_idx ON run (started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS run_status_idx ON run (status)`,
  `CREATE TABLE IF NOT EXISTS finding (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id    TEXT NOT NULL,
     severity  TEXT NOT NULL,
     message   TEXT NOT NULL,
     file_path TEXT,
     line      INTEGER,
     target    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS finding_run_idx ON finding (run_id)`,
  `CREATE TABLE IF NOT EXISTS test_case (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id          TEXT NOT NULL,
     suite           TEXT,
     name            TEXT NOT NULL,
     status          TEXT NOT NULL,
     duration_ms     INTEGER,
     failure_message TEXT,
     target          TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS test_case_run_idx ON test_case (run_id)`,
  `CREATE INDEX IF NOT EXISTS test_case_name_idx ON test_case (name, status)`,
  `CREATE TABLE IF NOT EXISTS root (
     path           TEXT PRIMARY KEY,
     project_id     TEXT,
     discovered_via TEXT NOT NULL,
     first_seen_at  INTEGER NOT NULL,
     last_seen_at   INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS seen_artifact (
     key     TEXT PRIMARY KEY,
     seen_at INTEGER NOT NULL
   )`,
  `ALTER TABLE run ADD COLUMN branch TEXT`,
  `ALTER TABLE run ADD COLUMN worktree TEXT`,
  `ALTER TABLE run ADD COLUMN thread_id TEXT`,
  `CREATE INDEX IF NOT EXISTS run_thread_idx ON run (thread_id) WHERE thread_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS run_typical_idx ON run (root, scheme, kind, started_at DESC)`,
  /**
   * Bundle path is an identity, so look runs up by it.
   *
   * Three call sites used to answer "which run owns this bundle?" by scanning
   * the newest 50-100 runs and comparing in JS. A build that outlives that
   * window — a long test suite on a machine where agents are also building —
   * fell out of it, and then: the wrapped exit's verdict was dropped, the
   * bundle fold lost its by-path preference, and the sweep no longer knew the
   * bundle's producer was still `running`, so it parsed a half-written bundle
   * and spent its corrupt-bundle retry budget on it.
   */
  `CREATE INDEX IF NOT EXISTS run_bundle_idx ON run (bundle_path) WHERE bundle_path IS NOT NULL`,

  // ---- Simulators (frozen) ------------------------------------------------
  // Spliced in, never interleaved. `bb.storage.migrate` applies statements by
  // index across the whole plugin, so the Simulators half cannot own its own
  // array — its statements live in `src/sim/store.ts` for readability and sit
  // here, at this offset, permanently. That array is frozen too: a statement
  // appended to it would land in front of the tracker's v3 below and re-index
  // every installed database. New statements from either half go at the end
  // of THIS array. `test/sim/merge.test.ts` holds both offsets.
  ...SIMULATOR_MIGRATIONS,

  // ---- v3: tracked builds on other Macs ------------------------------------
  /**
   * The Mac a run's process lives on, when that is not the machine running
   * bb. NULL means this machine, which is every run the probe, the log store
   * or the shim ever produced: those sources only see the server's own disk
   * and process table. Set only by `src/remote.ts`, for builds the host
   * worker ran on the thread's own Mac — and it is what keeps the server's
   * own sweeps, which would read a remote path as "missing on disk", away
   * from them.
   */
  `ALTER TABLE run ADD COLUMN host_id TEXT`,
  `CREATE INDEX IF NOT EXISTS run_host_idx ON run (host_id) WHERE host_id IS NOT NULL`,
  /**
   * Macs that may still hold build directories this plugin left there. Not
   * derived from `run`: history retention deletes the last run of a Mac that
   * stayed offline, and its bundles would then never be cleaned. A row goes
   * only once that Mac reports nothing left.
   */
  `CREATE TABLE IF NOT EXISTS remote_host (
     host_id  TEXT PRIMARY KEY,
     added_at INTEGER NOT NULL
   )`,

  // ---- v4: builds this plugin only watches, on other Macs -----------------
  /**
   * DerivedData roots, keyed by the Mac they are on as well as their path.
   *
   * Two Macs routinely hold the very same root path — the same user name, the
   * same checkout location, so the same DerivedData hash — and they are
   * different directories. Keyed by path alone, the second Mac's root would
   * overwrite the first's and the sweep would read one Mac's manifests as the
   * other's. `''` is this machine (a primary key cannot use NULL for that:
   * SQLite treats every NULL as distinct), so every existing row moves over
   * as this machine's, unchanged.
   */
  `CREATE TABLE IF NOT EXISTS root_v4 (
     host_id        TEXT NOT NULL DEFAULT '',
     path           TEXT NOT NULL,
     project_id     TEXT,
     discovered_via TEXT NOT NULL,
     first_seen_at  INTEGER NOT NULL,
     last_seen_at   INTEGER NOT NULL,
     PRIMARY KEY (host_id, path)
   )`,
  `INSERT OR IGNORE INTO root_v4
     (host_id, path, project_id, discovered_via, first_seen_at, last_seen_at)
   SELECT '', path, project_id, discovered_via, first_seen_at, last_seen_at FROM root`,
  `DROP TABLE root`,
  `ALTER TABLE root_v4 RENAME TO root`,

  // ---- v5: query indexes for hot sweep, prune, and trend paths -------------
  `CREATE INDEX IF NOT EXISTS test_case_run_status_idx ON test_case (run_id, status)`,
  `CREATE INDEX IF NOT EXISTS seen_artifact_seen_at_idx ON seen_artifact (seen_at)`,
  `CREATE INDEX IF NOT EXISTS run_project_started_idx ON run (project_id, started_at DESC)`,

  // ---- v6: per-thread history in order -------------------------------------
  /**
   * A thread's newest runs without reading all of them. The sidebar asks for
   * the latest few runs of up to 200 threads after every change; through
   * `run_thread_idx` alone that meant every run each thread ever had.
   */
  `CREATE INDEX IF NOT EXISTS run_thread_started_idx ON run (thread_id, started_at DESC) WHERE thread_id IS NOT NULL`,
];

/** Where the tracker's v3 statements start; asserted by the merge test. */
export const V3_MIGRATIONS_START = 39;
/** Where the tracker's v4 statements start; asserted by the merge test. */
export const V4_MIGRATIONS_START = 42;
/** Where the tracker's v5 statements start; asserted by the merge test. */
export const V5_MIGRATIONS_START = 46;
/** Where the tracker's v6 statements start; asserted by the merge test. */
export const V6_MIGRATIONS_START = 49;

/** Upper bound on how far back a candidate run can start relative to an artifact. */
const MAX_CANDIDATE_WINDOW_MS = 12 * 3_600_000;

/**
 * Run ids of builds the `bb.host` worker ran for this plugin on another Mac
 * (`src/remote.ts`). Those runs are owned there: the probe, the sweeps and the
 * engine's process fold leave them alone, even on the Mac they ran on.
 */
export const HOST_BUILD_RUN_PREFIX = "w:";

/** Is this a tracked build the host worker ran, rather than one it watched? */
export function isHostBuildRun(run: Pick<Run, "id" | "hostId">): boolean {
  return run.hostId !== null && run.id.startsWith(HOST_BUILD_RUN_PREFIX);
}

/**
 * The idempotence key for "this bundle has been read".
 *
 * This machine's keys are the bare path, as they always were. Another Mac's
 * carry its host, because the same path on two Macs is two bundles. Tracked
 * builds on other Macs (`src/remote.ts`) keep the bare form: their bundle
 * lives in a per-build directory no other path can collide with.
 */
export function bundleScannedKey(hostId: string | null, bundlePath: string): string {
  return hostId === null
    ? `bundle-scanned:${bundlePath}`
    : `bundle-scanned@${hostId}:${bundlePath}`;
}

/**
 * Escape a value for use as a LIKE prefix pattern.
 *
 * `_` is a single-character wildcard in SQL LIKE, and it is an ordinary and
 * common character in a checkout path (`env_q29t…`, `my_project`). Without
 * escaping, scoping a thread to `/w/my_project` also matched `/w/myXproject`.
 */
export function likePrefix(base: string): string {
  return `${base.replace(/[\\%_]/g, (char) => `\\${char}`)}/%`;
}

/** A compiled statement, as better-sqlite3 hands them back. */
export interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** Minimal structural type for the better-sqlite3 handle the host provides. */
export interface Db {
  prepare(sql: string): Statement;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
  pragma?(source: string, options?: { simple?: boolean }): unknown;
  exec?(sql: string): unknown;
}

/**
 * A run's scope: the thread that owns a checkout, and the checkout itself.
 *
 * Mirrors `runMatchesScope` in `scopes.ts` — deliberately, because the two must
 * agree. This is the SQL half, used to filter BEFORE the limit; that one is the
 * in-memory half, used on collections we already hold.
 */
export interface RunScope {
  threadId: string;
  path: string;
  branch: string | null;
  /** The Mac the checkout is on; null for this machine. */
  hostId: string | null;
}

interface RunRowRaw {
  id: string;
  status: RunStatus;
  status_rank: Rank;
  kind: RunKind;
  scheme: string | null;
  container: string | null;
  configuration: string | null;
  destination: string | null;
  project_id: string | null;
  root: string | null;
  cwd: string | null;
  pid: number | null;
  cmdline: string | null;
  started_at: number;
  ended_at: number | null;
  error_count: number;
  warning_count: number;
  analyzer_count: number;
  test_total: number | null;
  test_failed: number | null;
  test_skipped: number | null;
  bundle_path: string | null;
  detailed: number;
  branch: string | null;
  worktree: string | null;
  thread_id: string | null;
  host_id: string | null;
}

function toRun(raw: RunRowRaw): Run {
  return {
    id: raw.id,
    status: raw.status,
    statusRank: raw.status_rank,
    kind: raw.kind,
    scheme: raw.scheme,
    container: raw.container,
    configuration: raw.configuration,
    destination: raw.destination,
    projectId: raw.project_id,
    root: raw.root,
    cwd: raw.cwd,
    pid: raw.pid,
    cmdline: raw.cmdline,
    startedAt: raw.started_at,
    endedAt: raw.ended_at,
    errorCount: raw.error_count,
    warningCount: raw.warning_count,
    analyzerCount: raw.analyzer_count,
    testTotal: raw.test_total,
    testFailed: raw.test_failed,
    testSkipped: raw.test_skipped,
    bundlePath: raw.bundle_path,
    detailed: raw.detailed === 1,
    branch: raw.branch,
    worktree: raw.worktree,
    threadId: raw.thread_id,
    hostId: raw.host_id,
  };
}

/** All reads and writes go through this class; the engine is its only writer. */
export class Store {
  /**
   * Compiled statements, keyed by their SQL text.
   *
   * better-sqlite3 compiles on every `prepare` — it keeps no cache of its own.
   * This class prepared inside each method, so the hot paths recompiled their
   * SQL on every call: `hasSeen`/`markSeen` once per manifest entry and once
   * per bundle candidate on every sweep, `getRun`/`updateRun` once per fold,
   * `listUnresolved` twice per probe tick. Keying on the text means the
   * dynamically-built queries below cache per *shape*, of which there are a
   * handful.
   */
  private readonly compiled = new Map<string, Statement>();

  constructor(private readonly db: Db) {}

  private sql(text: string): Statement {
    let statement = this.compiled.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.compiled.set(text, statement);
    }
    return statement;
  }

  insertRun(run: Run): void {
    this.sql(
      `INSERT OR IGNORE INTO run (
         id, status, status_rank, kind, scheme, container, configuration,
         destination, project_id, root, cwd, pid, cmdline, started_at,
         ended_at, error_count, warning_count, analyzer_count, test_total,
         test_failed, test_skipped, bundle_path, detailed, branch, worktree,
         thread_id, host_id
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      run.id,
      run.status,
      run.statusRank,
      run.kind,
      run.scheme,
      run.container,
      run.configuration,
      run.destination,
      run.projectId,
      run.root,
      run.cwd,
      run.pid,
      run.cmdline,
      run.startedAt,
      run.endedAt,
      run.errorCount,
      run.warningCount,
      run.analyzerCount,
      run.testTotal,
      run.testFailed,
      run.testSkipped,
      run.bundlePath,
      run.detailed ? 1 : 0,
      run.branch,
      run.worktree,
      run.threadId,
      run.hostId,
    );
  }

  getRun(id: string): Run | null {
    const raw = this.sql(`SELECT * FROM run WHERE id = ?`).get(id) as
      | RunRowRaw
      | undefined;
    return raw ? toRun(raw) : null;
  }

  /**
   * The run that owns a result bundle.
   *
   * A bundle path is an identity — one run declares it via `-resultBundlePath`
   * and no other run can claim it — so this is a point lookup against
   * `run_bundle_idx`, not a scan of whatever happens to be recent. `ORDER BY`
   * only settles the pathological case of pre-index duplicates.
   */
  getRunByBundlePath(bundlePath: string, hostId: string | null): Run | null {
    // `IS`: null-safe, and null is this machine. The same path on another Mac
    // is another bundle.
    const raw = this.sql(
      `SELECT * FROM run WHERE bundle_path = ? AND host_id IS ?
        ORDER BY started_at DESC LIMIT 1`,
    ).get(bundlePath, hostId) as RunRowRaw | undefined;
    return raw ? toRun(raw) : null;
  }

  /**
   * Bundles a run has claimed but that have not been read yet.
   *
   * `detailed` means "we extracted its contents"; the `bundle-scanned:` key
   * means "we looked at it". They are different questions, and keeping them
   * separate is what lets a deliberate re-queue actually re-read. Answered in
   * SQL so a long build's bundle cannot age out of a fixed window.
   *
   * One machine's bundles only (`hostId` null is this one): a bundle path
   * names a file on the Mac its run was on, and stat'ing it anywhere else
   * reads as "never finalized" and would mark a perfectly good build
   * cancelled. Tracked builds on other Macs are not listed at all; they go
   * through `listUnscannedRemoteBundles` and `src/remote.ts`.
   */
  listUnscannedBundlePaths(limit = 500, hostId: string | null = null): string[] {
    if (hostId === null) {
      const rows = this.sql(
        `SELECT bundle_path AS path, MAX(started_at) AS at FROM run
          WHERE bundle_path IS NOT NULL
            AND host_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM seen_artifact s
                             WHERE s.key = 'bundle-scanned:' || run.bundle_path)
          GROUP BY bundle_path
          ORDER BY at DESC LIMIT ?`,
      ).all(limit) as Array<{ path: string }>;
      return rows.map((row) => row.path);
    }
    const rows = this.sql(
      `SELECT bundle_path AS path, MAX(started_at) AS at FROM run
        WHERE bundle_path IS NOT NULL
          AND host_id = ?
          AND id NOT LIKE 'w:%'
          AND NOT EXISTS (SELECT 1 FROM seen_artifact s
                           WHERE s.key = 'bundle-scanned@' || run.host_id || ':' || run.bundle_path)
        GROUP BY bundle_path
        ORDER BY at DESC LIMIT ?`,
    ).all(hostId, limit) as Array<{ path: string }>;
    return rows.map((row) => row.path);
  }

  /**
   * Remote runs whose bundle the host worker has not summarized yet.
   *
   * The remote counterpart of `listUnscannedBundlePaths`: settled (a bundle of
   * a running build is never complete), not yet detailed, not yet marked
   * scanned. Newest first, so a backlog never starves the build someone is
   * waiting on.
   */
  listUnscannedRemoteBundles(limit = 50): Array<{
    runId: string;
    hostId: string;
    bundlePath: string;
  }> {
    const rows = this.sql(
      `SELECT id, host_id, bundle_path FROM run
        WHERE host_id IS NOT NULL AND id LIKE 'w:%' AND bundle_path IS NOT NULL
          AND status NOT IN ('running','finishing')
          AND detailed = 0
          AND NOT EXISTS (SELECT 1 FROM seen_artifact s
                           WHERE s.key = 'bundle-scanned:' || run.bundle_path)
        ORDER BY started_at DESC LIMIT ?`,
    ).all(limit) as Array<{ id: string; host_id: string; bundle_path: string }>;
    return rows.map((row) => ({
      runId: row.id,
      hostId: row.host_id,
      bundlePath: row.bundle_path,
    }));
  }

  /**
   * Remote runs still waiting on their Mac to say how they ended.
   *
   * Running ones, and also ones the engine's age cap ended without any word
   * from their Mac (status `ended` at the observed rank, never settled by a
   * host answer). That is a laptop asleep overnight: when it wakes, its exit
   * file and finished bundle are still there to be read, and the rank lattice
   * lets the real verdict replace the silence.
   */
  listRemoteRunsAwaitingHost(): Run[] {
    const rows = this.sql(
      `SELECT * FROM run WHERE host_id IS NOT NULL AND id LIKE 'w:%'
          AND (status IN ('running','finishing')
               OR (status = 'ended' AND status_rank = 0))
          AND NOT EXISTS (SELECT 1 FROM seen_artifact s
                           WHERE s.key = 'remote-settled:' || run.id)
        ORDER BY started_at DESC`,
    ).all() as RunRowRaw[];
    return rows.map(toRun);
  }

  /** Cheap `LIMIT 1` check used by the idle remote-reconcile loop. */
  hasRemoteWork(): boolean {
    const awaiting = this.sql(
      `SELECT 1 FROM run WHERE host_id IS NOT NULL AND id LIKE 'w:%'
          AND (status IN ('running','finishing')
               OR (status = 'ended' AND status_rank = 0))
          AND NOT EXISTS (SELECT 1 FROM seen_artifact s
                           WHERE s.key = 'remote-settled:' || run.id)
        LIMIT 1`,
    ).get();
    if (awaiting) return true;
    return Boolean(
      this.sql(
        `SELECT 1 FROM run
          WHERE host_id IS NOT NULL AND id LIKE 'w:%' AND bundle_path IS NOT NULL
            AND status NOT IN ('running','finishing')
            AND detailed = 0
            AND NOT EXISTS (SELECT 1 FROM seen_artifact s
                             WHERE s.key = 'bundle-scanned:' || run.bundle_path)
          LIMIT 1`,
      ).get(),
    );
  }

  /** Record that a remote run's Mac gave a definitive answer about it. */
  markRemoteSettled(runId: string, now: number): void {
    this.markSeen(`remote-settled:${runId}`, now);
  }

  /** Every Mac this store holds a tracked build for. */
  listRemoteHostIds(): string[] {
    return (
      this.sql(
        `SELECT DISTINCT host_id FROM run WHERE host_id IS NOT NULL AND id LIKE 'w:%'`,
      ).all() as Array<{ host_id: string }>
    ).map((row) => row.host_id);
  }

  /** Tracked builds recorded for a Mac; watched builds leave nothing there. */
  countRunsOnHost(hostId: string): number {
    const row = this.sql(
      `SELECT COUNT(*) AS n FROM run WHERE host_id = ? AND id LIKE 'w:%'`,
    ).get(hostId) as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  /** Remember a Mac that may hold build directories. Idempotent. */
  addCleanupHost(hostId: string, now: number): void {
    this.sql(
      `INSERT INTO remote_host (host_id, added_at) VALUES (?, ?)
       ON CONFLICT(host_id) DO NOTHING`,
    ).run(hostId, now);
  }

  listCleanupHosts(): string[] {
    return (
      this.sql(`SELECT host_id FROM remote_host ORDER BY added_at`).all() as Array<{
        host_id: string;
      }>
    ).map((row) => row.host_id);
  }

  removeCleanupHost(hostId: string): void {
    this.sql(`DELETE FROM remote_host WHERE host_id = ?`).run(hostId);
  }

  /** Drop a run that never existed: a start its Mac refused outright. */
  deleteRun(id: string): void {
    this.sql(`DELETE FROM run WHERE id = ?`).run(id);
  }

  /**
   * Fill in what only the Mac knows about a start: the bundle it writes, the
   * pid, the real working directory and argv, its clock's start time. Only
   * for a run whose start was not confirmed yet (`bundle_path` still NULL).
   */
  adoptRemoteStart(
    id: string,
    started: { bundlePath: string; pid: number; cwd: string; cmdline: string; startedAt: number },
  ): boolean {
    const result = this.sql(
      `UPDATE run SET bundle_path = ?, pid = ?, cwd = ?, cmdline = ?, started_at = ?
        WHERE id = ? AND host_id IS NOT NULL AND bundle_path IS NULL`,
    ).run(
      started.bundlePath,
      started.pid,
      started.cwd,
      started.cmdline,
      started.startedAt,
      id,
    ) as { changes?: number };
    return (result?.changes ?? 0) > 0;
  }

  updateRun(run: Run): void {
    this.sql(
      `UPDATE run SET
         status = ?, status_rank = ?, kind = ?, scheme = ?, container = ?,
         configuration = ?, destination = ?, project_id = ?, root = ?,
         cwd = ?, cmdline = ?, started_at = ?, ended_at = ?, error_count = ?,
         warning_count = ?, analyzer_count = ?, test_total = ?,
         test_failed = ?, test_skipped = ?, bundle_path = ?, detailed = ?,
         branch = COALESCE(?, branch), worktree = COALESCE(?, worktree),
         thread_id = COALESCE(?, thread_id)
       WHERE id = ?`,
    ).run(
      run.status,
      run.statusRank,
      run.kind,
      run.scheme,
      run.container,
      run.configuration,
      run.destination,
      run.projectId,
      run.root,
      run.cwd,
      run.cmdline,
      run.startedAt,
      run.endedAt,
      run.errorCount,
      run.warningCount,
      run.analyzerCount,
      run.testTotal,
      run.testFailed,
      run.testSkipped,
      run.bundlePath,
      run.detailed ? 1 : 0,
      run.branch,
      run.worktree,
      run.threadId,
      run.id,
    );
  }

  /**
   * Backfill thread attribution for runs already recorded under a scope's
   * path — a build the probe saw before the thread's scope was registered
   * (the thread.active resolution races the first probe tick).
   */
  attributeRunsToThread(
    threadId: string,
    path: string,
    hostId: string | null,
    since: number,
  ): number {
    const base = path.endsWith("/") ? path.slice(0, -1) : path;
    if (!base) return 0;
    const prefix = likePrefix(base);
    // `IS`, not `=`: null-safe, and null is this machine. The same path on
    // another Mac is a different checkout.
    const result = this.sql(
      `UPDATE run SET thread_id = ?
        WHERE thread_id IS NULL AND started_at >= ? AND host_id IS ?
          AND (cwd = ? OR cwd LIKE ? ESCAPE '\\'
               OR container = ? OR container LIKE ? ESCAPE '\\')`,
    ).run(threadId, since, hostId, base, prefix, base, prefix) as { changes?: number };
    return result?.changes ?? 0;
  }

  listRuns(query: {
    projectId?: string | null;
    kind?: RunKind | null;
    onlyProblems?: boolean;
    includeNoise?: boolean;
    /** Runs attributed to exactly this thread when they were observed. */
    threadId?: string | null;
    /**
     * Restrict to one thread's checkout. Applied in SQL, BEFORE the limit:
     * filtering afterwards meant a thread whose newest run sat outside the
     * machine-wide top 100 got an empty answer rather than its own history.
     */
    scope?: RunScope | null;
    limit?: number;
    offset?: number;
  }): Run[] {
    const where: string[] = [];
    const params: unknown[] = [];
    // Package resolves and index builds are real activity but not what anyone
    // opens this panel for; they drowned the list (8 of 25 visible rows on a
    // real day). Hidden unless asked for explicitly via the kind filter.
    if (!query.kind && !query.includeNoise) {
      where.push("kind NOT IN ('package','index')");
    }
    if (query.projectId) {
      where.push("project_id = ?");
      params.push(query.projectId);
    }
    if (query.kind) {
      where.push("kind = ?");
      params.push(query.kind);
    }
    if (query.onlyProblems) {
      where.push("(status = 'failed' OR error_count > 0 OR test_failed > 0)");
    }
    if (query.threadId) {
      where.push("thread_id = ?");
      params.push(query.threadId);
    }
    if (query.scope) {
      const clause = scopeClause(query.scope);
      where.push(clause.sql);
      params.push(...clause.params);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const offset = Math.max(query.offset ?? 0, 0);
    const rows = this.sql(
      `SELECT * FROM run ${clause} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as RunRowRaw[];
    return rows.map(toRun);
  }

  /**
   * How long this kind of run usually takes in this checkout.
   *
   * The median of recent SUCCESSFUL runs of the same scheme and kind — median
   * rather than mean because one 20-minute cold build after a clean would drag
   * a mean far off every warm build that follows. Only successes count: a build
   * that failed in 8 seconds says nothing about how long a real one takes, and
   * a cancelled one says less.
   *
   * This is what makes a determinate progress bar possible at all. llbuild's
   * own task ledger would be exact, but it stays inside one open transaction
   * for the whole build, so elapsed-against-typical is the honest alternative.
   */
  typicalDurationMs(query: {
    root: string | null;
    scheme: string | null;
    kind: RunKind;
    /** The Mac the root is on; null for this one. Same path, other Mac: other root. */
    hostId?: string | null;
  }): number | null {
    if (!query.root || !query.scheme) return null;
    const rows = this.sql(
      `SELECT (ended_at - started_at) AS ms FROM run
        WHERE root = ? AND scheme = ? AND kind = ? AND host_id IS ?
          AND ended_at IS NOT NULL
          AND status IN ('passed', 'warnings')
        ORDER BY started_at DESC LIMIT 20`,
    ).all(query.root, query.scheme, query.kind, query.hostId ?? null) as Array<{ ms: number }>;

    const samples = rows
      .map((row) => row.ms)
      .filter((ms) => Number.isFinite(ms) && ms > 0)
      .sort((a, b) => a - b);
    // Two samples is the least that can be called "usual"; one is an anecdote.
    if (samples.length < 2) return null;
    const mid = Math.floor(samples.length / 2);
    return samples.length % 2 === 0
      ? Math.round((samples[mid - 1]! + samples[mid]!) / 2)
      : samples[mid]!;
  }

  countRuns(query: { projectId?: string | null; kind?: RunKind | null }): number {
    const where: string[] = [];
    const params: unknown[] = [];
    if (!query.kind) where.push("kind NOT IN ('package','index')");
    if (query.projectId) {
      where.push("project_id = ?");
      params.push(query.projectId);
    }
    if (query.kind) {
      where.push("kind = ?");
      params.push(query.kind);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const row = this.sql(`SELECT COUNT(*) AS n FROM run ${clause}`).get(
      ...params,
    ) as { n: number };
    return row?.n ?? 0;
  }

  listUnresolved(): Run[] {
    const rows = this.sql(
      `SELECT * FROM run WHERE status IN ('running','finishing')
        ORDER BY started_at DESC`,
    ).all() as RunRowRaw[];
    return rows.map(toRun);
  }

  /**
   * Top recent non-noise runs for a batch of thread ids, active runs first.
   *
   * Per thread: its running or finishing runs, newest first, then its newest
   * settled ones, `perThread` in all; every thread's rows together, newest
   * first. The open runs come from the handful `listUnresolved` holds and the
   * settled ones from `run_thread_started_idx` with a LIMIT, so a thread with
   * a thousand runs costs what a thread with five does. A window function
   * over `thread_id IN (...)` read every run of every visible thread, and the
   * sidebar asks after every change.
   */
  listLatestRunsByThreads(
    threadIds: readonly string[],
    perThread = 5,
    unresolved: readonly Run[] = this.listUnresolved(),
  ): Run[] {
    const unique = [...new Set(threadIds.filter((id) => id.length > 0))].slice(0, 200);
    if (unique.length === 0 || perThread < 1) return [];
    const open = new Map<string, Run[]>();
    for (const run of unresolved) {
      if (!run.threadId || run.kind === "package" || run.kind === "index") continue;
      const list = open.get(run.threadId);
      if (list) list.push(run);
      else open.set(run.threadId, [run]);
    }
    const settled = this.sql(
      `SELECT * FROM run
        WHERE thread_id = ? AND kind NOT IN ('package','index')
          AND status NOT IN ('running','finishing')
        ORDER BY started_at DESC LIMIT ?`,
    );
    const out: Run[] = [];
    for (const threadId of unique) {
      const running = (open.get(threadId) ?? []).slice(0, perThread);
      out.push(...running);
      const room = perThread - running.length;
      if (room > 0) {
        for (const row of settled.all(threadId, room) as RunRowRaw[]) out.push(toRun(row));
      }
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  /**
   * Is anything still running or awaiting a verdict?
   *
   * The probe asks this every tick, and it used to be answered by fetching
   * every unresolved row and mapping it to a `Run` just to read `.length` —
   * alongside `expireFinishing`, which fetches the same rows for real. This is
   * the question actually being asked.
   *
   * Per machine (`hostId` null is this one): it sets that machine's sweep
   * cadence, and a build on another Mac gives this machine's DerivedData
   * nothing new to read. Tracked builds the host worker runs are not counted
   * anywhere — `src/remote.ts` settles those, not a sweep.
   */
  hasUnresolved(hostId: string | null = null): boolean {
    return Boolean(
      this.sql(
        `SELECT 1 FROM run WHERE status IN ('running','finishing')
            AND host_id IS ? AND id NOT LIKE 'w:%' LIMIT 1`,
      ).get(hostId),
    );
  }

  /**
   * Other Macs with a watched build still open. They are watched until it
   * resolves, whether or not a thread there is still active: a Mac that
   * stopped being asked would leave its build `running` until the age cap.
   */
  listHostsWithOpenWatchedRuns(): string[] {
    return (
      this.sql(
        `SELECT DISTINCT host_id FROM run
          WHERE host_id IS NOT NULL AND id NOT LIKE 'w:%'
            AND status IN ('running','finishing')`,
      ).all() as Array<{ host_id: string }>
    ).map((row) => row.host_id);
  }

  /**
   * Runs an outcome artifact (manifest entry, bundle) might belong to: window
   * overlap, eligible kind, and no *verified* verdict yet.
   *
   * Deliberately NOT filtered on `bundle_path IS NULL`: a shim-wrapped run has
   * its bundle path from argv the moment it starts, and excluding it here made
   * the log-store entry spawn a duplicate standalone row (measured live).
   * The rank lattice already guards against a lower-rank source overwriting a
   * verified verdict; the filter's only job is candidacy, not protection.
   *
   * One machine's runs only (`hostId` null is this one). Every artifact these
   * candidates are matched against was found on that machine's disk, so a
   * build that overlapped in time on another Mac cannot be what it describes.
   */
  findVerdictCandidates(aroundMs: number, slackMs: number, hostId: string | null = null): Run[] {
    const minStartedAt = aroundMs - MAX_CANDIDATE_WINDOW_MS - slackMs;
    const rows = this.sql(
      `SELECT * FROM run
        WHERE status_rank < 2
          AND kind NOT IN ('index','package')
          AND host_id IS ?
          AND started_at BETWEEN ? AND ?
          AND COALESCE(ended_at, started_at + ?) >= ?
        ORDER BY started_at DESC LIMIT 20`,
    ).all(hostId, minStartedAt, aroundMs + slackMs, slackMs, aroundMs - slackMs) as RunRowRaw[];
    return rows.map(toRun);
  }

  /**
   * Tracked builds on one Mac overlapping a moment, at any rank: the runs a
   * log entry Xcode wrote for one of them must be absorbed by, even after
   * its bundle made it ineligible as a verdict candidate.
   */
  findHostBuildsAround(aroundMs: number, slackMs: number, hostId: string): Run[] {
    const minStartedAt = aroundMs - MAX_CANDIDATE_WINDOW_MS - slackMs;
    const rows = this.sql(
      `SELECT * FROM run
        WHERE host_id = ? AND id LIKE 'w:%'
          AND started_at BETWEEN ? AND ?
          AND COALESCE(ended_at, started_at + ?) >= ?
        ORDER BY started_at DESC LIMIT 20`,
    ).all(hostId, minStartedAt, aroundMs + slackMs, slackMs, aroundMs - slackMs) as RunRowRaw[];
    return rows.map(toRun);
  }

  replaceFindings(runId: string, findings: Finding[]): void {
    const run = this.db.transaction(() => {
      this.sql(`DELETE FROM finding WHERE run_id = ?`).run(runId);
      const insert = this.sql(
        `INSERT INTO finding (run_id, severity, message, file_path, line, target)
         VALUES (?,?,?,?,?,?)`,
      );
      for (const finding of findings) {
        insert.run(
          runId,
          finding.severity,
          finding.message,
          finding.filePath,
          finding.line,
          finding.target,
        );
      }
    });
    run();
  }

  listFindings(runId: string): Finding[] {
    return this.sql(
      `SELECT run_id, severity, message, file_path, line, target
         FROM finding WHERE run_id = ?
        ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
                 file_path, line`,
    )
      .all(runId)
      .map((raw) => {
        const row = raw as {
          run_id: string;
          severity: Finding["severity"];
          message: string;
          file_path: string | null;
          line: number | null;
          target: string | null;
        };
        return {
          runId: row.run_id,
          severity: row.severity,
          message: row.message,
          filePath: row.file_path,
          line: row.line,
          target: row.target,
        };
      });
  }

  replaceTests(runId: string, tests: TestCase[]): void {
    const run = this.db.transaction(() => {
      this.sql(`DELETE FROM test_case WHERE run_id = ?`).run(runId);
      const insert = this.sql(
        `INSERT INTO test_case (run_id, suite, name, status, duration_ms, failure_message, target)
         VALUES (?,?,?,?,?,?,?)`,
      );
      for (const test of tests) {
        insert.run(
          runId,
          test.suite,
          test.name,
          test.status,
          test.durationMs,
          test.failureMessage,
          test.target,
        );
      }
    });
    run();
  }

  listTests(runId: string): TestCase[] {
    return this.sql(
      `SELECT run_id, suite, name, status, duration_ms, failure_message, target
         FROM test_case WHERE run_id = ?
        ORDER BY CASE status WHEN 'failed' THEN 0 ELSE 1 END, suite, name`,
    )
      .all(runId)
      .map((raw) => {
        const row = raw as {
          run_id: string;
          suite: string | null;
          name: string;
          status: TestCase["status"];
          duration_ms: number | null;
          failure_message: string | null;
          target: string | null;
        };
        return {
          runId: row.run_id,
          suite: row.suite,
          name: row.name,
          status: row.status,
          durationMs: row.duration_ms,
          failureMessage: row.failure_message,
          target: row.target,
        };
      });
  }

  /** How many tests of a run carry each status, without loading the rows. */
  countTestsByStatus(runId: string, status: TestCase["status"]): number {
    const row = this.sql(
      `SELECT COUNT(*) AS n FROM test_case WHERE run_id = ? AND status = ?`,
    ).get(runId, status) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** A DerivedData root on one machine (`hostId` null is this one). */
  upsertRoot(
    path: string,
    projectId: string | null,
    via: string,
    now: number,
    hostId: string | null = null,
  ): boolean {
    if (!path.startsWith("/")) return false;
    const host = hostId ?? "";
    const existed = this.sql(`SELECT 1 FROM root WHERE host_id = ? AND path = ?`).get(host, path);
    this.sql(
      `INSERT INTO root (host_id, path, project_id, discovered_via, first_seen_at, last_seen_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(host_id, path) DO UPDATE SET
         last_seen_at = excluded.last_seen_at,
         project_id = COALESCE(root.project_id, excluded.project_id)`,
    ).run(host, path, projectId, via, now, now);
    return !existed;
  }

  /**
   * How many DerivedData roots this machine has. The panel shows the number on
   * every refresh; reading every row to take `.length` mapped over a thousand
   * of them each time.
   */
  countRoots(): number {
    const row = this.sql(`SELECT COUNT(*) AS n FROM root WHERE host_id = ''`).get() as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  /** One machine's DerivedData roots, most recently seen first. */
  listRoots(hostId: string | null = null): Array<{
    path: string;
    projectId: string | null;
    discoveredVia: string;
    firstSeenAt: number;
    lastSeenAt: number;
  }> {
    return this.sql(`SELECT * FROM root WHERE host_id = ? ORDER BY last_seen_at DESC`)
      .all(hostId ?? "")
      .map((raw) => {
        const row = raw as {
          path: string;
          project_id: string | null;
          discovered_via: string;
          first_seen_at: number;
          last_seen_at: number;
        };
        return {
          path: row.path,
          projectId: row.project_id,
          discoveredVia: row.discovered_via,
          firstSeenAt: row.first_seen_at,
          lastSeenAt: row.last_seen_at,
        };
      });
  }

  /**
   * Idempotence ledger for external artifacts (manifest entries, bundles).
   * A key is recorded once; folding the same artifact twice is a no-op.
   */
  /** Forget artifacts recorded since `since`, so a sweep reconsiders them. */
  clearSeenSince(prefix: string, since: number): number {
    const result = this.sql(
      `DELETE FROM seen_artifact WHERE key LIKE ? AND seen_at >= ?`,
    ).run(`${prefix}%`, since) as { changes?: number };
    return result?.changes ?? 0;
  }

  markSeen(key: string, now: number): boolean {
    const existed = this.sql(`SELECT 1 FROM seen_artifact WHERE key = ?`).get(
      key,
    );
    if (existed) return false;
    this.sql(`INSERT INTO seen_artifact (key, seen_at) VALUES (?, ?)`).run(
      key,
      now,
    );
    return true;
  }

  clearSeen(key: string): void {
    this.sql(`DELETE FROM seen_artifact WHERE key = ?`).run(key);
  }

  /**
   * Peek without consuming.
   *
   * `markSeen` conflates "have we handled this?" with "we are handling it
   * now", which is only safe when the caller is certain it can act. The
   * manifest fold is not — it may arrive before the run it describes has left
   * `running` — so it looks with this, declines, and comes back.
   */
  hasSeen(key: string): boolean {
    return Boolean(
      this.sql(`SELECT 1 FROM seen_artifact WHERE key = ?`).get(key),
    );
  }

  prune(cutoff: number): number {
    const run = this.db.transaction(() => {
      this.sql(
        `DELETE FROM finding WHERE run_id IN (SELECT id FROM run WHERE started_at < ?)`,
      ).run(cutoff);
      this.sql(
        `DELETE FROM test_case WHERE run_id IN (SELECT id FROM run WHERE started_at < ?)`,
      ).run(cutoff);
      this.sql(`DELETE FROM seen_artifact WHERE seen_at < ?`).run(cutoff);
      const result = this.sql(`DELETE FROM run WHERE started_at < ?`).run(
        cutoff,
      ) as { changes?: number };
      return result?.changes ?? 0;
    });
    return run() as number;
  }

  /**
   * Drop old `unknown`/`ended` noise rows (toolchain lookups like
   * `xcodebuild -find` that carry neither a scheme nor a DerivedData root and
   * never receive a verdict) on a shorter retention window than real builds.
   */
  pruneNoiseRuns(cutoff: number): number {
    const runTxn = this.db.transaction((before: number): number => {
      const filter =
        `started_at < ? AND kind = 'unknown' AND status = 'ended' AND scheme IS NULL AND root IS NULL`;
      this.sql(
        `DELETE FROM finding WHERE run_id IN (SELECT id FROM run WHERE ${filter})`,
      ).run(before);
      this.sql(
        `DELETE FROM test_case WHERE run_id IN (SELECT id FROM run WHERE ${filter})`,
      ).run(before);
      const result = this.sql(`DELETE FROM run WHERE ${filter}`).run(
        before,
      ) as { changes?: number };
      return result?.changes ?? 0;
    });
    return runTxn(cutoff);
  }

  /**
   * Delete finding/test_case rows whose run no longer exists. `prune` deletes
   * children of runs it is about to delete, but rows orphaned by any other
   * path (crashes mid-write, pre-fix data) accumulated forever (measured at
   * 16k child rows against 404 runs).
   */
  pruneOrphans(): number {
    const findings = this.sql(
      `DELETE FROM finding WHERE run_id NOT IN (SELECT id FROM run)`,
    ).run() as { changes?: number };
    const tests = this.sql(
      `DELETE FROM test_case WHERE run_id NOT IN (SELECT id FROM run)`,
    ).run() as { changes?: number };
    return (findings?.changes ?? 0) + (tests?.changes ?? 0);
  }

  /**
   * Drop roots nothing has referenced since the cutoff.
   *
   * A stale root makes every sweep slower forever: it is a directory tree the
   * collector keeps walking for manifests that will never change again.
   */
  pruneRoots(cutoff: number): number {
    const result = this.sql(`DELETE FROM root WHERE last_seen_at < ?`).run(
      cutoff,
    ) as { changes?: number };
    return result?.changes ?? 0;
  }

  /**
   * Fold the write-ahead log back into the database file.
   *
   * `PASSIVE` is non-blocking and safe on a lightweight periodic timer so the
   * WAL does not grow to tens of megabytes between prunes. `TRUNCATE` runs in
   * `runPrune` with `busy_timeout = 0` (restored in `finally`) so an active
   * reader cannot stall the event loop, followed by best-effort `PRAGMA optimize`.
   */
  checkpoint(mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE"): void {
    if (mode === "PASSIVE") {
      try {
        this.sql(`PRAGMA wal_checkpoint(PASSIVE)`).get();
      } catch {
        // A busy database will checkpoint on the next cycle.
      }
      return;
    }

    try {
      this.sql(`PRAGMA optimize`).run();
    } catch {
      // Best-effort planner statistics refresh before truncating the WAL.
    }
    let previousTimeout: number | null = null;
    try {
      const row = this.sql(`PRAGMA busy_timeout`).get() as
        | { timeout?: number }
        | undefined;
      if (
        typeof row?.timeout === "number" &&
        Number.isFinite(row.timeout) &&
        row.timeout > 0
      ) {
        previousTimeout = Math.floor(row.timeout);
        this.sql(`PRAGMA busy_timeout = 0`).run();
      }
      this.sql(`PRAGMA wal_checkpoint(TRUNCATE)`).get();
    } catch {
      // A busy database will checkpoint on the next cycle.
    } finally {
      if (previousTimeout !== null) {
        try {
          this.db.prepare(`PRAGMA busy_timeout = ${previousTimeout}`).run();
        } catch {
          // Best-effort restore.
        }
      }
    }
  }

  /** Non-blocking WAL checkpoint for the periodic maintenance timer. */
  checkpointPassive(): void {
    this.checkpoint("PASSIVE");
  }

  /**
   * Ensure incremental auto-vacuum is enabled and reclaim freed pages.
   *
   * Switching an existing `auto_vacuum = 0` database to `INCREMENTAL` only
   * takes effect once a `VACUUM` rewrites the file header; after that one-time
   * transition, subsequent prune runs only do a bounded `incremental_vacuum`.
   */
  incrementalVacuum(pages = 200): void {
    const safePages = Math.max(1, Math.floor(pages));
    try {
      const row = this.sql(`PRAGMA auto_vacuum`).get() as
        | { auto_vacuum?: number }
        | undefined;
      if (row?.auto_vacuum !== 2) {
        this.sql(`PRAGMA auto_vacuum = INCREMENTAL`).run();
        this.sql(`VACUUM`).run();
        return;
      }
      // `prepare(...).run()` steps only once in better-sqlite3 and reclaims a
      // single page; `pragma()` / `exec()` drain the full requested page count.
      if (typeof this.db.pragma === "function") {
        this.db.pragma(`incremental_vacuum(${safePages})`);
      } else if (typeof this.db.exec === "function") {
        this.db.exec(`PRAGMA incremental_vacuum(${safePages})`);
      } else {
        this.db.prepare(`PRAGMA incremental_vacuum(${safePages})`).run();
      }
    } catch {
      // Transiently locked or read-only DB; try again on the next prune.
    }
  }

  /**
   * Duration, pass-rate and flakiness over time.
   *
   * Ephemeral kinds are excluded throughout. A package resolve and an index
   * build both have durations, and both would drag the "how long do builds
   * take here" line toward something that answers no question anyone asked —
   * index builds already did, and now that resolves are tracked they would
   * too, with the longest durations of the lot.
   */
  trends(projectId: string | null, sinceMs: number): {
    durations: Array<{
      at: number;
      durationMs: number;
      status: RunStatus;
      scheme: string | null;
      kind: RunKind;
    }>;
    daily: Array<{
      day: string;
      total: number;
      failed: number;
      passed: number;
      avgDurationMs: number | null;
    }>;
    flakyTests: Array<{
      name: string;
      suite: string | null;
      failures: number;
      runs: number;
    }>;
  } {
    const projectClause = projectId ? "AND project_id = ?" : "";
    const params: unknown[] = projectId ? [sinceMs, projectId] : [sinceMs];

    const durations = (
      this.sql(
        `SELECT started_at, ended_at, status, scheme, kind FROM run
          WHERE started_at >= ? ${projectClause}
            AND ended_at IS NOT NULL AND status NOT IN ('running','finishing')
            AND kind NOT IN ('package','index')
          ORDER BY started_at ASC LIMIT 500`,
      ).all(...params) as Array<{
        started_at: number;
        ended_at: number;
        status: RunStatus;
        scheme: string | null;
        kind: RunKind;
      }>
    ).map((row) => ({
      at: row.started_at,
      durationMs: Math.max(0, row.ended_at - row.started_at),
      status: row.status,
      scheme: row.scheme,
      kind: row.kind,
    }));

    const daily = (
      this.sql(
        `SELECT date(started_at / 1000, 'unixepoch', 'localtime') AS day,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN status IN ('passed','warnings') THEN 1 ELSE 0 END) AS passed,
                AVG(CASE WHEN ended_at IS NOT NULL THEN ended_at - started_at END) AS avg_duration
           FROM run
          WHERE started_at >= ? ${projectClause}
            AND status NOT IN ('running','finishing')
            AND kind NOT IN ('package','index')
          GROUP BY day ORDER BY day ASC`,
      ).all(...params) as Array<{
        day: string;
        total: number;
        failed: number;
        passed: number;
        avg_duration: number | null;
      }>
    ).map((row) => ({
      day: row.day,
      total: row.total,
      failed: row.failed,
      passed: row.passed,
      avgDurationMs: row.avg_duration === null ? null : Math.round(row.avg_duration),
    }));

    // Only a test that failed in the window can be flaky, and failures are a
    // sliver of the table (1.3k of 190k rows on a real month). Aggregating
    // just those names, through `test_case_name_idx`, gives the same rows as
    // grouping every test in the window — which held the shared event loop
    // for ~3s whenever the Trends tab opened.
    const projectRunClause = projectId ? "AND r.project_id = ?" : "";
    const flakyTests = this.sql(
      `SELECT t.name AS name, t.suite AS suite,
              SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failures,
              COUNT(*) AS runs
         FROM test_case t JOIN run r ON r.id = t.run_id
        WHERE r.started_at >= ? ${projectRunClause}
          AND t.name IN (
            SELECT f.name FROM test_case f JOIN run r ON r.id = f.run_id
             WHERE f.status = 'failed' AND r.started_at >= ? ${projectRunClause})
        GROUP BY t.name, t.suite
       HAVING failures > 0 AND runs > failures
        ORDER BY failures DESC LIMIT 20`,
    ).all(...params, ...params) as Array<{
      name: string;
      suite: string | null;
      failures: number;
      runs: number;
    }>;

    return { durations, daily, flakyTests };
  }
}

/**
 * The SQL half of `runMatchesScope`.
 *
 * Kept in lockstep with `scopes.ts` by `test/scopes.test.ts`, which runs the
 * same fixtures through both. The three arms, weakest last — the second and
 * third only for a run on the scope's own machine:
 *
 *  - the run was attributed to this thread when it was observed;
 *  - one of its paths sits under the thread's checkout;
 *  - same checkout NAME and same branch, which rescues a run whose cwd was
 *    unresolvable (lsof raced the process) without letting every `main` build
 *    on the machine claim the thread.
 */
function scopeClause(scope: RunScope): { sql: string; params: unknown[] } {
  const base = scope.path.endsWith("/") ? scope.path.slice(0, -1) : scope.path;
  const prefix = likePrefix(base);
  const arms = [
    "cwd = ?",
    "cwd LIKE ? ESCAPE '\\'",
    "container = ?",
    "container LIKE ? ESCAPE '\\'",
    "root = ?",
    "root LIKE ? ESCAPE '\\'",
  ];
  const params: unknown[] = [
    base,
    prefix,
    base,
    prefix,
    base,
    prefix,
  ];
  if (scope.branch) {
    arms.push("(worktree = ? AND branch = ?)");
    params.push(base.slice(base.lastIndexOf("/") + 1), scope.branch);
  }
  // The thread arm stands alone; every path/name arm is only meaningful on
  // the run's own machine (`IS`: null-safe, null = this machine).
  return {
    sql: `(thread_id = ? OR (host_id IS ? AND (${arms.join(" OR ")})))`,
    params: [scope.threadId, scope.hostId ?? null, ...params],
  };
}
