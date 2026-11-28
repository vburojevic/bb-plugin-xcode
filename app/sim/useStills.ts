/**
 * The Stills data store.
 *
 * Module-level for the same reason as the Live store: the header and the body
 * are separate React trees, and a split view mounts the body twice.
 *
 * On error the durable state stays on screen. A panel that blanks during a
 * reconnect has told the user their run vanished.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  useBbContext,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../src/sim/wire";
import type { CapturedFrame } from "./useLive";

export interface VerdictRow {
  identity: string;
  displayName: string;
  groupName: string;
  status: "unchanged" | "changed" | "layout-changed" | "added" | "removed" | "missing" | "errored";
  diffRatio: number | null;
  flaky: boolean;
  flakyDetail: string | null;
  frame: CapturedFrame | null;
  maskUrl: string | null;
  baseUrl: string | null;
  baseWidth: number | null;
  baseHeight: number | null;
}

export interface LookSummary {
  lookId: string | null;
  status: "running" | "ok" | "failed" | "cancelled" | "none";
  sentence: string;
  rekey: { changed: number; total: number; realCount: number; sentence: string; primaryLabel: string } | null;
  truncation: { stoppedAfter: string; neverReached: number; sentence: string } | null;
  rows: VerdictRow[];
  counts: Record<VerdictRow["status"], number>;
  missingOverflow: number;
  undiffed: boolean;
  isBaseline: boolean;
  facts: Array<{ label: string; value: string }>;
  progress: { done: number; total: number | null } | null;
  startedAt: number | null;
  endedAt: number | null;
}

export interface OnboardPlan {
  candidates: Array<{ shape: string; relPath: string }>;
  detected: {
    shape: string;
    relPath: string;
    schemes: string[];
    targets: string[];
    scheme: string | null;
    appTarget: string | null;
    snapshotTestTarget: string | null;
    summary: string;
  } | null;
  files: Array<{ relPath: string; contents: string }>;
  manualSteps: string[];
  conflict: string | null;
  alreadyDone: string[];
  checkoutElsewhere: string | null;
  searched: string | null;
}

export interface BaselineInfo {
  lookId: string | null;
  setAt: number | null;
  setBy: string | null;
  commitSha: string | null;
  identityCount: number;
}

interface Snapshot {
  summary: LookSummary | null;
  plan: OnboardPlan | null;
  baseline: BaselineInfo | null;
  error: string | null;
}

type ScopeHints = { threadId: string | null; projectId: string | null };

const EMPTY: Snapshot = { summary: null, plan: null, baseline: null, error: null };
let snapshot: Snapshot = EMPTY;
const listeners = new Set<() => void>();
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
let rpc: Rpc | null = null;
const mountedScopes = new Map<symbol, ScopeHints>();
let inFlight = false;
let hasQueued = false;
let queuedLookId: string | undefined = undefined;
let requestSeq = 0;
let lastRequestKey = "";

function activeScopeHints(): ScopeHints {
  let latestScoped: ScopeHints | null = null;
  for (const scope of mountedScopes.values()) {
    if (scope.threadId !== null || scope.projectId !== null) latestScoped = scope;
  }
  return latestScoped ?? { threadId: null, projectId: null };
}

function emit(patch: Partial<Snapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

function refresh(lookId?: string): void {
  const client = rpc;
  if (client === null) return;
  const scope = activeScopeHints();
  const nextKey = `${scope.threadId ?? ""}|${scope.projectId ?? ""}|${lookId ?? ""}`;
  if (nextKey !== lastRequestKey) {
    lastRequestKey = nextKey;
    requestSeq += 1;
  }
  if (inFlight) {
    hasQueued = true;
    queuedLookId = lookId;
    return;
  }
  inFlight = true;
  const seq = ++requestSeq;
  Promise.allSettled([
    client.call("stillsLatest", lookId === undefined ? scope : { lookId, ...scope }),
    client.call("onboardPlan", scope),
    client.call("baselineShow", scope),
  ])
    .then(([latest, plan, baseline]) => {
      if (seq !== requestSeq) return;
      const patch: Partial<Snapshot> = { error: null };
      if (latest.status === "fulfilled") patch.summary = latest.value as LookSummary;
      else patch.error = describe(latest.reason);
      if (plan.status === "fulfilled") patch.plan = plan.value as OnboardPlan;
      if (baseline.status === "fulfilled") patch.baseline = baseline.value as BaselineInfo;
      emit(patch);
    })
    .finally(() => {
      inFlight = false;
      if (hasQueued) {
        const nextLookId = queuedLookId;
        hasQueued = false;
        queuedLookId = undefined;
        refresh(nextLookId);
      }
    });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resetStillsStore(): void {
  snapshot = EMPTY;
  rpc = null;
  mountedScopes.clear();
  inFlight = false;
  hasQueued = false;
  queuedLookId = undefined;
  requestSeq += 1;
  lastRequestKey = "";
  listeners.clear();
}

/**
 * Is this project set up for Stills?
 *
 * Un-onboarded is a first-class state: the tab renders the detector's finding
 * by name rather than an empty grid.
 */
