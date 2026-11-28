/** Security checks shared by the agent tool and agent-facing build CLI. */
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathIsUnder } from "./scopes";

const PATH_FLAGS = new Set([
  "-project",
  "-workspace",
  "-xcconfig",
  "-sdk",
  "-derivedDataPath",
  "-archivePath",
  "-exportOptionsPlist",
  "-exportPath",
  "-importPath",
  "-localizationPath",
  "-xctestrun",
  "-testProductsPath",
  "-test-enumeration-output-path",
  "-clonedSourcePackagesDirPath",
  "-packageCachePath",
  "-authenticationKeyPath",
  "-codesizeProfileOutputDir",
  "-framework",
  "-library",
  "-headers",
  "-output",
]);

const HOST_MUTATING_OPTIONS = new Set([
  "-allowProvisioningUpdates",
  "-allowProvisioningDeviceRegistration",
  "-create-xcframework",
  "-runFirstLaunch",
  "-checkForNewerComponents",
  "-prepareDeviceSupport",
  "-downloadPlatform",
  "-downloadAllPlatforms",
  "-importPlatform",
  "-downloadComponent",
  "-importComponent",
  "-deleteComponent",
  "-exportArchive",
  "-exportNotarizedApp",
  "-importLocalizations",
  "-convert-project",
  "-license",
  "-skipPackagePluginValidation",
  "-skipMacroValidation",
  "-skipPackageSignatureValidation",
  "-enablePerformanceTestsDiagnostics",
  "-collect-test-diagnostics",
]);

const COMPILER_PATH_FLAGS = new Set([
  "-I",
  "-L",
  "-F",
  "-o",
  "-B",
  "-T",
  "-MF",
  "-MT",
  "-MQ",
  "-isystem",
  "-iquote",
  "-iframework",
  "-include",
  "-imacros",
  "-include-pch",
  "-sysroot",
  "--sysroot",
  "-isysroot",
  "--config",
  "-module-cache-path",
  "-pch-output-dir",
  "-vfsoverlay",
  "-ivfsoverlay",
  "-plugin-path",
  "-external-plugin-path",
  "-load-plugin-executable",
  "-load-plugin-library",
  "-in-process-plugin-server-path",
  "-filelist",
  "-map",
  "-exported_symbols_list",
  "-unexported_symbols_list",
  "-order_file",
  "-rpath",
]);

const COMPILER_INLINE_PATH_PREFIXES = [
  "-iframework",
  "-isystem",
  "-isysroot",
  "-iquote",
  "-imacros",
  "-include",
  "-MF",
  "-MT",
  "-MQ",
  "-I",
  "-L",
  "-F",
  "-B",
] as const;

const PASSTHROUGH_WRAPPER_FLAGS = new Set(["-Xlinker", "-Xcc", "-Xswiftc", "-Xfrontend"]);

const PATH_EQUALS_FLAG_SUFFIX =
  /(?:path|dir|directory|file|files|root|map|plugin|config|executable|library|overlay|cache|output|input|list|header|headers)$/i;

