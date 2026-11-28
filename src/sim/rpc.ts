/**
 * RPC handlers.
 *
 * **Nothing here blocks.** `liveStart` records the intent and returns
 * `{kind: "booting"}` immediately, because a first boot after an Xcode update
 * takes minutes and the panel has a sentence explaining exactly that wait — it
 * cannot show it while the call that would tell it is still open. `doctor`
 * answers from the preflight cache.
 */
import { cleanScopeHints, type Ctx } from "./context.js";
import type { LiveState } from "./live.js";
import {
  DRIVABLE_PLATFORMS,
  findDeviceByNameOrUdid,
  pickDefaultDevice,
  SimctlError,
  type Family,
  type Platform,
  type SimDevice,
} from "./devices.js";
import { pickSimulator, udidFromDestination, type RunDestination } from "./pick.js";

/**
 * How far back the picker looks for a `-destination`.
 *
 * Deep enough that a thread whose last build was this morning still has its
 * answer, shallow enough that the query stays an index scan.
 */
const RECENT_DESTINATION_LIMIT = 200;

/** The newest local tracked build per simulator, keyed by upper-cased UDID. */
export function latestBuildPerDevice(runs: readonly RunDestination[]): Map<string, number> {
  const newest = new Map<string, number>();
  for (const run of runs) {
    if ((run.hostId ?? null) !== null) continue;
    const udid = udidFromDestination(run.destination);
    if (udid === null) continue;
    const seen = newest.get(udid);
    if (seen === undefined || run.startedAt > seen) newest.set(udid, run.startedAt);
  }
  return newest;
}

/** Booted first, then `pickDefaultDevice`'s order, applied repeatedly. */
function rankedAlternatives<T extends { udid: string; booted: boolean }>(
  devices: readonly SimDevice[],
  candidates: readonly T[],
): T[] {
  const order = (pool: T[]): T[] => {
    const remaining = [...pool];
    const out: T[] = [];
    while (remaining.length > 0) {
      const wanted = new Set(remaining.map((device) => device.udid));
      const best = pickDefaultDevice(devices.filter((device) => wanted.has(device.udid)));
      const index = best === null ? 0 : remaining.findIndex((d) => d.udid === best.udid);
      out.push(...remaining.splice(index === -1 ? 0 : index, 1));
    }
    return out;
  };
  return [
    ...order(candidates.filter((device) => device.booted)),
    ...order(candidates.filter((device) => !device.booted)),
  ];
}
import { allLooks, getFrame, recentScopeCaptures, totalBytes, scopeCount } from "./frames.js";
import { checkpoint } from "./store.js";
import { describeUsage } from "./prune.js";
import { formatBytes } from "./format.js";
import { capture, MAX_SETTLE_MS } from "./capture.js";
import { makeStillsHandlers } from "./stills-rpc.js";
import type { Frame } from "./model.js";
import { overallState } from "./preflight.js";
import { detach } from "./safe.js";
import { coordinatesOnly, executeStep, type Step } from "./steps.js";
import type { LiveStreamEvent } from "./hid.js";
import { isUiOptionKey, uiOptions } from "./options.js";
import { LiveStreamStatsStore } from "./live-stream-stats.js";
import { deriveStreamCapability } from "./stream-token.js";
import type { LiveStreamSample } from "./contract.js";

export type LiveStateDto = LiveState & {
  streamUrl: string | null;
  directStreamUrl: string | null;
  showDeviceChrome: boolean;
};

/**
 * The proxied stream — the fallback, and still the only one that always works.
 *
 * Same-origin, so a remote bb panel is not blocked as mixed content,
 * and a viewer on another machine has no loopback to talk to. The
 * panel prefers `directStreamUrlFor` and lands here when that fails, which is
 * exactly the remote case.
 */
export function streamUrlFor(pluginId: string, state: LiveState): string | null {
  if (state.device === null) return null;
  if (state.kind !== "streaming" && state.kind !== "waiting-frame" && state.kind !== "stalled") {
    return null;
  }
  const params = new URLSearchParams({
    udid: state.device.udid,
    // The generation forces a fresh connection after a capture-host restart;
    // without it the browser reuses the dead one and the panel never recovers.
    g: String(state.generation),
  });
  return `/api/v1/plugins/${pluginId}/http/stream?${params.toString()}`;
}

