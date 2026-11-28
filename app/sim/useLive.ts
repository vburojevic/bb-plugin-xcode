/**
 * The Live data store.
 *
 * **Module-level, not per component.** The panel header and the panel body are
 * separate React trees — the host renders `headerContent` inside its own title
 * bar — and a split view mounts the body twice. A hook that fetched per
 * instance would turn one realtime ping into N round trips against a `simctl`
 * that takes hundreds of milliseconds. The fact is fetched once and shared.
 *
 * Storm control on top of that: one request in flight with a single queued
 * follow-up, and on error the durable state stays on screen rather than
 * blanking. A panel that flashes "No simulator is running" during a reconnect
 * has told the user something false.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useBbContext, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../src/sim/wire";
import type { LiveStreamSample } from "../../src/sim/contract.js";
import type { Step } from "../../src/sim/steps.js";
import { TouchChannel, type StreamEvent } from "./touch-channel";
import { VisibleReattachGate } from "./reconnect-policy";

export interface LiveState {
  kind:
    | "unsupported"
    | "intel-blocked"
    | "intel-failed"
    | "no-runtimes"
    | "simctl-failed"
    | "idle"
    | "booting"
    | "boot-failed"
    | "waiting-frame"
    | "streaming"
    | "stalled"
    | "host-restarted"
    | "erasing"
    | "dead";
  device: { udid: string; name: string; osVersion: string } | null;
  screen: { width: number; height: number; orientation: string } | null;
  foregroundBundleId: string | null;
  reason: string | null;
  crashes: number;
  slowBoot: boolean;
  streamUrl: string | null;
  /** Loopback and token-scoped; only right for a viewer on this machine. */
  directStreamUrl: string | null;
  generation: number;
  showDeviceChrome: boolean;
}

export interface CapturedFrame {
  id: string;
  lookId: string;
  identity: string;
  source: "preview" | "capture";
  displayName: string;
  groupName: string;
  width: number;
  height: number;
  bytes: number;
  foregroundBundleId: string | null;
  capturedAt: number;
  url: string;
  thumbUrl: string | null;
}

export interface RemoteSimDevice {
  udid: string;
  name: string;
  state: string;
  osVersion: string;
  platform: string;
  family: string;
  isAvailable: boolean;
  lastBootedAt: number | null;
}

export interface RemoteMachineDevices {
  hostId: string;
  name: string;
  online: boolean;
  devices: RemoteSimDevice[];
  bootedUdids: string[];
  error: string | null;
}

export interface DeviceList {
  devices: Array<{
    udid: string;
    name: string;
    state: string;
    osVersion: string;
    platform: string;
    /** The hardware family, for the picker's icon: iphone, ipad, tv, … */
    family: string;
    isAvailable: boolean;
    /** When simctl last booted it, or `null` for a device never booted. */
    lastBootedAt: number | null;
    /** When a tracked build last targeted it, or `null`. */
    lastBuiltAt: number | null;
  }>;
  bootedUdids: string[];
  suggested: { udid: string; name: string; osVersion: string } | null;
  hasDrivableRuntime: boolean;
  installedPlatforms: string[];
  /** The machine the simulators run on; other enrolled machines are named only. */
  machine: string | null;
  otherMachines: string[];
  /** Simulators on enrolled remote Macs over authenticated `bb.host` RPC. */
  remoteMachines?: RemoteMachineDevices[];
  error: string | null;
}

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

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

export interface RecordingState {
  recording: boolean;
  udid: string | null;
  deviceName: string | null;
  startedAt: number | null;
  last: SavedRecording | null;
}

interface Snapshot {
  state: LiveState | null;
  devices: DeviceList | null;
  frames: CapturedFrame[];
  recording: RecordingState | null;
  error: string | null;
  isLoading: boolean;
}

const EMPTY: Snapshot = {
  state: null,
  devices: null,
  frames: [],
  recording: null,
  error: null,
  isLoading: true,
};

type ScopeHints = { threadId: string | null; projectId: string | null };

let snapshot: Snapshot = EMPTY;
const listeners = new Set<() => void>();
let rpc: Rpc | null = null;
const mountedScopes = new Map<symbol, ScopeHints>();
let inFlight = false;
let queued = false;
let devicesInFlight = false;
let devicesQueued = false;
let requestSeq = 0;
let mutationSeq = 0;
let lastScopeKey = "";

