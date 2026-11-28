/**
 * Server-owned MP4 simulator screen recording lifecycle.
 *
 * Recordings are produced by `serve-sim` 0.1.49's native AVAssetWriter pipeline
 * (`SimCapture.startRecording` / `stopRecording`) and streamed directly into
 * `<dataDir>/recordings/rec_<hex>.mp4` with mode `0600`, bounded duration,
 * bounded file size, and bounded retention.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import * as simhost from "./sim-host-client.js";
import type { LiveDevice } from "./live.js";

/** Strict recording id format — admits no path characters. */
export const RECORDING_ID_PATTERN = /^rec_[0-9a-f]{16}$/;
/** Safety cap so a forgotten recording cannot run indefinitely. */
export const MAX_RECORDING_DURATION_MS = 5 * 60_000;
/** Keep at most this many finalized MP4 files on disk. */
export const MAX_SAVED_RECORDINGS = 10;

export interface SavedRecording {
  id: string;
  udid: string;
  deviceName: string;
  bytes: number;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  filename: string;
  downloadUrl: string;
}

export interface RecordingStateDto {
  recording: boolean;
  udid: string | null;
  deviceName: string | null;
  startedAt: number | null;
  last: SavedRecording | null;
}

export interface RecordingManagerDeps {
  pluginId: string;
  recordingsDir: string;
  onChanged: () => void;
  onError?: (message: string) => void;
  recordingStart?: typeof simhost.recordingStart;
  recordingStopToFile?: typeof simhost.recordingStopToFile;
  now?: () => number;
  maxDurationMs?: number;
  maxSaved?: number;
}

interface ActiveSession {
  udid: string;
  deviceName: string;
  startedAt: number;
  token: string;
  timer: ReturnType<typeof setTimeout> | null;
}

export function recordingDownloadUrl(pluginId: string, id: string): string {
  const params = new URLSearchParams({ id });
  return `/api/v1/plugins/${pluginId}/http/recording?${params.toString()}`;
}

export class RecordingManager {
  private active: ActiveSession | null = null;
  private starting = false;
  private disposed = false;
  private stopping: Promise<SavedRecording> | null = null;
  private readonly saved = new Map<string, SavedRecording>();
  private lastSaved: SavedRecording | null = null;
  private readonly now: () => number;
  private readonly startFn: typeof simhost.recordingStart;
  private readonly stopFn: typeof simhost.recordingStopToFile;
  private readonly maxDurationMs: number;
  private readonly maxSaved: number;

  constructor(private readonly deps: RecordingManagerDeps) {
    this.now = deps.now ?? Date.now;
    this.startFn = deps.recordingStart ?? simhost.recordingStart;
    this.stopFn = deps.recordingStopToFile ?? simhost.recordingStopToFile;
    this.maxDurationMs = deps.maxDurationMs ?? MAX_RECORDING_DURATION_MS;
    this.maxSaved = deps.maxSaved ?? MAX_SAVED_RECORDINGS;
  }

  status(): RecordingStateDto {
    return {
      recording: this.active !== null,
      udid: this.active?.udid ?? null,
      deviceName: this.active?.deviceName ?? null,
      startedAt: this.active?.startedAt ?? null,
      last: this.lastSaved,
    };
  }

