import { describe, expect, it } from "vitest";

import {
  BACKOFF_ENTER_STREAK,
  BACKOFF_RECOVER_STREAK,
  PROBE_DUTY_FACTOR,
  PROBE_MAX_SLEEP_MS,
  ProbeCadence,
  runProbeIteration,
} from "../src/probe-cadence";

describe("ProbeCadence", () => {
  it("requires 3 consecutive slow probe ticks before backing off", () => {
    const cadence = new ProbeCadence();

    // 1st and 2nd slow ticks stay at normal cadence.
    expect(
      cadence.record({ probeElapsedMs: 1_500, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 2_000, backedOff: false, transition: null });

    expect(
      cadence.record({ probeElapsedMs: 1_500, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 2_000, backedOff: false, transition: null });

    // A fast tick resets the slow streak so transient blips never back off.
    expect(
      cadence.record({ probeElapsedMs: 100, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 2_000, backedOff: false, transition: null });

    // Now 3 consecutive slow ticks enter backoff on the 3rd.
    for (let i = 1; i < BACKOFF_ENTER_STREAK; i += 1) {
      expect(
        cadence.record({ probeElapsedMs: 2_000, scanIntervalMs: 2_000, failed: false }),
      ).toEqual({ cooldownMs: 2_000, backedOff: false, transition: null });
    }
    expect(
      cadence.record({ probeElapsedMs: 2_000, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({
      cooldownMs: 2_000 * PROBE_DUTY_FACTOR,
      backedOff: true,
      transition: "backed-off",
    });

    // Continued slow ticks stay backed off without re-emitting a transition.
    expect(
      cadence.record({ probeElapsedMs: 50_000, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({
      cooldownMs: PROBE_MAX_SLEEP_MS,
      backedOff: true,
      transition: null,
    });
  });

  it("requires 2 consecutive fast probe ticks before recovering from backoff", () => {
    const cadence = new ProbeCadence();
    for (let i = 0; i < BACKOFF_ENTER_STREAK; i += 1) {
      cadence.record({ probeElapsedMs: 2_500, scanIntervalMs: 2_000, failed: false });
    }
    expect(cadence.isBackedOff()).toBe(true);

    // 1st fast tick holds backoff (no immediate flap back to normal).
    expect(
      cadence.record({ probeElapsedMs: 80, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 5_000, backedOff: true, transition: null });

    // A slow tick interrupts recovery without emitting a duplicate transition.
    expect(
      cadence.record({ probeElapsedMs: 3_000, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 6_000, backedOff: true, transition: null });

    // 2 consecutive fast ticks recover on the 2nd.
    for (let i = 1; i < BACKOFF_RECOVER_STREAK; i += 1) {
      expect(
        cadence.record({ probeElapsedMs: 50, scanIntervalMs: 2_000, failed: false }),
      ).toEqual({ cooldownMs: 6_000, backedOff: true, transition: null });
    }
    expect(
      cadence.record({ probeElapsedMs: 50, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 2_000, backedOff: false, transition: "recovered" });
  });

  it("backs off exponentially on failures without emitting cadence transitions", () => {
    const cadence = new ProbeCadence();
    expect(
      cadence.record({ probeElapsedMs: 50, scanIntervalMs: 2_000, failed: true }),
    ).toEqual({ cooldownMs: 4_000, backedOff: false, transition: null });
    expect(
      cadence.record({ probeElapsedMs: 50, scanIntervalMs: 2_000, failed: true }),
    ).toEqual({ cooldownMs: 8_000, backedOff: false, transition: null });
  });
});

describe("runProbeIteration", () => {
  it("excludes sweep duration from probe elapsed time so periodic 30s sweeps never trigger backoff", async () => {
    let clock = 1_000_000;
    const cadence = new ProbeCadence();
    const state = { sinceSweep: 28_000, pendingVerdicts: false };
    const debugs: string[] = [];
    const warns: string[] = [];
    let sweeps = 0;
    const ac = new AbortController();

    for (let i = 0; i < 6; i += 1) {
      const result = await runProbeIteration(
        {
          cadence,
          scanIntervalMs: 2_000,
          probeTick: async () => {
            clock += 40;
            return false;
          },
          sweep: async () => {
            sweeps += 1;
            clock += 4_100;
            return false;
          },
          hasOpenRuns: () => false,
          publishSoon: () => undefined,
          maybePrune: () => undefined,
          log: {
            debug: (m) => debugs.push(m),
            warn: (m) => warns.push(m),
          },
          now: () => clock,
        },
        state,
        ac.signal,
      );
      expect(result.aborted).toBe(false);
      expect(result.probeElapsedMs).toBe(40);
      expect(result.cooldownMs).toBe(2_000);
      expect(cadence.isBackedOff()).toBe(false);
    }

    expect(sweeps).toBeGreaterThanOrEqual(1);
    expect(debugs).toEqual([]);
    expect(warns).toEqual([]);
  });

  it("logs cadence transitions at debug level only after sustained slow probe ticks", async () => {
    let clock = 1_000_000;
    let probeCostMs = 2_000;
    const cadence = new ProbeCadence();
    const state = { sinceSweep: 0, pendingVerdicts: false };
    const debugs: string[] = [];
    const warns: string[] = [];
    const ac = new AbortController();

    const step = () =>
      runProbeIteration(
        {
          cadence,
          scanIntervalMs: 2_000,
          probeTick: async () => {
            clock += probeCostMs;
            return false;
          },
          sweep: async () => false,
          hasOpenRuns: () => false,
          publishSoon: () => undefined,
          maybePrune: () => undefined,
          log: {
            debug: (m) => debugs.push(m),
            warn: (m) => warns.push(m),
          },
          now: () => clock,
        },
        state,
        ac.signal,
      );

    await step();
    await step();
    expect(debugs).toHaveLength(0);

    // 3rd slow tick enters backoff at debug level.
    const backed = await step();
    expect(backed.cooldownMs).toBe(4_000);
    expect(debugs).toHaveLength(1);
    expect(debugs[0]).toContain("backing off to 4000ms");

    // 1st fast tick stays backed off; 2nd fast tick recovers at debug level.
    probeCostMs = 50;
    const firstFast = await step();
    expect(firstFast.cooldownMs).toBe(4_000);
    expect(debugs).toHaveLength(1);

    const recovered = await step();
    expect(recovered.cooldownMs).toBe(2_000);
    expect(debugs).toHaveLength(2);
    expect(debugs[1]).toBe("probe tick back to normal cadence");
    expect(warns).toEqual([]);
  });

  it("returns aborted without warning or recording a failure when a throw happens after abort", async () => {
    const cadence = new ProbeCadence();
    const state = { sinceSweep: 0, pendingVerdicts: false };
    const debugs: string[] = [];
    const warns: string[] = [];
    const ac = new AbortController();

    const result = await runProbeIteration(
      {
        cadence,
        scanIntervalMs: 2_000,
        probeTick: async () => {
          ac.abort();
          throw new DOMException("aborted", "AbortError");
        },
        sweep: async () => false,
        hasOpenRuns: () => false,
        publishSoon: () => undefined,
        maybePrune: () => undefined,
        log: {
          debug: (m) => debugs.push(m),
          warn: (m) => warns.push(m),
        },
      },
      state,
      ac.signal,
    );

    expect(result.aborted).toBe(true);
    expect(result.cooldownMs).toBe(0);
    expect(warns).toEqual([]);
    expect(debugs).toEqual([]);
    // Cadence failure counter stayed clean (next normal tick stays at 2s).
    expect(
      cadence.record({ probeElapsedMs: 20, scanIntervalMs: 2_000, failed: false }),
    ).toEqual({ cooldownMs: 2_000, backedOff: false, transition: null });
  });
});
