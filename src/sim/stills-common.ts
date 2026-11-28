/**
 * Zero-storage Stills constants and pure helpers shared between the server
 * Stills engine (`src/sim/stills.ts`) and the remote `bb.host` worker
 * (`src/host/sim.ts`).
 *
 * Kept free of SQLite and FrameStore imports so `dist/host.js` never depends
 * on tree-shaking to stay decoupled from server storage.
 */
import type { BuildTarget } from "./xcodebuild.js";

/** The two variables SnapshotPreviews reads from the runner's environment. */
export const MANIFEST_ENV = "SNAPSHOTS_ALL_IMAGE_NAMES_FILE";
export const EXPORT_ENV = "SNAPSHOTS_EXPORT_DIR";
/** Set so app code can gate network and analytics. Advice, not enforcement. */
export const PREVIEWS_ENV = "SNAPSHOTS_RUNNING_FOR_PREVIEWS";

export const MAX_EXPORT_FRAMES = 1000;
export const MAX_EXPORT_PNG_BYTES = 32 * 1024 * 1024;
export const MAX_EXPORT_SIDECAR_BYTES = 64 * 1024;
export const MAX_EXPORT_TOTAL_BYTES = 512 * 1024 * 1024;
export const MAX_EXPORT_IMAGE_EDGE = 16_384;
export const MAX_EXPORT_IMAGE_PIXELS = 64 * 1024 * 1024;
export const MAX_EXPORT_MANIFEST_BYTES = 1024 * 1024;
export const MAX_EXPORT_MANIFEST_NAME_BYTES = 4096;

const MANIFEST_FILENAMES = new Set(["Package.swift", "project.yml", "project.yaml", "Project.swift"]);

/** Directory containing the project or package, relative to the checkout. */
export function dirOf(target: Pick<BuildTarget, "shape" | "projectRelPath">): string {
  const parts = target.projectRelPath.split("/");
  const last = parts.at(-1) ?? "";
  if (
    target.shape === "xcworkspace" ||
    target.shape === "xcodeproj" ||
    MANIFEST_FILENAMES.has(last)
  ) {
    return parts.slice(0, -1).join("/");
  }
  return target.projectRelPath;
}

/**
 * Read the manifest SnapshotPreviews wrote.
 *
 * One name per line. Blank lines and a trailing newline are ordinary; anything
 * else is not something to guess at, so unparseable content yields an empty
 * manifest and the run reports "we don't know" rather than a wrong denominator.
 */
export function parseManifest(text: string): string[] {
  const names = [
    ...new Set(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    ),
  ].sort();
  if (names.length > MAX_EXPORT_FRAMES) {
    throw new Error(`The preview manifest exceeds the ${MAX_EXPORT_FRAMES}-entry safety limit.`);
  }
  if (names.some((name) => Buffer.byteLength(name, "utf8") > MAX_EXPORT_MANIFEST_NAME_BYTES)) {
    throw new Error("The preview manifest contains a name beyond the safety limit.");
  }
  return names;
}

/**
 * Translate SnapshotPreviews' one opaque failure into something actionable.
 */
export function explainRenderFailure(logText: string): string | null {
  if (!logText.includes("Did not render")) return null;
  return "This preview took longer than 10s to lay out — usually an unbounded List.";
}

/**
 * The sentence for a render that succeeded and exported nothing.
 */
export function explainEmptyRender(expectedCount: number): string {
  const previews = expectedCount === 1 ? "1 preview" : `${expectedCount} previews`;
  return (
    `The render pass reported success and exported nothing: ${previews} found, 0 rendered.\n\n` +
    `The usual cause is a test target with no host application. SnapshotPreviews renders through a real window, ` +
    `so a target that runs without an app fails every render — and still reports its tests as passing. ` +
    `Set a Host Application on the snapshot test target, then run this again.`
  );
}

/** The sentence for a `.xctestrun` that carries no test target at all. */
export function explainNoTestAction(scheme: string): string {
  return (
    `The scheme ${scheme} built, but it has no test action — so there is nothing to render previews with.\n\n` +
    `Pick a scheme that runs your snapshot tests (the setting is "scheme"), or add the snapshot test target ` +
    `to this scheme's Test action in Xcode.`
  );
}