const DEFERRED_EXPANSION = /\$[A-Za-z_({]/;
const MAX_SYMLINK_HOPS = 40;

/**
 * The checks below resolve paths with `node:fs`, so they must run on the
 * machine that holds the checkout: in the server for a checkout on this
 * machine, in the host worker (`src/host/builds.ts`) for one on another Mac.
 * `src/launcher.ts` picks which.
 */
export async function confinedBuildCwd(root: string, requested?: string): Promise<string> {
  const realRoot = await realpath(root);
  if (requested === undefined) {
    if (!(await stat(realRoot)).isDirectory()) {
      throw new Error("The build working directory is not a directory.");
    }
    return realRoot;
  }
  let resolved: string;
  try {
    resolved = await assertConfinedFsPath(
      "The build working directory",
      requested,
      realRoot,
      realRoot,
    );
  } catch {
    throw new Error("The build working directory must stay inside this thread's checkout.");
  }
  const realCandidate = await realpath(resolved);
  if (!pathIsUnder(realCandidate, realRoot)) {
    throw new Error("The build working directory must stay inside this thread's checkout.");
  }
  if (!(await stat(realCandidate)).isDirectory()) {
    throw new Error("The build working directory is not a directory.");
  }
  return realCandidate;
}

/**
 * Keep every caller-selected xcodebuild input/output path beneath the checkout.
 * Every path segment is resolved through `lstat`/`readlink` without collapsing
 * `..` across symlinks, so neither dangling symlinks nor `<symlink>/..` can
 * turn a lexically in-root path into an outside read or write.
 */
export async function validateBuildArguments(
  argv: readonly string[],
  root: string,
  cwd: string,
): Promise<void> {
  const realRoot = await realpath(root);
  const realCwd = await realpath(cwd);
  if (!pathIsUnder(realCwd, realRoot)) {
    throw new Error("The build working directory must stay inside this thread's checkout.");
  }
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument.startsWith("-IDE")) {
      throw new Error("IDE defaults overrides (-IDE*) are not available through the tracked build runner.");
    }
    const mutatingOption = [...HOST_MUTATING_OPTIONS].find(
      (option) => argument === option || argument.startsWith(`${option}=`),
    );
    if (mutatingOption !== undefined) {
      throw new Error(`${mutatingOption} is not available through the tracked build runner.`);
    }
    if (argument.startsWith("@") && argument.length > 1) {
      await assertConfinedPath("A response file", argument.slice(1), realRoot, realCwd);
      continue;
    }
    const testFilterInline = /^(-(?:only|skip)-testing):@(.+)$/.exec(argument);
    if (testFilterInline !== null) {
      await assertConfinedPath(testFilterInline[1]!, testFilterInline[2]!, realRoot, realCwd);
      continue;
    }
    if (argument === "-only-testing" || argument === "-skip-testing") {
      const next = argv[index + 1];
      if (next !== undefined && next.startsWith("@") && next.length > 1) {
        index += 1;
        await assertConfinedPath(argument, next.slice(1), realRoot, realCwd);
      }
      continue;
    }
    const inlineFlag = [...PATH_FLAGS].find((flag) => argument.startsWith(`${flag}=`));
    const flag = PATH_FLAGS.has(argument) ? argument : inlineFlag;
    if (flag === undefined) continue;
    const value = inlineFlag === undefined ? argv[index + 1] : argument.slice(inlineFlag.length + 1);
    if (value === undefined || value === "") {
      throw new Error(`${flag} requires a path.`);
    }
    if (inlineFlag === undefined) index += 1;
    if (value === "-" && flag === "-test-enumeration-output-path") continue;
    if (value.startsWith("-")) throw new Error(`${flag} requires a path.`);
    await assertConfinedPath(flag, value, realRoot, realCwd);
  }

  // Build settings can redirect products without using a named path flag.
  // Resolve relative values too: `SYMROOT=../../outside` is the same escape as
  // an absolute path once xcodebuild interprets it from cwd. Xcode variables
  // and tilde prefixes are refused in path-looking values because their
  // expansion happens later, outside this validator's view.
  for (const argument of argv.slice(1)) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(argument);
    if (assignment === null) continue;
    const name = assignment[1]!;
    const value = assignment[2]!;
    if (isMultiTokenFlagSetting(name)) {
      await validateFlagSettingTokens(value, realRoot, realCwd);
      continue;
    }
    if (isMultiTokenPathSetting(name)) {
      for (const token of splitSettingTokens(value)) {
        await assertConfinedPath("A build-setting path", token, realRoot, realCwd);
      }
      continue;
    }
    if (!looksLikeBuildPath(name, value)) continue;
    await assertConfinedPath("A build-setting path", value, realRoot, realCwd);
  }
}

async function assertConfinedPath(
  label: string,
  value: string,
  realRoot: string,
  realCwd: string,
): Promise<void> {
  if (value.startsWith("~")) {
    throw new Error(`${label} may not use tilde expansion.`);
  }
  if (DEFERRED_EXPANSION.test(value)) {
    throw new Error(`${label} may not contain deferred variable expansion.`);
  }
  await assertConfinedFsPath(label, value, realRoot, realCwd);
}

/**
 * Resolve `value` relative to `realBase` one path component at a time using
 * `lstat`/`readlink` so dangling symlinks and `<symlink>/..` traversals cannot
 * escape `realRoot`. Returns the resolved path inside `realRoot`.
 */
export async function assertConfinedFsPath(
  label: string,
  value: string,
  realRoot: string,
  realBase: string,
): Promise<string> {
  if (value.includes("\0")) {
    throw new Error(`${label} contains an invalid path character.`);
  }
  const hops = { count: 0 };
  const result = await walkPath(label, value, realBase, realRoot, hops);
  if (!pathIsUnder(result.path, realRoot)) {
    throw new Error(
      result.followedSymlink
        ? `${label} resolves through a path outside this thread's checkout.`
        : `${label} must stay inside this thread's checkout.`,
    );
  }
  return result.path;
}

async function walkPath(
  label: string,
  rawValue: string,
  startDir: string,
  realRoot: string,
  hops: { count: number },
): Promise<{ path: string; missingDepth: number; followedSymlink: boolean }> {
  let current = isAbsolute(rawValue) ? "/" : startDir;
  let missingDepth = 0;
  let followedSymlink = false;
  const segments = rawValue.split("/");

  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      current = dirname(current);
      if (missingDepth > 0) missingDepth -= 1;
      continue;
    }
    const next = join(current, segment);
    if (missingDepth > 0) {
      current = next;
      missingDepth += 1;
      continue;
    }
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        current = next;
        missingDepth = 1;
        continue;
      }
      throw new Error(`${label} could not be verified inside this thread's checkout.`);
    }
    if (info.isSymbolicLink()) {
      hops.count += 1;
      if (hops.count > MAX_SYMLINK_HOPS) {
        throw new Error(`${label} resolves through too many symbolic links.`);
      }
      const linkTarget = await readlink(next);
      const target = await walkPath(label, linkTarget, current, realRoot, hops);
      const insideRoot = pathIsUnder(current, realRoot);
      // Any symlink living inside the checkout whose resolved target escapes
      // the checkout is refused immediately, even if trailing `..` segments
      // would attempt to bounce back inside.
      if (insideRoot && !pathIsUnder(target.path, realRoot)) {
        throw new Error(`${label} resolves through a path outside this thread's checkout.`);
      }
      current = target.path;
      missingDepth = target.missingDepth;
      if (insideRoot || target.followedSymlink) followedSymlink = true;
      continue;
    }
    current = next;
  }

  return { path: resolve(current), missingDepth, followedSymlink };
}

