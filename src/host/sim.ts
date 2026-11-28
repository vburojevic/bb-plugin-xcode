/**
 * Simulator and Stills operations running on an enrolled remote Mac inside the
 * plugin's `bb.host` worker.
 *
 * Security boundaries preserved on this Mac:
 * - Zero listening sockets, zero shared ports, zero tunnels.
 * - Fixed system binary paths (`/usr/bin/xcrun`, `/usr/bin/sips`) with curated env.
 * - Every device UDID validated against a strict UUID pattern and re-verified
 *   against `simctl list` before capturing.
 * - Every screenshot downscaled and bounded well below bb's 8 MiB host-RPC cap.
 * - Stills checkouts are confined via `confinedBuildCwd` on this Mac's real disk,
 *   and exported frames are retrieved strictly by server-minted `runId` + basename
 *   from `<dataDir>/stills/<runId>/export` with `O_NOFOLLOW` and a 4 MiB batch cap.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { readFileBounded, readTextFileBounded } from "../bounded-file";
import { confinedBuildCwd } from "../build-security";
import { curatedChildEnv } from "../child-env";
import {
  DeviceDriver,
  findDeviceByNameOrUdid,
  resolveOrCreateStillsDevice,
  scaleForDevice,
} from "../sim/devices";
import { dimensions, downscale } from "../sim/image";
import { sidecarFor } from "../sim/model";
import { detectProject, findCandidates, TEST_CLASS_NAME } from "../sim/onboard";
import { gitHead } from "../sim/scope";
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
} from "../sim/stills";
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
import type {
  RemoteSimCaptureReply,
  RemoteSimDevicesReply,
  RemoteStillsReadFramesReply,
  RemoteStillsStartReply,
} from "./contract";

const XCRUN = "/usr/bin/xcrun";
/** Max raw JPEG bytes for a remote `simCapture` reply (base64 <= 2.67 MiB). */
export const MAX_REMOTE_CAPTURE_BYTES = 2 * 1024 * 1024;
/** Max cumulative base64 bytes per `stillsReadFrames` batch (well under 8 MiB RPC cap). */
export const MAX_STILLS_BATCH_BASE64_BYTES = 4 * 1024 * 1024;
/** Max single raw PNG bytes transferable in one 4 MiB base64 batch. */
export const MAX_REMOTE_STILLS_PNG_BYTES = Math.floor((MAX_STILLS_BATCH_BASE64_BYTES * 3) / 4);
/** Clean up remote Stills export staging directories older than 2 hours. */
const STALE_STILLS_RUN_MS = 2 * 3_600_000;
const RUN_ID_RE = /^[a-z0-9]{1,16}-[a-f0-9]{8,32}$/;

export type ExecResult = { code: number; stdout: string; stderr: string };

