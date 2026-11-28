import { afterEach, describe, expect, it, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  collectValidatedExportMeta,
  HostSim,
  MAX_STILLS_BATCH_BASE64_BYTES,
} from "../src/host/sim.js";
import { createRemoteSimBridge } from "../src/sim/remote-sim.js";
import { captureNow, makeRpcHandlers } from "../src/sim/rpc.js";
import { LeaseRegistry } from "../src/sim/lease.js";
import { MIGRATIONS, prepareConnection, type Db } from "../src/sim/store.js";
import { FrameStore } from "../src/sim/framestore.js";
import { getLook, listFrames } from "../src/sim/frames.js";
import type { Ctx, ThreadScope } from "../src/sim/context.js";
import type { HostCaller } from "../src/remote.js";

function createMemoryDb(): Db {
  const db = new BetterSqlite3(":memory:") as unknown as Db;
  prepareConnection(db);
  for (const sql of MIGRATIONS) db.exec(sql);
  return db;
}

const UDID_1 = "11111111-2222-3333-4444-555555555555";
const UDID_2 = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";

/** Minimal valid JPEG (1x1) whose dimensions header parses cleanly via `dimensions()`. */
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x08, 0x01, 0x01, 0x11, 0x00, 0xff,
  0xd9,
]);

/** Minimal valid PNG (8x16) whose IHDR parses cleanly via `dimensions()`. */
function makePngHeader(width = 8, height = 16): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const SIMCTL_DEVICES_JSON = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
      {
        udid: UDID_1,
        name: "iPhone 17 Pro",
        state: "Booted",
        isAvailable: true,
        lastBootedAt: "2026-06-01T10:00:00Z",
      },
      {
        udid: UDID_2,
        name: "iPad Pro 13-inch",
        state: "Shutdown",
        isAvailable: true,
      },
    ],
  },
});

const SIMCTL_RUNTIMES_JSON = JSON.stringify({
  runtimes: [
    {
      identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5",
      name: "iOS 26.5",
      version: "26.5",
      platform: "iOS",
      isAvailable: true,
    },
  ],
});

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bb-xcode-hsim-"));
  tempDirs.push(dir);
  return dir;
}

