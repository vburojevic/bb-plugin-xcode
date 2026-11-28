/**
 * Realtime channel name.
 *
 * Deliberately its own module with zero imports: the frontend needs this value
 * at runtime, and importing it from `contract.ts` would drag that module's
 * runtime `@bb/plugin-sdk` + zod imports into the app bundle.
 */
export const XCODE_CHANNEL = "xcode:activity";

/**
 * True when a realtime payload carries only in-flight stream progress rather
 * than a persisted state change. Panels showing historical lists ignore these
 * so streaming builds do not trigger full overview refetches twice a second.
 */
export function isLiveProgressPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const record = payload as { kind?: unknown; live?: unknown };
  return record.kind === "live-progress" || record.live !== undefined;
}
