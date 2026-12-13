/**
 * Tier 0 — live process observation.
 *
 * Pure parsing/attribution logic. Nothing here shells out; the caller supplies
 * `ps` output so this whole module is unit-testable.
 *
 * Field choice matters: `lstart` and `args` both contain spaces, so a single
 * `ps` line with both cannot be split unambiguously. `etime` has no spaces, so
 * `pid,ppid,etime,args` is the one combination that parses cleanly.
 */

import type {
  ActivityAttribution,
  BuildPhase,
  LiveActivity,
  ObservedProcess,
  RunKind,
} from "./types";

/** `…/Xcode.app/Contents/MacOS/Xcode`, under whatever name the app has. */
const XCODE_APP_RE = /\.app\/Contents\/MacOS\/Xcode$/;

/** The `ps` invocation this module's parser expects. */
export const PS_ARGS = ["-Aww", "-o", "pid=,ppid=,etime=,args="] as const;

/**
 * Executables that mean "Xcode is doing something". Matched on the basename of
 * argv[0], so a toolchain living in a non-default Xcode.app still matches.
 */
const TOOLCHAIN_BINARIES = new Set([
  "xcodebuild",
  "XCBBuildService",
  "SWBBuildService",
  "swift-frontend",
  "swift-driver",
  "swiftc",
  "swift",
  "swift-plugin-server",
  "clang",
  "clang++",
  "ld",
  "ld64",
  "libtool",
  "lipo",
  "dsymutil",
  "strip",
  "actool",
  "ibtool",
  "ibtoold",
  "momc",
  "mapc",
  "xcstringstool",
  "coremlc",
  "copySceneKitAssets",
  "metal",
  "metallib",
  "xctest",
  "xctestrun",
  "swift-testing",
  "clang-stat-cache",
  "SwiftCompile",
  "swift-symbolgraph-extract",
  "swift-api-digester",
]);

/**
 * The only two processes ever treated as "a build".
 *
 * Wrapper tools (xcodebuildmcp, fastlane, CI scripts) are deliberately NOT
 * roots even though their argv mentions xcodebuild: they are long-lived servers
 * or shells that outlive the build, so treating them as roots produced phantom
 * activity that never ended. They spawn a real `xcodebuild`, which is what gets
 * tracked; their argv is still mined for attribution via the parent chain.
 */
const DIRECT_ROOT = "xcodebuild";

/**
 * Xcode.app's build service. Unlike `xcodebuild` it is a *persistent daemon*:
 * it stays resident for the whole Xcode session, idle between builds. Treating
 * its mere existence as a running build pinned a permanent fake entry to the
 * panel, so it counts only while it has real compiler work underneath it.
 *
 * BOTH names, because Xcode renamed it. `XCBBuildService` lived in
 * `XCBuild.framework`; on Xcode 26.6 that framework has no XPCServices
 * directory at all and the service is `SWBBuildService`, inside
 * `SwiftBuild.framework/…/PlugIns/SWBBuildService.bundle` — the open-source
 * swift-build service. Verified on this machine: a live build's tree is
 * `xcodebuild → SWBBuildService → swift-frontend…`, and no XCBBuildService
 * process exists.
 *
 * Command-line builds survived the rename by accident, because workers are
 * attributed by walking up to the `xcodebuild` root and the service in between
 * is just another link in the chain. An Xcode.app build has no such ancestor —
 * the service IS the root — so on Xcode 26 IDE builds were invisible outright.
 * That is the concrete reason behind the README's "not fully validated" note.
 */
const DAEMON_ROOTS = new Set(["XCBBuildService", "SWBBuildService"]);

/**
 * Processes that prove actual compilation is happening right now.
 *
 * Used to decide whether the build daemon is genuinely busy.
 */
/**
 * What a live worker process means the build is currently DOING.
 *
 * This is the only progress signal available while a build runs. llbuild keeps
 * its own task ledger in `XCBuildData/build.db`, which would give an exact
 * completed/total count — but it holds the entire build inside one open
 * transaction (`journal_mode=delete`, a `build.db-journal` present throughout),
 * so every reader sees the PREVIOUS build's committed state until this one
 * ends. Verified against a live build: the rule count sat unchanged at 773 for
 * the duration. A counter frozen for the whole build is worse than no counter.
 *
 * The process tree, by contrast, says what is happening right now for free —
 * we already snapshot it every tick to count workers.
 *
 * Order matters: a run can have both compilers and a linker alive, and the
 * later phase is the truer answer, so callers take the highest match.
 */