describe("HostSim (remote Mac worker)", () => {
  it("lists devices, boots, shuts down, and captures a bounded JPEG via fixed xcrun path", async () => {
    const dir = await makeTempDir();
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];

    const sim = new HostSim({
      dataDir: dir,
      runCmd: async (cmd, args) => {
        calls.push({ cmd, args });
        if (args.includes("devices")) return { code: 0, stdout: SIMCTL_DEVICES_JSON, stderr: "" };
        if (args.includes("runtimes")) return { code: 0, stdout: SIMCTL_RUNTIMES_JSON, stderr: "" };
        if (args[0] === "simctl" && args[1] === "io" && args[3] === "screenshot") {
          const outPath = args[args.length - 1]!;
          await writeFile(outPath, TINY_JPEG);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      downscaleImage: async () => false,
    });

    const list = await sim.devices();
    expect(list.devices).toHaveLength(2);
    expect(list.bootedUdids).toEqual([UDID_1]);
    expect(list.installedPlatforms).toEqual(["iOS"]);

    const booted = await sim.boot(UDID_2);
    expect(booted.ok).toBe(true);
    expect(calls.some((c) => c.cmd === "/usr/bin/xcrun" && c.args.join(" ") === `simctl boot ${UDID_2}`)).toBe(true);

    const stopped = await sim.shutdown(UDID_1);
    expect(stopped.ok).toBe(true);
    expect(calls.some((c) => c.cmd === "/usr/bin/xcrun" && c.args.join(" ") === `simctl shutdown ${UDID_1}`)).toBe(true);

    const shot = await sim.capture(UDID_1, 1024);
    expect(shot.deviceName).toBe("iPhone 17 Pro");
    expect(shot.osVersion).toBe("26.5");
    expect(shot.width).toBe(8);
    expect(shot.height).toBe(16);
    expect(Buffer.from(shot.jpegBase64, "base64")).toEqual(TINY_JPEG);

    // Capturing a shutdown device refuses cleanly.
    await expect(sim.capture(UDID_2, 1024)).rejects.toThrow(/not booted/);
  });

  it("enforces path confinement, PNG extension, and 4 MiB transfer cap in stillsReadFrames", async () => {
    const dir = await makeTempDir();
    const runId = "m1a2b3-0123456789abcdef";
    const exportDir = join(dir, "stills", runId, "export");
    await mkdir(exportDir, { recursive: true });
    const png = makePngHeader(12, 24);
    await writeFile(join(exportDir, "Home.png"), png);
    await writeFile(join(exportDir, "notes.txt"), "not a png");

    const sim = new HostSim({ dataDir: dir });

    const reply = await sim.stillsReadFrames({ runId, filenames: ["Home.png"] });
    expect(reply.frames).toHaveLength(1);
    expect(Buffer.from(reply.frames[0]!.pngBase64, "base64")).toEqual(png);

    // Traversal and non-PNG filenames are rejected.
    await expect(
      sim.stillsReadFrames({ runId, filenames: ["../secret.png"] }),
    ).rejects.toThrow(/Invalid Stills frame filename/);
    await expect(
      sim.stillsReadFrames({ runId, filenames: ["notes.txt"] }),
    ).rejects.toThrow(/Invalid Stills frame filename/);

    // Batch exceeding MAX_STILLS_BATCH_BASE64_BYTES is rejected.
    const bigChunk = Buffer.concat([makePngHeader(10, 10), Buffer.alloc(1.6 * 1024 * 1024, 1)]);
    await writeFile(join(exportDir, "Big1.png"), bigChunk);
    await writeFile(join(exportDir, "Big2.png"), bigChunk);
    expect(bigChunk.toString("base64").length * 2).toBeGreaterThan(MAX_STILLS_BATCH_BASE64_BYTES);
    await expect(
      sim.stillsReadFrames({ runId, filenames: ["Big1.png", "Big2.png"] }),
    ).rejects.toThrow(/4 MiB transfer budget/);

    // Cleanup deletes the run directory.
    expect(await sim.stillsCleanup(runId)).toEqual({ ok: true });
    await expect(sim.stillsReadFrames({ runId, filenames: ["Home.png"] })).rejects.toThrow();
  });

  it("skips symlinks and validates PNG metadata in collectValidatedExportMeta", async () => {
    const dir = await makeTempDir();
    const outside = join(dir, "outside.png");
    await writeFile(outside, makePngHeader(10, 10));

    const exportDir = join(dir, "export");
    await mkdir(exportDir, { recursive: true });
    await writeFile(join(exportDir, "Valid.png"), makePngHeader(20, 30));
    await writeFile(join(exportDir, "Valid.json"), JSON.stringify({ diffThreshold: 0.02 }));
    await symlink(outside, join(exportDir, "Link.png"));

    const meta = await collectValidatedExportMeta(exportDir);
    expect(meta).toHaveLength(1);
    expect(meta[0]).toMatchObject({
      filename: "Valid.png",
      width: 20,
      height: 30,
      sidecarJson: JSON.stringify({ diffThreshold: 0.02 }),
    });
  });
});

describe("createRemoteSimBridge", () => {
  it("isolates offline remote hosts in listDevices, persists remote captures, and cleans up remote Stills", async () => {
    const dir = await makeTempDir();
    const db = createMemoryDb();
    const store = new FrameStore(join(dir, "frames"));
    const cleanupCalls: string[] = [];
    const readBatches: string[][] = [];
    const png1 = makePngHeader(100, 200);
    const png2 = makePngHeader(120, 240);

    const hostClient: HostCaller = {
      call: vi.fn(async (method: string, input: Record<string, unknown>, opts: { hostId: string }) => {
        if (method === "simDevices") {
          if (opts.hostId === "host-offline") throw new Error("connection refused");
          return {
            devices: [
              {
                udid: UDID_1,
                name: "iPhone 17 Pro",
                state: "Booted",
                osVersion: "26.5",
                platform: "iOS",
                family: "iphone",
                isAvailable: true,
                lastBootedAt: null,
              },
            ],
            bootedUdids: [UDID_1],
            installedPlatforms: ["iOS"],
          };
        }
        if (method === "simCapture") {
          return {
            jpegBase64: TINY_JPEG.toString("base64"),
            width: 8,
            height: 16,
            bytes: TINY_JPEG.byteLength,
            deviceName: "iPhone 17 Pro",
            osVersion: "26.5",
          };
        }
        if (method === "stillsStart") {
          return {
            ok: true,
            runId: input.runId,
            device: { udid: UDID_1, name: "iPhone 17 Pro", osVersion: "26.5", scale: 3 },
            arch: "arm64",
            commitSha: "abcdef1234567",
            branch: "main",
            manifest: ["Card_a.png", "Card_b.png"],
            manifestRan: true,
            frames: [
              { filename: "Card_a.png", width: 100, height: 200, bytes: png1.byteLength, sidecarJson: null },
              { filename: "Card_b.png", width: 120, height: 240, bytes: png2.byteLength, sidecarJson: null },
            ],
            error: null,
          };
        }
        if (method === "stillsReadFrames") {
          const names = input.filenames as string[];
          readBatches.push(names);
          return {
            frames: names.map((filename) => ({
              filename,
              pngBase64: (filename === "Card_a.png" ? png1 : png2).toString("base64"),
            })),
          };
        }
        if (method === "stillsCleanup") {
          cleanupCalls.push(String(input.runId));
          return { ok: true };
        }
        throw new Error(`unexpected method ${method}`);
      }) as unknown as HostCaller["call"],
    };

    const bridge = createRemoteSimBridge({
      hostClient,
      listHosts: async () => [
        { id: "host-local", name: "MacBook" },
        { id: "host-mini", name: "Scaleway Mini" },
        { id: "host-offline", name: "Studio Mac" },
      ],
      serverHostId: async () => "host-local",
    });

    // Offline host degrades gracefully without breaking online remote host listing.
    const listed = await bridge.listDevices();
    expect(listed.map((m) => [m.hostId, m.online])).toEqual([
      ["host-mini", true],
      ["host-offline", false],
    ]);
    expect(listed[0]!.devices).toHaveLength(1);
    expect(listed[1]!.error).toContain("connection refused");

    const beforeFrameImport = vi.fn(async () => undefined);
    const publish = vi.fn();
    const ctx = {
      db,
      store,
      framesRoot: store.root,
      settings: () => ({ projectPath: "", scheme: "", diffThreshold: 0.01 }),
      beforeFrameImport,
      publish,
      log: vi.fn(),
    } as unknown as Ctx;

    const scope: ThreadScope = {
      projectId: "proj_1",
      hostId: "host-mini",
      checkoutElsewhere: "Checkout is on Scaleway Mini.",
      scope: {
        scopeKey: "scope-remote",
        repoKey: "repo-remote",
        repoKeySource: "project",
        subPath: ".",
        checkoutPath: "/Users/dev/App",
      },
    };

    // Remote capture enforces disk budget and persists frame locally.
    const captured = await bridge.capture(ctx, {
      hostId: "host-mini",
      udid: UDID_1,
      scope,
      label: "remote shot",
    });
    expect(beforeFrameImport).toHaveBeenCalledWith(TINY_JPEG.byteLength);
    expect(captured.summary).toContain("(on Scaleway Mini)");

    // Remote Stills runs on host-mini, imports PNGs into local FrameStore, and cleans up remote staging dir.
    const lookId = await bridge.runStills(ctx, {
      hostId: "host-mini",
      scope,
      device: null,
      odiffPath: null,
      globalThreshold: 0.01,
    });
    const look = getLook(db, lookId);
    expect(look?.status).toBe("ok");
    expect(look?.frameCount).toBe(2);
    expect(listFrames(db, lookId)).toHaveLength(2);
    expect(readBatches).toEqual([["Card_a.png", "Card_b.png"]]);
    expect(cleanupCalls).toHaveLength(1);
  });

  it("enforces host allowlist and user confirmation on remoteSimBoot/Shutdown and routes captureNow", async () => {
    const dir = await makeTempDir();
    const db = createMemoryDb();
    const store = new FrameStore(join(dir, "frames"));
    const remote = {
      listRemoteHosts: vi.fn(async () => [{ id: "host-mini", name: "Scaleway Mini" }]),
      resolveRemoteHost: vi.fn(async (q: string) =>
        q.toLowerCase() === "scaleway mini" || q === "host-mini"
          ? { id: "host-mini", name: "Scaleway Mini" }
          : null,
      ),
      listDevices: vi.fn(async () => [
        {
          hostId: "host-mini",
          name: "Scaleway Mini",
          online: true,
          devices: [
            {
              udid: UDID_1,
              name: "iPhone 17 Pro",
              state: "Booted",
              osVersion: "26.5",
              platform: "iOS" as const,
              family: "iphone" as const,
              isAvailable: true,
              lastBootedAt: null,
            },
          ],
          bootedUdids: [UDID_1],
          error: null,
        },
      ]),
      boot: vi.fn(async () => ({ ok: true, message: "Booted iPhone 17 Pro." })),
      shutdown: vi.fn(async () => ({ ok: true, message: "Shut down iPhone 17 Pro." })),
      capture: vi.fn(async () => ({
        lookId: "lk_remote",
        frameId: "fr_remote",
        identity: "capture:remote",
        relPath: "remote.jpg",
        width: 8,
        height: 16,
        bytes: 17,
        foregroundBundleId: null,
        summary: "iPhone 17 Pro is on the home screen. (on Scaleway Mini)",
      })),
      runStills: vi.fn(),
    };
    const confirmAction = vi.fn(async () => false);
    const scope: ThreadScope = {
      projectId: "proj_1",
      hostId: "host-mini",
      checkoutElsewhere: "Checkout is on Scaleway Mini.",
      scope: {
        scopeKey: "scope-remote",
        repoKey: "repo-remote",
        repoKeySource: "project",
        subPath: ".",
        checkoutPath: "/Users/dev/App",
      },
    };
    const leases = new LeaseRegistry(() => "sim");
    const ctx = {
      pluginId: "xcode",
      db,
      store,
      framesRoot: store.root,
      live: {
        currentDevice: () => null,
        state: () => ({ screen: null }),
        address: () => null,
      },
      driver: { list: vi.fn(async () => []) },
      leases: { acquire: (tid: string | null, udid?: string | null) => leases.acquire(udid ?? "none", tid) },
      scopeForThread: vi.fn(async () => scope),
      scopeForInvocation: vi.fn(async () => scope),
      confirmAction,
      publish: vi.fn(),
      remote,
    } as unknown as Ctx;

    const handlers = makeRpcHandlers(ctx);

    // Unknown host is rejected before prompting.
    await expect(
      handlers.remoteSimBoot({ hostId: "host-evil", udid: UDID_1 }),
    ).rejects.toThrow(/Unknown remote Mac/);
    expect(confirmAction).not.toHaveBeenCalled();

    // Unconfirmed boot & shutdown fail closed.
    await expect(
      handlers.remoteSimBoot({ hostId: "host-mini", udid: UDID_1, threadId: "th_1" }),
    ).rejects.toThrow(/not confirmed/);
    expect(remote.boot).not.toHaveBeenCalled();

    await expect(
      handlers.remoteSimShutdown({ hostId: "host-mini", udid: UDID_1, threadId: "th_1" }),
    ).rejects.toThrow(/not confirmed/);
    expect(remote.shutdown).not.toHaveBeenCalled();

    // Confirmed boot succeeds.
    confirmAction.mockResolvedValueOnce(true);
    const booted = await handlers.remoteSimBoot({ hostId: "host-mini", udid: UDID_1, threadId: "th_1" });
    expect(booted.ok).toBe(true);
    expect(remote.boot).toHaveBeenCalledWith("host-mini", UDID_1);

    // captureNow auto-routes to remote Mac when local live is absent and thread checkout is remote.
    const autoShot = await captureNow(ctx, "auto", undefined, { threadId: "th_1" });
    expect(autoShot.summary).toContain("(on Scaleway Mini)");
    expect(remote.capture).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ hostId: "host-mini", udid: UDID_1, label: "auto" }),
    );

    // captureNow supports explicit host targeting.
    const explicitShot = await captureNow(ctx, "explicit", undefined, {
      host: "Scaleway Mini",
      threadId: "th_1",
    });
    expect(explicitShot.summary).toContain("(on Scaleway Mini)");
  });
});
