import { afterEach, describe, expect, it, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hostContract } from "../src/host/contract.js";
import {
  collectValidatedExportMeta,
  HostSim,
  MAX_REMOTE_SIDECARS_TOTAL_BYTES,
  MAX_STILLS_BATCH_BASE64_BYTES,
} from "../src/host/sim.js";
import { createRemoteSimBridge } from "../src/sim/remote-sim.js";
import { captureNow, makeRpcHandlers } from "../src/sim/rpc.js";
import { makeCaptureTool, makeDriveTool } from "../src/sim/tools.js";
import { makeCli } from "../src/sim/cli.js";
import { LeaseRegistry } from "../src/sim/lease.js";
import { MIGRATIONS, prepareConnection, type Db } from "../src/sim/store.js";
import { FrameStore } from "../src/sim/framestore.js";
import { getLook, getLookMeta, listFrames } from "../src/sim/frames.js";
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

/** Minimal valid JPEG (8x16) whose SOF0 header parses cleanly via `jpegDimensions()`. */
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x08, 0x01, 0x01, 0x11, 0x00, 0xff,
  0xd9,
]);

/** Minimal valid PNG (width x height) whose IHDR parses cleanly via `pngDimensions()`. */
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
    expect(hostContract.simDevices.output.parse(list).devices).toHaveLength(2);
    expect(list.bootedUdids).toEqual([UDID_1]);
    expect(list.installedPlatforms).toEqual(["iOS"]);

    const booted = await sim.boot(UDID_2);
    expect(booted.ok).toBe(true);
    expect(calls.some((c) => c.cmd === "/usr/bin/xcrun" && c.args.join(" ") === `simctl boot ${UDID_2}`)).toBe(true);

    const stopped = await sim.shutdown(UDID_1);
    expect(stopped.ok).toBe(true);
    expect(calls.some((c) => c.cmd === "/usr/bin/xcrun" && c.args.join(" ") === `simctl shutdown ${UDID_1}`)).toBe(true);

    const shot = await sim.capture(UDID_1, 1024);
    expect(hostContract.simCapture.output.parse(shot).deviceName).toBe("iPhone 17 Pro");
    expect(shot.width).toBe(8);
    expect(shot.height).toBe(16);
    expect(Buffer.from(shot.jpegBase64, "base64")).toEqual(TINY_JPEG);

    await expect(sim.capture(UDID_2, 1024)).rejects.toThrow(/not booted/);
  });

  it("runs stillsStart end-to-end against injected Xcode collaborators and satisfies hostContract output schema", async () => {
    const dir = await makeTempDir();
    const repo = join(dir, "repo");
    const dataDir = join(dir, "data");
    const xctestrun = join(dir, "App.xctestrun");
    await mkdir(join(repo, "App.xcodeproj"), { recursive: true });
    await writeFile(xctestrun, "plist-stub");

    let currentEnv: Record<string, string> = {};
    const sim = new HostSim({
      dataDir,
      runCmd: async (_cmd, args) => {
        if (args.includes("devices")) return { code: 0, stdout: SIMCTL_DEVICES_JSON, stderr: "" };
        if (args.includes("runtimes")) return { code: 0, stdout: SIMCTL_RUNTIMES_JSON, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      findCandidates: async () => [{ shape: "xcodeproj", relPath: "App.xcodeproj" }],
      detectProject: async () => ({
        shape: "xcodeproj",
        relPath: "App.xcodeproj",
        schemes: ["App"],
        targets: ["App", "AppPreviewTests"],
        scheme: "App",
        appTarget: "App",
        snapshotTestTarget: "AppPreviewTests",
        summary: "App",
      }),
      findXctestrunFiles: async () => [xctestrun],
      readXctestrun: async () => ({
        AppPreviewTests: { TestHostPath: "/App.app" },
      }),
      writeEnvironment: async (_path, vars) => {
        currentEnv = { ...currentEnv, ...vars };
        return { targets: ["AppPreviewTests"], written: Object.keys(vars) };
      },
      removeEnvironment: async (_path, keys) => {
        for (const k of keys) delete currentEnv[k];
        return [...keys];
      },
      runXcodebuild: async (argv) => {
        if (argv.includes("build-for-testing")) {
          return { ok: true, via: "xcodebuild", exitCode: 0, detail: "", resultBundlePath: "" };
        }
        if (currentEnv.SNAPSHOTS_ALL_IMAGE_NAMES_FILE) {
          await writeFile(currentEnv.SNAPSHOTS_ALL_IMAGE_NAMES_FILE, "Card_a.png\n");
        }
        if (currentEnv.SNAPSHOTS_EXPORT_DIR) {
          await writeFile(join(currentEnv.SNAPSHOTS_EXPORT_DIR, "Card_a.png"), makePngHeader(32, 64));
        }
        return { ok: true, via: "xcodebuild", exitCode: 0, detail: "", resultBundlePath: "" };
      },
      gitHead: async () => ({ commitSha: "a".repeat(80), branch: "b".repeat(300) }),
    });

    const runId = "r1-0123456789abcdef";
    const started = await sim.stillsStart({ runId, root: repo });
    const validated = hostContract.stillsStart.output.parse(started);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.scheme).toBe("App");
      expect(validated.commitSha).toHaveLength(64);
      expect(validated.branch).toHaveLength(256);
      expect(validated.frames).toHaveLength(1);
    }

    // Duplicate runId is refused cleanly instead of mixing stale files.
    const dup = await sim.stillsStart({ runId, root: repo });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.message).toMatch(/already exists/);
  });

  it("refuses symlinked projects, @-prefixed response-file targets, and clamps oversized error text", async () => {
    const dir = await makeTempDir();
    const outside = join(dir, "Outside.xcodeproj");
    const repo = join(dir, "repo");
    await mkdir(outside, { recursive: true });
    await mkdir(repo, { recursive: true });
    await symlink(outside, join(repo, "Link.xcodeproj"));

    const sim = new HostSim({
      dataDir: join(dir, "data"),
      runCmd: async (_cmd, args) => {
        if (args.includes("devices")) return { code: 0, stdout: SIMCTL_DEVICES_JSON, stderr: "" };
        if (args.includes("runtimes")) return { code: 0, stdout: SIMCTL_RUNTIMES_JSON, stderr: "" };
        return { code: 1, stdout: "", stderr: "x".repeat(5000) };
      },
      findCandidates: async () => [{ shape: "xcodeproj", relPath: "Link.xcodeproj" }],
    });

    // Symlink candidate escaping checkout is rejected before detectProject.
    const escaped = await sim.stillsStart({ runId: "r2-0123456789abcdef", root: repo });
    expect(escaped.ok).toBe(false);

    // @-prefixed test target name (response-file injection vector) is rejected.
    await mkdir(join(repo, "Safe.xcodeproj"), { recursive: true });
    const evilTargetSim = new HostSim({
      dataDir: join(dir, "data"),
      findCandidates: async () => [{ shape: "xcodeproj", relPath: "Safe.xcodeproj" }],
      detectProject: async () => ({
        shape: "xcodeproj",
        relPath: "Safe.xcodeproj",
        schemes: ["App"],
        targets: ["@/etc/passwd/PreviewTests"],
        scheme: "App",
        appTarget: "App",
        snapshotTestTarget: "@/etc/passwd/PreviewTests",
        summary: "App",
      }),
    });
    const blocked = await evilTargetSim.stillsStart({ runId: "r3-0123456789abcdef", root: repo });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.message).toMatch(/unsafe snapshot test target/i);

    // Oversized boot stderr is clamped to 2000 chars and satisfies contract.
    const bootFail = await sim.boot(UDID_2);
    expect(bootFail.ok).toBe(false);
    expect(hostContract.simBoot.output.parse(bootFail).message.length).toBeLessThanOrEqual(2000);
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

    await expect(
      sim.stillsReadFrames({ runId, filenames: ["../secret.png"] }),
    ).rejects.toThrow(/Invalid Stills frame filename/);
    await expect(
      sim.stillsReadFrames({ runId, filenames: ["notes.txt"] }),
    ).rejects.toThrow(/Invalid Stills frame filename/);

    const bigChunk = Buffer.concat([makePngHeader(10, 10), Buffer.alloc(1.6 * 1024 * 1024, 1)]);
    await writeFile(join(exportDir, "Big1.png"), bigChunk);
    await writeFile(join(exportDir, "Big2.png"), bigChunk);
    expect(bigChunk.toString("base64").length * 2).toBeGreaterThan(MAX_STILLS_BATCH_BASE64_BYTES);
    await expect(
      sim.stillsReadFrames({ runId, filenames: ["Big1.png", "Big2.png"] }),
    ).rejects.toThrow(/4 MiB transfer budget/);

    expect(await sim.stillsCleanup(runId)).toEqual({ ok: true });
    await expect(sim.stillsReadFrames({ runId, filenames: ["Home.png"] })).rejects.toThrow();
  });

  it("skips symlinks, rejects fake JPEG-as-PNG, and caps cumulative sidecar bytes in collectValidatedExportMeta", async () => {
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

    // A JPEG disguised as .png must be rejected.
    await writeFile(join(exportDir, "Fake.png"), TINY_JPEG);
    await expect(collectValidatedExportMeta(exportDir)).rejects.toThrow(/invalid dimensions/);
    await rm(join(exportDir, "Fake.png"));

    // Cumulative sidecar cap prevents exceeding 8 MiB host RPC payload.
    const bigSidecar = JSON.stringify({ pad: "x".repeat(60_000) });
    const count = Math.ceil(MAX_REMOTE_SIDECARS_TOTAL_BYTES / 60_000) + 5;
    for (let i = 0; i < count; i += 1) {
      const name = `Frame_${String(i).padStart(3, "0")}`;
      await writeFile(join(exportDir, `${name}.png`), makePngHeader(10, 10));
      await writeFile(join(exportDir, `${name}.json`), bigSidecar);
    }
    const capped = await collectValidatedExportMeta(exportDir);
    const totalSidecars = capped.reduce(
      (sum, item) => sum + (item.sidecarJson === null ? 0 : Buffer.byteLength(item.sidecarJson, "utf8")),
      0,
    );
    expect(totalSidecars).toBeLessThanOrEqual(MAX_REMOTE_SIDECARS_TOTAL_BYTES);
    expect(capped.some((item) => item.sidecarJson === null)).toBe(true);
  });
});

