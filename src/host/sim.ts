/**
 * Simulator and Stills operations running on an enrolled remote Mac inside the
 * plugin's `bb.host` worker.
 *
 * Security boundaries preserved on this Mac:
 * - Zero listening sockets, zero shared ports, zero tunnels.
 * - Fixed system binary paths (`/usr/bin/xcrun`, `/usr/bin/sips`, `/usr/bin/git`) with curated env.
 * - Every device UDID validated against a strict UUID pattern and re-verified
 *   against `simctl list` before acting.
 * - Every screenshot downscaled, JPEG-validated, and bounded well below bb's 8 MiB host-RPC cap.
 * - Stills checkouts and project paths are confined via `confinedBuildCwd` + `assertConfinedFsPath`
 *   on this Mac's real disk, `-only-testing:` target names are strictly validated against response-file
 *   injection, and exported frames are retrieved strictly by server-minted `runId` + basename
 *   from `<dataDir>/stills/<runId>/export` with `O_NOFOLLOW` and a 4 MiB batch cap.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { readFileBounded, readTextFileBounded } from "../bounded-file";
import { assertConfinedFsPath, confinedBuildCwd } from "../build-security";
import { curatedChildEnv } from "../child-env";
import {
  DeviceDriver,
  findDeviceByNameOrUdid,
  resolveOrCreateStillsDevice,
  scaleForDevice,
} from "../sim/devices";
import { downscale, jpegDimensions, pngDimensions } from "../sim/image";
import { sidecarFor } from "../sim/model";
import { detectProject, findCandidates, TEST_CLASS_NAME } from "../sim/onboard";
import {
  dirOf,
  explainEmptyRender,
  explainNoTestAction,
  explainRenderFailure,
  EXPORT_ENV,
  MANIFEST_ENV,
  MAX_EXPORT_FRAMES,
  MAX_EXPORT_IMAGE_EDGE,
  MAX_EXPORT_IMAGE_PIXELS,
  MAX_EXPORT_MANIFEST_BYTES,
  MAX_EXPORT_PNG_BYTES,
  MAX_EXPORT_SIDECAR_BYTES,
  MAX_EXPORT_TOTAL_BYTES,
  parseManifest,
  PREVIEWS_ENV,
} from "../sim/stills-common";
import {
  buildForTestingArgv,
  destinationFor,
  runXcodebuild,
  testWithoutBuildingArgv,
  type BuildTarget,
} from "../sim/xcodebuild";
import {
  findTestTargets,
  findXctestrunFiles,
  readXctestrun,
  removeEnvironment,
  schemeOf,
  TEMP_XCTESTRUN_PREFIX,
  writeEnvironment,
} from "../sim/xctestrun";
import {
  simUdidSchema,
  type RemoteSimCaptureReply,
  type RemoteSimDevicesReply,
  type RemoteStillsReadFramesReply,
  type RemoteStillsStartReply,
} from "./contract";

const XCRUN = "/usr/bin/xcrun";
const GIT = "/usr/bin/git";
/** Max raw JPEG bytes for a remote `simCapture` reply (base64 <= 2.67 MiB). */
export const MAX_REMOTE_CAPTURE_BYTES = 2 * 1024 * 1024;
/** Max cumulative base64 bytes per `stillsReadFrames` batch (well under 8 MiB RPC cap). */
export const MAX_STILLS_BATCH_BASE64_BYTES = 4 * 1024 * 1024;
/** Max single raw PNG bytes transferable in one 4 MiB base64 batch. */
export const MAX_REMOTE_STILLS_PNG_BYTES = Math.floor((MAX_STILLS_BATCH_BASE64_BYTES * 3) / 4);
/** Cumulative cap across all sidecar JSON payloads in one `stillsStart` reply (< 8 MiB RPC cap). */
export const MAX_REMOTE_SIDECARS_TOTAL_BYTES = 2 * 1024 * 1024;
/** Total serialized JSON ceiling for `stillsStart` reply (safety margin under bb's 8 MiB limit). */
const MAX_STILLS_START_REPLY_BYTES = 6 * 1024 * 1024;
/** Clean up remote Stills export staging directories older than 2 hours. */
const STALE_STILLS_RUN_MS = 2 * 3_600_000;
const RUN_ID_RE = /^[a-z0-9]{1,16}-[a-f0-9]{8,32}$/;
/** Strict Xcode target / scheme name pattern: never starts with `-` or `@`, no path separators or control chars. */
const SAFE_XCODE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,255}$/;
const MAX_CONCURRENT_CAPTURES = 2;
const MAX_CONCURRENT_STILLS = 2;
const MAX_REMOTE_FILENAME_LEN = 512;

