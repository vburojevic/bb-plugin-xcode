import { describe, expect, it } from "vitest";
import { DeviceQueue } from "../../src/sim/queue.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("DeviceQueue cancellation and coalescing", () => {
  const keyA = { udid: "U1", scopeKey: "scope-a", deviceKey: "dev-a" };
  const keyB = { udid: "U1", scopeKey: "scope-b", deviceKey: "dev-a" };

  it("keeps a shared job running when only one of two callers aborts", async () => {
    const queue = new DeviceQueue();
    const runDeferred = deferred<string>();
    let observedAborted: boolean | null = null;
    let runs = 0;

    const c1 = new AbortController();
    const c2 = new AbortController();

    const first = queue.enqueue(
      {
        key: keyA,
        run: (signal) => {
          runs += 1;
          signal.addEventListener("abort", () => {
            observedAborted = true;
          });
          observedAborted = signal.aborted;
          return runDeferred.promise;
        },
      },
      c1.signal,
    );
    const second = queue.enqueue(
      {
        key: keyA,
        run: async () => {
          runs += 1;
          return "should-not-run";
        },
      },
      c2.signal,
    );

    expect(first.joined).toBe(false);
    expect(second.joined).toBe(true);
    expect(runs).toBe(1);

    c1.abort();
    await expect(first.promise).rejects.toThrow("Render cancelled.");
    expect(observedAborted).toBe(false);

    runDeferred.resolve("look_1");
    await expect(second.promise).resolves.toBe("look_1");
  });

  it("cancels a waiting job when its sole caller aborts", async () => {
    const queue = new DeviceQueue();
    const firstDeferred = deferred<string>();
    let secondStarted = false;

    const first = queue.enqueue({ key: keyA, run: () => firstDeferred.promise });
    const c2 = new AbortController();
    const second = queue.enqueue(
      {
        key: keyB,
        run: async () => {
          secondStarted = true;
          return "look_b";
        },
      },
      c2.signal,
    );

    expect(second.queued).toBe(1);
    c2.abort();
    await expect(second.promise).rejects.toThrow("Render cancelled.");
    expect(queue.depth("U1")).toBe(1);

    firstDeferred.resolve("look_a");
    await expect(first.promise).resolves.toBe("look_a");
    expect(secondStarted).toBe(false);
  });

  it("does not join an already-aborted running job that is still unwinding", async () => {
    const queue = new DeviceQueue();
    const firstCleanup = deferred<void>();
    let firstAborted = false;
    let secondRuns = 0;

    const c1 = new AbortController();
    const first = queue.enqueue(
      {
        key: keyA,
        run: async (signal) => {
          signal.addEventListener("abort", () => {
            firstAborted = true;
          });
          await firstCleanup.promise;
          throw new Error("aborted cleanup");
        },
      },
      c1.signal,
    );

    // Sole caller aborts; running entry is now aborted but still unwinding in `finally`.
    c1.abort();
    await expect(first.promise).rejects.toThrow("Render cancelled.");
    expect(firstAborted).toBe(true);

    // New caller arrives for identical work during teardown: must queue a fresh run, NOT join the aborted one.
    const second = queue.enqueue({
      key: keyA,
      run: async (signal) => {
        secondRuns += 1;
        expect(signal.aborted).toBe(false);
        return "fresh_look";
      },
    });
    expect(second.joined).toBe(false);
    expect(second.queued).toBe(1);

    firstCleanup.resolve();
    await expect(second.promise).resolves.toBe("fresh_look");
    expect(secondRuns).toBe(1);
  });
});
