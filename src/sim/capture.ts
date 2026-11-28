/**
 * Taking one frame off the live stream and making it durable.
 *
 * A capture is its own look — one row, one frame. Cheaper models were
 * considered and both are worse: appending every capture to a session-long look
 * collides on `UNIQUE(look_id, identity)` the second time you press Capture
 * without changing the label, and a look per session loses the per-capture
 * commit and time that make the Frames strip readable.
 */
import { stat } from "node:fs/promises";
import { captureIdentity, captureSlug, deviceKey, newFrameId, newLookId } from "./model.js";
import { hashContent, insertFrame, insertLook, updateLook } from "./frames.js";
import { dimensions, downscale, THUMB_LONG_EDGE } from "./image.js";
import { FrameStore } from "./framestore.js";
import * as host from "./sim-host-client.js";
import type { Db } from "./store.js";
import type { LiveDevice } from "./live.js";

export interface CaptureInput {
  db: Db;
  store: FrameStore;
  address: host.SimHostAddress;
  device: LiveDevice;
  scopeKey: string;
  projectId: string;
  commitSha: string | null;
  branch: string | null;
  /** The frame's own scale, from the device's pushed dimensions. */
  screen: { width: number; height: number } | null;
  label: string | null;
  /** Milliseconds to wait before grabbing, so an animation can land. */
  settleMs?: number;
  signal?: AbortSignal;
  now: () => number;
}

export interface CaptureResult {
  lookId: string;
  frameId: string;
  identity: string;
  relPath: string;
  width: number;
  height: number;
  bytes: number;
  foregroundBundleId: string | null;
  /** The sentence naming what was on screen. */
  summary: string;
}

/** A settle longer than this is a `wait` step, not a capture argument. */
export const MAX_SETTLE_MS = 5000;

export async function capture(input: CaptureInput): Promise<CaptureResult> {
  if (input.signal?.aborted) throw new Error("Capture aborted.");
  const settle = Math.min(MAX_SETTLE_MS, Math.max(0, input.settleMs ?? 0));
  if (settle > 0) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new Error("Capture aborted."));
      };
      const timer = setTimeout(() => {
        input.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, settle);
      timer.unref?.();
      if (input.signal !== undefined) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
  if (input.signal?.aborted) throw new Error("Capture aborted.");

  // Ask what is on screen alongside taking the snapshot so both reflect the
  // same instant without waiting on two sequential round trips.
  const [foreground, bytes] = await Promise.all([
    host.foregroundApp(input.address, input.device.udid, input.signal),
    host.snapshotJpeg(input.address, input.device.udid, 10_000, input.signal),
  ]);

  return persistCapturedFrame({
    db: input.db,
    store: input.store,
    bytes,
    device: input.device,
    scopeKey: input.scopeKey,
    projectId: input.projectId,
    commitSha: input.commitSha,
    branch: input.branch,
    screen: input.screen,
    label: input.label,
    foregroundBundleId: foreground.bundleId,
    now: input.now,
  });
}

export interface PersistCapturedFrameInput {
  db: Db;
  store: FrameStore;
  bytes: Buffer;
  device: LiveDevice;
  scopeKey: string;
  projectId: string;
  commitSha: string | null;
  branch: string | null;
  screen: { width: number; height: number } | null;
  label: string | null;
  foregroundBundleId: string | null;
  machineName?: string | null;
  now: () => number;
}

/**
 * Validate and persist an already-captured JPEG frame into the store and
 * SQLite tables. Shared by local live captures and remote Mac captures.
 */
export async function persistCapturedFrame(
  input: PersistCapturedFrameInput,
): Promise<CaptureResult> {
  const size = dimensions(input.bytes);
  if (size === null) {
    throw new Error("The simulator sent something that is not an image.");
  }

  const at = input.now();
  const slug = captureSlug(input.label ?? "", at);
  const identity = captureIdentity(slug);
  const lookId = newLookId(at);
  const frameId = newFrameId(at);
  // JPEG, because that is what came off the stream. Re-encoding to PNG costs
  // time and disk to make a lossy image lossless, which is not a thing that
  // can be done.
  const relPath = `${slug}.jpg`;
  const thumbRelPath = `${slug}.thumb.jpg`;

  const scale = input.screen === null || input.screen.width === 0 ? null : size.width / input.screen.width;

  insertLook(input.db, {
    id: lookId,
    projectId: input.projectId,
    scopeKey: input.scopeKey,
    kind: "live",
    status: "running",
    commitSha: input.commitSha,
    branch: input.branch,
    deviceKey: deviceKey({
      name: input.device.name,
      osVersion: input.device.osVersion,
      scale: scale ?? 1,
      arch: process.arch,
    }),
    deviceUdid: input.device.udid,
    deviceName: input.device.name,
    osVersion: input.device.osVersion,
    scale,
    startedAt: at,
    expectedCount: 1,
    meta: {
      ...(input.foregroundBundleId === null ? {} : { foregroundBundleId: input.foregroundBundleId }),
      ...(input.machineName ? { machineName: input.machineName } : {}),
    },
  });

  let written: number;
  try {
    await input.store.ensureLookDir(input.scopeKey, lookId);
    written = await input.store.write({ scopeKey: input.scopeKey, lookId, relPath }, input.bytes);

    // A missing thumbnail degrades the strip to full-size images — slow but
    // correct — so it is never allowed to fail the capture.
    const framePath = `${input.store.root}/${input.scopeKey}/${lookId}/${relPath}`;
    const thumbPath = `${input.store.root}/${input.scopeKey}/${lookId}/${thumbRelPath}`;
    const madeThumb = await downscale(framePath, thumbPath, THUMB_LONG_EDGE);
    const thumbBytes = madeThumb
      ? await stat(thumbPath)
          .then((info) => info.size)
          .catch(() => 0)
      : 0;

    insertFrame(input.db, {
      id: frameId,
      lookId,
      identity,
      source: "capture",
      displayName: input.label ?? "Capture",
      groupName: "",
      relPath,
      thumbRelPath: madeThumb ? thumbRelPath : null,
      width: size.width,
      height: size.height,
      contentHash: hashContent(input.bytes),
      bytes: written,
      diffThreshold: null,
      sidecarJson: null,
      foregroundBundleId: input.foregroundBundleId,
      capturedAt: at,
    });

    updateLook(input.db, lookId, {
      status: "ok",
      endedAt: input.now(),
      frameCount: 1,
      bytesTotal: written + thumbBytes,
      manifestRan: false,
    });
  } catch (error) {
    updateLook(input.db, lookId, {
      status: "failed",
      endedAt: input.now(),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  const baseSummary = describeCapture(input.device.name, input.foregroundBundleId);
  const summary = input.machineName ? `${baseSummary} (on ${input.machineName})` : baseSummary;

  return {
    lookId,
    frameId,
    identity,
    relPath,
    width: size.width,
    height: size.height,
    bytes: written,
    foregroundBundleId: input.foregroundBundleId,
    summary,
  };
}

const HOME_SCREEN = new Set(["com.apple.springboard", "com.apple.springboard.home"]);

/**
 * The one-line summary that goes back to a model.
 *
 * It names the app because "here is a screenshot" is not information — the
 * model needs to know whether it is looking at the thing it just changed or at
 * a home screen because the app crashed on launch.
 */
export function describeCapture(deviceName: string, bundleId: string | null): string {
  if (bundleId === null || HOME_SCREEN.has(bundleId.toLowerCase())) {
    return `${deviceName} is on the home screen.`;
  }
  return `${bundleId} is in the foreground on ${deviceName}.`;
}