/**
 * The direct stream, straight off the capture host's loopback port.
 *
 * Worth the second auth model: measured, proxying the MJPEG through the bb
 * server cost 1.69s of CPU per 8s of streaming — 79% as much as capturing and
 * JPEG-encoding the frames — and spent all of it on the process every other
 * plugin and the whole UI share. The bytes are identical; the hop was pure
 * copying.
 *
 * It carries a device-bound derivative of `streamToken`, not the master secret
 * or the host-wide stream key, because an `<img>` cannot set a header and this
 * URL therefore lives in the DOM. The capability opens both pixel codecs for
 * this UDID and nothing else — no HID socket, accessibility tree, status, or
 * shutdown. See `authorize` in `sim-host.mjs`.
 *
 * `null` whenever the capture host is not up. The panel treats a non-null value
 * as a *candidate*: it is wrong for every viewer that is not on this machine,
 * and the only honest way to find that out is to try it.
 */
export function directStreamUrlFor(
  state: LiveState,
  address: { port: number; streamToken: string } | null,
): string | null {
  if (address === null || state.device === null) return null;
  if (state.kind !== "streaming" && state.kind !== "waiting-frame" && state.kind !== "stalled") {
    return null;
  }
  const params = new URLSearchParams({
    k: deriveStreamCapability(address.streamToken, state.device.udid),
    g: String(state.generation),
  });
  return `http://127.0.0.1:${address.port}/helper/${state.device.udid}/stream.mjpeg?${params.toString()}`;
}

/**
 * The image route, composed rather than stored.
 *
 * RPC results must be strict JSON and image bytes cannot ride that channel, so
 * the panel gets a URL. The route is exact-match with no path parameters, which
 * is why the identifiers are query parameters — and why the handler resolves
 * them through the database rather than treating either as a path.
 */
export function imageUrl(
  pluginId: string,
  frame: { lookId: string; id: string },
  kind: "frame" | "thumb" | "mask",
): string {
  const params = new URLSearchParams({ look: frame.lookId, frame: frame.id, kind });
  return `/api/v1/plugins/${pluginId}/http/image?${params.toString()}`;
}

export function toFrameDto(pluginId: string, frame: Frame) {
  return {
    id: frame.id,
    lookId: frame.lookId,
    identity: frame.identity,
    source: frame.source,
    displayName: frame.displayName,
    groupName: frame.groupName,
    width: frame.width,
    height: frame.height,
    bytes: frame.bytes,
    foregroundBundleId: frame.foregroundBundleId,
    capturedAt: frame.capturedAt,
    url: imageUrl(pluginId, frame, "frame"),
    thumbUrl: frame.thumbRelPath === null ? null : imageUrl(pluginId, frame, "thumb"),
  };
}

export function toLiveStateDto(ctx: Ctx, state: LiveState): LiveStateDto {
  return {
    ...state,
    streamUrl: streamUrlFor(ctx.pluginId, state),
    directStreamUrl: directStreamUrlFor(state, ctx.live.address()),
    showDeviceChrome: ctx.settings().showDeviceChrome,
  };
}

/**
 * Parse a collector's cached simulator label (`"iOS 26.5"`, `"watchOS 11.2"`,
 * `"tvOS 18.2"`, `"xrOS 2.2"`) into structured platform, family, and bare
 * version for `simPick`'s fallback path.
 */
function parseCachedSimulator(sim: {
  udid: string;
  name: string;
  os: string;
}): SimDevice {
  const os = sim.os.trim();
  let platform: Platform;
  let family: Family;
  if (/^watchos\b/i.test(os) || /watch/i.test(sim.name)) {
    platform = "watchOS";
    family = "watch";
  } else if (/^(?:visionos|xros)\b/i.test(os) || /vision/i.test(sim.name)) {
    platform = "visionOS";
    family = "vision";
  } else if (/^tvos\b/i.test(os) || /apple\s*tv/i.test(sim.name)) {
    platform = "tvOS";
    family = "tv";
  } else if (/^ipados\b/i.test(os) || /ipad/i.test(sim.name)) {
    platform = "iPadOS";
    family = "ipad";
  } else {
    platform = "iOS";
    family = "iphone";
  }
  const osVersion = os.replace(/^(?:iOS|iPadOS|tvOS|watchOS|visionOS|xrOS)\s+/i, "");
  return {
    udid: sim.udid,
    name: sim.name,
    state: "Booted",
    runtimeId: "",
    osVersion,
    platform,
    family,
    isAvailable: true,
    lastBootedAt: null,
  };
}