export type ExecResult = { code: number; stdout: string; stderr: string };

export interface HostSimDeps {
  dataDir: string;
  runCmd?: (
    cmd: string,
    args: readonly string[],
    options?: { timeoutMs?: number; signal?: AbortSignal; cwd?: string },
  ) => Promise<ExecResult>;
  downscaleImage?: typeof downscale;
  findCandidates?: typeof findCandidates;
  detectProject?: typeof detectProject;
  runXcodebuild?: typeof runXcodebuild;
  findXctestrunFiles?: typeof findXctestrunFiles;
  readXctestrun?: typeof readXctestrun;
  writeEnvironment?: typeof writeEnvironment;
  removeEnvironment?: typeof removeEnvironment;
  gitHead?: (cwd: string, signal?: AbortSignal) => Promise<{ commitSha: string | null; branch: string | null }>;
  now?: () => number;
}

function defaultRunCmd(
  cmd: string,
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal; cwd?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      {
        cwd: options.cwd,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 16 * 1024 * 1024,
        signal: options.signal,
        env: curatedChildEnv(process.env),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        if (options.signal?.aborted) {
          reject(abortError(options.signal));
          return;
        }
        if (typeof err.code === "number") {
          resolve({ code: err.code, stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

function clampText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

export class HostSim {
  private readonly runCmd: NonNullable<HostSimDeps["runCmd"]>;
  private readonly downscaleImage: typeof downscale;
  private readonly findCandidatesFn: typeof findCandidates;
  private readonly detectProjectFn: typeof detectProject;
  private readonly runXcodebuildFn: typeof runXcodebuild;
  private readonly findXctestrunFilesFn: typeof findXctestrunFiles;
  private readonly readXctestrunFn: typeof readXctestrun;
  private readonly writeEnvironmentFn: typeof writeEnvironment;
  private readonly removeEnvironmentFn: typeof removeEnvironment;
  private readonly gitHeadFn: NonNullable<HostSimDeps["gitHead"]>;
  private readonly driver: DeviceDriver;
  private readonly now: () => number;
  private activeCaptures = 0;
  private activeStills = 0;
  private readonly activeCheckoutKeys = new Set<string>();

  constructor(private readonly deps: HostSimDeps) {
    this.runCmd = deps.runCmd ?? defaultRunCmd;
    this.downscaleImage = deps.downscaleImage ?? downscale;
    this.findCandidatesFn = deps.findCandidates ?? findCandidates;
    this.detectProjectFn = deps.detectProject ?? detectProject;
    this.runXcodebuildFn = deps.runXcodebuild ?? runXcodebuild;
    this.findXctestrunFilesFn = deps.findXctestrunFiles ?? findXctestrunFiles;
    this.readXctestrunFn = deps.readXctestrun ?? readXctestrun;
    this.writeEnvironmentFn = deps.writeEnvironment ?? writeEnvironment;
    this.removeEnvironmentFn = deps.removeEnvironment ?? removeEnvironment;
    this.now = deps.now ?? Date.now;
    this.gitHeadFn =
      deps.gitHead ??
      (async (cwd, signal) => {
        const [shaRes, branchRes] = await Promise.all([
          this.runCmd(GIT, ["rev-parse", "HEAD"], { cwd, timeoutMs: 5_000, signal }).catch(() => null),
          this.runCmd(GIT, ["rev-parse", "--abbrev-ref", "HEAD"], {
            cwd,
            timeoutMs: 5_000,
            signal,
          }).catch(() => null),
        ]);
        const commitSha = shaRes && shaRes.code === 0 && shaRes.stdout.trim() !== ""
          ? shaRes.stdout.trim().slice(0, 64)
          : null;
        const rawBranch =
          branchRes && branchRes.code === 0 ? branchRes.stdout.trim() : "";
        const branch =
          rawBranch !== "" && rawBranch !== "HEAD" ? rawBranch.slice(0, 256) : null;
        return { commitSha, branch };
      });
    this.driver = new DeviceDriver({
      runner: async (_cmd, args, options) => {
        const res = await this.runCmd(XCRUN, args, {
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
        return {
          code: res.code,
          signal: null,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: false,
        };
      },
    });
  }

  private get stillsDir(): string {
    return join(this.deps.dataDir, "stills");
  }

  private runDir(runId: string): string {
    if (!RUN_ID_RE.test(runId)) throw new Error("Invalid Stills run id.");
    return join(this.stillsDir, runId);
  }

  async devices(signal?: AbortSignal): Promise<RemoteSimDevicesReply> {
    throwIfAborted(signal);
    const [devices, runtimes] = await Promise.all([
      this.driver.list(signal),
      this.driver.runtimes(signal).catch(() => []),
    ]);
    throwIfAborted(signal);
    const prioritized = devices
      .filter((device) => simUdidSchema.safeParse(device.udid).success)
      .sort((a, b) => {
        if (a.isAvailable !== b.isAvailable) return a.isAvailable ? -1 : 1;
        const aBooted = a.state === "Booted" ? 0 : 1;
        const bBooted = b.state === "Booted" ? 0 : 1;
        if (aBooted !== bBooted) return aBooted - bBooted;
        const osCmp = b.osVersion.localeCompare(a.osVersion, undefined, { numeric: true });
        if (osCmp !== 0) return osCmp;
        return b.name.localeCompare(a.name, undefined, { numeric: true });
      })
      .slice(0, 200);
    const bootedUdids = prioritized
      .filter((device) => device.state === "Booted")
      .map((device) => device.udid)
      .slice(0, 64);
    const installedPlatforms = [
      ...new Set(runtimes.filter((r) => r.isAvailable).map((r) => r.platform)),
    ].slice(0, 16);
    return {
      devices: prioritized.map((device) => ({
        udid: device.udid,
        name: device.name.slice(0, 256),
        state: device.state.slice(0, 64),
        osVersion: device.osVersion.slice(0, 64),
        platform: device.platform,
        family: device.family,
        isAvailable: device.isAvailable,
        lastBootedAt: device.lastBootedAt,
      })),
      bootedUdids,
      installedPlatforms,
    };
  }

  async boot(udid: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    throwIfAborted(signal);
    const devices = await this.driver.list(signal);
    const matched = devices.find((d) => d.udid.toUpperCase() === udid.toUpperCase());
    if (matched === undefined) {
      return { ok: false, message: clampText(`No simulator with UDID ${udid} on this Mac.`, 2000) };
    }
    if (matched.state === "Booted") {
      return { ok: true, message: clampText(`${matched.name} is already booted.`, 2000) };
    }
    const res = await this.runCmd(XCRUN, ["simctl", "boot", matched.udid], {
      timeoutMs: 30_000,
      signal,
    });
    if (res.code !== 0 && !res.stderr.includes("Unable to boot device in current state: Booted")) {
      return {
        ok: false,
        message: clampText(res.stderr.trim() || `simctl boot exited with ${res.code}.`, 2000),
      };
    }
    return { ok: true, message: clampText(`Booted ${matched.name}.`, 2000) };
  }

  async shutdown(udid: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    throwIfAborted(signal);
    const devices = await this.driver.list(signal);
    const matched = devices.find((d) => d.udid.toUpperCase() === udid.toUpperCase());
    if (matched === undefined) {
      return { ok: false, message: clampText(`No simulator with UDID ${udid} on this Mac.`, 2000) };
    }
    if (matched.state !== "Booted") {
      return { ok: true, message: clampText(`${matched.name} is already shut down.`, 2000) };
    }
    const res = await this.runCmd(XCRUN, ["simctl", "shutdown", matched.udid], {
      timeoutMs: 30_000,
      signal,
    });
    if (res.code !== 0 && !res.stderr.includes("Unable to shutdown device in current state: Shutdown")) {
      return {
        ok: false,
        message: clampText(res.stderr.trim() || `simctl shutdown exited with ${res.code}.`, 2000),
      };
    }
    return { ok: true, message: clampText(`Shut down ${matched.name}.`, 2000) };
  }

  async capture(
    udid: string,
    maxEdge = 1024,
    signal?: AbortSignal,
  ): Promise<RemoteSimCaptureReply> {
    throwIfAborted(signal);
    if (this.activeCaptures >= MAX_CONCURRENT_CAPTURES) {
      throw new Error("Too many simulator captures are already running on this Mac.");
    }
    this.activeCaptures += 1;
    try {
      const devices = await this.driver.list(signal);
      const matched = devices.find((d) => d.udid.toUpperCase() === udid.toUpperCase());
      if (matched === undefined) {
        throw new Error(`No simulator with UDID ${udid} on this Mac.`);
      }
      if (matched.state !== "Booted") {
        throw new Error(`${matched.name} is not booted.`);
      }

      const scratch = await mkdtemp(join(tmpdir(), "bb-xcode-rsim-"));
      const rawPath = join(scratch, "raw.jpg");
      const scaledPath = join(scratch, "scaled.jpg");
      try {
        const shot = await this.runCmd(
          XCRUN,
          ["simctl", "io", matched.udid, "screenshot", "--type=jpeg", rawPath],
          { timeoutMs: 15_000, signal },
        );
        throwIfAborted(signal);
        if (shot.code !== 0) {
          throw new Error(shot.stderr.trim() || `simctl io screenshot exited with ${shot.code}.`);
        }

        const targetEdge = Math.min(2048, Math.max(128, Math.round(maxEdge)));
        const scaled = await this.downscaleImage(rawPath, scaledPath, targetEdge, 80);
        const readPath = scaled ? scaledPath : rawPath;
        const bytes = await readFileBounded(readPath, MAX_REMOTE_CAPTURE_BYTES, { noFollow: true });
        const size = jpegDimensions(bytes);
        if (size === null) {
          throw new Error("The simulator screenshot was not a valid JPEG image.");
        }
        return {
          jpegBase64: bytes.toString("base64"),
          width: size.width,
          height: size.height,
          bytes: bytes.byteLength,
          deviceName: matched.name.slice(0, 256),
          osVersion: matched.osVersion.slice(0, 64),
        };
      } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      this.activeCaptures -= 1;
    }
  }

  async stillsStart(
    request: {
      runId: string;
      root: string;
      projectRelPath?: string;
      scheme?: string;
      device?: string;
    },
    signal?: AbortSignal,
  ): Promise<RemoteStillsStartReply> {
    throwIfAborted(signal);
    if (this.activeStills >= MAX_CONCURRENT_STILLS) {
      return { ok: false, message: "Too many Stills preview renders are already running on this Mac." };
    }
    await this.sweepStaleRuns();
    let checkoutPath: string;
    try {
      checkoutPath = await confinedBuildCwd(request.root);
    } catch (error) {
      return { ok: false, message: clampText(error instanceof Error ? error.message : String(error), 4000) };
    }
    const checkoutKey = createHash("sha256").update(checkoutPath).digest("hex").slice(0, 16);
    if (this.activeCheckoutKeys.has(checkoutKey)) {
      return { ok: false, message: "A Stills preview render is already running for this checkout on this Mac." };
    }

    this.activeStills += 1;
    this.activeCheckoutKeys.add(checkoutKey);
    let createdRunDir: string | null = null;
    try {
      const candidates = await this.findCandidatesFn(checkoutPath);
      const wantedRel = request.projectRelPath?.trim() ?? "";
      const candidate =
        wantedRel === ""
          ? candidates[0]
          : candidates.find((entry) => entry.relPath === wantedRel);
      if (candidate === undefined) {
        return {
          ok: false,
          message:
            wantedRel === ""
              ? "No Xcode project found under this remote checkout."
              : clampText(`No Xcode project at ${wantedRel} under this remote checkout.`, 4000),
        };
      }

      const candidateBase = basename(candidate.relPath);
      if (candidateBase.startsWith("-") || candidateBase.startsWith("@")) {
        return { ok: false, message: "Refusing unsafe Xcode project filename." };
      }
      try {
        await assertConfinedFsPath("The Xcode project", candidate.relPath, checkoutPath, checkoutPath);
      } catch (error) {
        return { ok: false, message: clampText(error instanceof Error ? error.message : String(error), 4000) };
      }

      const detected = await this.detectProjectFn(checkoutPath, candidate, request.scheme ?? "", signal);
      throwIfAborted(signal);
      if (detected.scheme === null) {
        return {
          ok: false,
          message: clampText(
            detected.schemes.length === 0
              ? `xcodebuild reported no schemes for ${detected.relPath}.`
              : `${detected.relPath} has ${detected.schemes.length} schemes. Set the scheme setting to one of: ${detected.schemes.join(", ")}.`,
            4000,
          ),
        };
      }
      if (!SAFE_XCODE_NAME_RE.test(detected.scheme)) {
        return { ok: false, message: "Refusing unsafe Xcode scheme name." };
      }
      if (detected.snapshotTestTarget === null) {
        return {
          ok: false,
          message:
            "Stills needs a hosted unit-test target linking SnapshottingTests. Run `bb xcode sim onboard` to see the exact changes.",
        };
      }
      if (!SAFE_XCODE_NAME_RE.test(detected.snapshotTestTarget)) {
        return { ok: false, message: "Refusing unsafe snapshot test target name." };
      }

      const devices = await this.driver.list(signal);
      const wantedDevice = request.device?.trim() ?? "";
      const device =
        wantedDevice === ""
          ? await resolveOrCreateStillsDevice(this.driver, devices, signal)
          : findDeviceByNameOrUdid(devices, wantedDevice);
      throwIfAborted(signal);
      if (device === null) {
        return {
          ok: false,
          message: clampText(
            wantedDevice === ""
              ? "No simulator to render on this Mac. Install an iOS runtime in Xcode → Settings → Components."
              : `No simulator matched "${wantedDevice}" on this Mac.`,
            4000,
          ),
        };
      }

      const runDir = this.runDir(request.runId);
      const exportDir = join(runDir, "export");
      const derived = join(this.deps.dataDir, "stills-derived", checkoutKey);
      const resultBundleDir = join(runDir, "results");
      await mkdir(this.stillsDir, { recursive: true, mode: 0o700 });
      try {
        await mkdir(runDir, { mode: 0o700 });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          return { ok: false, message: `Stills run "${request.runId}" already exists.` };
        }
        throw error;
      }
      createdRunDir = runDir;
      await mkdir(exportDir, { mode: 0o700 });
      await mkdir(resultBundleDir, { mode: 0o700 });

      const head = await this.gitHeadFn(checkoutPath, signal);
      const scale = scaleForDevice(device);
      const target: BuildTarget = {
        projectRelPath: detected.relPath,
        shape: detected.shape,
        scheme: detected.scheme,
        destination: destinationFor(device.udid),
        derivedDataPath: derived,
        resultBundlePath: resultBundleDir,
      };
      let buildCwd: string;
      try {
        buildCwd = await confinedBuildCwd(checkoutPath, join(checkoutPath, dirOf(target)));
      } catch (error) {
        await this.cleanupDir(runDir);
        createdRunDir = null;
        return { ok: false, message: clampText(error instanceof Error ? error.message : String(error), 4000) };
      }

      const built = await this.runXcodebuildFn(buildForTestingArgv(target), target, {
        cwd: buildCwd,
        signal,
      });
      throwIfAborted(signal);
      if (!built.ok) {
        await this.cleanupDir(runDir);
        createdRunDir = null;
        return { ok: false, message: clampText(built.detail, 4000) };
      }

      const xctestruns = await this.findXctestrunFilesFn(derived);
      if (xctestruns.length === 0) {
        await this.cleanupDir(runDir);
        createdRunDir = null;
        return { ok: false, message: "build-for-testing succeeded, but produced no .xctestrun file." };
      }
      const sourceXctestrun = xctestruns[0]!;
      const plist = await this.readXctestrunFn(sourceXctestrun);
      const plistScheme = schemeOf(plist);
      if (findTestTargets(plist).length === 0) {
        await this.cleanupDir(runDir);
        createdRunDir = null;
        return { ok: false, message: clampText(explainNoTestAction(plistScheme ?? target.scheme), 4000) };
      }

      const only = (name: string) => name === detected.snapshotTestTarget;
      const onlyTesting = `${detected.snapshotTestTarget}/${TEST_CLASS_NAME}`;
      const xctestrunCopy = join(
        dirname(sourceXctestrun),
        `${TEMP_XCTESTRUN_PREFIX}${request.runId}.xctestrun`,
      );
      await copyFile(sourceXctestrun, xctestrunCopy, constants.COPYFILE_EXCL);

      let manifest: string[] = [];
      let manifestRan = false;
      let renderOk = false;
      let renderDetail = "";
      try {
        const manifestPath = join(runDir, "manifest.txt");
        try {
          await this.writeEnvironmentFn(
            xctestrunCopy,
            { [MANIFEST_ENV]: manifestPath, [PREVIEWS_ENV]: "1" },
            only,
          );
          const manifestRun = await this.runXcodebuildFn(
            testWithoutBuildingArgv(xctestrunCopy, target, onlyTesting, "manifest.xcresult"),
            target,
            { cwd: buildCwd, signal },
          );
          throwIfAborted(signal);
          if (!manifestRun.ok) {
            await this.cleanupDir(runDir);
            createdRunDir = null;
            return { ok: false, message: clampText(manifestRun.detail, 4000) };
          }
          manifest = parseManifest(
            await readTextFileBounded(manifestPath, MAX_EXPORT_MANIFEST_BYTES, { noFollow: true }),
          ).filter((name) => name.length <= MAX_REMOTE_FILENAME_LEN);
          manifestRan = manifest.length > 0;
        } catch (error) {
          if (signal?.aborted) throw error;
          // Proceed without denominator, matching local Stills behavior.
        }

        await this.removeEnvironmentFn(xctestrunCopy, [MANIFEST_ENV], only);
        await this.writeEnvironmentFn(
          xctestrunCopy,
          { [EXPORT_ENV]: exportDir, [PREVIEWS_ENV]: "1" },
          only,
        );
        const render = await this.runXcodebuildFn(
          testWithoutBuildingArgv(xctestrunCopy, target, onlyTesting, "render.xcresult"),
          target,
          { cwd: buildCwd, signal },
        );
        throwIfAborted(signal);
        renderOk = render.ok;
        renderDetail = render.detail;
      } finally {
        await rm(xctestrunCopy, { force: true }).catch(() => undefined);
        await rm(resultBundleDir, { recursive: true, force: true }).catch(() => undefined);
      }

      const frames = await collectValidatedExportMeta(exportDir);
      if (!renderOk && frames.length === 0) {
        await this.cleanupDir(runDir);
        createdRunDir = null;
        return {
          ok: false,
          message: clampText(explainRenderFailure(renderDetail) ?? renderDetail, 4000),
        };
      }
      const emptyRender = renderOk && manifestRan && manifest.length > 0 && frames.length === 0;
      const rawError = emptyRender
        ? explainEmptyRender(manifest.length)
        : renderOk
          ? null
          : (explainRenderFailure(renderDetail) ?? renderDetail);

      const reply: RemoteStillsStartReply = {
        ok: true,
        runId: request.runId,
        device: {
          udid: device.udid,
          name: device.name.slice(0, 256),
          osVersion: device.osVersion.slice(0, 64),
          scale,
        },
        arch: process.arch.slice(0, 32),
        scheme: detected.scheme.slice(0, 256),
        commitSha: head.commitSha === null ? null : head.commitSha.slice(0, 64),
        branch: head.branch === null ? null : head.branch.slice(0, 256),
        manifest: manifest.slice(0, MAX_EXPORT_FRAMES),
        manifestRan,
        frames,
        error: rawError === null ? null : clampText(rawError, 4000),
      };
      if (Buffer.byteLength(JSON.stringify(reply), "utf8") > MAX_STILLS_START_REPLY_BYTES) {
        await this.cleanupDir(runDir);
        createdRunDir = null;
        return { ok: false, message: "Preview export metadata exceeded the host RPC payload budget." };
      }
      createdRunDir = null; // Handed off to caller (cleaned up by stillsCleanup).
      return reply;
    } catch (error) {
      if (createdRunDir !== null) {
        await this.cleanupDir(createdRunDir);
      }
      throw error;
    } finally {
      this.activeStills -= 1;
      this.activeCheckoutKeys.delete(checkoutKey);
    }
  }

  async stillsReadFrames(
    request: { runId: string; filenames: readonly string[] },
    signal?: AbortSignal,
  ): Promise<RemoteStillsReadFramesReply> {
    throwIfAborted(signal);
    const exportDir = join(this.runDir(request.runId), "export");
    const frames: RemoteStillsReadFramesReply["frames"] = [];
    const singlePngLimit = Math.min(MAX_EXPORT_PNG_BYTES, MAX_REMOTE_STILLS_PNG_BYTES);
    let totalBase64 = 0;

    for (const rawName of request.filenames.slice(0, 32)) {
      throwIfAborted(signal);
      if (
        rawName.length > MAX_REMOTE_FILENAME_LEN ||
        basename(rawName) !== rawName ||
        !rawName.endsWith(".png") ||
        rawName.includes("\0")
      ) {
        throw new Error(`Invalid Stills frame filename "${rawName}".`);
      }
      const fullPath = join(exportDir, rawName);
      const bytes = await readFileBounded(fullPath, singlePngLimit, { noFollow: true });
      const pngBase64 = bytes.toString("base64");
      totalBase64 += pngBase64.length;
      if (totalBase64 > MAX_STILLS_BATCH_BASE64_BYTES) {
        throw new Error("Stills frame batch exceeded the 4 MiB transfer budget.");
      }
      frames.push({ filename: rawName, pngBase64 });
    }
    return { frames };
  }

  async stillsCleanup(runId: string): Promise<{ ok: boolean }> {
    const dir = this.runDir(runId);
    await this.cleanupDir(dir);
    return { ok: true };
  }

  private async cleanupDir(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async sweepStaleRuns(): Promise<void> {
    const entries = await readdir(this.stillsDir).catch(() => [] as string[]);
    const cutoff = this.now() - STALE_STILLS_RUN_MS;
    for (const name of entries) {
      if (!RUN_ID_RE.test(name)) continue;
      const full = join(this.stillsDir, name);
      const info = await lstat(full).catch(() => null);
      if (info !== null && !info.isSymbolicLink() && info.isDirectory() && info.mtimeMs < cutoff) {
        await this.cleanupDir(full);
      }
    }
  }
}

export async function collectValidatedExportMeta(
  exportDir: string,
): Promise<Array<{ filename: string; width: number; height: number; bytes: number; sidecarJson: string | null }>> {
  const entries = await readdir(exportDir, { withFileTypes: true }).catch(() => []);
  const pngs = entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".png"))
    .map((entry) => entry.name)
    .sort();
  if (pngs.length > MAX_EXPORT_FRAMES) {
    throw new Error(`The preview export exceeds the ${MAX_EXPORT_FRAMES}-frame safety limit.`);
  }

  const out: Array<{
    filename: string;
    width: number;
    height: number;
    bytes: number;
    sidecarJson: string | null;
  }> = [];
  const singlePngLimit = Math.min(MAX_EXPORT_PNG_BYTES, MAX_REMOTE_STILLS_PNG_BYTES);
  let totalBytes = 0;
  let totalSidecarBytes = 0;

  for (const filename of pngs) {
    if (filename.length > MAX_REMOTE_FILENAME_LEN || filename.includes("\0")) {
      throw new Error(`Exported preview "${filename.slice(0, 64)}" exceeded the filename length limit.`);
    }
    const pngPath = join(exportDir, filename);
    const info = await lstat(pngPath);
    if (!info.isFile() || info.isSymbolicLink()) continue;
    if (info.size > singlePngLimit) {
      throw new Error(`Exported preview "${filename}" exceeded the single-image size limit.`);
    }
    const bytes = await readFileBounded(pngPath, singlePngLimit, { noFollow: true });
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_EXPORT_TOTAL_BYTES) {
      throw new Error("The preview export exceeded the total transfer size limit.");
    }
    const size = pngDimensions(bytes);
    if (
      size === null ||
      size.width > MAX_EXPORT_IMAGE_EDGE ||
      size.height > MAX_EXPORT_IMAGE_EDGE ||
      size.width * size.height > MAX_EXPORT_IMAGE_PIXELS
    ) {
      throw new Error(`Exported preview "${filename}" had invalid dimensions.`);
    }
    const sidecarPath = join(exportDir, sidecarFor(filename));
    let sidecarJson = await readTextFileBounded(sidecarPath, MAX_EXPORT_SIDECAR_BYTES, {
      noFollow: true,
    }).catch(() => null);
    if (sidecarJson !== null) {
      const sidecarBytes = Buffer.byteLength(sidecarJson, "utf8");
      totalBytes += sidecarBytes;
      if (totalBytes > MAX_EXPORT_TOTAL_BYTES) {
        throw new Error("The preview export exceeded the total transfer size limit.");
      }
      if (totalSidecarBytes + sidecarBytes <= MAX_REMOTE_SIDECARS_TOTAL_BYTES) {
        totalSidecarBytes += sidecarBytes;
      } else {
        // Stay comfortably inside bb's 8 MiB host-RPC limit by omitting excess sidecar blobs.
        sidecarJson = null;
      }
    }
    out.push({
      filename,
      width: size.width,
      height: size.height,
      bytes: bytes.byteLength,
      sidecarJson,
    });
  }
  return out;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}
