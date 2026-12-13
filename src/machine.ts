/**
 * Everything the collector reads from a Mac, behind one interface.
 *
 * The collector decides what to read and what it means; a `MachineIO` reads
 * it on one particular Mac. `LocalMachine` is the machine running bb — the
 * same `ps`, `lsof` and file reads the collector always made. The other Macs
 * a thread can have a checkout on are read through their `bb.host` worker by
 * `RemoteMachine` (`src/remote-watch.ts`), so a path is always read, and
 * checked, on the Mac it names.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";

import { readTextFileBounded } from "./bounded-file";
import {
  discoverDefaultRoots,
  discoverProjectRoots,
  findTestResultBundles,
  looksLikeDerivedRoot,
} from "./discovery";
import { xcresultJson } from "./exec";
import { LOG_DOMAINS, parseManifest } from "./manifest";
import { ProcessObserver, readRootWorkspace } from "./observe";
import { listShimBundles } from "./shim";
import type {
  BuildResults,
  LiveActivity,
  RunStatus,
  ServicePresence,
  TestResults,
  TestRow,
} from "./types";
import { parseBuildResults, parseTestNodes, parseTestSummary } from "./xcresult";

/** Xcode's plist is normally KB; this prevents a corrupt root from exhausting memory. */
export const MAX_LOG_MANIFEST_BYTES = 32 * 1024 * 1024;

/**
 * How long a DerivedData root found deleted is left out of sweeps.
 *
 * Roots are kept for the whole history window, and most are build folders of
 * worktrees long since removed: on a real Mac, 1,163 of 1,515. Each one still
 * cost two manifest stats, a workspace read and a Test-logs listing on every
 * 30-second sweep, ~3.9s of threadpool I/O a sweep. A gone root is checked
 * again after this, or as soon as a live build names it.
 */
export const MISSING_ROOT_RECHECK_MS = 10 * 60_000;

export interface DiscoveredRoot {
  path: string;
  via: "default" | "manual" | "project-scan";
  /** For a project scan, the directory that was scanned. */
  projectPath: string | null;
}

/** The fields of a log-store entry the engine folds. */
export interface ManifestRecord {
  uniqueIdentifier: string;
  title: string | null;
  startedAt: number | null;
  endedAt: number | null;
  status: RunStatus;
  errorCount: number;
  warningCount: number;
  analyzerCount: number;
  testFailureCount: number;
}

export interface RootManifests {
  root: string;
  /** The workspace or project the root belongs to, from its `info.plist`. */
  workspace: string | null;
  domains: Array<{
    kind: "build" | "test";
    /** The manifest's modification time, when the reader looked. */
    mtimeMs: number | null;
    entries: ManifestRecord[];
  }>;
}

export interface BundleListing {
  /** Every bundle worth considering, in the order they should be read. */
  candidates: string[];
  /** The subset xcodebuild has finalized (its root `Info.plist` exists). */
  finalized: Set<string>;
}

export type ParsedBundle =
  | {
      status: "ok";
      build: BuildResults | null;
      summary: Omit<TestResults, "tests"> | null;
      tests: TestRow[];
    }
  /** xcresulttool made nothing of it: still being written, or corrupt. */
  | { status: "empty" }
  /** Not readable here at all (no Xcode); try again later, not a failure. */
  | { status: "unavailable"; reason: string }
  /** The machine will never read this one; stop asking. */
  | { status: "refused"; reason: string };

export interface MachineIO {
  /** The Xcode builds running there now; null when there is no answer. */
  snapshot(now: number, signal?: AbortSignal): Promise<LiveActivity[] | null>;
  /**
   * The build services the last answered snapshot saw alive, reported or
   * not; null when that is not known.
   */
  services?(): readonly ServicePresence[] | null;
  discoverRoots(request: {
    projectPaths: readonly string[];
    extraRoots: readonly string[];
  }): Promise<DiscoveredRoot[]>;
  /**
   * The Build and Test log-store manifests of some roots. A root may be
   * answered with no domains when its manifests have not changed since
   * `ifModifiedSince`; a root missing from the answer was not read.
   */
  readManifests(
    roots: ReadonlyArray<{ path: string; ifModifiedSince: number | null }>,
    signal?: AbortSignal,
  ): Promise<RootManifests[]>;
  listBundles(roots: readonly string[], claimed: readonly string[]): Promise<BundleListing>;
  parseBundle(path: string, signal?: AbortSignal): Promise<ParsedBundle>;
}