export function makeRpcHandlers(ctx: Ctx, liveStreamStats = new LiveStreamStatsStore()) {
  // Hold the panel lease across an active pointer/pinch gesture (begin -> end)
  // so an agent cannot interleave taps mid-drag. Bounded by `LEASE_TTL_MS` in
  // `LeaseRegistry` so a disconnected panel can never wedge the device.
  let panelGestureLease: { udid: string; release: () => void } | null = null;
  const releasePanelGesture = (): void => {
    const held = panelGestureLease;
    panelGestureLease = null;
    held?.release();
  };

  const confirmHintsFor = async (hints: {
    threadId?: string | null;
    projectId?: string | null;
  }) => ({
    threadId: hints.threadId,
    projectId:
      hints.projectId ??
      (hints.threadId == null ? (await ctx.scopeForThread(null))?.projectId ?? null : null),
  });

  const requireRemoteHost = async (hostId: string) => {
    if (ctx.remote === undefined) {
      throw new Error("Remote Mac simulators are not available on this server.");
    }
    const hosts = await ctx.remote.listRemoteHosts();
    const target = hosts.find((entry) => entry.id === hostId);
    if (target === undefined) {
      throw new Error(`Unknown remote Mac "${hostId}".`);
    }
    return { remote: ctx.remote, target };
  };

  return {
    ...makeStillsHandlers(ctx),
    async doctor({
      refresh,
      threadId,
      projectId,
    }: {
      refresh?: boolean;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      const preflight = refresh === true ? await ctx.refreshPreflight() : await ctx.preflight();
      // A nav panel owns a route rather than a thread, so omitting both hints
      // resolves the default project's checkout. Passing `threadId`/`projectId`
      // from a thread-scoped view checks that checkout's host instead.
      const scope = await ctx.scopeForInvocation(cleanScopeHints({ threadId, projectId }));
      return {
        probes: preflight.probes.map((probe) => ({
          id: probe.id,
          label: probe.label,
          state: probe.state,
          detail: probe.detail,
          value: probe.value ?? null,
        })),
        overall: overallState(preflight.probes),
        diskBytes: totalBytes(ctx.db),
        scopeCount: scopeCount(ctx.db),
        checkoutElsewhere: scope?.checkoutElsewhere ?? null,
        checkedAt: preflight.checkedAt,
      };
    },

    /**
     * Which simulator this thread means. See `src/sim/pick.ts` for the ranking.
     *
     * A failed `simctl list` answers `device: null` rather than throwing: the
     * thread panel's whole job is to show *something* useful beside a
     * conversation, and an empty panel with a sentence beats an error boundary.
     */
    async simPick({ threadId }: { threadId: string | null }) {
      let devices: Awaited<ReturnType<Ctx["live"]["devices"]>>["devices"] = [];
      let booted: string[] = [];
      try {
        const result = await ctx.live.devices();
        devices = result.devices;
        booted = result.bootedUdids;
      } catch {
        // Fall back to the tracker's cached booted simulator snapshot when a
        // transient `simctl list` fails under load.
        const cachedBooted = ctx.bootedSimulators?.() ?? [];
        if (cachedBooted.length === 0) {
          return { device: null, booted: false, reason: null, because: null, alternatives: [] };
        }
        devices = cachedBooted.map(parseCachedSimulator);
        booted = cachedBooted.map((sim) => sim.udid);
      }

      const bootedSet = new Set(booted);
      const candidates = devices
        .filter((device) => DRIVABLE_PLATFORMS.includes(device.platform))
        .map((device) => ({
          udid: device.udid,
          name: device.name,
          osVersion: device.osVersion,
          booted: bootedSet.has(device.udid),
          isAvailable: device.isAvailable,
        }));

      const live = ctx.live.state();
      const picked = pickSimulator({
        candidates,
        runs: ctx.recentDestinations(RECENT_DESTINATION_LIMIT),
        threadId,
        projectId: (await ctx.scopeForInvocation({ threadId: threadId ?? undefined }))?.projectId ?? null,
        // Local simulator picking must only consult builds targeting this Mac.
        hostId: null,
        mirroring: live.device?.udid ?? null,
        // Ranked on the real `SimDevice` rows, not on reconstructed ones:
        // `pickDefaultDevice` sorts by OS version, model number and tier, and
        // a rebuilt row loses the fields it reads.
        rank: (pool) => {
          const wanted = new Set(pool.map((device) => device.udid));
          const best = pickDefaultDevice(devices.filter((device) => wanted.has(device.udid)));
          return best === null
            ? null
            : (pool.find((device) => device.udid === best.udid) ?? null);
        },
      });

      return {
        device:
          picked === null
            ? null
            : {
                udid: picked.device.udid,
                name: picked.device.name,
                osVersion: picked.device.osVersion,
              },
        booted: picked?.device.booted ?? false,
        reason: picked?.reason ?? null,
        because: picked?.because ?? null,
        // Ranked, not listed. A Mac that has been running agents for a week
        // has fifty simulators, most of them named after a branch, and an
        // unordered dropdown of those is not a control anyone can use. Booted
        // ones first — they are the ones with something on screen — then the
        // same ordering the device list uses.
        alternatives: rankedAlternatives(devices, candidates).map((device) => ({
          udid: device.udid,
          name: device.name,
          osVersion: device.osVersion,
        })),
      };
    },

    async devices() {
      const [machines, localRes, remoteRes] = await Promise.all([
        ctx.machines(),
        ctx.live.devices().then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        ctx.remote
          ? ctx.remote.listDevices().catch(() => [])
          : Promise.resolve([]),
      ]);
      if (localRes.ok) {
        const result = localRes.value;
        // The tracker half already parses `-destination` off every xcodebuild
        // it sees; folding it in here is what makes "recently used" mean "the
        // device your work ran on", not merely "a device that was booted".
        const lastBuilt = latestBuildPerDevice(ctx.recentDestinations(RECENT_DESTINATION_LIMIT));
        return {
          devices: result.devices.map((device) => ({
            udid: device.udid,
            name: device.name,
            state: device.state,
            osVersion: device.osVersion,
            platform: device.platform,
            family: device.family,
            isAvailable: device.isAvailable,
            lastBootedAt: device.lastBootedAt,
            lastBuiltAt: lastBuilt.get(device.udid.toUpperCase()) ?? null,
          })),
          bootedUdids: result.bootedUdids,
          suggested: result.suggested,
          hasDrivableRuntime: result.hasDrivableRuntime,
          installedPlatforms: result.installedPlatforms,
          machine: machines.current,
          otherMachines: machines.others,
          remoteMachines: remoteRes,
          error: null,
        };
      }
      const error = localRes.error;
      // A failed `simctl list` is not "no devices exist". Saying so to
      // someone with twelve simulators is how a tool loses trust in one
      // screen.
      return {
        devices: [],
        bootedUdids: [],
        suggested: null,
        hasDrivableRuntime: false,
        installedPlatforms: [],
        machine: machines.current,
        otherMachines: machines.others,
        remoteMachines: remoteRes,
        error:
          error instanceof SimctlError
            ? `Xcode Simulators could not ask about simulators — ${error.message}`
            : "Xcode Simulators could not ask about simulators — `xcrun simctl list` failed.",
      };
    },

    async liveState({ reportStall, stallCleared }: { reportStall?: boolean; stallCleared?: boolean }) {
      const state =
        reportStall === true
          ? await ctx.live.reportStall()
          : stallCleared === true
            ? await ctx.live.clearStall()
            : ctx.live.state();
      // A panel asking for state is the event that refreshes the foreground
      // app. Nothing here waits for it: when the answer changes, the realtime
      // signal brings the panel back for it.
      ctx.live.noteStateRead();
      return toLiveStateDto(ctx, state);
    },

    liveStreamStats({
      sample,
      deviceUdid,
      hostGeneration,
    }: {
      sample?: LiveStreamSample;
      deviceUdid?: string;
      hostGeneration?: number;
    }) {
      if (sample !== undefined) return liveStreamStats.write(sample);
      return liveStreamStats.read({
        ...(deviceUdid === undefined ? {} : { deviceUdid }),
        ...(hostGeneration === undefined ? {} : { hostGeneration }),
      });
    },

    async liveStart({ device }: { device?: string }) {
      const state = await ctx.live.start(device ?? null);
      return toLiveStateDto(ctx, state);
    },

    async liveStop({
      erase,
      shutdown,
      threadId,
      projectId,
    }: {
      erase?: string;
      shutdown?: string;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      if (erase !== undefined) {
        const target = ctx.live.currentDevice();
        if (target === null || target.udid !== erase) {
          throw new Error("Only the simulator currently shown in the panel can be erased.");
        }
        const approved = await ctx.confirmAction(await confirmHintsFor({ threadId, projectId }), {
          title: "Erase this simulator?",
          facts: [
            `Every app, login, and setting on ${target.name} (${target.udid}) will be deleted.`,
            "This cannot be undone, and the simulator shuts down while it happens.",
          ],
          confirmLabel: "Erase permanently",
        });
        if (!approved) throw new Error("Erase was not confirmed.");
        releasePanelGesture();
        ctx.recordings?.onDeviceStopped(erase, ctx.live.address());
        await ctx.live.erase(erase);
      } else if (shutdown !== undefined) {
        const target = ctx.live.currentDevice();
        if (target === null || target.udid !== shutdown) {
          throw new Error("Only the simulator currently shown in the panel can be shut down.");
        }
        const approved = await ctx.confirmAction(await confirmHintsFor({ threadId, projectId }), {
          title: "Shut down this simulator?",
          facts: [`The running simulator ${target.name} (${target.udid}) and its active streams will stop.`],
          confirmLabel: "Shut down",
        });
        if (!approved) throw new Error("Shutdown was not confirmed.");
        releasePanelGesture();
        ctx.recordings?.onDeviceStopped(shutdown, ctx.live.address());
        await ctx.live.shutdown(shutdown);
      } else {
        releasePanelGesture();
        ctx.recordings?.onDeviceStopped(undefined, ctx.live.address());
        await ctx.live.stop();
      }
      return toLiveStateDto(ctx, ctx.live.state());
    },

    async liveCapture({
      label,
      settleMs,
      threadId,
      projectId,
    }: {
      label?: string;
      settleMs?: number;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      const udid = ctx.live.currentDevice()?.udid ?? null;
      const lease = ctx.leases.acquire(null, udid);
      if (!lease.ok) throw new Error(lease.reason);
      try {
        const result = await captureNow(ctx, label ?? null, settleMs, {
          threadId,
          projectId,
          ...(udid === null ? {} : { udid }),
          localOnly: true,
        });
        const frame = getFrame(ctx.db, result.frameId);
        if (frame === null) throw new Error("The capture was written but could not be read back.");
        ctx.publish("look");
        return { frame: toFrameDto(ctx.pluginId, frame), summary: result.summary };
      } finally {
        lease.release();
      }
    },

    async liveFrames({
      limit,
      threadId,
      projectId,
    }: {
      limit?: number;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      const scope = await ctx.scopeForInvocation(cleanScopeHints({ threadId, projectId }));
      if (scope === null) return { frames: [] };
      const device = ctx.live.currentDevice();
      const frames = recentScopeCaptures(
        ctx.db,
        scope.scope.scopeKey,
        device?.udid ?? null,
        limit ?? 12,
      );
      return { frames: frames.map((frame) => toFrameDto(ctx.pluginId, frame)) };
    },

    liveRecordStatus() {
      if (ctx.recordings === undefined) {
        return { recording: false, udid: null, deviceName: null, startedAt: null, last: null };
      }
      return ctx.recordings.status();
    },

    async liveRecordStart({
      codec,
      fps,
      threadId,
    }: {
      codec?: "h264" | "hevc";
      fps?: number;
      threadId?: string | null;
    }) {
      if (ctx.recordings === undefined) {
        throw new Error("Simulator video recording is not available on this server.");
      }
      const device = ctx.live.currentDevice();
      if (device === null) throw new Error("No simulator is running.");
      const address = ctx.live.address();
      if (address === null) throw new Error("The capture host is not running.");
      const lease = ctx.leases.acquire(threadId ?? null, device.udid);
      if (!lease.ok) throw new Error(lease.reason);
      try {
        return await ctx.recordings.start(address, device, {
          ...(codec === undefined ? {} : { codec }),
          ...(fps === undefined ? {} : { fps }),
        });
      } finally {
        lease.release();
      }
    },

    async liveRecordStop(input?: { threadId?: string | null } | null) {
      if (ctx.recordings === undefined) {
        throw new Error("Simulator video recording is not available on this server.");
      }
      const udid = ctx.recordings.status().udid ?? ctx.live.currentDevice()?.udid ?? null;
      const lease = ctx.leases.acquire(input?.threadId ?? null, udid);
      if (!lease.ok) throw new Error(lease.reason);
      try {
        const address = ctx.live.address();
        return await ctx.recordings.stop(address);
      } finally {
        lease.release();
      }
    },

    async remoteSimBoot({
      hostId,
      udid,
      threadId,
      projectId,
    }: {
      hostId: string;
      udid: string;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      const { remote, target } = await requireRemoteHost(hostId);
      const approved = await ctx.confirmAction(await confirmHintsFor({ threadId, projectId }), {
        title: `Boot simulator on ${target.name}?`,
        facts: [`Machine: ${target.name}`, `Simulator UDID: ${udid}`],
        confirmLabel: "Boot simulator",
      });
      if (!approved) throw new Error("Remote simulator boot was not confirmed.");
      const result = await remote.boot(target.id, udid);
      ctx.publish("live");
      return result;
    },

    async remoteSimShutdown({
      hostId,
      udid,
      threadId,
      projectId,
    }: {
      hostId: string;
      udid: string;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      const { remote, target } = await requireRemoteHost(hostId);
      const approved = await ctx.confirmAction(await confirmHintsFor({ threadId, projectId }), {
        title: `Shut down simulator on ${target.name}?`,
        facts: [`Machine: ${target.name}`, `Simulator UDID: ${udid}`],
        confirmLabel: "Shut down",
      });
      if (!approved) throw new Error("Remote simulator shutdown was not confirmed.");
      const result = await remote.shutdown(target.id, udid);
      ctx.publish("live");
      return result;
    },

    async remoteSimCapture({
      hostId,
      udid,
      label,
      threadId,
      projectId,
    }: {
      hostId: string;
      udid: string;
      label?: string;
      threadId?: string | null;
      projectId?: string | null;
    }) {
      const { remote, target } = await requireRemoteHost(hostId);
      const scope = await ctx.scopeForInvocation(cleanScopeHints({ threadId, projectId }));
      if (scope === null) {
        throw new Error("Xcode Simulators could not work out which project this is.");
      }
      const lease = ctx.leases.acquire(threadId ?? null, `remote:${target.id}:${udid}`);
      if (!lease.ok) throw new Error(lease.reason);
      try {
        const result = await remote.capture(ctx, {
          hostId: target.id,
          udid,
          scope,
          label: label ?? null,
        });
        const frame = getFrame(ctx.db, result.frameId);
        if (frame === null) throw new Error("The capture was written but could not be read back.");
        ctx.publish("look");
        return { frame: toFrameDto(ctx.pluginId, frame), summary: result.summary };
      } finally {
        lease.release();
      }
    },

    async purgePreview() {
      const looks = allLooks(ctx.db);
      const recordingBytes = (await ctx.recordings?.totalBytes()) ?? 0;
      const bytes = totalBytes(ctx.db) + recordingBytes;
      const scopes = scopeCount(ctx.db);
      return {
        looks: looks.length,
        bytes,
        scopes,
        sentence: describeUsage(bytes, scopes, formatBytes),
      };
    },

    async purgeApply(hints: { threadId?: string | null; projectId?: string | null }) {
      const approved = await ctx.confirmAction(await confirmHintsFor(hints), {
        title: "Remove every stored simulator frame?",
        facts: [
          "All captured frames, recordings, preview runs, baselines, and their database records will be removed.",
          "This cannot be undone.",
        ],
        confirmLabel: "Remove all stored frames",
      });
      if (!approved) throw new Error("Purge was not confirmed.");
      const looks = allLooks(ctx.db);
      const recordingBytes = (await ctx.recordings?.removeAll()) ?? 0;
      const bytes = totalBytes(ctx.db) + recordingBytes;
      await ctx.store.removeAll();
      // Everything, including the tombstones: purge is the uninstall path, and
      // half-removing someone's data is worse than not offering to.
      ctx.db.prepare("DELETE FROM looks").run();
      checkpoint(ctx.db);
      ctx.publish("look");
      return { looks: looks.length, bytes };
    },

    async liveInput({ step }: { step: Step }) {
      const lease = ctx.leases.acquire(null);
      if (!lease.ok) throw new Error(lease.reason);
      try {
        const socket = ctx.live.requireSocket();
        const result = await executeStep(socket, step, coordinatesOnly, {
          pasteText: (text) => ctx.live.pasteText(text),
        });
        // A tap can move the foreground app, and the meta line under the frame
        // claims to say which one is there.
        if (step.kind === "tap" || step.kind === "button") {
          detach(
            () => ctx.live.pollForeground().then(() => undefined),
            () => {
              // The accessibility service warms up after the device does.
            },
          );
        }
        return { log: result.log, dropped: result.dropped };
      } finally {
        lease.release();
      }
    },

    async liveTouch({ phase, x, y }: { phase: "begin" | "move" | "end"; x: number; y: number }) {
      const udid = ctx.live.currentDevice()?.udid ?? "none";
      if (panelGestureLease !== null && panelGestureLease.udid !== udid) {
        releasePanelGesture();
      }
      const lease = ctx.leases.acquire(null, udid);
      if (!lease.ok) return { ok: false };
      if (phase === "begin") {
        // Hold across the full gesture (begin -> move -> end), releasing any
        // prior unclosed panel gesture handle while keeping the new lease held.
        releasePanelGesture();
        panelGestureLease = { udid, release: lease.release };
      }
      let ok = false;
      try {
        ok = ctx.live.touch(phase, x, y);
        // A finger coming up can move the foreground app, and the meta line
        // claims to say which one is there. Once per gesture end — never per
        // move, or the probe would run at display rate.
        if (phase === "end") {
          detach(
            () => ctx.live.pollForeground().then(() => undefined),
            () => {
              // The accessibility service warms up after the device does.
            },
          );
        }
        return { ok };
      } finally {
        if (phase === "begin") {
          if (!ok) releasePanelGesture();
        } else {
          lease.release();
          if (phase === "end") releasePanelGesture();
        }
      }
    },

    async uiOptions() {
      return { options: uiOptions(await ctx.rawSettings()) };
    },

    async uiOptionSet({ key, value }: { key: string; value: boolean }) {
      // The allowlist is the security boundary: this route is reachable by any
      // same-user local caller, so only presentation may live behind it.
      if (!isUiOptionKey(key)) {
        throw new Error(`"${key}" is not a toggle this menu owns. Use the plugin's settings screen.`);
      }
      await ctx.writeSetting(key, value);
      return { options: uiOptions(await ctx.rawSettings()) };
    },

    async liveStream({ events }: { events: LiveStreamEvent[] }) {
      const udid = ctx.live.currentDevice()?.udid ?? "none";
      if (panelGestureLease !== null && panelGestureLease.udid !== udid) {
        releasePanelGesture();
      }
      const lease = ctx.leases.acquire(null, udid);
      if (!lease.ok) return { ok: false };
      let gestureActive = panelGestureLease !== null;
      let sawEnd = false;
      for (const event of events) {
        if (event.kind === "scroll") continue;
        if (event.phase === "begin") gestureActive = true;
        else if (event.phase === "end") {
          gestureActive = false;
          sawEnd = true;
        }
      }
      let ok = false;
      try {
        ok = ctx.live.stream(events);
        // Same probe, same discipline: once per batch that lifts a finger,
        // never per move.
        if (ok && sawEnd) {
          detach(
            () => ctx.live.pollForeground().then(() => undefined),
            () => {
              // The accessibility service warms up after the device does.
            },
          );
        }
        return { ok };
      } finally {
        if (ok && gestureActive) {
          if (panelGestureLease === null) {
            panelGestureLease = { udid, release: lease.release };
          } else {
            // Existing panelGestureLease already holds depth=1; drop the re-entrant hold.
            lease.release();
          }
        } else {
          lease.release();
          if (!gestureActive) releasePanelGesture();
        }
      }
    },
  };
}


/**
 * Capture, with the context the store needs assembled in one place.
 *
 * Shared by the RPC handler, the agent tool and `bb xcode sim shot`, so a frame taken
 * three ways is one frame taken one way.
 */
export interface CaptureNowOptions {
  threadId?: string | null;
  projectId?: string | null;
  cwd?: string | null;
  udid?: string | null;
  /** Target an enrolled remote Mac by name or host id over `bb.host`. */
  host?: string | null;
  /** Constrain capture to the local Mac (used by liveCapture and simulator_drive). */
  localOnly?: boolean;
  signal?: AbortSignal;
}

async function waitSettle(settleMs?: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Capture aborted.");
  const settle = Math.min(MAX_SETTLE_MS, Math.max(0, settleMs ?? 0));
  if (settle <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Capture aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, settle);
    timer.unref?.();
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function resolveRemoteCaptureUdid(
  ctx: Ctx,
  hostId: string,
  hostName: string,
  wanted: string,
  signal?: AbortSignal,
): Promise<string> {
  if (ctx.remote === undefined) {
    throw new Error("Remote Mac simulators are not available on this server.");
  }
  const machine = await ctx.remote.listHostDevices(hostId, signal);
  if (machine === null || !machine.online) {
    throw new Error(`${hostName} is offline or unavailable.`);
  }
  const lowered = wanted.trim().toLowerCase();
  const bootedFirst = [...machine.devices].sort((a, b) => {
    const ab = a.state === "Booted" ? 0 : 1;
    const bb = b.state === "Booted" ? 0 : 1;
    if (ab !== bb) return ab - bb;
    return b.osVersion.localeCompare(a.osVersion, undefined, { numeric: true });
  });
  if (lowered !== "") {
    const matched =
      bootedFirst.find((d) => d.udid.toLowerCase() === lowered) ??
      bootedFirst.find((d) => d.name.toLowerCase() === lowered) ??
      bootedFirst.find((d) => d.name.toLowerCase().includes(lowered));
    if (matched === undefined) {
      throw new Error(`No simulator matched "${wanted}" on ${hostName}.`);
    }
    if (matched.state !== "Booted") {
      throw new Error(`${matched.name} on ${hostName} is not booted.`);
    }
    return matched.udid;
  }
  const booted = bootedFirst.filter((d) => d.state === "Booted");
  if (booted.length === 0) {
    throw new Error(`No simulator is booted on ${hostName}.`);
  }
  return booted[0]!.udid;
}

async function captureOnRemoteHost(
  ctx: Ctx,
  target: { id: string; name: string },
  scope: NonNullable<Awaited<ReturnType<Ctx["scopeForInvocation"]>>>,
  wanted: string,
  label: string | null,
  settleMs: number | undefined,
  options?: CaptureNowOptions,
): Promise<Awaited<ReturnType<typeof capture>>> {
  if (ctx.remote === undefined) {
    throw new Error("Remote Mac simulators are not available on this server.");
  }
  const remoteUdid = await resolveRemoteCaptureUdid(
    ctx,
    target.id,
    target.name,
    wanted,
    options?.signal,
  );
  const lease = ctx.leases.acquire(options?.threadId ?? null, `remote:${target.id}:${remoteUdid}`);
  if (!lease.ok) throw new Error(lease.reason);
  try {
    await waitSettle(settleMs, options?.signal);
    return await ctx.remote.capture(ctx, {
      hostId: target.id,
      udid: remoteUdid,
      scope,
      label,
      signal: options?.signal,
    });
  } finally {
    lease.release();
  }
}

export async function captureNow(
  ctx: Ctx,
  label: string | null,
  settleMs?: number,
  options?: CaptureNowOptions,
): Promise<Awaited<ReturnType<typeof capture>>> {
  const wanted = options?.udid?.trim() ?? "";
  const explicitHost = options?.host?.trim() ?? "";

  if (explicitHost !== "") {
    if (ctx.remote === undefined) {
      throw new Error("Remote Mac simulators are not available on this server.");
    }
    const target = await ctx.remote.resolveRemoteHost(explicitHost);
    if (target === null) {
      throw new Error(`No enrolled remote Mac matched "${explicitHost}".`);
    }
    const scope = await ctx.scopeForInvocation(
      cleanScopeHints({
        threadId: options?.threadId,
        projectId: options?.projectId,
        cwd: options?.cwd,
      }),
    );
    if (scope === null) {
      throw new Error("Xcode Simulators could not work out which project this is.");
    }
    return captureOnRemoteHost(ctx, target, scope, wanted, label, settleMs, options);
  }

  let cachedScope: Awaited<ReturnType<Ctx["scopeForInvocation"]>> | undefined;
  const getScope = async () => {
    if (cachedScope === undefined) {
      cachedScope = await ctx.scopeForInvocation(
        cleanScopeHints({
          threadId: options?.threadId,
          projectId: options?.projectId,
          cwd: options?.cwd,
        }),
      );
    }
    return cachedScope;
  };
  if (ctx.remote !== undefined && options?.localOnly !== true) {
    const scope = await getScope();
    if (scope !== null && scope.checkoutElsewhere !== null && scope.hostId != null) {
      const target = (await ctx.remote.listRemoteHosts()).find((h) => h.id === scope.hostId);
      if (target !== undefined) {
        return captureOnRemoteHost(ctx, target, scope, wanted, label, settleMs, options);
      }
    }
  }

  const current = ctx.live.currentDevice();
  let device = current;
  let screen = ctx.live.state().screen;

  if (wanted !== "") {
    if (current !== null && current.udid.toLowerCase() === wanted.toLowerCase()) {
      device = current;
    } else {
      const devices = await ctx.driver.list(options?.signal);
      const matched = findDeviceByNameOrUdid(devices, wanted);
      if (matched === null) {
        throw new Error(`No simulator matched "${wanted}".`);
      }
      if (matched.state !== "Booted") {
        throw new Error(`${matched.name} is not booted.`);
      }
      device = { udid: matched.udid, name: matched.name, osVersion: matched.osVersion };
      screen = null;
    }
  }

  if (device === null) throw new Error("No simulator is running.");
  const address = ctx.live.address();
  if (address === null) throw new Error("The capture host is not running.");
  const scope = await getScope();
  if (scope === null) {
    throw new Error("Xcode Simulators could not work out which project this is.");
  }
  const head =
    scope.checkoutElsewhere !== null
      ? { commitSha: null, branch: null }
      : await ctx.gitHead(scope.scope.checkoutPath);
  return capture({
    db: ctx.db,
    store: ctx.store,
    address,
    device,
    scopeKey: scope.scope.scopeKey,
    projectId: scope.projectId,
    commitSha: head.commitSha,
    branch: head.branch,
    screen,
    label,
    settleMs,
    signal: options?.signal,
    now: Date.now,
  });
}
