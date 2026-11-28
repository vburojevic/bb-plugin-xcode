import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  recordingStart,
  recordingStatus,
  recordingStopToFile,
  sanitizeRecordingFilename,
  type SimHostAddress,
} from "../../src/sim/sim-host-client.js";
import { RECORDING_ID_PATTERN, RecordingManager } from "../../src/sim/recording.js";
import { LeaseRegistry } from "../../src/sim/lease.js";
import { makeCli } from "../../src/sim/cli.js";
import type { Ctx } from "../../src/sim/context.js";

const UDID = "11111111-2222-3333-4444-555555555555";
const SECRET = "s".repeat(43);

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections();
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bb-xcode-rec-test-"));
  tempDirs.push(dir);
  return dir;
}

async function startStubHost(handler: RequestListener): Promise<SimHostAddress> {
  const srv = createServer(handler);
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  return { port, secret: SECRET, streamToken: "k".repeat(43) };
}

describe("sim-host-client recording helpers", () => {
  it("starts, queries status, and streams MP4 to disk with 0600 permissions", async () => {
    const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    let seenStartUrl = "";
    let seenStopUrl = "";
    const address = await startStubHost((req, res) => {
      if (req.url?.startsWith(`/helper/${UDID}/recording/start`)) {
        seenStartUrl = req.url;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            recording: true,
            startedAt: "2026-06-01T12:00:00.000Z",
            token: "tok-abc",
          }),
        );
        return;
      }
      if (req.url?.startsWith(`/helper/${UDID}/recording/stop`)) {
        seenStopUrl = req.url;
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": String(mp4.byteLength),
          "Content-Disposition": 'attachment; filename="demo-clip.mp4"',
        });
        res.end(mp4);
        return;
      }
      if (req.url === `/helper/${UDID}/recording`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ recording: true, startedAt: "2026-06-01T12:00:00.000Z" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const started = await recordingStart(address, UDID, { codec: "hevc", fps: 60 });
    expect(started.token).toBe("tok-abc");
    expect(seenStartUrl).toContain("codec=hevc");
    expect(seenStartUrl).toContain("fps=60");

    const status = await recordingStatus(address, UDID);
    expect(status.recording).toBe(true);

    const dir = await makeTempDir();
    const outPath = join(dir, "out.mp4");
    const stopped = await recordingStopToFile(address, UDID, outPath, { token: started.token });
    expect(seenStopUrl).toContain("token=tok-abc");
    expect(stopped).toEqual({ bytes: mp4.byteLength, filename: "demo-clip.mp4", meta: null });
    expect(await readFile(outPath)).toEqual(mp4);
    if (process.platform !== "win32") {
      expect((await stat(outPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("sanitizes untrusted recording filenames strictly", () => {
    expect(sanitizeRecordingFilename("valid_clip-1.mp4", "fallback.mp4")).toBe("valid_clip-1.mp4");
    expect(sanitizeRecordingFilename("../evil.mp4", "fallback.mp4")).toBe("fallback.mp4");
    expect(sanitizeRecordingFilename("bad\r\nheader.mp4", "fallback.mp4")).toBe("fallback.mp4");
    expect(sanitizeRecordingFilename("not-mp4.txt", "fallback.mp4")).toBe("fallback.mp4");
    expect(sanitizeRecordingFilename("a..b.mp4", "fallback.mp4")).toBe("fallback.mp4");
  });

  it("aborts and removes the destination file when the MP4 exceeds maxBytes", async () => {
    const address = await startStubHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.write(Buffer.alloc(2048, 0xaa));
      res.end();
    });

    const dir = await makeTempDir();
    const outPath = join(dir, "too-big.mp4");
    await expect(
      recordingStopToFile(address, UDID, outPath, { maxBytes: 1024 }),
    ).rejects.toThrow(/size limit/);
    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects truncated responses when the upstream closes before Content-Length", async () => {
    const address = await startStubHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": "4096" });
      res.write(Buffer.alloc(512, 0x55));
      res.socket?.destroy();
    });

    const dir = await makeTempDir();
    const outPath = join(dir, "trunc.mp4");
    await expect(recordingStopToFile(address, UDID, outPath)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it("handles EEXIST WriteStream errors cleanly without unhandled process crash", async () => {
    const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const address = await startStubHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(mp4.byteLength) });
      res.end(mp4);
    });

    const dir = await makeTempDir();
    const existingPath = join(dir, "existing.mp4");
    await writeFile(existingPath, "pre-existing");
    await expect(recordingStopToFile(address, UDID, existingPath)).rejects.toThrow();
  });

  it("surfaces HTTP error responses without leaving a partial file behind", async () => {
    const address = await startStubHost((_req, res) => {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "No active recording" }));
    });

    const dir = await makeTempDir();
    const outPath = join(dir, "err.mp4");
    await expect(recordingStopToFile(address, UDID, outPath)).rejects.toThrow(/No active recording/);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("RecordingManager", () => {
  const address: SimHostAddress = { port: 12345, secret: SECRET, streamToken: "k".repeat(43) };
  const device = { udid: UDID, name: "iPhone 17 Pro", osVersion: "26.5" };

  it("manages start/stop lifecycle, prunes excess clips deterministically, and rejects concurrent starts", async () => {
    const dir = await makeTempDir();
    let tick = 10_000;
    const onChanged = vi.fn();

    let resolveFirstStart!: (v: { recording: true; startedAt: string; token: string }) => void;
    let firstStart = true;

    const manager = new RecordingManager({
      pluginId: "xcode",
      recordingsDir: dir,
      onChanged,
      now: () => (tick += 1_000),
      maxSaved: 2,
      recordingStart: vi.fn(async () => {
        if (firstStart) {
          firstStart = false;
          return new Promise<{ recording: true; startedAt: string; token: string }>((resolve) => {
            resolveFirstStart = resolve;
          });
        }
        return { recording: true as const, startedAt: new Date(tick).toISOString(), token: `t-${tick}` };
      }),
      recordingStopToFile: vi.fn(async (_addr, _udid, destPath) => {
        const data = Buffer.from(`mp4-${tick}`);
        await writeFile(destPath, data);
        return { bytes: data.byteLength, filename: `clip-${tick}.mp4`, meta: null };
      }),
    });

    const p1 = manager.start(address, device);
    await expect(manager.start(address, device)).rejects.toThrow(/already in progress/);
    resolveFirstStart({ recording: true, startedAt: new Date(10_000).toISOString(), token: "t-1" });
    const s1 = await p1;
    expect(s1.recording).toBe(true);
    expect(manager.isRecording()).toBe(true);
    expect(manager.status().recording).toBe(true);

    await expect(manager.start(address, device)).rejects.toThrow(/Already recording/);

    const r1 = await manager.stop(address);
    expect(RECORDING_ID_PATTERN.test(r1.id)).toBe(true);
    expect(r1.downloadUrl).toBe(`/api/v1/plugins/xcode/http/recording?id=${r1.id}`);
    expect(manager.status().recording).toBe(false);
    expect(manager.status().last?.id).toBe(r1.id);

    // Record two more clips and confirm retention keeps the newest clip even under identical mtime.
    await manager.start(address, device);
    const r2 = await manager.stop(address);
    await manager.start(address, device);
    const r3 = await manager.stop(address);

    const files = (await readdir(dir)).filter((name) => name.endsWith(".mp4"));
    expect(files).toHaveLength(2);
    expect(files).toContain(`${r3.id}.mp4`);
    expect(await manager.totalBytes()).toBe(r2.bytes + r3.bytes);

    const opened = await manager.openDownload(r3.id);
    expect(opened).not.toBeNull();
    expect(opened!.bytes).toBe(r3.bytes);
    await opened!.handle.close();

    // removeAll clears every recording on disk and resets metadata.
    expect(await manager.removeAll()).toBe(r2.bytes + r3.bytes);
    expect(await readdir(dir)).toEqual([]);
    expect(manager.status().last).toBeNull();

    manager.dispose();
  });

  it("aborts an in-flight start if onDeviceStopped fires before startFn resolves", async () => {
    const dir = await makeTempDir();
    let resolveStart!: (v: { recording: true; startedAt: string; token: string }) => void;
    const stopSpy = vi.fn(async () => ({ bytes: 10, filename: "discard.mp4", meta: null }));

    const manager = new RecordingManager({
      pluginId: "xcode",
      recordingsDir: dir,
      onChanged: () => undefined,
      recordingStart: vi.fn(
        () =>
          new Promise<{ recording: true; startedAt: string; token: string }>((resolve) => {
            resolveStart = resolve;
          }),
      ),
      recordingStopToFile: stopSpy,
    });

    const pending = manager.start(address, device);
    manager.onDeviceStopped(UDID);
    resolveStart({ recording: true, startedAt: new Date().toISOString(), token: "tok-race" });
    await expect(pending).rejects.toThrow(/stopped while recording was starting/);
    expect(manager.status().recording).toBe(false);
    expect(stopSpy).toHaveBeenCalledOnce();
    manager.dispose();
  });

  it("clears wedged state when stop is called after the capture host died", async () => {
    const dir = await makeTempDir();
    const manager = new RecordingManager({
      pluginId: "xcode",
      recordingsDir: dir,
      onChanged: () => undefined,
      recordingStart: vi.fn(async () => ({
        recording: true as const,
        startedAt: new Date().toISOString(),
        token: "tok-die",
      })),
      recordingStopToFile: vi.fn(),
    });

    await manager.start(address, device);
    expect(manager.status().recording).toBe(true);
    await expect(manager.stop(null)).rejects.toThrow(/capture host is not running/);
    expect(manager.status().recording).toBe(false);
    manager.dispose();
  });

  it("refuses path traversal and symlinks in openDownload", async () => {
    const dir = await makeTempDir();
    const outside = join(dir, "secret.txt");
    await writeFile(outside, "top-secret");
    const recDir = join(dir, "recordings");
    const manager = new RecordingManager({
      pluginId: "xcode",
      recordingsDir: recDir,
      onChanged: () => undefined,
      recordingStart: vi.fn(),
      recordingStopToFile: vi.fn(),
    });

    expect(await manager.openDownload("../secret")).toBeNull();
    expect(await manager.openDownload("rec_nothex1234567890")).toBeNull();

    await mkdir(recDir, { recursive: true });
    const fakeId = "rec_0123456789abcdef";
    await symlink(outside, join(recDir, `${fakeId}.mp4`));
    expect(await manager.openDownload(fakeId)).toBeNull();
  });

  it("auto-stops using dynamic getAddress when maxDurationMs elapses and forwards thread lease via CLI", async () => {
    const dir = await makeTempDir();
    let currentAddress: SimHostAddress | null = address;
    const stopSpy = vi.fn(async (_addr, _udid, destPath: string) => {
      await writeFile(destPath, Buffer.from("auto-stopped"));
      return { bytes: 12, filename: "auto.mp4", meta: null };
    });
    const manager = new RecordingManager({
      pluginId: "xcode",
      recordingsDir: dir,
      onChanged: () => undefined,
      getAddress: () => currentAddress,
      maxDurationMs: 40,
      recordingStart: vi.fn(async () => ({
        recording: true as const,
        startedAt: new Date().toISOString(),
        token: "tok-auto",
      })),
      recordingStopToFile: stopSpy,
    });

    await manager.start(address, device);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopSpy).toHaveBeenCalledOnce();
    expect(manager.status().recording).toBe(false);
    expect(manager.status().last?.filename).toBe("auto.mp4");

    // CLI record start/stop uses the invoking thread's lease identity (re-entrant with same thread).
    const leases = new LeaseRegistry(() => device.name);
    const heldByThread = leases.acquire(UDID, "thr_agent");
    expect(heldByThread.ok).toBe(true);
    const ctx = {
      settings: () => ({ allowAgentCapture: true }),
      live: {
        currentDevice: () => device,
        address: () => currentAddress,
      },
      leases: { acquire: (tid: string | null, udid?: string | null) => leases.acquire(udid ?? UDID, tid) },
      recordings: manager,
    } as unknown as Ctx;
    const cli = makeCli(ctx);
    const started = await cli(["record", "start", "--json"], { threadId: "thr_agent", cwd: "/repo" });
    expect(started.exitCode).toBe(0);
    const stopped = await cli(["record", "stop", "--json"], { threadId: "thr_agent", cwd: "/repo" });
    expect(stopped.exitCode).toBe(0);
    if (heldByThread.ok) heldByThread.release();

    // Start again and simulate simulator shutdown with live address cleared.
    currentAddress = null;
    await manager.start(address, device);
    manager.onDeviceStopped(UDID);
    expect(manager.status().recording).toBe(false);

    // Auto-stop timer honors getAddress() === null without dialing a stale address.
    stopSpy.mockClear();
    currentAddress = address;
    await manager.start(address, device);
    currentAddress = null;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopSpy).not.toHaveBeenCalled();
    expect(manager.status().recording).toBe(false);
    manager.dispose();
  });
});