export interface HostSimDeps {
  dataDir: string;
  runCmd?: (
    cmd: string,
    args: readonly string[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<ExecResult>;
  downscaleImage?: typeof downscale;
  now?: () => number;
}

function defaultRunCmd(
  cmd: string,
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      {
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

export class HostSim {
  private readonly runCmd: NonNullable<HostSimDeps["runCmd"]>;
  private readonly downscaleImage: typeof downscale;
  private readonly driver: DeviceDriver;
  private readonly now: () => number;

  constructor(private readonly deps: HostSimDeps) {
    this.runCmd = deps.runCmd ?? defaultRunCmd;
    this.downscaleImage = deps.downscaleImage ?? downscale;
    this.now = deps.now ?? Date.now;
    this.driver = new DeviceDriver({
      runner: async (_cmd, args, options) => {
        const res = await this.runCmd(XCRUN, args, {
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
        return { code: res.code, signal: null, stdout: res.stdout, stderr: res.stderr, timedOut: false };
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
    const available = devices.slice(0, 200);
    const bootedUdids = available
      .filter((device) => device.state === "Booted")
      .map((device) => device.udid)
      .slice(0, 64);
    const installedPlatforms = [
      ...new Set(runtimes.filter((r) => r.isAvailable).map((r) => r.platform)),
    ].slice(0, 16);
    return {
      devices: available.map((device) => ({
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
      return { ok: false, message: `No simulator with UDID ${udid} on this Mac.` };
    }
    if (matched.state === "Booted") {
      return { ok: true, message: `${matched.name} is already booted.` };
    }
    const res = await this.runCmd(XCRUN, ["simctl", "boot", matched.udid], {
      timeoutMs: 30_000,
      signal,
    });
    if (res.code !== 0 && !res.stderr.includes("Unable to boot device in current state: Booted")) {
      return {
        ok: false,
        message: res.stderr.trim() || `simctl boot exited with ${res.code}.`,
      };
    }
    return { ok: true, message: `Booted ${matched.name}.` };
  }

  async shutdown(udid: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
    throwIfAborted(signal);
    const devices = await this.driver.list(signal);
    const matched = devices.find((d) => d.udid.toUpperCase() === udid.toUpperCase());
    if (matched === undefined) {
      return { ok: false, message: `No simulator with UDID ${udid} on this Mac.` };
    }
    if (matched.state !== "Booted") {
      return { ok: true, message: `${matched.name} is already shut down.` };
    }
    const res = await this.runCmd(XCRUN, ["simctl", "shutdown", matched.udid], {
      timeoutMs: 30_000,
      signal,
    });
    if (res.code !== 0 && !res.stderr.includes("Unable to shutdown device in current state: Shutdown")) {
      return {
        ok: false,
        message: res.stderr.trim() || `simctl shutdown exited with ${res.code}.`,
      };
    }
    return { ok: true, message: `Shut down ${matched.name}.` };
  }

  async capture(
    udid: string,
    maxEdge = 1024,
    signal?: AbortSignal,
  ): Promise<RemoteSimCaptureReply> {
    throwIfAborted(signal);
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
      const size = dimensions(bytes);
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
    await this.sweepStaleRuns();
    let checkoutPath: string;
    try {
      checkoutPath = await confinedBuildCwd(request.root);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }

    const candidates = await findCandidates(checkoutPath);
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
            : `No Xcode project at ${wantedRel} under this remote checkout.`,
      };
    }

    const detected = await detectProject(checkoutPath, candidate, request.scheme ?? "");
    if (detected === null) {
      return { ok: false, message: `Could not inspect ${candidate.relPath} with xcodebuild.` };
    }
    if (detected.scheme === null) {
      return {
        ok: false,
        message:
          detected.schemes.length === 0
            ? `xcodebuild reported no schemes for ${detected.relPath}.`
            : `${detected.relPath} has ${detected.schemes.length} schemes. Set the scheme setting to one of: ${detected.schemes.join(", ")}.`,
      };
    }
    if (detected.snapshotTestTarget === null) {
      return {
        ok: false,
        message:
          "Stills needs a hosted unit-test target linking SnapshottingTests. Run `bb xcode sim onboard` to see the exact changes.",
      };
    }

    const devices = await this.driver.list(signal);
    const wantedDevice = request.device?.trim() ?? "";
    const device =
      wantedDevice === ""
        ? await resolveOrCreateStillsDevice(this.driver, devices)
        : findDeviceByNameOrUdid(devices, wantedDevice);
    if (device === null) {
      return {
        ok: false,
        message:
          wantedDevice === ""
            ? "No simulator to render on this Mac. Install an iOS runtime in Xcode → Settings → Components."
            : `No simulator matched "${wantedDevice}" on this Mac.`,
      };
    }

    const runDir = this.runDir(request.runId);
    const exportDir = join(runDir, "export");
    const checkoutKey = createHash("sha256").update(checkoutPath).digest("hex").slice(0, 16);
    const derived = join(this.deps.dataDir, "stills-derived", checkoutKey);
    const resultBundleDir = join(runDir, "results");
    await mkdir(exportDir, { recursive: true, mode: 0o700 });
    await mkdir(resultBundleDir, { recursive: true, mode: 0o700 });

    const head = await gitHead(checkoutPath);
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
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }

    const built = await runXcodebuild(buildForTestingArgv(target), target, {
      cwd: buildCwd,
      signal,
    });
    if (!built.ok) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: built.detail };
    }

    const xctestruns = await findXctestrunFiles(derived);
    if (xctestruns.length === 0) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: "build-for-testing succeeded, but produced no .xctestrun file." };
    }
    const sourceXctestrun = xctestruns[0]!;
    const plist = await readXctestrun(sourceXctestrun);
    const plistScheme = schemeOf(plist);
    if (findTestTargets(plist).length === 0) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: explainNoTestAction(plistScheme ?? target.scheme) };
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
        await writeEnvironment(
          xctestrunCopy,
          { [MANIFEST_ENV]: manifestPath, [PREVIEWS_ENV]: "1" },
          only,
        );
        const manifestRun = await runXcodebuild(
          testWithoutBuildingArgv(xctestrunCopy, target, onlyTesting, "manifest.xcresult"),
          target,
          { cwd: buildCwd, signal },
        );
        if (!manifestRun.ok) {
          await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
          return { ok: false, message: manifestRun.detail };
        }
        manifest = parseManifest(
          await readTextFileBounded(manifestPath, MAX_EXPORT_MANIFEST_BYTES, { noFollow: true }),
        );
        manifestRan = manifest.length > 0;
      } catch {
        // Proceed without denominator, matching local Stills behavior.
      }

      await removeEnvironment(xctestrunCopy, [MANIFEST_ENV], only);
      await writeEnvironment(
        xctestrunCopy,
        { [EXPORT_ENV]: exportDir, [PREVIEWS_ENV]: "1" },
        only,
      );
      const render = await runXcodebuild(
        testWithoutBuildingArgv(xctestrunCopy, target, onlyTesting, "render.xcresult"),
        target,
        { cwd: buildCwd, signal },
      );
      renderOk = render.ok;
      renderDetail = render.detail;
    } finally {
      await rm(xctestrunCopy, { force: true }).catch(() => undefined);
      await rm(resultBundleDir, { recursive: true, force: true }).catch(() => undefined);
    }

    const frames = await collectValidatedExportMeta(exportDir);
    if (!renderOk && frames.length === 0) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: explainRenderFailure(renderDetail) ?? renderDetail };
    }
    const emptyRender = renderOk && manifestRan && manifest.length > 0 && frames.length === 0;
    const error = emptyRender
      ? explainEmptyRender(manifest.length)
      : renderOk
        ? null
        : (explainRenderFailure(renderDetail) ?? renderDetail);

    return {
      ok: true,
      runId: request.runId,
      device: {
        udid: device.udid,
        name: device.name.slice(0, 256),
        osVersion: device.osVersion.slice(0, 64),
        scale,
      },
      arch: process.arch,
      commitSha: head.commitSha,
      branch: head.branch,
      manifest: manifest.slice(0, MAX_EXPORT_FRAMES),
      manifestRan,
      frames,
      error,
    };
  }