function isMultiTokenFlagSetting(name: string): boolean {
  return name.endsWith("FLAGS");
}

function isMultiTokenPathSetting(name: string): boolean {
  return /(?:SEARCH_PATHS|PATHS|FILES|HEADERS)$/.test(name);
}

function splitSettingTokens(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (const ch of value) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escape) current += "\\";
  if (current !== "") tokens.push(current);
  return tokens;
}

function expandFlagTokens(tokens: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const token of tokens) {
    if (PASSTHROUGH_WRAPPER_FLAGS.has(token)) continue;
    if (/^-W[lpa],/.test(token)) {
      const parts = token.slice(4).split(",").filter((part) => part !== "");
      expanded.push(...parts);
      continue;
    }
    expanded.push(token);
  }
  return expanded;
}

function stripPluginModuleSuffix(flag: string, value: string): string {
  if (flag === "-load-plugin-executable" || flag === "-external-plugin-path") {
    const hash = value.indexOf("#");
    if (hash !== -1) return value.slice(0, hash);
  }
  return value;
}

function looksPathLikeToken(value: string): boolean {
  return (
    isAbsolute(value) ||
    value.startsWith(".") ||
    value.startsWith("~") ||
    value.startsWith("@") ||
    value.includes("/") ||
    value.includes("\\")
  );
}

async function validateFlagSettingTokens(
  value: string,
  realRoot: string,
  realCwd: string,
): Promise<void> {
  const tokens = expandFlagTokens(splitSettingTokens(value));
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (DEFERRED_EXPANSION.test(token)) {
      throw new Error("A build-setting path may not contain deferred variable expansion.");
    }
    if (token.startsWith("@") && token.length > 1) {
      await assertConfinedPath("A build-setting path", token.slice(1), realRoot, realCwd);
      continue;
    }
    if (COMPILER_PATH_FLAGS.has(token)) {
      const next = tokens[index + 1];
      if (next !== undefined) {
        index += 1;
        const candidate = stripPluginModuleSuffix(token, next);
        await assertConfinedPath("A build-setting path", candidate, realRoot, realCwd);
      }
      continue;
    }
    if (token.startsWith("-")) {
      const equals = token.indexOf("=");
      if (equals !== -1) {
        const flagPart = token.slice(0, equals);
        const rhs = token.slice(equals + 1);
        if (rhs !== "" && (looksPathLikeToken(rhs) || PATH_EQUALS_FLAG_SUFFIX.test(flagPart))) {
          for (const piece of rhs.split("=")) {
            if (piece === "") continue;
            const rawCandidate = piece.startsWith("@") && piece.length > 1 ? piece.slice(1) : piece;
            const candidate = stripPluginModuleSuffix(flagPart, rawCandidate);
            await assertConfinedPath("A build-setting path", candidate, realRoot, realCwd);
          }
        }
        continue;
      }
      const inlinePrefix = COMPILER_INLINE_PATH_PREFIXES.find(
        (prefix) => token.startsWith(prefix) && token.length > prefix.length,
      );
      if (inlinePrefix !== undefined) {
        await assertConfinedPath(
          "A build-setting path",
          token.slice(inlinePrefix.length),
          realRoot,
          realCwd,
        );
        continue;
      }
      // Fail closed on any remaining `-flag` token that embeds a path-like
      // substring (for example `-o/outside`, `--flag/outside`, `-Z../x`, `-Z~/x`).
      if (token.includes("/") || token.includes("\\") || token.includes("~") || token.includes("..")) {
        throw new Error("A build-setting path flag may not embed an unverified path.");
      }
      continue;
    }
    if (looksPathLikeToken(token)) {
      await assertConfinedPath("A build-setting path", token, realRoot, realCwd);
    }
  }
}

function looksLikeBuildPath(name: string, value: string): boolean {
  return (
    isAbsolute(value) ||
    value.startsWith(".") ||
    value.startsWith("~") ||
    value.includes("/") ||
    value.includes("\\") ||
    /(?:ROOT|DIR|DIRECTORY|PATH|PATHS|FILE|FILES|PLIST|ENTITLEMENTS|HEADER|HEADERS)$/.test(name)
  );
}