export function isOnboarded(plan: OnboardPlan | null): boolean {
  return plan?.detected?.snapshotTestTarget != null;
}

export function useStills(lookId?: string) {
  const client = useRpc<typeof rpcContract>();
  const { threadId, projectId } = useBbContext();
  const scopeTokenRef = useRef<symbol | null>(null);
  scopeTokenRef.current ??= Symbol("stills-scope");

  const value = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );

  useEffect(() => {
    rpc = client;
    const token = scopeTokenRef.current!;
    mountedScopes.set(token, { threadId: threadId ?? null, projectId: projectId ?? null });
    refresh(lookId);
    return () => {
      mountedScopes.delete(token);
      if (mountedScopes.size > 0) refresh();
    };
  }, [client, lookId, threadId, projectId]);

  useRealtime("simulator-changed", (payload: unknown) => {
    if ((payload as { kind?: string } | null)?.kind === "look") refresh(lookId);
  });

  const connection = useRealtimeConnectionState();
  const prevConnection = useRef(connection);
  useEffect(() => {
    const previous = prevConnection.current;
    prevConnection.current = connection;
    if (previous !== "connected" && connection === "connected") refresh(lookId);
  }, [connection, lookId]);

  const run = useCallback(async () => {
    const result = (await client.call("stillsRun", {
      threadId,
      projectId,
    })) as { error: string | null };
    if (result.error !== null) throw new Error(result.error);
    refresh();
  }, [client, projectId, threadId]);

  const setBaseline = useCallback(async () => {
    const current = snapshot.summary?.lookId;
    if (current == null) return;
    const result = (await client.call("baselineSet", { lookId: current, threadId, projectId })) as {
      ok: boolean;
    };
    if (!result.ok) throw new Error("Could not set that run as the baseline.");
    refresh();
  }, [client, projectId, threadId]);

  const acceptIdentity = useCallback(
    async (identity: string) => {
      const current = snapshot.summary?.lookId;
      if (current == null) return;
      const result = (await client.call("stillsAcceptIdentity", {
        lookId: current,
        identity,
        threadId,
        projectId,
      })) as { ok: boolean };
      if (!result.ok) throw new Error("Could not accept that preview as the baseline.");
      refresh();
    },
    [client, projectId, threadId],
  );

  const applyOnboarding = useCallback(async () => {
    const result = (await client.call("onboardApply", { threadId, projectId })) as {
      written: string[];
      error: string | null;
    };
    if (result.error !== null) throw new Error(result.error);
    refresh();
    return result;
  }, [client, projectId, threadId]);

  return useMemo(
    () => ({ ...value, run, setBaseline, acceptIdentity, applyOnboarding, refresh: () => refresh(lookId) }),
    [value, run, setBaseline, acceptIdentity, applyOnboarding, lookId],
  );
}
