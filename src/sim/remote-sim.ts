/**
 * Server-side bridge for simulators and Stills on other enrolled Macs.
 *
 * All traffic rides bb's authenticated `bb.host` RPC channel (`hostContract`).
 * Zero sockets, zero shared ports, zero tunnels. Every payload is bounded
 * below bb's 8 MiB host-RPC limit.
 */
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { HostCaller } from "../remote.js";
import type { RemoteSimDevice } from "../host/contract.js";
import type { Ctx, ThreadScope } from "./context.js";
import { persistCapturedFrame, type CaptureResult } from "./capture.js";
import { frameAbsolutePath } from "./framestore.js";
import {
  hashContent,
  insertFrames,
  insertLook,
  mergeLookMeta,
  parseSidecar,
  updateLook,
  type NewFrame,
} from "./frames.js";
import { downscale, pngDimensions, THUMB_LONG_EDGE } from "./image.js";
import {
  describePreviewName,
  deviceKey,
  newFrameId,
  newLookId,
  previewIdentity,
} from "./model.js";
import {
  MAX_EXPORT_IMAGE_EDGE,
  MAX_EXPORT_IMAGE_PIXELS,
  MAX_EXPORT_TOTAL_BYTES,
} from "./stills-common.js";
import { compareAgainstBaseline } from "./stills-rpc.js";

/** Timeout for listing devices on an enrolled remote Mac so an offline host never stalls local UI. */
export const REMOTE_DEVICES_TIMEOUT_MS = 4_000;
/** Timeout for remote simulator boot, shutdown, and screenshot calls. */
const REMOTE_ACTION_TIMEOUT_MS = 45_000;
/** Timeout for fetching one bounded batch of remote Stills PNGs. */
const REMOTE_STILLS_BATCH_TIMEOUT_MS = 60_000;
/** Timeout for remote Stills build + manifest + preview render (SDK max: 30 minutes). */
const REMOTE_STILLS_START_TIMEOUT_MS = 30 * 60_000;
/** Cache TTL for an online remote Mac's device list. */
const ONLINE_DEVICES_CACHE_TTL_MS = 20_000;
/** Backoff window for an offline remote Mac so polling never hammers unreachable hosts. */
const OFFLINE_DEVICES_BACKOFF_MS = 30_000;
/** Keep each `stillsReadFrames` page comfortably inside the 4 MiB base64 worker cap. */
const TARGET_BATCH_RAW_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_FILES = 16;
/** Max raw PNG bytes accepted per remote Stills frame (matches 4 MiB base64 ceiling). */
const MAX_REMOTE_STILLS_PNG_BYTES = 3 * 1024 * 1024;

export interface RemoteHostSummary {
  id: string;
  name: string;
}

export interface RemoteMachineDevices {
  hostId: string;
  name: string;
  online: boolean;
  devices: RemoteSimDevice[];
  bootedUdids: string[];
  error: string | null;
}

