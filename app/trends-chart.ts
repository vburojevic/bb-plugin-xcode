/**
 * Pure geometry and scale helpers for the SVG trend charts.
 *
 * Kept dependency-free so `app/Trends.tsx` renders crisp, responsive charts
 * without bundling recharts + d3 + lodash into `dist/app.js`.
 */

export interface ChartPoint {
  x: number;
  y: number;
}

/**
 * Step sizes for millisecond duration ticks. Starts at 1s because
 * `formatDuration()` rounds up to whole seconds, so sub-second steps would
 * render duplicate "1s" Y-axis labels.
 */
const DURATION_STEPS_MS = [
  1_000,
  2_000,
  5_000,
  10_000,
  15_000,
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  2 * 3_600_000,
  4 * 3_600_000,
];

/** Nice Y-axis ticks for millisecond durations (snaps to 1s, 5s, 15s, 1m, ...). */
export function niceDurationTicks(
  maxMs: number,
  maxIntervals = 4,
): { max: number; ticks: number[] } {
  const safeMax = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 1_000;
  let step = DURATION_STEPS_MS[DURATION_STEPS_MS.length - 1]!;
  for (const candidate of DURATION_STEPS_MS) {
    if (Math.ceil(safeMax / candidate) <= maxIntervals) {
      step = candidate;
      break;
    }
  }
  while (Math.ceil(safeMax / step) > maxIntervals) {
    step *= 2;
  }
  const intervals = Math.max(1, Math.ceil(safeMax / step));
  const ticks: number[] = [];
  for (let i = 0; i <= intervals; i += 1) ticks.push(i * step);
  return { max: intervals * step, ticks };
}

/** Nice integer Y-axis ticks for run counts (never fractional). */
export function niceIntegerTicks(
  maxCount: number,
  maxIntervals = 4,
): { max: number; ticks: number[] } {
  const safeMax = Number.isFinite(maxCount) && maxCount > 0 ? Math.ceil(maxCount) : 1;
  const rawStep = safeMax / maxIntervals;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rawStep)));
  const candidates = [1, 2, 5, 10].map((m) => m * magnitude);
  let step = candidates.find((c) => Math.ceil(safeMax / c) <= maxIntervals);
  if (step === undefined) {
    step = Math.ceil(rawStep);
  }
  step = Math.max(1, Math.round(step));
  const intervals = Math.max(1, Math.ceil(safeMax / step));
  const ticks: number[] = [];
  for (let i = 0; i <= intervals; i += 1) ticks.push(i * step);
  return { max: intervals * step, ticks };
}

/** Pick evenly spaced X-axis indices that keep labels at least `minGapPx` apart. */
export function pickXTickIndices(
  count: number,
  plotWidth: number,
  minGapPx = 56,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const maxTicks = Math.max(2, Math.floor(plotWidth / minGapPx) + 1);
  if (count <= maxTicks) {
    return Array.from({ length: count }, (_, i) => i);
  }
  const step = Math.ceil((count - 1) / (maxTicks - 1));
  const indices: number[] = [];
  for (let i = 0; i < count; i += step) {
    indices.push(i);
  }
  const last = count - 1;
  const prev = indices[indices.length - 1]!;
  if (prev !== last) {
    // Only append the final tick if it will not crowd the previous one.
    const slotPx = plotWidth / Math.max(1, count - 1);
    if ((last - prev) * slotPx >= minGapPx * 0.65) {
      indices.push(last);
    } else {
      indices[indices.length - 1] = last;
    }
  }
  return indices;
}

/**
 * Fritsch-Carlson monotone cubic Hermite spline SVG path.
 *
 * Smooth like recharts' `type="monotone"` and guaranteed never to overshoot
 * between samples (so durations never dip below zero).
 */