export const PHASE_ORDER = [
  "preparing",
  "resolving",
  "compiling",
  "assets",
  "linking",
  "packaging",
  "signing",
  "testing",
] as const;

const PHASE_BY_BINARY = new Map<string, BuildPhase>([
  ["swift-frontend", "compiling"],
  ["swift-driver", "compiling"],
  ["swiftc", "compiling"],
  ["clang", "compiling"],
  ["clang++", "compiling"],
  ["clang-stat-cache", "compiling"],
  ["swift-symbolgraph-extract", "compiling"],
  ["swift-api-digester", "compiling"],
  // One per macro-providing module, resident for the build. It means macros
  // are being expanded, which is compiling — but see WORKER_BINARIES for why
  // it is not counted as a compiler.
  ["swift-plugin-server", "compiling"],
  ["actool", "assets"],
  ["ibtool", "assets"],
  ["ibtoold", "assets"],
  ["momc", "assets"],
  ["mapc", "assets"],
  ["xcstringstool", "assets"],
  ["coremlc", "assets"],
  ["copySceneKitAssets", "assets"],
  ["metal", "assets"],
  ["metallib", "assets"],
  ["ld", "linking"],
  ["ld64", "linking"],
  ["libtool", "linking"],
  ["dsymutil", "packaging"],
  ["strip", "packaging"],
  ["lipo", "packaging"],
  ["codesign", "signing"],
  ["xctest", "testing"],
  ["swift-testing", "testing"],
]);

/**
 * Processes counted as "N compilers" on a live row.
 *
 * Narrower than `PHASE_BY_BINARY` on purpose. `swift-plugin-server` says the
 * build is expanding macros, but there is one per macro-providing module and
 * they persist for the whole build — measured here, ten of them alongside ten
 * `swift-frontend` processes. Counting both would have reported "20 compilers"
 * for ten units of parallel work. `ibtoold` is likewise a daemon rather than a
 * per-file worker. Both still set the phase; neither inflates the count.
 */
const WORKER_BINARIES = new Set([
  "swift-frontend",
  "swift-driver",
  "swiftc",
  "clang",
  "clang++",
  "ld",
  "ld64",
  "libtool",
  "dsymutil",
  "strip",
  "actool",
  "ibtool",
  "momc",
  "mapc",
  "xcstringstool",
  "coremlc",
  "metal",
  "xctest",
  "swift-symbolgraph-extract",
]);

/**
 * Does this process mean packages are being resolved right now?
 *
 * Two shapes, both observed:
 *
 *  - the invocation IS a resolve: `xcodebuild -resolvePackageDependencies …`,
 *    which a build script runs before building so failures surface early;
 *  - a resolve is happening INSIDE a build, visible only through the work it
 *    spawns — `unzip` of a prebuilt macro into `SourcePackages/prebuilts/`, or
 *    `git` fetching a dependency into `SourcePackages/checkouts/`.
 *
 * The path is what makes the second arm safe: a build shells out to `git` and
 * `unzip` for plenty of unrelated reasons, but not into `SourcePackages`.
 */
export function isResolvingPackages(args: string): boolean {
  if (/\s-resolvePackageDependencies\b/.test(args)) return true;
  if (!args.includes("/SourcePackages/")) return false;
  return /\b(?:unzip|git|git-remote-http|git-remote-https|tar)\b/.test(args);
}

/**
 * Which action speaks for a multi-action invocation. A test outranks a build,
 * a build outranks the clean or package-resolve that precedes it, and
 * anything outranks "unknown".
 */
function actionRank(kind: RunKind): number {
  switch (kind) {
    case "test":
      return 5;
    case "archive":
      return 4;
    case "build":
    case "analyze":
    case "docbuild":
    case "install":
    case "export":
      return 3;
    case "clean":
      return 2;
    case "package":
    case "index":
      return 1;
    case "unknown":
      return 0;
  }
}

/** xcodebuild action verbs, used to classify a run and to spot the action in argv. */
const ACTION_VERBS: Record<string, RunKind> = {
  build: "build",
  "build-for-testing": "build",
  test: "test",
  "test-without-building": "test",
  archive: "archive",
  clean: "clean",
  analyze: "analyze",
  install: "install",
  installsrc: "install",
  exportArchive: "export",
  docbuild: "docbuild",
  "-resolvePackageDependencies": "package",
};

