/** Aggregate view: build duration over time, daily outcomes, flaky tests. */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";

import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

import type { rpcContract } from "../src/contract";
import { useContainerWide } from "./use-container-width";
import { formatClock, formatDuration } from "./format";
import { EmptyState } from "./primitives";
import {
  areaPath,
  monotonePath,
  niceDurationTicks,
  niceIntegerTicks,
  pickXTickIndices,
  roundedBarPath,
} from "./trends-chart";

interface DurationEntry {
  at: number;
  durationMs: number;
  status: string;
  scheme: string | null;
  kind: string;
}

interface DailyEntry {
  day: string;
  total: number;
  failed: number;
  passed: number;
  avgDurationMs: number | null;
}

interface TrendsData {
  durations: DurationEntry[];
  daily: DailyEntry[];
  flakyTests: Array<{
    name: string;
    suite: string | null;
    failures: number;
    runs: number;
  }>;
}

const CHART_HEIGHT = 224;

// bb themes do not guarantee --chart-* variables; fall back to live host
// semantic tokens so Trends stays legible in light, dark, and custom themes.
const DURATION_COLOR = "var(--chart-1, var(--primary))";
const PASSED_COLOR = "var(--chart-2, var(--success, oklch(0.72 0.16 150)))";
const FAILED_COLOR = "var(--chart-5, var(--destructive))";

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function useElementWidth<T extends HTMLElement>(
  fallback = 420,
): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(fallback);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = (next: number) => {
      const rounded = Math.round(next);
      if (rounded > 0) setWidth(rounded);
    };
    update(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      update(entries[0]?.contentRect.width ?? 0);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return [ref, width];
}