function activeScopeHints(): ScopeHints {
  let latestScoped: ScopeHints | null = null;
  for (const scope of mountedScopes.values()) {
    if (scope.threadId !== null || scope.projectId !== null) latestScoped = scope;
  }
  return latestScoped ?? { threadId: null, projectId: null };
}

function scopeKeyOf(scope: ScopeHints): string {
  return `${scope.threadId ?? ""}|${scope.projectId ?? ""}`;
}

/**
 * The one live-input pipe.
 *
 * Module-level for the same reason the store is: the nav panel and a thread
 * panel are separate React trees over one device, and two channels would
 * interleave their frames. The channel reads the current client lazily, so a
 * reconnect swaps transports without a drag in flight noticing.
 */
let touches: TouchChannel | null = null;

function touchChannel(): TouchChannel {
  touches ??= new TouchChannel((events) => {
    const client = rpc;
    if (client === null) return Promise.resolve();
    return client.call("liveStream", { events });
  });
  return touches;
}

/**
 * Discrete steps, serialized.
 *
 * RPC is per-call HTTP with no ordering between concurrent calls, and a step
 * is not commutative: two quick keystrokes fired as parallel POSTs could land
 * on the device as "ih". One in flight at a time keeps what you typed in the
 * order you typed it, and gestures already queue server-side anyway. The
 * chain never poisons — a failed step rejects to its own caller and the next
 * step starts clean.
 */
let stepChain: Promise<unknown> = Promise.resolve();
const visibleReattach = new VisibleReattachGate();
const visibleLivePanels = new Set<symbol>();

/**
 * Re-attach a parked capture host only when at least one `LivePanel` is
 * mounted and visible. Tracking mounted panels in a set prevents a hidden
 * `ThreadSimulator` tab from clearing the deduplication gate for a visible
 * `SimulatorsPanel` (and vice versa), while stopping Stills/Doctor tabs from
 * waking the capture host every 15 seconds.
 */
export function syncLivePanelVisibility(
  panelToken: symbol,
  state: LiveState | null,
  visible: boolean,
  onReattach: (udid: string) => Promise<unknown>,
): void {
  if (visible) visibleLivePanels.add(panelToken);
  else visibleLivePanels.delete(panelToken);
  visibleReattach.update(state, visibleLivePanels.size > 0, onReattach);
}

export function clearLivePanelVisibility(panelToken: symbol, state: LiveState | null): void {
  visibleLivePanels.delete(panelToken);
  if (visibleLivePanels.size === 0) {
    visibleReattach.update(state, false, () => Promise.resolve());
  }
}

/**
 * Telemetry is diagnostic and lossy. The stream must never wait for its own
 * status report, and a plugin reload must not turn one missed sample into a
 * detached rejection in the renderer.
 */
export function submitLiveStreamSample(sample: LiveStreamSample): void {
  const client = rpc;
  if (client === null) return;
  void client.call("liveStreamStats", { sample }).catch(() => {
    // Thirty paints later — or on the next exceptional event — the current
    // renderer sends a complete replacement sample.
  });
}

function emit(patch: Partial<Snapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): Snapshot {
  return snapshot;
}

/**
 * Reload local live state, frames, and recording status without letting a slow
 * or offline remote Mac in `devices()` block UI updates.
 */
function refreshDevices(): void {
  const client = rpc;
  if (client === null) return;
  if (devicesInFlight) {
    devicesQueued = true;
    return;
  }
  devicesInFlight = true;
  client
    .call("devices")
    .then(
      (devices) => {
        emit({ devices: devices as DeviceList });
      },
      (error: unknown) => {
        if (snapshot.devices === null) emit({ error: describe(error) });
      },
    )
    .finally(() => {
      devicesInFlight = false;
      if (devicesQueued) {
        devicesQueued = false;
        refreshDevices();
      }
    });
}