/** Parse `ps` elapsed time (`[[dd-]hh:]mm:ss`) into milliseconds. */
export function parseEtime(etime: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!match) return null;
  const [, dd, hh, mm, ss] = match;
  const days = dd ? Number(dd) : 0;
  const hours = hh ? Number(hh) : 0;
  const minutes = Number(mm);
  const seconds = Number(ss);
  return ((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
}

/**
 * Split a `ps -o pid=,ppid=,etime=,args=` dump into structured rows.
 *
 * `now` is injected so callers (and tests) control the clock used to turn
 * elapsed time back into an absolute start timestamp.
 */
export function parsePsOutput(
  stdout: string,
  now: number = Date.now(),
): ObservedProcess[] {
  const out: ObservedProcess[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pidText, ppidText, etime, args] = match;
    if (!args) continue;
    const elapsedMs = parseEtime(etime);
    out.push({
      pid: Number(pidText),
      ppid: Number(ppidText),
      comm: basename(argv0(args)),
      args,
      startedAt: elapsedMs === null ? null : now - elapsedMs,
    });
  }
  return out;
}

/**
 * argv[0] of a `ps` args string.
 *
 * Executable paths may contain spaces (`/Applications/Xcode 26.app/...`), so a
 * naive split on whitespace is wrong. Xcode's own toolchain paths never do, but
 * a user-renamed Xcode.app does — prefer the longest prefix that looks like a
 * path to a known toolchain binary or to Xcode.app itself, else fall back to
 * the first token.
 */
export function argv0(args: string): string {
  const firstSpace = args.indexOf(" ");
  const first = firstSpace === -1 ? args : args.slice(0, firstSpace);
  if (!args.startsWith("/")) return first;
  // Walk candidate split points, longest first, and accept one whose basename
  // is a binary we recognize. This rescues "/Applications/Xcode 26.app/...".
  //
  // Every candidate is a prefix of `args` ending at a space (or at the end),
  // so it is tested in place rather than sliced out. Slicing each one and
  // regex-testing it made this quadratic in argv length: the probe parses
  // every process on the Mac every two seconds, and browser and Electron
  // helpers carry kilobytes of flags, which made this the larger half of a
  // tick's synchronous work on the shared event loop.
  //
  // The walk is plain `charCodeAt`, not `lastIndexOf`/`indexOf`/`endsWith`:
  // on the strings a parsed `ps` dump yields (slices of one large stdout),
  // V8 made those builtins cost more than the slicing they were meant to
  // avoid — measured 0.8s a pass on a real 1,861-process snapshot.
  for (let end = args.length; end > 0; end = previousSpace(args, end)) {
    if (isToolchainBasenameAt(args, end)) return args.slice(0, end);
    // Xcode.app itself — but not an argument naming it (`open …/Xcode`).
    if (endsWithAt(args, end, XCODE_APP_SUFFIX) && !hasPathArgumentBefore(args, end)) {
      return args.slice(0, end);
    }
  }
  return first;
}

const SPACE = 32;

/** The index of the last space before `end`, or -1. */
function previousSpace(args: string, end: number): number {
  let index = end - 1;
  while (index >= 0 && args.charCodeAt(index) !== SPACE) index -= 1;
  return index;
}

/** `args.slice(0, end).includes(" /")`. Reached only for an Xcode.app path. */
function hasPathArgumentBefore(args: string, end: number): boolean {
  for (let index = 0; index + 1 < end; index++) {
    if (args.charCodeAt(index) === SPACE && args.charCodeAt(index + 1) === SLASH) return true;
  }
  return false;
}

/** What `XCODE_APP_RE` matches, for testing a prefix in place. */
const XCODE_APP_SUFFIX = ".app/Contents/MacOS/Xcode";

/** `args.slice(0, end).endsWith(suffix)`, compared in place (see `argv0`). */
function endsWithAt(args: string, end: number, suffix: string): boolean {
  const start = end - suffix.length;
  if (start < 0) return false;
  for (let index = suffix.length - 1; index >= 0; index--) {
    if (args.charCodeAt(start + index) !== suffix.charCodeAt(index)) return false;
  }
  return true;
}

/** The longest name in `TOOLCHAIN_BINARIES`; nothing longer can be one. */
const TOOLCHAIN_NAME_MAX = Math.max(...[...TOOLCHAIN_BINARIES].map((name) => name.length));