export interface RemoteSimBridge {
  listRemoteHosts(): Promise<RemoteHostSummary[]>;
  resolveRemoteHost(query: string): Promise<RemoteHostSummary | null>;
  listDevices(signal?: AbortSignal, options?: { bypassCache?: boolean }): Promise<RemoteMachineDevices[]>;
  listHostDevices(
    hostId: string,
    signal?: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<RemoteMachineDevices | null>;
  invalidateHostCache(hostId?: string): void;
  boot(hostId: string, udid: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }>;
  shutdown(hostId: string, udid: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }>;
  capture(
    ctx: Ctx,
    input: {
      hostId: string;
      udid: string;
      scope: ThreadScope;
      label: string | null;
      signal?: AbortSignal;
    },
  ): Promise<CaptureResult>;
  runStills(
    ctx: Ctx,
    input: {
      hostId: string;
      scope: ThreadScope;
      device: string | null;
      odiffPath: string | null;
      globalThreshold: number;
      signal?: AbortSignal;
    },
  ): Promise<string>;
}

export interface RemoteSimDeps {
  hostClient: HostCaller;
  listHosts(): Promise<RemoteHostSummary[]>;
  serverHostId(): Promise<string | null>;
  now?: () => number;
  onlineCacheTtlMs?: number;
  offlineBackoffMs?: number;
}

function mintRemoteRunId(now: number): string {
  return `${now.toString(36)}-${randomBytes(8).toString("hex")}`;
}

export function createRemoteSimBridge(deps: RemoteSimDeps): RemoteSimBridge {
  const now = deps.now ?? Date.now;
  const onlineCacheTtlMs = deps.onlineCacheTtlMs ?? ONLINE_DEVICES_CACHE_TTL_MS;
  const offlineBackoffMs = deps.offlineBackoffMs ?? OFFLINE_DEVICES_BACKOFF_MS;

  const deviceCache = new Map<string, { value: RemoteMachineDevices; expiresAt: number }>();
  const inFlightProbes = new Map<string, Promise<RemoteMachineDevices>>();

  const invalidateHostCache = (hostId?: string): void => {
    if (hostId === undefined) deviceCache.clear();
    else deviceCache.delete(hostId);
  };

  const listRemoteHosts = async (): Promise<RemoteHostSummary[]> => {
    const [hosts, serverId] = await Promise.all([
      deps.listHosts().catch(() => [] as RemoteHostSummary[]),
      deps.serverHostId().catch(() => null),
    ]);
    if (serverId === null) return [];
    return hosts
      .filter((entry) => entry.id !== serverId)
      .sort((a, b) => a.name.localeCompare(b.name));
  };

  const resolveRemoteHost = async (query: string): Promise<RemoteHostSummary | null> => {
    const wanted = query.trim().toLowerCase();
    if (wanted === "") return null;
    const hosts = await listRemoteHosts();
    return (
      hosts.find((h) => h.id.toLowerCase() === wanted) ??
      hosts.find((h) => h.name.toLowerCase() === wanted) ??
      null
    );
  };

  const raceWithSignal = (
    host: RemoteHostSummary,
    work: Promise<RemoteMachineDevices>,
    signal?: AbortSignal,
  ): Promise<RemoteMachineDevices> => {
    if (signal === undefined) return work;
    if (signal.aborted) {
      return Promise.resolve({
        hostId: host.id,
        name: host.name,
        online: false,
        devices: [],
        bootedUdids: [],
        error: signal.reason instanceof Error ? signal.reason.message : "Aborted",
      });
    }
    return new Promise<RemoteMachineDevices>((resolve) => {
      const onAbort = (): void => {
        resolve({
          hostId: host.id,
          name: host.name,
          online: false,
          devices: [],
          bootedUdids: [],
          error: signal.reason instanceof Error ? signal.reason.message : "Aborted",
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      work.then((result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      });
    });
  };

  const probeOneHost = async (
    host: RemoteHostSummary,
    signal?: AbortSignal,
    bypassCache = false,
  ): Promise<RemoteMachineDevices> => {
    if (signal?.aborted) {
      return {
        hostId: host.id,
        name: host.name,
        online: false,
        devices: [],
        bootedUdids: [],
        error: signal.reason instanceof Error ? signal.reason.message : "Aborted",
      };
    }
    if (!bypassCache) {
      const cached = deviceCache.get(host.id);
      if (cached !== undefined && cached.expiresAt > now()) {
        return { ...cached.value, name: host.name };
      }
      const pending = inFlightProbes.get(host.id);
      if (pending !== undefined) return raceWithSignal(host, pending, signal);
    }

    // Drive the shared probe strictly with our own timeout controller so one
    // caller aborting never cancels an in-flight probe for another caller.
    const work = (async (): Promise<RemoteMachineDevices> => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error("Remote host did not answer in time."));
      }, REMOTE_DEVICES_TIMEOUT_MS);
      timer.unref?.();
      try {
        const reply = await deps.hostClient.call(
          "simDevices",
          {},
          {
            hostId: host.id,
            timeoutMs: REMOTE_DEVICES_TIMEOUT_MS,
            signal: controller.signal,
          },
        );
        const result: RemoteMachineDevices = {
          hostId: host.id,
          name: host.name,
          online: true,
          devices: reply.devices,
          bootedUdids: reply.bootedUdids,
          error: null,
        };
        deviceCache.set(host.id, { value: result, expiresAt: now() + onlineCacheTtlMs });
        return result;
      } catch (error) {
        const result: RemoteMachineDevices = {
          hostId: host.id,
          name: host.name,
          online: false,
          devices: [],
          bootedUdids: [],
          error: error instanceof Error ? error.message : String(error),
        };
        deviceCache.set(host.id, { value: result, expiresAt: now() + offlineBackoffMs });
        return result;
      } finally {
        clearTimeout(timer);
      }
    })();

    if (!bypassCache) {
      inFlightProbes.set(host.id, work);
      void work.finally(() => {
        if (inFlightProbes.get(host.id) === work) inFlightProbes.delete(host.id);
      });
    }
    return raceWithSignal(host, work, signal);
  };

