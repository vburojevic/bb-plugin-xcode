/**
 * Sidebar thread-row build status metadata.
 *
 * Uses `experimental_threadRowMetadata`'s `useData` hook so all visible
 * sidebar threads are fetched in a single batched `threadStatuses` RPC instead
 * of one request per row. Only actionable states (active builds or failures)
 * render on the row so quiet threads keep the sidebar uncluttered.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";

import { Icon } from "@/components/ui/icon";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { XCODE_CHANNEL, isLiveProgressPayload } from "../src/channel";
import type { rpcContract } from "../src/contract";
import { kindLabel, type RunKind, type RunStatus } from "./format";

export interface ThreadBuildStatus {
  runId: string;
  status: RunStatus;
  kind: RunKind;
  scheme: string | null;
  errorCount: number;
  warningCount: number;
  testFailed: number | null;
  startedAt: number;
}

export type ThreadBuildStatusMap = Readonly<Record<string, ThreadBuildStatus>>;

const REALTIME_DEBOUNCE_MS = 400;

export function useXcodeThreadRowMetadata({
  threads,
}: ExperimentalThreadRowMetadataDataInput): ThreadBuildStatusMap {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [statuses, setStatuses] = useState<ThreadBuildStatusMap>({});

  // Stabilize on the unique ordered set of ids so unrelated thread-list
  // re-renders do not re-trigger the batch RPC.
  const idKey = useMemo(() => {
    const ids = [...new Set(threads.map((thread) => thread.id))].slice(0, 200);
    return ids.join("\0");
  }, [threads]);

  const idsRef = useRef<string[]>([]);
  const mounted = useRef(true);
  const seqRef = useRef(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
    };
  }, []);

  const load = useCallback(() => {
    const threadIds = idsRef.current;
    const seq = ++seqRef.current;
    if (threadIds.length === 0) {
      setStatuses({});
      return;
    }
    void rpc
      .call("threadStatuses", { threadIds })
      .then((result) => {
        if (!mounted.current || seq !== seqRef.current) return;
        setStatuses(result.statuses as ThreadBuildStatusMap);
      })
      .catch(() => {
        // Keep the last known statuses on transient error.
      });
  }, [rpc]);

  useEffect(() => {
    idsRef.current = idKey === "" ? [] : idKey.split("\0");
    load();
  }, [idKey, load]);

  const scheduleRefresh = useCallback(() => {
    if (debounceTimer.current !== null || idsRef.current.length === 0) return;
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      if (mounted.current) load();
    }, REALTIME_DEBOUNCE_MS);
  }, [load]);

  const onRealtime = useCallback(
    (payload: unknown) => {
      if (isLiveProgressPayload(payload)) return;
      scheduleRefresh();
    },
    [scheduleRefresh],
  );
  useRealtime(XCODE_CHANNEL, onRealtime);

  const prevConnection = useRef(connection);
  useEffect(() => {
    const previous = prevConnection.current;
    prevConnection.current = connection;
    if (previous !== "connected" && connection === "connected") load();
  }, [connection, load]);

  return statuses;
}

export function XcodeThreadRowBadge({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<ThreadBuildStatusMap>) {
  const status = data?.[thread.id];
  if (!status) return null;

  const isActive = status.status === "running" || status.status === "finishing";
  const isFailed = status.status === "failed";
  if (!isActive && !isFailed) return null;

  const subject = status.scheme ?? kindLabel(status.kind);
  let label: string;
  let detail: string;

  if (isActive) {
    label = status.kind === "test" ? "Testing" : "Building";
    detail =
      status.status === "finishing"
        ? `Finishing ${subject}`
        : `${label} ${subject}`;
  } else if ((status.testFailed ?? 0) > 0) {
    const count = status.testFailed!;
    label = `${count} failed`;
    detail = `${subject}: ${count} test${count === 1 ? "" : "s"} failed`;
  } else if (status.errorCount > 0) {
    const count = status.errorCount;
    label = `${count} error${count === 1 ? "" : "s"}`;
    detail = `${subject}: ${label}`;
  } else {
    label = "Failed";
    detail = `${subject} failed`;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1 text-[11px] font-medium",
            isActive ? "bbx-status-run bbx-text" : "bbx-status-fail bbx-text",
          )}
          aria-label={`Xcode: ${detail}`}
        >
          {isActive ? (
            <span className="relative flex size-1.5 shrink-0" aria-hidden>
              <span className="bb-xcode-ping absolute inline-flex size-full rounded-full bg-current opacity-60" />
              <span className="relative inline-flex size-1.5 rounded-full bg-current" />
            </span>
          ) : (
            <Icon name="CircleX" className="size-3 shrink-0" aria-hidden />
          )}
          <span className="truncate">{label}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>{detail}</TooltipContent>
    </Tooltip>
  );
}
