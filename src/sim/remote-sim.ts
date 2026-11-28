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
import {
  hashContent,
  insertFrames,
  insertLook,
  mergeLookMeta,
  parseSidecar,
  updateLook,
  type NewFrame,
} from "./frames.js";
import { dimensions, downscale, THUMB_LONG_EDGE } from "./image.js";
import {
  describePreviewName,
  deviceKey,
  newFrameId,
  newLookId,
  previewIdentity,
} from "./model.js";
import { compareAgainstBaseline } from "./stills-rpc.js";

/** Timeout for listing devices on an enrolled remote Mac so an offline host never stalls local UI. */
const REMOTE_DEVICES_TIMEOUT_MS = 4_000;
/** Keep each `stillsReadFrames` page comfortably inside the 4 MiB base64 worker cap. */
const TARGET_BATCH_RAW_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_FILES = 16;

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
  listDevices(signal?: AbortSignal): Promise<RemoteMachineDevices[]>;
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
}

function mintRemoteRunId(now: number): string {
  return `${now.toString(36)}-${randomBytes(8).toString("hex")}`;
}

export function createRemoteSimBridge(deps: RemoteSimDeps): RemoteSimBridge {
  const now = deps.now ?? Date.now;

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

  const listDevices = async (signal?: AbortSignal): Promise<RemoteMachineDevices[]> => {
    const remotes = await listRemoteHosts();
    if (remotes.length === 0) return [];
    return Promise.all(
      remotes.map(async (host): Promise<RemoteMachineDevices> => {
        try {
          const reply = await withTimeout(
            deps.hostClient.call("simDevices", {}, { hostId: host.id, signal }),
            REMOTE_DEVICES_TIMEOUT_MS,
          );
          return {
            hostId: host.id,
            name: host.name,
            online: true,
            devices: reply.devices,
            bootedUdids: reply.bootedUdids,
            error: null,
          };
        } catch (error) {
          return {
            hostId: host.id,
            name: host.name,
            online: false,
            devices: [],
            bootedUdids: [],
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  };

  const boot = async (
    hostId: string,
    udid: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message: string }> => {
    return deps.hostClient.call("simBoot", { udid }, { hostId, signal });
  };

  const shutdown = async (
    hostId: string,
    udid: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; message: string }> => {
    return deps.hostClient.call("simShutdown", { udid }, { hostId, signal });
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
      { hostId: input.hostId, signal: input.signal },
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
    let lookId: string | null = null;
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
        { hostId: input.hostId, signal: input.signal },
      );
      if (!started.ok) {
        throw new Error(started.message);
      }

      const safeFrames = started.frames.filter(
        (frame) =>
          basename(frame.filename) === frame.filename &&
          frame.filename.endsWith(".png") &&
          !frame.filename.includes("\0"),
      );

      const at = now();
      lookId = newLookId(at);
      const key = deviceKey({
        name: started.device.name,
        osVersion: started.device.osVersion,
        scale: started.device.scale,
        arch: started.arch,
      });
      const hostName = (await listRemoteHosts()).find((h) => h.id === input.hostId)?.name ?? input.hostId;

      insertLook(ctx.db, {
        id: lookId,
        projectId: input.scope.projectId,
        scopeKey: input.scope.scope.scopeKey,
        kind: "stills",
        status: "running",
        commitSha: started.commitSha,
        branch: started.branch,
        deviceKey: key,
        deviceUdid: started.device.udid,
        deviceName: started.device.name,
        osVersion: started.device.osVersion,
        scale: started.device.scale,
        startedAt: at,
        expectedCount: started.manifestRan ? started.manifest.length : null,
        meta: { manifest: started.manifest, remoteHost: hostName },
      });
      ctx.publish("look");

      const incomingBytes = safeFrames.reduce((sum, f) => sum + f.bytes, 0);
      await ctx.beforeFrameImport(incomingBytes);
      await ctx.store.ensureLookDir(input.scope.scope.scopeKey, lookId);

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
      let bytesTotal = 0;

      for (const batch of batches) {
        if (input.signal?.aborted) throw new Error("Remote preview render aborted.");
        const reply = await deps.hostClient.call(
          "stillsReadFrames",
          { runId: started.runId, filenames: batch },
          { hostId: input.hostId, signal: input.signal },
        );
        for (const item of reply.frames) {
          const meta = metaByName.get(item.filename);
          if (meta === undefined) continue;
          const bytes = Buffer.from(item.pngBase64, "base64");
          const verifiedSize = dimensions(bytes);
          if (verifiedSize === null) continue;
          const relPath = item.filename;
          const thumbRelPath = relPath.replace(/\.png$/i, ".thumb.jpg");
          const written = await ctx.store.write(
            { scopeKey: input.scope.scope.scopeKey, lookId, relPath },
            bytes,
          );
          const framePath = `${ctx.store.root}/${input.scope.scope.scopeKey}/${lookId}/${relPath}`;
          const thumbPath = `${ctx.store.root}/${input.scope.scope.scopeKey}/${lookId}/${thumbRelPath}`;
          const madeThumb = await downscale(framePath, thumbPath, THUMB_LONG_EDGE);
          const thumbBytes = madeThumb
            ? await stat(thumbPath)
                .then((info) => info.size)
                .catch(() => 0)
            : 0;
          bytesTotal += written + thumbBytes;

          const sidecar = parseSidecar(meta.sidecarJson);
          const parsedName = describePreviewName(item.filename);
          importedNames.add(item.filename);
          newFrames.push({
            id: newFrameId(now()),
            lookId,
            identity: previewIdentity(item.filename),
            source: "preview",
            displayName: parsedName.displayName,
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
                scheme: "",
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
      if (lookId !== null) {
        updateLook(ctx.db, lookId, {
          status: "failed",
          endedAt: now(),
          error: error instanceof Error ? error.message : String(error),
        });
        ctx.publish("look");
      }
      throw error;
    } finally {
      await deps.hostClient
        .call("stillsCleanup", { runId }, { hostId: input.hostId })
        .catch(() => undefined);
    }
  };

  return {
    listRemoteHosts,
    resolveRemoteHost,
    listDevices,
    boot,
    shutdown,
    capture,
    runStills,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Remote host did not answer in time.")), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
