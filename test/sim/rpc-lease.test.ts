import { describe, expect, it, vi } from "vitest";
import { LeaseRegistry } from "../../src/sim/lease.js";
import { makeRpcHandlers } from "../../src/sim/rpc.js";
import type { Ctx } from "../../src/sim/context.js";

describe("panel input RPCs honour LeaseRegistry", () => {
  it("blocks liveInput, liveTouch, and liveStream while an agent thread holds the device lease", async () => {
    const leases = new LeaseRegistry(() => "iPhone 17 Pro");
    const touchSpy = vi.fn(() => true);
    const streamSpy = vi.fn(() => true);
    const socket = {
      send: vi.fn(),
      tap: vi.fn(async () => undefined),
      swipe: vi.fn(async () => undefined),
      pressButton: vi.fn(async () => undefined),
      typeText: vi.fn(async () => ({ dropped: [] })),
      keyPress: vi.fn(async () => undefined),
    };

    const ctx = {
      pluginId: "xcode",
      live: {
        currentDevice: () => ({ udid: "U1", name: "iPhone 17 Pro", osVersion: "26.5" }),
        requireSocket: () => socket,
        pasteText: vi.fn(async () => undefined),
        pollForeground: vi.fn(async () => null),
        touch: touchSpy,
        stream: streamSpy,
      },
      leases: {
        acquire: (threadId: string | null) => leases.acquire("U1", threadId),
      },
    } as unknown as Ctx;

    const handlers = makeRpcHandlers(ctx);

    // Agent thread acquires the lease.
    const agentLease = leases.acquire("U1", "thr_agent");
    expect(agentLease.ok).toBe(true);

    // Panel calls (`threadId === null`) are blocked cleanly without interleaving.
    await expect(
      handlers.liveInput({ step: { kind: "tap", at: { x: 0.5, y: 0.5 } } }),
    ).rejects.toThrow("Another thread is driving iPhone 17 Pro right now.");
    expect(await handlers.liveTouch({ phase: "begin", x: 0.5, y: 0.5 })).toEqual({ ok: false });
    expect(
      await handlers.liveStream({
        events: [{ kind: "touch", phase: "begin", x: 0.5, y: 0.5, t: 10 }],
      }),
    ).toEqual({ ok: false });
    expect(touchSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();

    // Once the agent releases the lease, panel touches succeed again.
    if (agentLease.ok) agentLease.release();
    expect(await handlers.liveTouch({ phase: "begin", x: 0.5, y: 0.5 })).toEqual({ ok: true });
    // While the panel drag is open (between begin and end), an agent cannot interleave.
    expect(leases.acquire("U1", "thr_agent").ok).toBe(false);
    // Lifting the finger releases the panel gesture lease cleanly.
    expect(
      await handlers.liveStream({
        events: [{ kind: "touch", phase: "end", x: 0.5, y: 0.5, t: 20 }],
      }),
    ).toEqual({ ok: true });
    const reacquired = leases.acquire("U1", "thr_agent");
    expect(reacquired.ok).toBe(true);
    if (reacquired.ok) reacquired.release();

    // Multi-batch liveStream drag holds the lease across move batches until end.
    expect(
      await handlers.liveStream({
        events: [{ kind: "touch", phase: "begin", x: 0.2, y: 0.2, t: 30 }],
      }),
    ).toEqual({ ok: true });
    expect(leases.acquire("U1", "thr_agent").ok).toBe(false);
    expect(
      await handlers.liveStream({
        events: [{ kind: "touch", phase: "move", x: 0.3, y: 0.3, t: 40 }],
      }),
    ).toEqual({ ok: true });
    expect(leases.acquire("U1", "thr_agent").ok).toBe(false);
    expect(
      await handlers.liveStream({
        events: [{ kind: "touch", phase: "end", x: 0.4, y: 0.4, t: 50 }],
      }),
    ).toEqual({ ok: true });
    const afterDrag = leases.acquire("U1", "thr_agent");
    expect(afterDrag.ok).toBe(true);
    if (afterDrag.ok) afterDrag.release();

    expect(touchSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy).toHaveBeenCalledTimes(4);
  });

  it("parses cached booted simulator platforms and bare versions cleanly in simPick fallback", async () => {
    const ctx = {
      pluginId: "xcode",
      live: {
        devices: async () => {
          throw new Error("simctl busy");
        },
        state: () => ({ device: null }),
      },
      bootedSimulators: () => [
        { udid: "W1", name: "Apple Watch Ultra", os: "watchOS 11.2" },
        { udid: "V1", name: "Apple Vision Pro", os: "xrOS 2.2" },
        { udid: "I1", name: "iPhone 17 Pro", os: "iOS 26.5" },
      ],
      recentDestinations: () => [],
      scopeForInvocation: async () => null,
    } as unknown as Ctx;

    const handlers = makeRpcHandlers(ctx);
    const picked = await handlers.simPick({ threadId: null });
    expect(picked.device).toEqual({ udid: "I1", name: "iPhone 17 Pro", osVersion: "26.5" });
    expect(picked.alternatives).toEqual([{ udid: "I1", name: "iPhone 17 Pro", osVersion: "26.5" }]);
  });
});