export function monotonePath(points: readonly ChartPoint[]): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${fmt(points[0]!.x)} ${fmt(points[0]!.y)}`;
  if (n === 2) {
    return `M ${fmt(points[0]!.x)} ${fmt(points[0]!.y)} L ${fmt(points[1]!.x)} ${fmt(points[1]!.y)}`;
  }

  const dx: number[] = [];
  const dy: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const deltaX = points[i + 1]!.x - points[i]!.x;
    const deltaY = points[i + 1]!.y - points[i]!.y;
    dx.push(deltaX);
    dy.push(deltaY);
    slopes.push(deltaX === 0 ? 0 : deltaY / deltaX);
  }

  const tangents = Array.from({ length: n }, () => 0);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    const prev = slopes[i - 1]!;
    const next = slopes[i]!;
    if (prev * next <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = 2 * dx[i]! + dx[i - 1]!;
      const w2 = dx[i]! + 2 * dx[i - 1]!;
      tangents[i] = (w1 + w2) / (w1 / prev + w2 / next);
    }
  }

  // Clamp tangents to preserve monotonicity on steep transitions.
  for (let i = 0; i < n - 1; i += 1) {
    const slope = slopes[i]!;
    if (slope === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const alpha = tangents[i]! / slope;
      const beta = tangents[i + 1]! / slope;
      const mag = alpha * alpha + beta * beta;
      if (mag > 9) {
        const tau = 3 / Math.sqrt(mag);
        tangents[i] = tau * alpha * slope;
        tangents[i + 1] = tau * beta * slope;
      }
    }
  }

  const parts: string[] = [`M ${fmt(points[0]!.x)} ${fmt(points[0]!.y)}`];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const h = dx[i]! / 3;
    const cx1 = p0.x + h;
    const cy1 = p0.y + tangents[i]! * h;
    const cx2 = p1.x - h;
    const cy2 = p1.y - tangents[i + 1]! * h;
    parts.push(
      `C ${fmt(cx1)} ${fmt(cy1)}, ${fmt(cx2)} ${fmt(cy2)}, ${fmt(p1.x)} ${fmt(p1.y)}`,
    );
  }
  return parts.join(" ");
}

/** Close a line path down to `baselineY` for a subtle gradient area fill. */
export function areaPath(
  linePath: string,
  points: readonly ChartPoint[],
  baselineY: number,
): string {
  if (!linePath || points.length < 2) return "";
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return `${linePath} L ${fmt(last.x)} ${fmt(baselineY)} L ${fmt(first.x)} ${fmt(baselineY)} Z`;
}

/** SVG path for a bar with individually rounded corners. */
export function roundedBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  radii: { tl?: number; tr?: number; br?: number; bl?: number } = {},
): string {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return "";
  }
  const maxR = Math.min(width / 2, height / 2);
  const tl = Math.min(Math.max(0, radii.tl ?? 0), maxR);
  const tr = Math.min(Math.max(0, radii.tr ?? 0), maxR);
  const br = Math.min(Math.max(0, radii.br ?? 0), maxR);
  const bl = Math.min(Math.max(0, radii.bl ?? 0), maxR);
  const right = x + width;
  const bottom = y + height;
  return [
    `M ${fmt(x + tl)} ${fmt(y)}`,
    `L ${fmt(right - tr)} ${fmt(y)}`,
    tr > 0 ? `Q ${fmt(right)} ${fmt(y)} ${fmt(right)} ${fmt(y + tr)}` : "",
    `L ${fmt(right)} ${fmt(bottom - br)}`,
    br > 0 ? `Q ${fmt(right)} ${fmt(bottom)} ${fmt(right - br)} ${fmt(bottom)}` : "",
    `L ${fmt(x + bl)} ${fmt(bottom)}`,
    bl > 0 ? `Q ${fmt(x)} ${fmt(bottom)} ${fmt(x)} ${fmt(bottom - bl)}` : "",
    `L ${fmt(x)} ${fmt(y + tl)}`,
    tl > 0 ? `Q ${fmt(x)} ${fmt(y)} ${fmt(x + tl)} ${fmt(y)}` : "",
    "Z",
  ]
    .filter(Boolean)
    .join(" ");
}

function fmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "0";
}