function refresh(): void {
  const client = rpc;
  if (client === null) return;
  const scope = activeScopeHints();
  const nextScopeKey = scopeKeyOf(scope);
  if (nextScopeKey !== lastScopeKey) {
    lastScopeKey = nextScopeKey;
    requestSeq += 1;
  }
  refreshDevices();
  if (inFlight) {
    queued = true;
    return;
  }
  inFlight = true;
  const seq = ++requestSeq;
  const mut = mutationSeq;
  emit({ isLoading: snapshot.state === null });

  Promise.allSettled([
    client.call("liveState", {}),
    client.call("liveFrames", {
      threadId: scope.threadId,
      projectId: scope.projectId,
    }),
    client.call("liveRecordStatus"),
  ])
    .then(([live, frames, rec]) => {
      const patch: Partial<Snapshot> = { isLoading: false, error: null };
      const fresh = mut === mutationSeq;
      // Keep whatever durable state is already on screen when a call fails,
      // and never overwrite newer optimistic mutations with a stale refresh.
      if (live.status === "fulfilled") {
        if (fresh) patch.state = live.value as LiveState;
      } else {
        patch.error = describe(live.reason);
      }
      if (frames.status === "fulfilled" && seq === requestSeq && fresh) {
        patch.frames = (frames.value as { frames: CapturedFrame[] }).frames;
      }
      if (rec.status === "fulfilled" && fresh) {
        patch.recording = rec.value as RecordingState;
      }
      emit(patch);
    })
    .finally(() => {
      inFlight = false;
      if (queued) {
        queued = false;
        refresh();
      }
    });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reset between tests; the store outlives a component by design. */
export function resetLiveStore(): void {
  snapshot = EMPTY;
  rpc = null;
  mountedScopes.clear();
  inFlight = false;
  queued = false;
  devicesInFlight = false;
  devicesQueued = false;
  requestSeq += 1;
  mutationSeq += 1;
  lastScopeKey = "";
  touches = null;
  stepChain = Promise.resolve();
  visibleReattach.reset();
  visibleLivePanels.clear();
  listeners.clear();
}

export interface LiveApi extends Snapshot {
  refresh: () => void;
  start: (device?: string) => Promise<void>;
  stop: () => Promise<void>;
  shutdown: (udid: string) => Promise<void>;
  erase: (udid: string) => Promise<void>;
  /** One input step. Rejects with the server's sentence when it refuses. */
  input: (step: Step) => Promise<{ log: string; dropped: string[] }>;
  /** One live input event — fire-and-forget, ordered, batched by the channel. */
  stream: (event: StreamEvent) => void;
  capture: (label?: string) => Promise<{ summary: string }>;
  remoteCapture: (hostId: string, udid: string, label?: string) => Promise<{ summary: string }>;
  remoteBoot: (hostId: string, udid: string) => Promise<{ ok: boolean; message: string }>;
  startRecording: (options?: { codec?: "h264" | "hevc"; fps?: number }) => Promise<void>;
  stopRecording: () => Promise<SavedRecording>;
  reportStall: () => void;
  reportAlive: () => void;
}

export function useLive(): LiveApi {
  const client = useRpc<typeof rpcContract>();
  const { threadId, projectId } = useBbContext();
  const scopeTokenRef = useRef<symbol | null>(null);
  scopeTokenRef.current ??= Symbol("live-scope");

  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    rpc = client;
    const token = scopeTokenRef.current!;
    mountedScopes.set(token, { threadId: threadId ?? null, projectId: projectId ?? null });
    refresh();
    return () => {
      mountedScopes.delete(token);
      if (mountedScopes.size > 0) refresh();
    };
  }, [client, threadId, projectId]);

  useRealtime("simulator-changed", (payload: unknown) => {
    const kind = (payload as { kind?: string } | null)?.kind;
    if (kind === "live" || kind === "look") refresh();
  });

  // Signals are ephemeral and never replayed, so reconcile on every transition
  // back to connected after the first. A laptop closed for an hour must not
  // wake showing a device that shut down while it slept.
  const connection = useRealtimeConnectionState();
  const prevConnection = useRef(connection);
  useEffect(() => {
    const previous = prevConnection.current;
    prevConnection.current = connection;
    if (previous !== "connected" && connection === "connected") refresh();
  }, [connection]);

  const start = useCallback(
    async (device?: string) => {
      const next = await client.call("liveStart", device === undefined ? {} : { device });
      mutationSeq += 1;
      emit({ state: next as LiveState });
      refresh();
    },
    [client],
  );

  const stop = useCallback(async () => {
    const next = await client.call("liveStop", {});
    mutationSeq += 1;
    emit({ state: next as LiveState });
  }, [client]);

  const shutdown = useCallback(
    async (udid: string) => {
      const next = await client.call("liveStop", { shutdown: udid, threadId, projectId });
      mutationSeq += 1;
      emit({ state: next as LiveState });
      refresh();
    },
    [client, projectId, threadId],
  );

  const erase = useCallback(
    async (udid: string) => {
      const next = await client.call("liveStop", { erase: udid, threadId, projectId });
      mutationSeq += 1;
      emit({ state: next as LiveState });
      refresh();
    },
    [client, projectId, threadId],
  );

  const input = useCallback(
    async (step: Step) => {
      const run = stepChain.then(
        () => client.call("liveInput", { step }) as Promise<{ log: string; dropped: string[] }>,
      );
      stepChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [client],
  );

  /**
   * Pointer events, straight through. The channel orders and batches; this
   * wrapper only exists so the panel never holds the channel itself.
   */
  const stream = useCallback((event: StreamEvent) => {
    touchChannel().push(event);
  }, []);

  const capture = useCallback(
    async (label?: string) => {
      const result = (await client.call("liveCapture", {
        ...(label === undefined ? {} : { label }),
        threadId,
        projectId,
      })) as { frame: CapturedFrame; summary: string };
      // The new tile appears where frames live, which is a better confirmation
      // than a toast that covers it.
      mutationSeq += 1;
      emit({ frames: [result.frame, ...snapshot.frames].slice(0, 12) });
      return { summary: result.summary };
    },
    [client, projectId, threadId],
  );

  const remoteCapture = useCallback(
    async (hostId: string, udid: string, label?: string) => {
      const result = (await client.call("remoteSimCapture", {
        hostId,
        udid,
        ...(label === undefined ? {} : { label }),
        threadId,
        projectId,
      })) as { frame: CapturedFrame; summary: string };
      mutationSeq += 1;
      emit({ frames: [result.frame, ...snapshot.frames].slice(0, 12) });
      return { summary: result.summary };
    },
    [client, projectId, threadId],
  );

  const remoteBoot = useCallback(
    async (hostId: string, udid: string) => {
      const result = (await client.call("remoteSimBoot", {
        hostId,
        udid,
        threadId,
        projectId,
      })) as { ok: boolean; message: string };
      refreshDevices();
      return result;
    },
    [client, projectId, threadId],
  );

  const startRecording = useCallback(
    async (options?: { codec?: "h264" | "hevc"; fps?: number }) => {
      const started = (await client.call("liveRecordStart", options ?? {})) as {
        recording: boolean;
        udid: string;
        deviceName: string;
        startedAt: number;
      };
      mutationSeq += 1;
      emit({
        recording: {
          recording: started.recording,
          udid: started.udid,
          deviceName: started.deviceName,
          startedAt: started.startedAt,
          last: snapshot.recording?.last ?? null,
        },
      });
    },
    [client],
  );

  const stopRecording = useCallback(async () => {
    const saved = (await client.call("liveRecordStop", null)) as SavedRecording;
    mutationSeq += 1;
    emit({
      recording: {
        recording: false,
        udid: null,
        deviceName: null,
        startedAt: null,
        last: saved,
      },
    });
    return saved;
  }, [client]);

  const reportStall = useCallback(() => {
    void client
      .call("liveState", { reportStall: true })
      .then((next) => emit({ state: next as LiveState }))
      .catch(() => {
        // The server will be asked again on the next signal.
      });
  }, [client]);

  /**
   * The other half of the watchdog's job: frames resumed after a stall.
   *
   * Without this, one misfired stall report left "The stream stopped" on
   * screen forever — the server had a path that set the sentence and none
   * that cleared it.
   */
  const reportAlive = useCallback(() => {
    void client
      .call("liveState", { stallCleared: true })
      .then((next) => emit({ state: next as LiveState }))
      .catch(() => {
        // The next frame will say it again.
      });
  }, [client]);

  return useMemo(
    () => ({
      ...value,
      refresh,
      start,
      stop,
      shutdown,
      erase,
      input,
      stream,
      capture,
      remoteCapture,
      remoteBoot,
      startRecording,
      stopRecording,
      reportStall,
      reportAlive,
    }),
    [
      value,
      start,
      stop,
      shutdown,
      erase,
      input,
      stream,
      capture,
      remoteCapture,
      remoteBoot,
      startRecording,
      stopRecording,
      reportStall,
      reportAlive,
    ],
  );
}