  async start(
    address: simhost.SimHostAddress,
    device: LiveDevice,
    options: simhost.RecordingOptions = {},
    signal?: AbortSignal,
  ): Promise<{ recording: true; udid: string; deviceName: string; startedAt: number }> {
    if (this.disposed) {
      throw new Error("Simulator recording manager is disposed.");
    }
    if (this.active !== null) {
      throw new Error(`Already recording ${this.active.deviceName}. Stop it before starting another.`);
    }
    if (this.starting || this.stopping !== null) {
      throw new Error("A simulator recording state change is already in progress.");
    }
    this.starting = true;
    try {
      const started = await this.startFn(address, device.udid, options, signal);
      if (this.disposed) {
        throw new Error("Simulator recording manager was disposed while starting.");
      }
      const parsedStarted = Date.parse(started.startedAt);
      const startedAt = Number.isFinite(parsedStarted) ? parsedStarted : this.now();
      const session: ActiveSession = {
        udid: device.udid,
        deviceName: device.name,
        startedAt,
        token: started.token,
        timer: null,
      };
      session.timer = setTimeout(() => {
        if (this.active !== session || this.disposed) return;
        void this.stop(address).catch((error: unknown) => {
          this.deps.onError?.(
            `auto-stopping simulator recording failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }, this.maxDurationMs);
      session.timer.unref?.();
      this.active = session;
      this.deps.onChanged();
      return { recording: true, udid: device.udid, deviceName: device.name, startedAt };
    } finally {
      this.starting = false;
    }
  }

  async stop(
    address: simhost.SimHostAddress,
    signal?: AbortSignal,
  ): Promise<SavedRecording> {
    if (this.stopping !== null) return this.stopping;
    const session = this.active;
    if (session === null) {
      throw new Error("No simulator recording is running.");
    }
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }

    const work = (async (): Promise<SavedRecording> => {
      await mkdir(this.deps.recordingsDir, { recursive: true, mode: 0o700 });
      const id = `rec_${randomBytes(8).toString("hex")}`;
      const destPath = join(this.deps.recordingsDir, `${id}.mp4`);
      try {
        const result = await this.stopFn(address, session.udid, destPath, {
          token: session.token,
          signal,
        });
        const endedAt = this.now();
        const saved: SavedRecording = {
          id,
          udid: session.udid,
          deviceName: session.deviceName,
          bytes: result.bytes,
          startedAt: session.startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - session.startedAt),
          filename: result.filename,
          downloadUrl: recordingDownloadUrl(this.deps.pluginId, id),
        };
        this.saved.set(id, saved);
        this.lastSaved = saved;
        await this.pruneExcess();
        return saved;
      } finally {
        if (this.active === session) this.active = null;
        this.deps.onChanged();
      }
    })();

    this.stopping = work.finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  /** Clear active session state when the simulator stops, shuts down, or erases. */
  onDeviceStopped(udid?: string): void {
    if (this.active === null) return;
    if (udid !== undefined && this.active.udid !== udid) return;
    if (this.active.timer !== null) clearTimeout(this.active.timer);
    this.active = null;
    this.deps.onChanged();
  }

  /** Open a validated, non-symlink recording file confined inside `recordingsDir`. */
  async openDownload(
    id: string,
  ): Promise<{ handle: Awaited<ReturnType<typeof open>>; bytes: number; filename: string } | null> {
    if (!RECORDING_ID_PATTERN.test(id)) return null;
    const rootReal = await realpath(this.deps.recordingsDir).catch(() => null);
    if (rootReal === null) return null;
    const candidate = join(rootReal, `${id}.mp4`);
    const info = await lstat(candidate).catch(() => null);
    if (info === null || !info.isFile() || info.isSymbolicLink()) return null;
    const fileReal = await realpath(candidate).catch(() => null);
    if (fileReal === null || fileReal !== candidate) return null;

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(fileReal, flags).catch(() => null);
    if (handle === null) return null;
    const fdStat = await handle.stat().catch(() => null);
    if (fdStat === null || !fdStat.isFile()) {
      await handle.close().catch(() => undefined);
      return null;
    }
    const meta = this.saved.get(id);
    const filename = meta?.filename ?? `simulator-${id}.mp4`;
    return { handle, bytes: fdStat.size, filename };
  }

  dispose(): void {
    this.disposed = true;
    if (this.active?.timer != null) clearTimeout(this.active.timer);
    this.active = null;
  }

  private async pruneExcess(): Promise<void> {
    const entries = await readdir(this.deps.recordingsDir).catch(() => [] as string[]);
    const files: Array<{ name: string; path: string; mtimeMs: number }> = [];
    for (const name of entries) {
      if (!/^rec_[0-9a-f]{16}\.mp4$/.test(name)) continue;
      const full = join(this.deps.recordingsDir, name);
      const info = await lstat(full).catch(() => null);
      if (info !== null && info.isFile() && !info.isSymbolicLink()) {
        files.push({ name, path: full, mtimeMs: info.mtimeMs });
      }
    }
    if (files.length <= this.maxSaved) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = files.slice(0, files.length - this.maxSaved);
    for (const file of toRemove) {
      await rm(file.path, { force: true }).catch(() => undefined);
      this.saved.delete(file.name.replace(/\.mp4$/, ""));
    }
  }
}