/** The machine running bb. */
export class LocalMachine implements MachineIO {
  private readonly workspaces = new Map<string, string | null>();
  private readonly observer: ProcessObserver;
  /** Roots whose directory was gone, to when they are next looked at. */
  private readonly missingRoots = new Map<string, number>();

  constructor(
    private readonly deps: {
      dataDir: string;
      /** xcresulttool, resolved once and shared with the overview. */
      resolveTool(signal?: AbortSignal): Promise<string | null>;
      observer?: ProcessObserver;
      /** Oldest manifest entry worth folding (matches retention cutoff). */
      notBefore?: () => number | null;
      now?: () => number;
    },
  ) {
    this.observer = deps.observer ?? new ProcessObserver();
  }

  async snapshot(now: number, signal?: AbortSignal): Promise<LiveActivity[] | null> {
    const activities = await this.observer.snapshot(now, signal);
    // A build writing into a root brings it back into the sweep at once.
    if (activities !== null && this.missingRoots.size > 0) {
      for (const activity of activities) {
        for (const root of activity.roots) this.missingRoots.delete(root);
      }
    }
    return activities;
  }

  /** Whether a root was found deleted recently enough to leave it out. */
  private isMissing(root: string): boolean {
    const recheckAt = this.missingRoots.get(root);
    if (recheckAt === undefined) return false;
    if ((this.deps.now ?? Date.now)() < recheckAt) return true;
    this.missingRoots.delete(root);
    return false;
  }

  /** Remember a root whose directory is gone; false when it is there. */
  private async noteIfMissing(root: string): Promise<boolean> {
    const gone = await stat(root).then(
      () => false,
      (error: NodeJS.ErrnoException) => error?.code === "ENOENT" || error?.code === "ENOTDIR",
    );
    if (gone) this.missingRoots.set(root, (this.deps.now ?? Date.now)() + MISSING_ROOT_RECHECK_MS);
    return gone;
  }

  services(): readonly ServicePresence[] | null {
    return this.observer.services();
  }

  async discoverRoots(request: {
    projectPaths: readonly string[];
    extraRoots: readonly string[];
  }): Promise<DiscoveredRoot[]> {
    const found: DiscoveredRoot[] = [];
    for (const path of await discoverDefaultRoots()) {
      found.push({ path, via: "default", projectPath: null });
    }
    for (const root of request.extraRoots) {
      if (!root.startsWith("/")) continue;
      if (!(await looksLikeDerivedRoot(root))) continue;
      found.push({ path: root, via: "manual", projectPath: null });
    }
    for (const projectPath of request.projectPaths) {
      for (const path of await discoverProjectRoots(projectPath)) {
        found.push({ path, via: "project-scan", projectPath });
      }
    }
    return found;
  }

