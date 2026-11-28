/**
 * The accessibility tree, flattened, so a model can say "tap Sign in" rather
 * than guessing pixels.
 *
 * `/helper/<udid>/ax` returns the **raw** tree from the native bridge, not the
 * normalized shape serve-sim's SSE streamer emits — that normalizer runs only
 * on the `/ax` stream path, which is a subscription rather than a question. So
 * the flattening lives here, mirroring upstream's rules: drop nodes whose frame
 * is the whole screen, and stop at a cap so a pathological tree cannot become
 * an unbounded response.
 *
 * Frames come back in accessibility **points**, and the root's frame is the
 * screen in the same units — so normalizing against it is exact, where dividing
 * by the pixel dimensions would be wrong by the device scale.
 */

export interface RawAxNode {
  AXUniqueId?: string | null;
  AXLabel?: string | null;
  AXValue?: string | null;
  role_description?: string | null;
  type?: string | null;
  enabled?: boolean;
  frame?: { x: number; y: number; width: number; height: number };
  children?: RawAxNode[];
}

export interface AxElement {
  id: string;
  /** Tree position, e.g. `0.3.1`. Stable enough to disambiguate two same-named rows. */
  path: string;
  label: string;
  value: string;
  role: string;
  type: string;
  enabled: boolean;
  frame: { x: number; y: number; width: number; height: number };
}

export interface AxSnapshot {
  screen: { width: number; height: number };
  elements: AxElement[];
}

/** Upstream's own cap, so a pathological tree cannot become an endless walk. */
export const MAX_ELEMENTS = 500;
/** Maximum tree depth walked, protecting against cyclic or runaway hierarchies. */
export const MAX_DEPTH = 64;
/** Maximum total nodes visited, protecting against zero-area branching explosions. */
export const MAX_VISITED = 5_000;

function isValidFrame(frame: unknown): frame is AxElement["frame"] {
  if (typeof frame !== "object" || frame === null) return false;
  const candidate = frame as Partial<AxElement["frame"]>;
  return (
    typeof candidate.x === "number" &&
    typeof candidate.y === "number" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number" &&
    Number.isFinite(candidate.x) &&
    Number.isFinite(candidate.y) &&
    Number.isFinite(candidate.width) &&
    Number.isFinite(candidate.height) &&
    candidate.width > 0 &&
    candidate.height > 0
  );
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function asUniqueId(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

function sameFrame(a: AxElement["frame"], b: AxElement["frame"]): boolean {
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

export function flatten(raw: unknown): AxSnapshot {
  const roots = Array.isArray(raw) ? raw : [];
  const firstRoot =
    typeof roots[0] === "object" && roots[0] !== null ? (roots[0] as RawAxNode) : null;
  const screenFrame = isValidFrame(firstRoot?.frame)
    ? firstRoot.frame
    : { x: 0, y: 0, width: 1, height: 1 };
  const elements: AxElement[] = [];
  const seen = new WeakSet<object>();
  let visited = 0;

  const walk = (rawNode: unknown, path: string, depth: number): void => {
    if (
      depth > MAX_DEPTH ||
      elements.length >= MAX_ELEMENTS ||
      visited >= MAX_VISITED ||
      typeof rawNode !== "object" ||
      rawNode === null
    ) {
      return;
    }
    if (seen.has(rawNode)) return;
    seen.add(rawNode);
    visited += 1;

    const node = rawNode as RawAxNode;
    const frame = node.frame;
    // Drop zero-area/invalid nodes and containers covering the whole screen.
    if (isValidFrame(frame) && !sameFrame(frame, screenFrame)) {
      elements.push({
        id: asUniqueId(node.AXUniqueId, path),
        path,
        label: asString(node.AXLabel),
        value: asString(node.AXValue),
        role: asString(node.role_description),
        type: asString(node.type),
        enabled: node.enabled !== false,
        frame,
      });
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (
      let i = 0;
      i < children.length && elements.length < MAX_ELEMENTS && visited < MAX_VISITED;
      i += 1
    ) {
      walk(children[i], `${path}.${i}`, depth + 1);
    }
  };

  for (
    let i = 0;
    i < roots.length && elements.length < MAX_ELEMENTS && visited < MAX_VISITED;
    i += 1
  ) {
    walk(roots[i], String(i), 0);
  }

  return { screen: { width: screenFrame.width, height: screenFrame.height }, elements };
}

export interface Match {
  element: AxElement;
  /** Normalized 0–1, the centre of the element's frame. */
  point: { x: number; y: number };
}

/**
 * Find an element by label, value, or accessibility identifier (`AXUniqueId`).
 *
 * Exact beats prefix beats substring, and `AXLabel`/`AXValue` beat `AXUniqueId`
 * on ties. Disabled elements are matched last rather than skipped, because "the
 * button is there but greyed out" is a more useful failure than "I could not
 * find it".
 */
export function findByLabel(snapshot: AxSnapshot, label: string): Match | null {
  const wanted = label.trim().toLowerCase();
  if (wanted === "") return null;

  const score = (element: AxElement): number => {
    const textCandidates = [element.label, element.value]
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value !== "");
    let best = Number.POSITIVE_INFINITY;
    for (const candidate of textCandidates) {
      if (candidate === wanted) best = Math.min(best, 0);
      else if (candidate.startsWith(wanted)) best = Math.min(best, 1);
      else if (candidate.includes(wanted)) best = Math.min(best, 2);
    }
    // Fall back to explicit AXUniqueId (never synthetic tree paths).
    if (element.id !== element.path) {
      const uniqueId = element.id.trim().toLowerCase();
      if (uniqueId !== "") {
        if (uniqueId === wanted) best = Math.min(best, 0.5);
        else if (uniqueId.startsWith(wanted)) best = Math.min(best, 1.5);
        else if (uniqueId.includes(wanted)) best = Math.min(best, 2.5);
      }
    }
    return element.enabled ? best : best + 10;
  };

  let bestElement: AxElement | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const element of snapshot.elements) {
    const value = score(element);
    if (value < bestScore) {
      bestScore = value;
      bestElement = element;
    }
  }
  if (bestElement === null || !Number.isFinite(bestScore)) return null;

  return { element: bestElement, point: centreOf(snapshot, bestElement) };
}

export function centreOf(snapshot: AxSnapshot, element: AxElement): { x: number; y: number } {
  const width = snapshot.screen.width || 1;
  const height = snapshot.screen.height || 1;
  return {
    x: clamp01((element.frame.x + element.frame.width / 2) / width),
    y: clamp01((element.frame.y + element.frame.height / 2) / height),
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * What to say when a label matches nothing.
 *
 * Naming a few things that *are* on screen turns a dead end into a next step —
 * a model that asked for "Sign In" and is told "Log in" is present will get it
 * right on the retry, where "not found" sends it to guess coordinates.
 */
export function describeMiss(snapshot: AxSnapshot, label: string): string {
  const visible = snapshot.elements
    .map(
      (element) =>
        element.label.trim() ||
        element.value.trim() ||
        (element.id !== element.path ? element.id.trim() : ""),
    )
    .filter((text) => text !== "")
    .slice(0, 8);
  if (visible.length === 0) {
    return `Nothing on screen is labelled "${label}", and the simulator reported no labelled elements at all.`;
  }
  return `Nothing on screen is labelled "${label}". Visible labels include: ${visible.join(", ")}.`;
}
