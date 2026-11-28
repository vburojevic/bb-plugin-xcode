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
import { tmpdir } from "node:os";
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
  /** Resolve the live capture host address dynamically (used by auto-stop). */
  getAddress?: () => simhost.SimHostAddress | null;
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
  private sessionEpoch = 0;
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

  isRecording(): boolean {
    return this.active !== null || this.starting || this.stopping !== null;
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
    const startEpoch = this.sessionEpoch;
    try {
      const started = await this.startFn(address, device.udid, options, signal);
      if (this.disposed || this.sessionEpoch !== startEpoch) {
        // Device stopped, switched, or plugin disposed while start was in flight.
        this.discardRemoteRecording(address, device.udid, started.token);
        throw new Error("The simulator stopped while recording was starting.");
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
        const liveAddress =
          this.deps.getAddress !== undefined ? this.deps.getAddress() : address;
        if (liveAddress === null) {
          this.onDeviceStopped(session.udid);
          return;
        }
        void this.stop(liveAddress).catch((error: unknown) => {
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
    address: simhost.SimHostAddress | null,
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
    const resolvedAddress = address ?? this.deps.getAddress?.() ?? null;
    if (resolvedAddress === null) {
      this.active = null;
      this.sessionEpoch += 1;
      this.deps.onChanged();
      throw new Error("The capture host is not running.");
    }

    const work = (async (): Promise<SavedRecording> => {
      await mkdir(this.deps.recordingsDir, { recursive: true, mode: 0o700 });
      const id = `rec_${randomBytes(8).toString("hex")}`;
      const destPath = join(this.deps.recordingsDir, `${id}.mp4`);
      try {
        const result = await this.stopFn(resolvedAddress, session.udid, destPath, {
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
          filename: simhost.sanitizeRecordingFilename(result.filename, `simulator-${id}.mp4`),
          downloadUrl: recordingDownloadUrl(this.deps.pluginId, id),
        };
        this.saved.set(id, saved);
        this.lastSaved = saved;
        await this.pruneExcess(id);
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

  /**
   * Clear active session state when the simulator stops, switches, dies, or the
   * capture host exits. When a live capture host address is still available,
   * best-effort stops serve-sim's background encoder so it does not keep
   * recording for 30 minutes after detach.
   */
  onDeviceStopped(udid?: string, liveAddress?: simhost.SimHostAddress | null): void {
    const session = this.active;
    if (session !== null && udid !== undefined && session.udid !== udid) return;
    this.sessionEpoch += 1;
    if (session === null) return;
    if (session.timer !== null) clearTimeout(session.timer);
    this.active = null;
    const addr = liveAddress ?? this.deps.getAddress?.() ?? null;
    if (addr !== null) {
      this.discardRemoteRecording(addr, session.udid, session.token);
    }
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

    const flags =
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(fileReal, flags).catch(() => null);
    if (handle === null) return null;
    const fdStat = await handle.stat().catch(() => null);
    if (
      fdStat === null ||
      !fdStat.isFile() ||
      fdStat.size <= 0 ||
      fdStat.size > simhost.MAX_RECORDING_BYTES
    ) {
      await handle.close().catch(() => undefined);
      return null;
    }
    const meta = this.saved.get(id);
    const filename = simhost.sanitizeRecordingFilename(meta?.filename, `simulator-${id}.mp4`);
    return { handle, bytes: fdStat.size, filename };
  }

  /** Total bytes occupied by retained recordings on disk. */
  async totalBytes(): Promise<number> {
    const entries = await readdir(this.deps.recordingsDir).catch(() => [] as string[]);
    let total = 0;
    for (const name of entries) {
      if (!/^rec_[0-9a-f]{16}\.mp4$/.test(name)) continue;
      const info = await lstat(join(this.deps.recordingsDir, name)).catch(() => null);
      if (info !== null && info.isFile() && !info.isSymbolicLink()) {
        total += info.size;
      }
    }
    return total;
  }

  /** Remove every stored recording file and clear in-memory metadata. */
  async removeAll(): Promise<number> {
    const bytes = await this.totalBytes();
    const entries = await readdir(this.deps.recordingsDir).catch(() => [] as string[]);
    for (const name of entries) {
      if (!/^rec_[0-9a-f]{16}\.mp4$/.test(name)) continue;
      await rm(join(this.deps.recordingsDir, name), { force: true }).catch(() => undefined);
    }
    this.saved.clear();
    this.lastSaved = null;
    this.deps.onChanged();
    return bytes;
  }

  dispose(): void {
    this.disposed = true;
    this.sessionEpoch += 1;
    if (this.active?.timer != null) clearTimeout(this.active.timer);
    this.active = null;
  }

  private discardRemoteRecording(
    address: simhost.SimHostAddress,
    udid: string,
    token: string,
  ): void {
    const scratch = join(tmpdir(), `bb-xcsim-discard-${randomBytes(8).toString("hex")}.mp4`);
    void this.stopFn(address, udid, scratch, { token, timeoutMs: 5_000 })
      .catch(() => undefined)
      .finally(() => {
        void rm(scratch, { force: true }).catch(() => undefined);
      });
  }

  private async pruneExcess(keepId?: string): Promise<void> {
    const entries = await readdir(this.deps.recordingsDir).catch(() => [] as string[]);
    const files: Array<{ id: string; name: string; path: string; mtimeMs: number; endedAt: number }> = [];
    for (const name of entries) {
      if (!/^rec_[0-9a-f]{16}\.mp4$/.test(name)) continue;
      const full = join(this.deps.recordingsDir, name);
      const info = await lstat(full).catch(() => null);
      if (info !== null && info.isFile() && !info.isSymbolicLink()) {
        const id = name.replace(/\.mp4$/, "");
        files.push({
          id,
          name,
          path: full,
          mtimeMs: info.mtimeMs,
          endedAt: this.saved.get(id)?.endedAt ?? 0,
        });
      }
    }
    if (files.length <= this.maxSaved) return;
    const evictable = files.filter((file) => file.id !== keepId);
    evictable.sort(
      (a, b) => a.mtimeMs - b.mtimeMs || a.endedAt - b.endedAt || a.name.localeCompare(b.name),
    );
    const excess = files.length - this.maxSaved;
    const toRemove = evictable.slice(0, excess);
    for (const file of toRemove) {
      await rm(file.path, { force: true }).catch(() => undefined);
      this.saved.delete(file.id);
      if (this.lastSaved?.id === file.id) this.lastSaved = null;
    }
  }
}