function DurationChart({ data }: { data: readonly DurationEntry[] }) {
  const [boxRef, width] = useElementWidth<HTMLDivElement>(420);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const gradientId = useId().replace(/:/g, "");

  const margin = { top: 10, right: 12, bottom: 26, left: 54 };
  const plotWidth = Math.max(40, width - margin.left - margin.right);
  const plotHeight = CHART_HEIGHT - margin.top - margin.bottom;

  const { yMax, yTicks, points, lineD, fillD, xTicks } = useMemo(() => {
    const maxVal = data.reduce(
      (acc, d) => Math.max(acc, nonNegativeFinite(d.durationMs)),
      0,
    );
    const scale = niceDurationTicks(maxVal, 4);
    const n = data.length;
    const pts = data.map((entry, index) => {
      const x =
        n <= 1
          ? margin.left + plotWidth / 2
          : margin.left + (index / (n - 1)) * plotWidth;
      const ms = nonNegativeFinite(entry.durationMs);
      const ratio = scale.max > 0 ? Math.min(1, ms / scale.max) : 0;
      const y = margin.top + plotHeight * (1 - ratio);
      return { x, y };
    });
    const line = monotonePath(pts);
    const fill = areaPath(line, pts, margin.top + plotHeight);
    const xIdx = pickXTickIndices(n, plotWidth, 64);
    return {
      yMax: scale.max,
      yTicks: scale.ticks,
      points: pts,
      lineD: line,
      fillD: fill,
      xTicks: xIdx,
    };
  }, [data, plotWidth, plotHeight, margin.left, margin.top]);

  const activePoint =
    activeIndex !== null && activeIndex >= 0 && activeIndex < data.length
      ? { entry: data[activeIndex]!, pt: points[activeIndex]! }
      : null;

  const selectByClientX = (clientX: number, rect: DOMRect) => {
    if (data.length === 0) return;
    if (data.length === 1) {
      setActiveIndex(0);
      return;
    }
    const relX = Math.max(0, Math.min(plotWidth, clientX - rect.left - margin.left));
    const idx = Math.round((relX / plotWidth) * (data.length - 1));
    setActiveIndex(Math.max(0, Math.min(data.length - 1, idx)));
  };

  const tooltipOnLeft = activePoint !== null && activePoint.pt.x > width * 0.6;

  return (
    <div
      ref={boxRef}
      className="relative h-56 w-full select-none text-xs"
      tabIndex={0}
      role="group"
      aria-label={`Build duration over ${data.length} recorded runs`}
      onPointerDown={(event) => {
        selectByClientX(event.clientX, event.currentTarget.getBoundingClientRect());
      }}
      onPointerMove={(event) => {
        selectByClientX(event.clientX, event.currentTarget.getBoundingClientRect());
      }}
      onPointerLeave={() => setActiveIndex(null)}
      onBlur={() => setActiveIndex(null)}
      onKeyDown={(event) => {
        if (data.length === 0) return;
        if (event.key === "ArrowRight") {
          event.preventDefault();
          setActiveIndex((prev) =>
            prev === null ? 0 : Math.min(data.length - 1, prev + 1),
          );
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          setActiveIndex((prev) =>
            prev === null ? data.length - 1 : Math.max(0, prev - 1),
          );
        } else if (event.key === "Escape") {
          setActiveIndex(null);
        }
      }}
    >
      <svg
        role="img"
        aria-label={`Build duration line chart with ${data.length} recorded runs`}
        width={width}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
        className="block overflow-visible outline-none"
      >
        <defs>
          <linearGradient id={`dur-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={DURATION_COLOR} stopOpacity={0.22} />
            <stop offset="100%" stopColor={DURATION_COLOR} stopOpacity={0} />
          </linearGradient>
        </defs>

        {yTicks.map((tick) => {
          const y = margin.top + plotHeight * (1 - (yMax > 0 ? tick / yMax : 0));
          return (
            <g key={tick}>
              <line
                x1={margin.left}
                x2={margin.left + plotWidth}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeOpacity={0.55}
                strokeWidth={1}
              />
              <text
                x={margin.left - 8}
                y={y + 3.5}
                textAnchor="end"
                className="fill-muted-foreground text-[11px] tabular-nums"
              >
                {formatDuration(tick)}
              </text>
            </g>
          );
        })}

        {xTicks.map((index) => {
          const entry = data[index]!;
          const pt = points[index]!;
          const label = new Date(entry.at).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
          });
          return (
            <text
              key={`${index}-${entry.at}`}
              x={pt.x}
              y={CHART_HEIGHT - 6}
              textAnchor={
                data.length <= 1
                  ? "middle"
                  : index === 0
                    ? "start"
                    : index === data.length - 1
                      ? "end"
                      : "middle"
              }
              className="fill-muted-foreground text-[11px] tabular-nums"
            >
              {label}
            </text>
          );
        })}

        {fillD ? <path d={fillD} fill={`url(#dur-${gradientId})`} /> : null}

        {lineD ? (
          <path
            d={lineD}
            fill="none"
            stroke={DURATION_COLOR}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}

        {data.length === 1 && points[0] ? (
          <circle
            cx={points[0].x}
            cy={points[0].y}
            r={3.5}
            fill={DURATION_COLOR}
          />
        ) : null}

        {activePoint ? (
          <g>
            <line
              x1={activePoint.pt.x}
              x2={activePoint.pt.x}
              y1={margin.top}
              y2={margin.top + plotHeight}
              stroke="var(--border)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <circle
              cx={activePoint.pt.x}
              cy={activePoint.pt.y}
              r={4}
              fill={DURATION_COLOR}
              stroke="var(--background)"
              strokeWidth={2}
            />
          </g>
        ) : null}
      </svg>

      {activePoint ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute top-2 z-10 grid min-w-[9rem] gap-1 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
          style={
            tooltipOnLeft
              ? { right: Math.max(8, width - activePoint.pt.x + 12) }
              : { left: Math.max(8, Math.min(width - 152, activePoint.pt.x + 12)) }
          }
        >
          <div className="font-medium text-foreground">
            {formatClock(activePoint.entry.at)}
          </div>
          {activePoint.entry.scheme ? (
            <div className="truncate text-[11px] text-muted-foreground">
              {activePoint.entry.scheme}
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                style={{ backgroundColor: DURATION_COLOR }}
              />
              Duration
            </span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {formatDuration(activePoint.entry.durationMs)}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function DailyOutcomesChart({ data }: { data: readonly DailyEntry[] }) {
  const [boxRef, width] = useElementWidth<HTMLDivElement>(420);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const margin = { top: 10, right: 12, bottom: 26, left: 36 };
  const plotWidth = Math.max(40, width - margin.left - margin.right);
  const plotHeight = CHART_HEIGHT - margin.top - margin.bottom;

  const { yMax, yTicks, bars, xTicks } = useMemo(() => {
    const maxVal = data.reduce(
      (acc, d) =>
        Math.max(acc, nonNegativeFinite(d.passed) + nonNegativeFinite(d.failed)),
      0,
    );
    const scale = niceIntegerTicks(maxVal, 4);
    const n = data.length;
    const slotWidth = n > 0 ? plotWidth / n : plotWidth;
    const barWidth = Math.max(3, Math.min(28, slotWidth * 0.66));
    const baseline = margin.top + plotHeight;

    const computed = data.map((entry, index) => {
      const slotX = margin.left + index * slotWidth;
      const centerX = slotX + slotWidth / 2;
      const barX = centerX - barWidth / 2;
      const passedCount = nonNegativeFinite(entry.passed);
      const failedCount = nonNegativeFinite(entry.failed);
      const passedH =
        scale.max > 0 ? (passedCount / scale.max) * plotHeight : 0;
      const failedH =
        scale.max > 0 ? (failedCount / scale.max) * plotHeight : 0;
      const passedY = baseline - passedH;
      const failedY = passedY - failedH;
      return {
        entry,
        slotX,
        slotWidth,
        centerX,
        barX,
        barWidth,
        passedY,
        passedH,
        failedY,
        failedH,
      };
    });

    const xIdx = pickXTickIndices(n, plotWidth, 56);
    return {
      yMax: scale.max,
      yTicks: scale.ticks,
      bars: computed,
      xTicks: xIdx,
    };
  }, [data, plotWidth, plotHeight, margin.left, margin.top]);

  if (data.length === 0) {
    return (
      <div
        ref={boxRef}
        className="flex h-56 w-full items-center justify-center text-xs text-muted-foreground"
      >
        No daily outcome data yet.
      </div>
    );
  }

  const activeBar =
    activeIndex !== null && activeIndex >= 0 && activeIndex < bars.length
      ? bars[activeIndex]!
      : null;

  const selectByClientX = (clientX: number, rect: DOMRect) => {
    if (bars.length === 0) return;
    const relX = clientX - rect.left - margin.left;
    if (relX < 0 || relX > plotWidth) {
      setActiveIndex(null);
      return;
    }
    const idx = Math.floor((relX / plotWidth) * bars.length);
    setActiveIndex(Math.max(0, Math.min(bars.length - 1, idx)));
  };

  const tooltipOnLeft = activeBar !== null && activeBar.centerX > width * 0.6;

  return (
    <div
      ref={boxRef}
      className="relative h-56 w-full select-none text-xs"
      tabIndex={0}
      role="group"
      aria-label={`Daily outcomes over ${data.length} days`}
      onPointerDown={(event) => {
        selectByClientX(event.clientX, event.currentTarget.getBoundingClientRect());
      }}
      onPointerMove={(event) => {
        selectByClientX(event.clientX, event.currentTarget.getBoundingClientRect());
      }}
      onPointerLeave={() => setActiveIndex(null)}
      onBlur={() => setActiveIndex(null)}
      onKeyDown={(event) => {
        if (bars.length === 0) return;
        if (event.key === "ArrowRight") {
          event.preventDefault();
          setActiveIndex((prev) =>
            prev === null ? 0 : Math.min(bars.length - 1, prev + 1),
          );
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          setActiveIndex((prev) =>
            prev === null ? bars.length - 1 : Math.max(0, prev - 1),
          );
        } else if (event.key === "Escape") {
          setActiveIndex(null);
        }
      }}
    >
      <svg
        role="img"
        aria-label={`Daily outcomes stacked bar chart over ${data.length} days`}
        width={width}
        height={CHART_HEIGHT}
        viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
        className="block overflow-visible outline-none"
      >
        {yTicks.map((tick) => {
          const y = margin.top + plotHeight * (1 - (yMax > 0 ? tick / yMax : 0));
          return (
            <g key={tick}>
              <line
                x1={margin.left}
                x2={margin.left + plotWidth}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeOpacity={0.55}
                strokeWidth={1}
              />
              <text
                x={margin.left - 8}
                y={y + 3.5}
                textAnchor="end"
                className="fill-muted-foreground text-[11px] tabular-nums"
              >
                {tick}
              </text>
            </g>
          );
        })}

        {activeBar ? (
          <rect
            x={activeBar.slotX}
            y={margin.top}
            width={activeBar.slotWidth}
            height={plotHeight}
            fill="var(--muted)"
            fillOpacity={0.45}
            rx={3}
          />
        ) : null}

        {bars.map((bar) => {
          const hasPassed = bar.passedH > 0;
          const hasFailed = bar.failedH > 0;
          const passedPath = hasPassed
            ? roundedBarPath(bar.barX, bar.passedY, bar.barWidth, bar.passedH, {
                tl: hasFailed ? 0 : 2,
                tr: hasFailed ? 0 : 2,
                bl: 2,
                br: 2,
              })
            : "";
          const failedPath = hasFailed
            ? roundedBarPath(bar.barX, bar.failedY, bar.barWidth, bar.failedH, {
                tl: 2,
                tr: 2,
                bl: hasPassed ? 0 : 2,
                br: hasPassed ? 0 : 2,
              })
            : "";
          return (
            <g key={bar.entry.day}>
              {passedPath ? (
                <path d={passedPath} fill={PASSED_COLOR} />
              ) : null}
              {failedPath ? (
                <path d={failedPath} fill={FAILED_COLOR} />
              ) : null}
            </g>
          );
        })}

        {xTicks.map((index) => {
          const bar = bars[index]!;
          return (
            <text
              key={bar.entry.day}
              x={bar.centerX}
              y={CHART_HEIGHT - 6}
              textAnchor="middle"
              className="fill-muted-foreground text-[11px] tabular-nums"
            >
              {bar.entry.day.slice(5)}
            </text>
          );
        })}
      </svg>

      {activeBar ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute top-2 z-10 grid min-w-[8.5rem] gap-1 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
          style={
            tooltipOnLeft
              ? { right: Math.max(8, width - activeBar.centerX + 12) }
              : { left: Math.max(8, Math.min(width - 144, activeBar.centerX + 12)) }
          }
        >
          <div className="font-medium text-foreground">{activeBar.entry.day}</div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                style={{ backgroundColor: PASSED_COLOR }}
              />
              Passed
            </span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {activeBar.entry.passed.toLocaleString()}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                style={{ backgroundColor: FAILED_COLOR }}
              />
              Failed
            </span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {activeBar.entry.failed.toLocaleString()}
            </span>
          </div>
          {activeBar.entry.avgDurationMs !== null ? (
            <div className="flex items-center justify-between gap-3 border-t border-border/50 pt-1">
              <span className="text-muted-foreground">Avg</span>
              <span className="font-mono font-medium tabular-nums text-foreground">
                {formatDuration(activeBar.entry.avgDurationMs)}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function Trends({ projectId }: { projectId: string | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<TrendsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  // Two ~150px charts side by side answer nothing; the pair splits only
  // when the *panel* (not the window) can give each a real width.
  const [rootRef, wide] = useContainerWide<HTMLDivElement>(720);

  useEffect(() => {
    setLoading(true);
    void rpc
      .call("trends", { projectId, days: 30 })
      .then((result) => {
        setData(result as TrendsData);
        setFailed(false);
      })
      // Without this, a failed call rendered as the healthy "Not enough
      // history yet", and the rejection escaped through `finally` as an
      // unhandled one.
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, [rpc, projectId]);

  const pairClass = wide ? "grid gap-4 grid-cols-2" : "grid gap-4";

  if (loading && !data) {
    return (
      <div ref={rootRef} className={pairClass}>
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (failed && !data) {
    return (
      <div ref={rootRef}>
        <EmptyState
          icon="AlertTriangle"
          title="Could not load trends"
          description="The tracker did not answer. Reopen the tab to try again."
        />
      </div>
    );
  }

  if (!data || data.durations.length === 0) {
    return (
      <div ref={rootRef}>
        <EmptyState
          icon="ChartColumn"
          title="Not enough history yet"
          description="Trends appear once a few builds have been recorded. Keep building; the tracker collects automatically."
        />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="flex flex-col gap-4">
      <div className={pairClass}>
        <Card>
          <CardHeader>
            <CardTitle>Build duration</CardTitle>
            <CardDescription>
              Every recorded run over the last 30 days
            </CardDescription>
          </CardHeader>
          <CardContent>
            <DurationChart data={data.durations} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
            <div className="space-y-1.5">
              <CardTitle>Daily outcomes</CardTitle>
              <CardDescription>Passed versus failed per day</CardDescription>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span
                  className="h-2 w-2 rounded-[2px]"
                  style={{ backgroundColor: PASSED_COLOR }}
                />
                Passed
              </span>
              <span className="flex items-center gap-1.5">
                <span
                  className="h-2 w-2 rounded-[2px]"
                  style={{ backgroundColor: FAILED_COLOR }}
                />
                Failed
              </span>
            </div>
          </CardHeader>
          <CardContent>
            <DailyOutcomesChart data={data.daily} />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Flaky tests</CardTitle>
          <CardDescription>
            Tests that have both passed and failed in the last 30 days
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.flakyTests.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No test has both passed and failed yet.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {data.flakyTests.map((test) => (
                <div
                  key={`${test.suite ?? ""}/${test.name}`}
                  className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
                >
                  <span className="min-w-0 truncate text-sm">
                    {test.suite ? (
                      <span className="text-muted-foreground">{test.suite}/</span>
                    ) : null}
                    {test.name}
                  </span>
                  <Badge variant="secondary" className="shrink-0 tabular-nums">
                    {test.failures}/{test.runs} failed
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
