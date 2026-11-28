/**
 * Probe-loop cadence and overload backoff.
 *
 * The probe ticks every `scanIntervalMs` (default 2s) and periodically runs a
 * slower sweep or full scan (every 4 to 30s). Backoff measures ONLY
 * `probeTick()` so normal periodic sweeps never trip overload backoff, and
 * applies hysteresis (consecutive slow ticks to enter, consecutive fast ticks
 * to recover) so a single slow `ps` blip does not flap the cadence or spam
 * the log.
 */

/**
 * Share of wall-clock the process probe may consume once backed off. A tick
 * costing 40s is followed by an 80s pause (capped at `PROBE_MAX_SLEEP_MS`),
 * so the probe never exceeds a third of one core's worth of attention.
 */
export const PROBE_DUTY_FACTOR = 2;
export const PROBE_MAX_SLEEP_MS = 60_000;
/** Consecutive slow `probeTick()` runs required before entering backoff. */
export const BACKOFF_ENTER_STREAK = 3;
/** Consecutive normal-speed `probeTick()` runs required before recovering. */
export const BACKOFF_RECOVER_STREAK = 2;

export type CadenceTransition = "backed-off" | "recovered" | null;

export interface CadenceDecision {
  cooldownMs: number;
  backedOff: boolean;
  transition: CadenceTransition;
}

export class ProbeCadence {
  private failures = 0;
  private backedOff = false;
  private slowStreak = 0;
  private fastStreak = 0;
  private backoffCooldownMs = 0;

  isBackedOff(): boolean {
    return this.backedOff;
  }

  record(input: {
    probeElapsedMs: number;
    scanIntervalMs: number;
    failed: boolean;
  }): CadenceDecision {
    const { probeElapsedMs, scanIntervalMs, failed } = input;
    if (failed) {
      this.failures = Math.min(this.failures + 1, 5);
      this.slowStreak = 0;
      this.fastStreak = 0;
      return {
        cooldownMs: Math.min(
          scanIntervalMs * 2 ** this.failures,
          PROBE_MAX_SLEEP_MS,
        ),
        backedOff: this.backedOff,
        transition: null,
      };
    }

    this.failures = 0;
    const dutyCooldown = Math.min(
      Math.max(scanIntervalMs, probeElapsedMs * PROBE_DUTY_FACTOR),
      PROBE_MAX_SLEEP_MS,
    );
    const isSlow = dutyCooldown > scanIntervalMs;

    if (isSlow) {
      this.slowStreak += 1;
      this.fastStreak = 0;
      if (this.backedOff) {
        this.backoffCooldownMs = dutyCooldown;
        return {
          cooldownMs: dutyCooldown,
          backedOff: true,
          transition: null,
        };
      }
      if (this.slowStreak >= BACKOFF_ENTER_STREAK) {
        this.backedOff = true;
        this.backoffCooldownMs = dutyCooldown;
        return {
          cooldownMs: dutyCooldown,
          backedOff: true,
          transition: "backed-off",
        };
      }
      return {
        cooldownMs: scanIntervalMs,
        backedOff: false,
        transition: null,
      };
    }

    this.slowStreak = 0;
    if (this.backedOff) {
      this.fastStreak += 1;
      if (this.fastStreak >= BACKOFF_RECOVER_STREAK) {
        this.backedOff = false;
        this.fastStreak = 0;
        this.backoffCooldownMs = 0;
        return {
          cooldownMs: scanIntervalMs,
          backedOff: false,
          transition: "recovered",
        };
      }
      return {
        cooldownMs: Math.min(
          Math.max(scanIntervalMs, this.backoffCooldownMs),
          PROBE_MAX_SLEEP_MS,
        ),
        backedOff: true,
        transition: null,
      };
    }

    this.fastStreak = 0;
    return {
      cooldownMs: scanIntervalMs,
      backedOff: false,
      transition: null,
    };
  }
}

export interface ProbeIterationState {
  sinceSweep: number;
  pendingVerdicts: boolean;
}

export interface ProbeIterationDeps {
  cadence: ProbeCadence;
  scanIntervalMs: number;
  probeTick(now: number, signal: AbortSignal): Promise<boolean>;
  /** Periodic sweep step (e.g. `sweepOnly` or `fullScan` when discovery is due). */
  sweep(now: number, signal: AbortSignal): Promise<boolean>;
  hasOpenRuns(): boolean;
  publishSoon(): void;
  maybePrune(): void;
  log: { debug(m: string): void; warn(m: string): void };
  now?: () => number;
}

/**
 * Execute one iteration of the background probe loop.
 *
 * Measures `probeElapsedMs` strictly around `probeTick()` so periodic sweeps
 * (which legitimately take seconds) never trigger overload backoff, emits
 * cadence transitions at `debug` level, and exits cleanly when aborted.
 */
export async function runProbeIteration(
  deps: ProbeIterationDeps,
  state: ProbeIterationState,
  signal: AbortSignal,
): Promise<{ aborted: boolean; cooldownMs: number; probeElapsedMs: number }> {
  const now = deps.now ?? Date.now;
  let probeElapsedMs = 0;
  let failed = false;

  try {
    const probeStartedAt = now();
    const changed = await deps.probeTick(probeStartedAt, signal);
    probeElapsedMs = Math.max(0, now() - probeStartedAt);
    // A sweep can run for a minute; without these re-checks a reload mid-sweep
    // lets the publish below fire on a disposed handle.
    if (signal.aborted) {
      return { aborted: true, cooldownMs: 0, probeElapsedMs };
    }
    if (changed) deps.publishSoon();

    const open = deps.hasOpenRuns();
    state.sinceSweep += deps.scanIntervalMs;
    const due = state.pendingVerdicts
      ? state.sinceSweep >= 4_000
      : state.sinceSweep >= 30_000;
    if (due) {
      state.sinceSweep = 0;
      const swept = await deps.sweep(now(), signal);
      if (signal.aborted) {
        return { aborted: true, cooldownMs: 0, probeElapsedMs };
      }
      if (swept) deps.publishSoon();
      state.pendingVerdicts = deps.hasOpenRuns();
    } else if (open) {
      state.pendingVerdicts = true;
    }

    deps.maybePrune();
  } catch (error: unknown) {
    if (signal.aborted) {
      return { aborted: true, cooldownMs: 0, probeElapsedMs };
    }
    failed = true;
    deps.log.warn(`probe tick failed: ${String(error)}`);
  }

  const decision = deps.cadence.record({
    probeElapsedMs,
    scanIntervalMs: deps.scanIntervalMs,
    failed,
  });
  if (decision.transition === "backed-off") {
    deps.log.debug(
      `probe tick took ${probeElapsedMs}ms; backing off to ${decision.cooldownMs}ms while the host is loaded`,
    );
  } else if (decision.transition === "recovered") {
    deps.log.debug("probe tick back to normal cadence");
  }

  return { aborted: false, cooldownMs: decision.cooldownMs, probeElapsedMs };
}