/**
 * `TOOLCHAIN_BINARIES.has(basename(args.slice(0, end)))`, without the slice,
 * and without scanning back further than the longest toolchain name.
 */
function isToolchainBasenameAt(args: string, end: number): boolean {
  let stop = end;
  if (stop > 0 && args.charCodeAt(stop - 1) === SLASH) stop -= 1;
  let start = stop;
  while (start > 0 && args.charCodeAt(start - 1) !== SLASH) {
    if (stop - start >= TOOLCHAIN_NAME_MAX) return false;
    start -= 1;
  }
  return TOOLCHAIN_BINARIES.has(args.slice(start, stop));
}

const SLASH = 47;

export function basename(path: string): string {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const index = trimmed.lastIndexOf("/");
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

export function isToolchainProcess(proc: ObservedProcess): boolean {
  if (TOOLCHAIN_BINARIES.has(proc.comm)) return true;
  // Wrappers such as xcodebuildmcp drive builds without being toolchain
  // binaries themselves; catch them by their argv mentioning xcodebuild.
  return /\bxcodebuild\b/.test(proc.args) && !proc.args.includes("grep ");
}

/**
 * Extract a DerivedData root from any single argument.
 *
 * Validated against real compiler invocations: every intermediate/product path
 * is `<ROOT>/Build/Intermediates.noindex/...` or `<ROOT>/Build/Products/...`.
 * This is what makes root discovery work for *any* project with no config.
 */
export function extractDerivedRoot(arg: string): string | null {
  const match = /^(.*?)\/Build\/(?:Intermediates\.noindex|Products)(?:\/|$)/.exec(
    arg,
  );
  if (match && match[1] && match[1].startsWith("/")) return match[1];
  return null;
}

/** Every DerivedData root mentioned anywhere in a process's argv. */
export function derivedRootsFromArgs(args: string): string[] {
  const roots = new Set<string>();
  for (const token of tokenize(args)) {
    const root = extractDerivedRoot(token);
    if (root) roots.add(root);
  }
  return [...roots];
}

/**
 * Split an args string into tokens, honouring the quoting `ps` shows for
 * arguments that contain spaces. Good enough for path extraction — this is not
 * a shell parser.
 */
export function tokenize(args: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const char of args) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === " ") {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Value of a `-flag value` or `-flag=value` pair in a token list. */
function flagValue(tokens: readonly string[], flag: string): string | null {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === flag) {
      const value = tokens[index + 1];
      return value !== undefined && !value.startsWith("-") ? value : null;
    }
    if (token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/**
 * A flag value that may span several tokens. `ps` strips shell quoting, so
 * `-destination 'generic/platform=iOS Simulator'` arrives as two tokens;
 * rejoin until the next flag or action verb (`build`, `test`, …), bounded.
 */
function flagValuePhrase(tokens: readonly string[], flag: string): string | null {
  const inline = tokens.find((token) => token.startsWith(`${flag}=`));
  if (inline !== undefined) {
    const value = inline.slice(flag.length + 1);
    return value.length > 0 ? value : null;
  }
  const index = tokens.indexOf(flag);
  if (index === -1 || index + 1 >= tokens.length) return null;
  const first = tokens[index + 1]!;
  if (first.startsWith("-")) return null;
  const parts = [first];
  for (
    let cursor = index + 2;
    cursor < tokens.length && parts.length < 5;
    cursor++
  ) {
    const token = tokens[cursor]!;
    if (token.startsWith("-") || token in ACTION_VERBS) break;
    parts.push(token);
  }
  return parts.join(" ");
}

/**
 * Pull attribution out of an already-split `xcodebuild` argv, preserving
 * spaces inside flag values (`-scheme`, `-workspace`, `-derivedDataPath`, …).
 */
export function parseXcodebuildArgv(argv: readonly string[]): ActivityAttribution {
  let kind: RunKind = "unknown";
  for (const token of argv) {
    const verb = ACTION_VERBS[token];
    if (verb && actionRank(verb) > actionRank(kind)) kind = verb;
  }

  const container = flagValue(argv, "-workspace") ?? flagValue(argv, "-project");

  return {
    kind,
    scheme: flagValue(argv, "-scheme"),
    container,
    configuration: flagValue(argv, "-configuration"),
    destination: flagValue(argv, "-destination"),
    derivedDataPath: flagValue(argv, "-derivedDataPath"),
    resultBundlePath: flagValue(argv, "-resultBundlePath"),
    cwd: null,
  };
}

/**
 * Pull everything we can out of an `xcodebuild` command line.
 *
 * Also handles wrappers (xcodebuildmcp and friends) that embed a JSON blob
 * rather than passing real flags.
 */
export function parseXcodebuildArgs(args: string): ActivityAttribution {
  const tokens = tokenize(args);

  // One invocation can carry several actions (`clean build`, `build test`).
  // Report the one whose outcome the developer cares about, by precedence —
  // NOT the first seen. `clean build` classified as a clean, which then let
  // the clean phase's own log entry deliver a "passed" verdict while the
  // build was still compiling (observed live on 2026-08-10).
  const parsed = parseXcodebuildArgv(tokens);
  const attribution: ActivityAttribution = {
    ...parsed,
    destination: flagValuePhrase(tokens, "-destination"),
  };

  if (!attribution.scheme || !attribution.container) {
    const fromJson = parseWrapperJson(args);
    attribution.scheme ??= fromJson.scheme;
    attribution.container ??= fromJson.container;
    if (attribution.kind === "unknown" && fromJson.kind !== "unknown") {
      attribution.kind = fromJson.kind;
    }
  }

  return attribution;
}

/**
 * Wrapper tools (e.g. `xcodebuildmcp ... --json {"workspacePath": ...}`) carry
 * their intent in an embedded JSON object rather than xcodebuild flags.
 */
function parseWrapperJson(args: string): {
  scheme: string | null;
  container: string | null;
  kind: RunKind;
} {
  const empty = { scheme: null, container: null, kind: "unknown" as RunKind };
  const start = args.indexOf("{");
  if (start === -1) return empty;
  const candidate = args.slice(start, args.lastIndexOf("}") + 1);
  if (!candidate.endsWith("}")) return empty;
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    const str = (key: string): string | null =>
      typeof parsed[key] === "string" ? (parsed[key] as string) : null;
    let kind: RunKind = "unknown";
    if (/\btest\b/.test(args)) kind = "test";
    else if (/\bbuild\b/.test(args)) kind = "build";
    return {
      scheme: str("scheme"),
      container: str("workspacePath") ?? str("projectPath"),
      kind,
    };
  } catch {
    return empty;
  }
}

/**
 * Reduce a process snapshot to the set of root activities, each carrying the
 * DerivedData roots and worker count harvested from its subtree.
 *
 * A process is a root when it can start builds and no ancestor already is one —
 * that keeps a single `xcodebuild` from being reported once per child compiler.
 */
export function findRootActivities(procs: ObservedProcess[]): LiveActivity[] {
  const byPid = new Map<number, ObservedProcess>();
  for (const proc of procs) byPid.set(proc.pid, proc);

  /**
   * Metadata queries are not builds: `xcodebuild -list` still spawns a real
   * xcodebuild process, and tracking it produced phantom "unknown" runs.
   *
   * `-resolvePackageDependencies` is NOT one of these, though it sat in this
   * list. It is not a question about the project — it is minutes of fetching,
   * cloning and unzipping that the developer is waiting on. Measured here:
   * 7m37s of it, during which the panel showed the thread doing nothing at
   * all, which is the exact question the panel exists to answer. It is now a
   * tracked run of kind `package`, shown while it runs and dropped from
   * history afterwards.
   */
  const isQueryInvocation = (proc: ObservedProcess): boolean =>
    proc.comm === DIRECT_ROOT &&
    /\s-(list|version|showsdks|showdestinations|showBuildSettings|showComponent|usage|help|exportLocalizations)\b/.test(
      proc.args,
    ) &&
    !Object.keys(ACTION_VERBS).some(
      (verb) => !verb.startsWith("-") && tokenize(proc.args).includes(verb),
    );

  const isRootCandidate = (proc: ObservedProcess): boolean =>
    (proc.comm === DIRECT_ROOT || DAEMON_ROOTS.has(proc.comm)) &&
    !isQueryInvocation(proc);

  const hasToolchainAncestor = (proc: ObservedProcess): boolean => {
    const seen = new Set<number>([proc.pid]);
    let cursor = byPid.get(proc.ppid);
    while (cursor && !seen.has(cursor.pid)) {
      seen.add(cursor.pid);
      if (isRootCandidate(cursor)) return true;
      cursor = byPid.get(cursor.ppid);
    }
    return false;
  };

  const roots = procs.filter(
    (proc) => isRootCandidate(proc) && !hasToolchainAncestor(proc),
  );

  // Map every process to its owning root so workers contribute their args
  // (and therefore their DerivedData paths) to the right activity.
  const rootPids = new Set(roots.map((proc) => proc.pid));
  const ownerOf = new Map<number, number>();
  const resolveOwner = (proc: ObservedProcess): number | null => {
    if (rootPids.has(proc.pid)) return proc.pid;
    const cached = ownerOf.get(proc.pid);
    if (cached !== undefined) return cached;
    const seen = new Set<number>([proc.pid]);
    let cursor = byPid.get(proc.ppid);
    while (cursor && !seen.has(cursor.pid)) {
      seen.add(cursor.pid);
      if (rootPids.has(cursor.pid)) {
        ownerOf.set(proc.pid, cursor.pid);
        return cursor.pid;
      }
      cursor = byPid.get(cursor.ppid);
    }
    return null;
  };

  const rootsByPid = new Map<
    number,
    {
      roots: Set<string>;
      workers: number;
      phases: Set<BuildPhase>;
      currentFile: string | null;
      /** A build service is attached, so the build has genuinely begun. */
      hasBuildService: boolean;
    }
  >();
  for (const pid of rootPids) {
    rootsByPid.set(pid, {
      roots: new Set(),
      workers: 0,
      phases: new Set(),
      currentFile: null,
      hasBuildService: false,
    });
  }
  for (const proc of procs) {
    const owner = resolveOwner(proc);
    if (owner === null) continue;
    const bucket = rootsByPid.get(owner)!;
    if (proc.pid !== owner) {
      if (WORKER_BINARIES.has(proc.comm)) bucket.workers += 1;
      if (DAEMON_ROOTS.has(proc.comm)) bucket.hasBuildService = true;
      const phase = PHASE_BY_BINARY.get(proc.comm);
      if (phase) bucket.phases.add(phase);
      bucket.currentFile ??= primarySourceFile(proc.args);
    }
    // Checked for the root too, because a resolve announces itself in its own
    // argv while its children are only `unzip` and `git`.
    if (isResolvingPackages(proc.args)) bucket.phases.add("resolving");
    for (const root of derivedRootsFromArgs(proc.args)) bucket.roots.add(root);
  }

  return roots.flatMap((proc) => {
    const bucket = rootsByPid.get(proc.pid)!;
    const isDaemon = DAEMON_ROOTS.has(proc.comm);

    // An idle build daemon is not a build. Xcode keeps XCBBuildService resident
    // for the whole session, so without this it would report a build in
    // progress from the moment Xcode opens until it quits.
    if (isDaemon && bucket.workers === 0 && bucket.roots.size === 0) return [];

    // A build service is up but nothing is executing: the graph is being
    // computed. Only ever claimed when the phase set is otherwise empty, and
    // only as the weakest entry in PHASE_ORDER, so any real work displaces it.
    if ((bucket.hasBuildService || isDaemon) && bucket.workers === 0) {
      bucket.phases.add("preparing");
    }

    const attribution = parseXcodebuildArgs(proc.args);
    if (attribution.derivedDataPath) bucket.roots.add(attribution.derivedDataPath);

    // A wrapper (xcodebuildmcp, a CI script) is never a root itself, but its
    // argv often names the scheme and workspace that the spawned xcodebuild
    // does not — so borrow attribution from the nearest ancestor that has it.
    if (!attribution.scheme || !attribution.container) {
      const inherited = inheritFromAncestors(proc, byPid);
      attribution.scheme ??= inherited.scheme;
      attribution.container ??= inherited.container;
    }

    return [
      {
        ...attribution,
        pid: proc.pid,
        comm: proc.comm,
        args: proc.args,
        startedAt: proc.startedAt ?? Date.now(),
        roots: [...bucket.roots],
        workerCount: bucket.workers,
        phase: dominantPhase(bucket.phases),
        currentFile: bucket.currentFile,
        isDaemon,
      },
    ];
  });
}

/**
 * The latest phase any live worker is in.
 *
 * A build routinely has compilers and a linker alive at once as targets finish
 * at different times; reporting "compiling" then would understate how far along
 * it is. Taking the last match in `PHASE_ORDER` reports the frontier.
 */
export function dominantPhase(phases: ReadonlySet<BuildPhase>): BuildPhase | null {
  let found: BuildPhase | null = null;
  for (const phase of PHASE_ORDER) {
    if (phases.has(phase)) found = phase;
  }
  return found;
}

/**
 * The source file a compiler invocation is working on.
 *
 * `swift-frontend` names it explicitly with `-primary-file`; clang puts it
 * last, as the only non-flag argument that looks like a source path. Anything
 * ambiguous returns null rather than guessing, because a wrong filename in the
 * row is worse than none.
 */
export function primarySourceFile(args: string): string | null {
  const primary = /\s-primary-file\s+(\S+)/.exec(args);
  if (primary?.[1]) return basename(primary[1]);

  if (!/\/(clang\+*|swiftc)\s/.test(args)) return null;
  const sources = args
    .split(/\s+/)
    .filter((token) => /\.(swift|m|mm|c|cc|cpp)$/.test(token));
  return sources.length === 1 ? basename(sources[0]!) : null;
}

/** Walk up the process tree for scheme/container a wrapper knows but we don't. */
function inheritFromAncestors(
  proc: ObservedProcess,
  byPid: Map<number, ObservedProcess>,
): { scheme: string | null; container: string | null } {
  const seen = new Set<number>([proc.pid]);
  let cursor = byPid.get(proc.ppid);
  let depth = 0;
  while (cursor && !seen.has(cursor.pid) && depth < 4) {
    seen.add(cursor.pid);
    depth += 1;
    if (/xcodebuild|xcworkspace|xcodeproj|-scheme/.test(cursor.args)) {
      const parsed = parseXcodebuildArgs(cursor.args);
      if (parsed.scheme || parsed.container) {
        return { scheme: parsed.scheme, container: parsed.container };
      }
    }
    cursor = byPid.get(cursor.ppid);
  }
  return { scheme: null, container: null };
}

/**
 * Stable identity for a live activity across probe ticks.
 *
 * The pid alone. It is tempting to pair it with the start time to guard against
 * pid reuse, but `ps etime` has whole-second resolution: `startedAt` is derived
 * as `now - elapsed`, so it drifts by up to a second between ticks and a
 * composite key would mint a fresh identity mid-build, duplicating the run.
 *
 * Reuse is not a real risk here: the tracker drops a pid the moment it leaves
 * the snapshot, so a recycled pid is always seen as new.
 */
export function activityKey(activity: LiveActivity): string {
  return String(activity.pid);
}

/**
 * Xcode.app's build services in a snapshot, busy or idle: the ones not
 * running under an `xcodebuild`, which would make them part of that build.
 */
export function buildServices(procs: readonly ObservedProcess[]): ObservedProcess[] {
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  return procs.filter((proc) => {
    if (!DAEMON_ROOTS.has(proc.comm)) return false;
    const seen = new Set<number>([proc.pid]);
    let cursor = byPid.get(proc.ppid);
    while (cursor && !seen.has(cursor.pid)) {
      seen.add(cursor.pid);
      if (cursor.comm === DIRECT_ROOT) return false;
      cursor = byPid.get(cursor.ppid);
    }
    return true;
  });
}

/** A build service with nothing under it, as an activity of its own. */
export function quietServiceActivity(proc: ObservedProcess, now: number): LiveActivity {
  return {
    ...parseXcodebuildArgs(proc.args),
    pid: proc.pid,
    comm: proc.comm,
    args: proc.args,
    startedAt: proc.startedAt ?? now,
    roots: [],
    workerCount: 0,
    phase: null,
    currentFile: null,
    isDaemon: true,
  };
}

/**
 * The Xcode.app process a build service belongs to: the one above it, else
 * the only one running. Null when that cannot be told — two open, or the
 * service under launchd with none above it.
 */
export function xcodeAppOf(
  procs: readonly ObservedProcess[],
  service: ObservedProcess,
): ObservedProcess | null {
  const isXcode = (proc: ObservedProcess) => proc.comm === "Xcode" && XCODE_APP_RE.test(argv0(proc.args));
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  const seen = new Set<number>([service.pid]);
  let cursor = byPid.get(service.ppid);
  while (cursor && !seen.has(cursor.pid)) {
    if (isXcode(cursor)) return cursor;
    seen.add(cursor.pid);
    cursor = byPid.get(cursor.ppid);
  }
  const apps = procs.filter(isXcode);
  return apps.length === 1 ? apps[0]! : null;
}