  async stillsReadFrames(
    request: { runId: string; filenames: readonly string[] },
    signal?: AbortSignal,
  ): Promise<RemoteStillsReadFramesReply> {
    throwIfAborted(signal);
    const exportDir = join(this.runDir(request.runId), "export");
    const frames: RemoteStillsReadFramesReply["frames"] = [];
    let totalBase64 = 0;

    for (const rawName of request.filenames.slice(0, 32)) {
      throwIfAborted(signal);
      if (basename(rawName) !== rawName || !rawName.endsWith(".png") || rawName.includes("\0")) {
        throw new Error(`Invalid Stills frame filename "${rawName}".`);
      }
      const fullPath = join(exportDir, rawName);
      const bytes = await readFileBounded(fullPath, MAX_EXPORT_PNG_BYTES, { noFollow: true });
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
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: true };
  }

  private async sweepStaleRuns(): Promise<void> {
    const entries = await readdir(this.stillsDir).catch(() => [] as string[]);
    const cutoff = this.now() - STALE_STILLS_RUN_MS;
    for (const name of entries) {
      if (!RUN_ID_RE.test(name)) continue;
      const full = join(this.stillsDir, name);
      const info = await stat(full).catch(() => null);
      if (info !== null && info.mtimeMs < cutoff) {
        await rm(full, { recursive: true, force: true }).catch(() => undefined);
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
  let totalBytes = 0;

  for (const filename of pngs) {
    const pngPath = join(exportDir, filename);
    const info = await lstat(pngPath);
    if (!info.isFile() || info.isSymbolicLink()) continue;
    const singlePngLimit = Math.min(MAX_EXPORT_PNG_BYTES, MAX_REMOTE_STILLS_PNG_BYTES);
    if (info.size > singlePngLimit) {
      throw new Error(`Exported preview "${filename}" exceeded the single-image size limit.`);
    }
    totalBytes += info.size;
    if (totalBytes > MAX_EXPORT_TOTAL_BYTES) {
      throw new Error("The preview export exceeded the total transfer size limit.");
    }
    const bytes = await readFileBounded(pngPath, singlePngLimit, { noFollow: true });
    const size = dimensions(bytes);
    if (
      size === null ||
      size.width > MAX_EXPORT_IMAGE_EDGE ||
      size.height > MAX_EXPORT_IMAGE_EDGE ||
      size.width * size.height > MAX_EXPORT_IMAGE_PIXELS
    ) {
      throw new Error(`Exported preview "${filename}" had invalid dimensions.`);
    }
    const sidecarPath = join(exportDir, sidecarFor(filename));
    const sidecarJson = await readTextFileBounded(sidecarPath, MAX_EXPORT_SIDECAR_BYTES, {
      noFollow: true,
    }).catch(() => null);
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