  const listDevices = async (
    signal?: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<RemoteMachineDevices[]> => {
    const remotes = await listRemoteHosts();
    if (remotes.length === 0) return [];
    const bypass = options?.bypassCache === true;
    return Promise.all(remotes.map((host) => probeOneHost(host, signal, bypass)));
  };

  const listHostDevices = async (
    hostId: string,
    signal?: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<RemoteMachineDevices | null> => {
    const remotes = await listRemoteHosts();
    const host = remotes.find((entry) => entry.id === hostId);
    if (host === undefined) return null;
    return probeOneHost(host, signal, options?.bypassCache === true);
  };

  const boot = async (
    hostId: string,
    udid: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message: string }> => {
    const res = await deps.hostClient.call(
      "simBoot",
      { udid },
      { hostId, timeoutMs: REMOTE_ACTION_TIMEOUT_MS, signal },
    );
    invalidateHostCache(hostId);
    return res;
  };

  const shutdown = async (
    hostId: string,
    udid: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message: string }> => {
    const res = await deps.hostClient.call(
      "simShutdown",
      { udid },
      { hostId, timeoutMs: REMOTE_ACTION_TIMEOUT_MS, signal },
    );
    invalidateHostCache(hostId);
    return res;
  };

  const capture = async (
    ctx: Ctx,
    input: {
      hostId: string;
      udid: string;
      scope: ThreadScope;
      label: string | null;
      signal?: AbortSignal;
    },
  ): Promise<CaptureResult> => {
    const remotes = await listRemoteHosts();
    const host = remotes.find((entry) => entry.id === input.hostId);
    const machineName = host?.name ?? input.hostId;
    const reply = await deps.hostClient.call(
      "simCapture",
      { udid: input.udid, maxEdge: 1024 },
      { hostId: input.hostId, timeoutMs: REMOTE_ACTION_TIMEOUT_MS, signal: input.signal },
    );
    const bytes = Buffer.from(reply.jpegBase64, "base64");
    await ctx.beforeFrameImport(bytes.byteLength);
    return persistCapturedFrame({
      db: ctx.db,
      store: ctx.store,
      bytes,
      device: {
        udid: input.udid,
        name: reply.deviceName,
        osVersion: reply.osVersion,
      },
      scopeKey: input.scope.scope.scopeKey,
      projectId: input.scope.projectId,
      commitSha: null,
      branch: null,
      screen: null,
      label: input.label,
      foregroundBundleId: null,
      machineName,
      now,
    });
  };

  const runStills = async (
    ctx: Ctx,
    input: {
      hostId: string;
      scope: ThreadScope;
      device: string | null;
      odiffPath: string | null;
      globalThreshold: number;
      signal?: AbortSignal;
    },
  ): Promise<string> => {
    const runId = mintRemoteRunId(now());
    const hostName =
      (await listRemoteHosts()).find((h) => h.id === input.hostId)?.name ?? input.hostId;
    const at = now();
    const lookId = newLookId(at);

    // Record the running row BEFORE calling `stillsStart` so the panel can
    // display progress during multi-minute remote builds and always leaves a
    // failed row with the reason if `stillsStart` fails or times out.
    insertLook(ctx.db, {
      id: lookId,
      projectId: input.scope.projectId,
      scopeKey: input.scope.scope.scopeKey,
      kind: "stills",
      status: "running",
      commitSha: null,
      branch: null,
      deviceKey: deviceKey({
        name: input.device ?? "Remote Simulator",
        osVersion: "",
        scale: 3,
        arch: "arm64",
      }),
      deviceUdid: null,
      deviceName: input.device,
      osVersion: null,
      scale: null,
      startedAt: at,
      expectedCount: null,
      meta: {
        machineName: hostName,
        buildVia: "xcodebuild",
        checkoutPath: input.scope.scope.checkoutPath,
      },
    });
    ctx.publish("look");

    let wroteDisk = false;
    try {
      const started = await deps.hostClient.call(
        "stillsStart",
        {
          runId,
          root: input.scope.scope.checkoutPath,
          ...(ctx.settings().projectPath !== "" ? { projectRelPath: ctx.settings().projectPath } : {}),
          ...(ctx.settings().scheme !== "" ? { scheme: ctx.settings().scheme } : {}),
          ...(input.device !== null && input.device !== "" ? { device: input.device } : {}),
        },
        { hostId: input.hostId, timeoutMs: REMOTE_STILLS_START_TIMEOUT_MS, signal: input.signal },
      );
      if (!started.ok) {
        throw new Error(started.message);
      }

      const key = deviceKey({
        name: started.device.name,
        osVersion: started.device.osVersion,
        scale: started.device.scale,
        arch: started.arch,
      });
      updateLook(ctx.db, lookId, {
        commitSha: started.commitSha,
        branch: started.branch,
        deviceKey: key,
        deviceUdid: started.device.udid,
        deviceName: started.device.name,
        osVersion: started.device.osVersion,
        scale: started.device.scale,
        expectedCount: started.manifestRan ? started.manifest.length : null,
      });
      mergeLookMeta(ctx.db, lookId, {
        manifest: started.manifest,
        machineName: hostName,
        arch: started.arch,
        scheme: started.scheme,
        buildVia: "xcodebuild",
      });
      ctx.publish("look");

      // Deduplicate and sanitize frame list before requesting bytes.
      const seenMeta = new Set<string>();
      const safeFrames = started.frames.filter((frame) => {
        if (
          basename(frame.filename) !== frame.filename ||
          !frame.filename.endsWith(".png") ||
          frame.filename.includes("\0") ||
          seenMeta.has(frame.filename)
        ) {
          return false;
        }
        seenMeta.add(frame.filename);
        return true;
      });

      let reservedBytes = safeFrames.reduce((sum, f) => sum + f.bytes, 0);
      if (reservedBytes > MAX_EXPORT_TOTAL_BYTES) {
        throw new Error("The remote preview export exceeded the total transfer size limit.");
      }
      await ctx.beforeFrameImport(reservedBytes);
      await ctx.store.ensureLookDir(input.scope.scope.scopeKey, lookId);
      wroteDisk = true;

      // Chunk frame fetches to keep every RPC response comfortably under 4 MiB base64.
      const metaByName = new Map(safeFrames.map((frame) => [frame.filename, frame]));
      const batches: string[][] = [];
      let currentBatch: string[] = [];
      let currentBytes = 0;
      for (const frame of safeFrames) {
        if (
          currentBatch.length > 0 &&
          (currentBatch.length >= MAX_BATCH_FILES || currentBytes + frame.bytes > TARGET_BATCH_RAW_BYTES)
        ) {
          batches.push(currentBatch);
          currentBatch = [];
          currentBytes = 0;
        }
        currentBatch.push(frame.filename);
        currentBytes += frame.bytes;
      }
      if (currentBatch.length > 0) batches.push(currentBatch);

      const newFrames: NewFrame[] = [];
      const importedNames = new Set<string>();
      let actualIncomingBytes = 0;
      let bytesTotal = 0;

      for (const batch of batches) {
        if (input.signal?.aborted) throw new Error("Remote preview render aborted.");
        const reply = await deps.hostClient.call(
          "stillsReadFrames",
          { runId: started.runId, filenames: batch },
          {
            hostId: input.hostId,
            timeoutMs: REMOTE_STILLS_BATCH_TIMEOUT_MS,
            signal: input.signal,
          },
        );
        for (const item of reply.frames) {
          if (importedNames.has(item.filename)) continue;
          const meta = metaByName.get(item.filename);
          if (meta === undefined) continue;
          const bytes = Buffer.from(item.pngBase64, "base64");
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_STILLS_PNG_BYTES) {
            throw new Error(`Remote preview "${item.filename}" exceeded the single-image size limit.`);
          }
          const verifiedSize = pngDimensions(bytes);
          if (
            verifiedSize === null ||
            verifiedSize.width > MAX_EXPORT_IMAGE_EDGE ||
            verifiedSize.height > MAX_EXPORT_IMAGE_EDGE ||
            verifiedSize.width * verifiedSize.height > MAX_EXPORT_IMAGE_PIXELS
          ) {
            throw new Error(`Remote preview "${item.filename}" had invalid PNG dimensions.`);
          }
          const sidecarBytes =
            meta.sidecarJson === null ? 0 : Buffer.byteLength(meta.sidecarJson, "utf8");
          actualIncomingBytes += bytes.byteLength + sidecarBytes;
          if (actualIncomingBytes > MAX_EXPORT_TOTAL_BYTES) {
            throw new Error("The remote preview export exceeded the total transfer size limit.");
          }
          if (actualIncomingBytes > reservedBytes) {
            await ctx.beforeFrameImport(actualIncomingBytes);
            reservedBytes = actualIncomingBytes;
          }

          const relPath = item.filename;
          const thumbRelPath = relPath.replace(/\.png$/i, ".thumb.jpg");
          const written = await ctx.store.write(
            { scopeKey: input.scope.scope.scopeKey, lookId, relPath },
            bytes,
          );
          const framePath = frameAbsolutePath(ctx.framesRoot, {
            scopeKey: input.scope.scope.scopeKey,
            lookId,
            relPath,
          });
          const thumbPath = frameAbsolutePath(ctx.framesRoot, {
            scopeKey: input.scope.scope.scopeKey,
            lookId,
            relPath: thumbRelPath,
          });
          const madeThumb =
            framePath !== null && thumbPath !== null
              ? await downscale(framePath, thumbPath, THUMB_LONG_EDGE)
              : false;
          const thumbBytes =
            madeThumb && thumbPath !== null
              ? await stat(thumbPath)
                  .then((info) => info.size)
                  .catch(() => 0)
              : 0;
          actualIncomingBytes += thumbBytes;
          if (actualIncomingBytes > reservedBytes) {
            await ctx.beforeFrameImport(actualIncomingBytes);
            reservedBytes = actualIncomingBytes;
          }
          bytesTotal += written + thumbBytes;

          const sidecar = parseSidecar(meta.sidecarJson);
          const parsedName = describePreviewName(item.filename);
          importedNames.add(item.filename);
          newFrames.push({
            id: newFrameId(now()),
            lookId,
            identity: previewIdentity(item.filename),
            source: "preview",
            displayName: sidecar.displayName ?? parsedName.displayName,
            groupName: parsedName.groupName,
            relPath,
            thumbRelPath: madeThumb ? thumbRelPath : null,
            width: verifiedSize.width,
            height: verifiedSize.height,
            contentHash: hashContent(bytes),
            bytes: written,
            diffThreshold: sidecar.diffThreshold ?? null,
            sidecarJson: meta.sidecarJson,
            foregroundBundleId: null,
            capturedAt: now(),
          });
        }
      }

      if (newFrames.length > 0) insertFrames(ctx.db, newFrames);
      const ok = started.error === null;
      updateLook(ctx.db, lookId, {
        status: ok ? "ok" : "failed",
        endedAt: now(),
        frameCount: newFrames.length,
        expectedCount: started.manifestRan ? started.manifest.length : null,
        manifestRan: started.manifestRan,
        bytesTotal,
        error: started.error,
      });

      const missing = started.manifest.filter((name) => !importedNames.has(name));
      if (newFrames.length > 0) {
        try {
          await compareAgainstBaseline(
            ctx,
            lookId,
            missing,
            {
              scopeKey: input.scope.scope.scopeKey,
              projectId: input.scope.projectId,
              checkoutPath: input.scope.scope.checkoutPath,
              device: {
                udid: started.device.udid,
                name: started.device.name,
                osVersion: started.device.osVersion,
              },
              scale: started.device.scale,
              commitSha: started.commitSha,
              branch: started.branch,
              target: {
                projectRelPath: "",
                shape: "xcodeproj",
                scheme: started.scheme,
                destination: "",
                derivedDataPath: "",
                resultBundlePath: "",
              },
              testTargetName: null,
              odiffPath: input.odiffPath,
              globalThreshold: input.globalThreshold,
            },
            input.signal,
          );
        } catch (error) {
          ctx.log(
            "warn",
            `remote stills ${lookId}: comparison failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          mergeLookMeta(ctx.db, lookId, { diffed: false, threshold: input.globalThreshold });
        }
      }
      ctx.publish("look");
      return lookId;
    } catch (error) {
      if (wroteDisk) {
        await ctx.store.removeLook(input.scope.scope.scopeKey, lookId).catch(() => undefined);
      }
      updateLook(ctx.db, lookId, {
        status: "failed",
        endedAt: now(),
        bytesTotal: 0,
        error: error instanceof Error ? error.message : String(error),
      });
      ctx.publish("look");
      throw error;
    } finally {
      await deps.hostClient
        .call("stillsCleanup", { runId }, { hostId: input.hostId, timeoutMs: 15_000 })
        .catch(() => undefined);
    }
  };

  return {
    listRemoteHosts,
    resolveRemoteHost,
    listDevices,
    listHostDevices,
    invalidateHostCache,
    boot,
    shutdown,
    capture,
    runStills,
  };
}
