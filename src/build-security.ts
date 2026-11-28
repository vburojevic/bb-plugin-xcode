/** Security checks shared by the agent tool and agent-facing build CLI. */
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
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
  "-isystem",
  "-iquote",
  "-iframework",
  "-include",
  "-imacros",
  "-sysroot",
  "--sysroot",
  "-module-cache-path",
  "-pch-output-dir",
  "-vfsoverlay",
  "-ivfsoverlay",
  "-plugin-path",
  "-external-plugin-path",
  "-load-plugin-executable",
]);

const COMPILER_INLINE_PATH_PREFIXES = [
  "-I",
  "-L",
  "-F",
  "-isystem",
  "-iframework",
  "-include",
  "-fmodule-map-file=",
  "-fplugin=",
  "-fprofile-instr-use=",
  "--sysroot=",
  "-vfsoverlay=",
  "-ivfsoverlay=",
] as const;

const DEFERRED_EXPANSION = /\$[A-Za-z_({]/;

/**
 * The checks below resolve paths with `node:fs`, so they must run on the
 * machine that holds the checkout: in the server for a checkout on this
 * machine, in the host worker (`src/host/builds.ts`) for one on another Mac.
 * `src/launcher.ts` picks which.
 */
export async function confinedBuildCwd(root: string, requested?: string): Promise<string> {
  const realRoot = await realpath(root);
  const candidate = requested === undefined ? realRoot : resolve(realRoot, requested);
  const realCandidate = await realpath(candidate);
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
 * The nearest existing ancestor is resolved too, so a symlink cannot turn a
 * lexically in-root output into a host write elsewhere.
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
        await assertConfinedBuildSettingPath(token, realRoot, realCwd);
      }
      continue;
    }
    if (!looksLikeBuildPath(name, value)) continue;
    await assertConfinedBuildSettingPath(value, realRoot, realCwd);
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
  const target = resolve(realCwd, value);
  if (!pathIsUnder(target, realRoot)) {
    throw new Error(`${label} must stay inside this thread's checkout.`);
  }
  const existing = await nearestExisting(target);
  const realExisting = await realpath(existing);
  if (!pathIsUnder(realExisting, realRoot)) {
    throw new Error(`${label} resolves through a path outside this thread's checkout.`);
  }
}

async function assertConfinedBuildSettingPath(
  value: string,
  realRoot: string,
  realCwd: string,
): Promise<void> {
  if (value.startsWith("~")) {
    throw new Error("A build-setting path may not use tilde expansion.");
  }
  if (DEFERRED_EXPANSION.test(value)) {
    throw new Error("A build-setting path may not contain deferred variable expansion.");
  }
  const target = resolve(realCwd, value);
  const existing = await nearestExisting(target);
  const realExisting = await realpath(existing);
  const realTarget = resolve(realExisting, relative(existing, target));
  if (!pathIsUnder(realExisting, realRoot) || !pathIsUnder(realTarget, realRoot)) {
    throw new Error("A build-setting path resolves outside this thread's checkout.");
  }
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

async function validateFlagSettingTokens(
  value: string,
  realRoot: string,
  realCwd: string,
): Promise<void> {
  const tokens = splitSettingTokens(value);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith("@") && token.length > 1) {
      await assertConfinedBuildSettingPath(token.slice(1), realRoot, realCwd);
      continue;
    }
    if (COMPILER_PATH_FLAGS.has(token)) {
      const next = tokens[index + 1];
      if (next !== undefined) {
        index += 1;
        await assertConfinedBuildSettingPath(next, realRoot, realCwd);
      }
      continue;
    }
    const inlinePrefix = COMPILER_INLINE_PATH_PREFIXES.find(
      (prefix) => token.startsWith(prefix) && token.length > prefix.length,
    );
    if (inlinePrefix !== undefined) {
      await assertConfinedBuildSettingPath(token.slice(inlinePrefix.length), realRoot, realCwd);
      continue;
    }
    if (token.startsWith("~") || DEFERRED_EXPANSION.test(token)) {
      await assertConfinedBuildSettingPath(token, realRoot, realCwd);
      continue;
    }
    if (
      !token.startsWith("-") &&
      (isAbsolute(token) || token.startsWith(".") || token.includes("/") || token.includes("\\"))
    ) {
      await assertConfinedBuildSettingPath(token, realRoot, realCwd);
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

async function nearestExisting(path: string): Promise<string> {
  let candidate = path;
  for (;;) {
    try {
      await stat(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(candidate);
    if (parent === candidate) throw new Error(`No existing ancestor for ${path}.`);
    candidate = parent;
  }
}