describe("createRemoteSimBridge", () => {
  it("caches per-host device probes, passes explicit timeoutMs, and cleans up remote Stills on success and error", async () => {
    const dir = await makeTempDir();
    const db = createMemoryDb();
    const store = new FrameStore(join(dir, "frames"));
    const cleanupCalls: string[] = [];
    const observedTimeouts = new Map<string, number | undefined>();
    const png1 = makePngHeader(100, 200);
    const png2 = makePngHeader(120, 240);
    let simDevicesCalls = 0;

    const hostClient: HostCaller = {
      call: vi.fn(
        async (
          method: string,
          input: Record<string, unknown>,
          opts: { hostId: string; timeoutMs?: number },
        ) => {
          observedTimeouts.set(method, opts.timeoutMs);
          if (method === "simDevices") {
            simDevicesCalls += 1;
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
              scheme: "Demo",
              commitSha: "abcdef1234567",
              branch: "main",
              manifest: ["Card_a.png", "Card_b.png"],
              manifestRan: true,
              frames: [
                {
                  filename: "Card_a.png",
                  width: 100,
                  height: 200,
                  bytes: png1.byteLength,
                  sidecarJson: JSON.stringify({ displayName: "Hero Card" }),
                },
                { filename: "Card_b.png", width: 120, height: 240, bytes: png2.byteLength, sidecarJson: null },
              ],
              error: null,
            };
          }
          if (method === "stillsReadFrames") {
            const names = input.filenames as string[];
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
        },
      ) as unknown as HostCaller["call"],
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

    // First call probes both remote hosts; second call serves from TTL cache.
    const listed = await bridge.listDevices();
    expect(listed.map((m) => [m.hostId, m.online])).toEqual([
      ["host-mini", true],
      ["host-offline", false],
    ]);
    expect(simDevicesCalls).toBe(2);
    await bridge.listDevices();
    expect(simDevicesCalls).toBe(2);

    // Single-host lookup does not touch other hosts even when cache is invalidated.
    bridge.invalidateHostCache();
    const single = await bridge.listHostDevices("host-mini");
    expect(single?.online).toBe(true);
    expect(simDevicesCalls).toBe(3);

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

    const captured = await bridge.capture(ctx, {
      hostId: "host-mini",
      udid: UDID_1,
      scope,
      label: "remote shot",
    });
    expect(beforeFrameImport).toHaveBeenCalledWith(TINY_JPEG.byteLength);
    expect(captured.summary).toContain("(on Scaleway Mini)");

    const lookId = await bridge.runStills(ctx, {
      hostId: "host-mini",
      scope,
      device: null,
      odiffPath: null,
      globalThreshold: 0.01,
    });
    expect(observedTimeouts.get("stillsStart")).toBe(30 * 60_000);
    expect(observedTimeouts.get("simDevices")).toBe(4_000);
    const look = getLook(db, lookId);
    expect(look?.status).toBe("ok");
    expect(look?.frameCount).toBe(2);
    expect(getLookMeta(db, lookId)).toMatchObject({
      machineName: "Scaleway Mini",
      arch: "arm64",
      scheme: "Demo",
    });
    const frames = listFrames(db, lookId);
    expect(frames).toHaveLength(2);
    expect(frames.find((f) => f.relPath === "Card_a.png")?.displayName).toBe("Hero Card");
    expect(cleanupCalls).toHaveLength(1);
  });

  it("enforces host allowlist, confirmation on remoteSimBoot/Shutdown & cross-host CLI shot, and routes captureNow", async () => {
    const dir = await makeTempDir();
    const db = createMemoryDb();
    const store = new FrameStore(join(dir, "frames"));
    const remoteMachine = {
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
    };
    const remote = {
      listRemoteHosts: vi.fn(async () => [{ id: "host-mini", name: "Scaleway Mini" }]),
      resolveRemoteHost: vi.fn(async (q: string) =>
        q.toLowerCase() === "scaleway mini" || q === "host-mini"
          ? { id: "host-mini", name: "Scaleway Mini" }
          : null,
      ),
      listDevices: vi.fn(async () => [remoteMachine]),
      listHostDevices: vi.fn(async (id: string) => (id === "host-mini" ? remoteMachine : null)),
      invalidateHostCache: vi.fn(),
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
      settings: () => ({ allowAgentCapture: true }),
      live: {
        currentDevice: () => ({ udid: UDID_2, name: "Local iPad", osVersion: "26.5" }),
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

    await expect(
      handlers.remoteSimBoot({ hostId: "host-evil", udid: UDID_1 }),
    ).rejects.toThrow(/Unknown remote Mac/);
    expect(confirmAction).not.toHaveBeenCalled();

    await expect(
      handlers.remoteSimBoot({ hostId: "host-mini", udid: UDID_1, threadId: "th_1" }),
    ).rejects.toThrow(/not confirmed/);
    expect(remote.boot).not.toHaveBeenCalled();

    await expect(
      handlers.remoteSimShutdown({ hostId: "host-mini", udid: UDID_1, threadId: "th_1" }),
    ).rejects.toThrow(/not confirmed/);
    expect(remote.shutdown).not.toHaveBeenCalled();

    confirmAction.mockResolvedValueOnce(true);
    const booted = await handlers.remoteSimBoot({ hostId: "host-mini", udid: UDID_1, threadId: "th_1" });
    expect(booted.ok).toBe(true);
    expect(remote.boot).toHaveBeenCalledWith("host-mini", UDID_1);

    // Even when a local simulator is live, a thread whose checkout is on host-mini routes to host-mini.
    const autoShot = await captureNow(ctx, "auto", undefined, { threadId: "th_1" });
    expect(autoShot.summary).toContain("(on Scaleway Mini)");
    expect(remote.listHostDevices).toHaveBeenCalledWith("host-mini", undefined);

    // Cross-host CLI shot requires confirmation when checkout host != target host.
    const localScope: ThreadScope = { ...scope, hostId: "host-local", checkoutElsewhere: null };
    (ctx.scopeForInvocation as ReturnType<typeof vi.fn>).mockResolvedValue(localScope);
    const cli = makeCli(ctx);
    const deniedCross = await cli(["shot", "--host", "Scaleway Mini"], {
      threadId: "th_1",
      cwd: "/Users/dev/App",
    });
    expect(deniedCross.exitCode).toBe(1);
    expect(deniedCross.stderr).toContain("not confirmed");

    confirmAction.mockResolvedValueOnce(true);
    const allowedCross = await cli(["shot", "--host", "Scaleway Mini"], {
      threadId: "th_1",
      cwd: "/Users/dev/App",
    });
    expect(allowedCross.exitCode).toBe(0);
    expect(allowedCross.stdout).toContain("Scaleway Mini");

    // R1: liveCapture and simulator_drive stay local even in a remote-checkout thread.
    (ctx.scopeForInvocation as ReturnType<typeof vi.fn>).mockResolvedValue(scope);
    remote.capture.mockClear();
    await expect(handlers.liveCapture({ threadId: "th_1" })).rejects.toThrow(
      /capture host is not running/,
    );
    expect(remote.capture).not.toHaveBeenCalled();

    const driveTool = makeDriveTool({
      ...ctx,
      live: {
        ...ctx.live,
        requireSocket: () => ({ send: vi.fn() }),
      },
    } as unknown as Ctx);
    const driveRes = await driveTool.execute(
      { steps: [{ kind: "wait", ms: 1 }] },
      { threadId: "th_1", projectId: "proj_1" },
    );
    expect(driveRes.isError).toBe(true);
    expect(remote.capture).not.toHaveBeenCalled();

    // R1: simulator_capture for a remote-checkout thread does not contend with a local simulator lease.
    const localLock = leases.acquire(UDID_2, "thr_other");
    expect(localLock.ok).toBe(true);
    const capTool = makeCaptureTool(ctx, undefined, {
      capture: captureNow,
      encode: vi.fn(async () => null),
    });
    const capRes = await capTool.execute({}, { threadId: "th_1", projectId: "proj_1" });
    expect(capRes.isError).not.toBe(true);
    expect(remote.capture).toHaveBeenCalledTimes(1);
    if (localLock.ok) localLock.release();
  });

  it("isolates caller abort signals across concurrent listDevices probes (R3)", async () => {
    let resolveCall!: (value: unknown) => void;
    const hostClient: HostCaller = {
      call: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveCall = resolve;
          }),
      ) as unknown as HostCaller["call"],
    };
    const bridge = createRemoteSimBridge({
      hostClient,
      listHosts: async () => [
        { id: "host-local", name: "MacBook" },
        { id: "host-mini", name: "Scaleway Mini" },
      ],
      serverHostId: async () => "host-local",
    });

    const controllerA = new AbortController();
    const pA = bridge.listDevices(controllerA.signal);
    const pB = bridge.listDevices();
    controllerA.abort(new Error("caller A cancelled"));

    const resA = await pA;
    expect(resA[0]!.online).toBe(false);

    resolveCall({
      devices: [],
      bootedUdids: [],
      installedPlatforms: ["iOS"],
    });
    const resB = await pB;
    expect(resB[0]!.online).toBe(true);
  });
});