  async readManifests(
    roots: ReadonlyArray<{ path: string; ifModifiedSince: number | null }>,
    signal?: AbortSignal,
  ): Promise<RootManifests[]> {
    const notBefore = this.deps.notBefore?.() ?? null;
    const out: RootManifests[] = [];
    for (const { path: root, ifModifiedSince } of roots) {
      if (signal?.aborted) break;
      // Left out of the answer, which means "not read": nothing is folded or
      // forgotten for it.
      if (this.isMissing(root)) continue;
      const files: Array<{ kind: "build" | "test"; path: string; mtimeMs: number }> = [];
      for (const domain of LOG_DOMAINS) {
        const manifestPath = join(root, "Logs", domain.dir, "LogStoreManifest.plist");
        const info = await stat(manifestPath).catch(() => null);
        if (info?.isFile()) {
          files.push({ kind: domain.kind, path: manifestPath, mtimeMs: info.mtimeMs });
        }
      }
      if (files.length === 0 && (await this.noteIfMissing(root))) continue;
      const workspace = await this.workspaceOf(root);
      const newest = Math.max(0, ...files.map((file) => file.mtimeMs));
      if (ifModifiedSince !== null && files.length > 0 && newest <= ifModifiedSince) {
        out.push({ root, workspace, domains: [] });
        continue;
      }
      const domains: RootManifests["domains"] = [];
      let unread = false;
      for (const file of files) {
        if (signal?.aborted) break;
        let xml: string;
        try {
          xml = await readTextFileBounded(file.path, MAX_LOG_MANIFEST_BYTES);
        } catch {
          unread = true;
          continue;
        }
        const entries = parseManifest(xml).filter(
          (entry) =>
            notBefore === null || entry.startedAt === null || entry.startedAt >= notBefore,
        );
        domains.push({ kind: file.kind, mtimeMs: file.mtimeMs, entries });
      }
      if (unread) for (const domain of domains) domain.mtimeMs = null;
      out.push({ root, workspace, domains });
    }
    return out;
  }

  async listBundles(roots: readonly string[], claimed: readonly string[]): Promise<BundleListing> {
    const candidates = new Set<string>(await listShimBundles(this.deps.dataDir));
    for (const path of claimed) candidates.add(path);
    for (const root of roots) {
      if (this.isMissing(root)) continue;
      for (const bundle of await findTestResultBundles(root)) candidates.add(bundle);
    }
    const list = [...candidates];
    const finalized = new Set<string>();
    const CONCURRENCY = 32;
    for (let i = 0; i < list.length; i += CONCURRENCY) {
      const slice = list.slice(i, i + CONCURRENCY);
      const flags = await Promise.all(slice.map((bundle) => isFinalized(bundle)));
      for (let j = 0; j < slice.length; j += 1) {
        if (flags[j]) finalized.add(slice[j]!);
      }
    }
    return { candidates: list, finalized };
  }

  async parseBundle(path: string, signal?: AbortSignal): Promise<ParsedBundle> {
    if (signal?.aborted) return { status: "empty" };
    const tool = await this.deps.resolveTool(signal);
    if (signal?.aborted) return { status: "empty" };
    if (!tool) return { status: "unavailable", reason: "xcresulttool was not found." };
    return parseBundleWith(
      tool,
      path,
      (toolPath, args) => xcresultJson(toolPath, args, signal),
      signal,
    );
  }

  private async workspaceOf(root: string): Promise<string | null> {
    const cached = this.workspaces.get(root);
    if (cached !== undefined) return cached;
    const workspace = await readRootWorkspace(root);
    if (workspace !== null) this.workspaces.set(root, workspace);
    return workspace;
  }
}

/**
 * Root Info.plist only exists once xcodebuild finalizes the bundle (verified
 * on disk: an in-progress or killed bundle has only Data/).
 */
export async function isFinalized(bundle: string): Promise<boolean> {
  return stat(join(bundle, "Info.plist"))
    .then((info) => info.isFile())
    .catch(() => false);
}

/** Read a finalized bundle with xcresulttool: build results, then tests. */
export async function parseBundleWith(
  tool: string,
  path: string,
  query: (tool: string, args: readonly string[]) => Promise<unknown | null>,
  signal?: AbortSignal,
): Promise<ParsedBundle> {
  if (signal?.aborted) return { status: "empty" };
  const [rawBuild, rawSummary] = await Promise.all([
    query(tool, ["get", "build-results", "--path", path]),
    query(tool, ["get", "test-results", "summary", "--path", path]),
  ]);
  if (signal?.aborted) return { status: "empty" };
  const build = parseBuildResults(rawBuild);
  const summary = parseTestSummary(rawSummary);
  if (!build && !summary) return { status: "empty" };
  const tests =
    summary && summary.total > 0
      ? parseTestNodes(await query(tool, ["get", "test-results", "tests", "--path", path]))
      : [];
  if (signal?.aborted) return { status: "empty" };
  return { status: "ok", build, summary, tests };
}
