/**
 * The stills queue, keyed on the **device UDID** rather than on the project.
 *
 * The contended resource is the device. `stillsDevice` is one shared UDID by
 * design, so two projects rendering at once have different scope keys, both
 * pass a scope-keyed in-flight check, and both drive the same simulator —
 * interleaved installs, cross-contaminated exports, two runs that each look
 * valid. A stranger with forty repos and two agent queues hits that on day one.
 *
 * So: the mutex is the UDID; a second request for an *identical*
 * `(scopeKey, deviceKey)` joins the first rather than queueing behind it; a
 * different scope queues.
 *
 * Every job blocks on a process exit with an `AbortSignal` watchdog. There is
 * no polling of build state anywhere.
 */

export interface JobKey {
  udid: string;
  scopeKey: string;
  deviceKey: string;
}

export interface QueuedJob<T> {
  key: JobKey;
  run: (signal: AbortSignal) => Promise<T>;
}

interface Entry<T> {
  key: JobKey;
  run: (signal: AbortSignal) => Promise<T>;
  controller: AbortController;
  callers: number;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export class DeviceQueue {
  /** One chain per device, plus the job currently on it. */
  private running = new Map<string, Entry<unknown>>();
  private waiting = new Map<string, Array<Entry<unknown>>>();
  private controller = new AbortController();

  /**
   * Enqueue, or join an identical job already in flight.
   *
   * Joining rather than queueing matters: a panel and an agent asking for the
   * same render in the same second should produce one build, and the second
   * caller should get the first one's answer rather than a second twelve-minute
   * wait for an identical result.
   */
  enqueue<T>(
    job: QueuedJob<T>,
    callerSignal?: AbortSignal,
  ): { promise: Promise<T>; joined: boolean; queued: number } {
    if (callerSignal?.aborted) {
      return {
        promise: Promise.reject(new Error("Render cancelled.")),
        joined: false,
        queued: 0,
      };
    }

    const attachCaller = (entry: Entry<T>): Promise<T> => {
      entry.callers += 1;
      if (callerSignal === undefined) return entry.promise;
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          entry.callers = Math.max(0, entry.callers - 1);
          if (entry.callers === 0) this.cancelEntry(entry as Entry<unknown>);
          reject(new Error("Render cancelled."));
        };
        callerSignal.addEventListener("abort", onAbort, { once: true });
        entry.promise.then(
          (value) => {
            if (settled) return;
            settled = true;
            callerSignal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            if (settled) return;
            settled = true;
            callerSignal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    };

    const current = this.running.get(job.key.udid) as Entry<T> | undefined;
    if (
      current !== undefined &&
      !current.controller.signal.aborted &&
      !this.controller.signal.aborted &&
      sameWork(current.key, job.key)
    ) {
      return { promise: attachCaller(current), joined: true, queued: 0 };
    }
    const pending = (this.waiting.get(job.key.udid) ?? []) as Array<Entry<T>>;
    const alreadyQueued = pending.find((entry) => sameWork(entry.key, job.key));
    if (alreadyQueued !== undefined) {
      return { promise: attachCaller(alreadyQueued), joined: true, queued: pending.length };
    }

    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((resolveFn, rejectFn) => {
      resolve = resolveFn;
      reject = rejectFn;
    });
    const entry: Entry<T> = {
      key: job.key,
      run: job.run,
      controller: new AbortController(),
      callers: 0,
      promise,
      resolve,
      reject,
    };
    const callerPromise = attachCaller(entry);

    if (current === undefined) {
      this.start(entry as Entry<unknown>);
      return { promise: callerPromise, joined: false, queued: 0 };
    }
    pending.push(entry);
    this.waiting.set(job.key.udid, pending as Array<Entry<unknown>>);
    return { promise: callerPromise, joined: false, queued: pending.length };
  }

  private cancelEntry(entry: Entry<unknown>): void {
    const queue = this.waiting.get(entry.key.udid);
    if (queue !== undefined) {
      const idx = queue.indexOf(entry);
      if (idx !== -1) {
        queue.splice(idx, 1);
        if (queue.length === 0) this.waiting.delete(entry.key.udid);
        entry.reject(new Error("Render cancelled."));
        return;
      }
    }
    if (this.running.get(entry.key.udid) === entry) {
      entry.controller.abort();
    }
  }

  private start(entry: Entry<unknown>): void {
    this.running.set(entry.key.udid, entry);
    const signal = AbortSignal.any([this.controller.signal, entry.controller.signal]);
    entry
      .run(signal)
      .then(entry.resolve, entry.reject)
      .finally(() => {
        this.running.delete(entry.key.udid);
        const pending = this.waiting.get(entry.key.udid) ?? [];
        const next = pending.shift();
        if (next === undefined) {
          this.waiting.delete(entry.key.udid);
          return;
        }
        this.waiting.set(entry.key.udid, pending);
        this.start(next);
      });
  }

  /** How many jobs are waiting on a device, for "queued behind another project". */
  depth(udid: string): number {
    return (this.waiting.get(udid) ?? []).length + (this.running.has(udid) ? 1 : 0);
  }

  isBusy(udid: string): boolean {
    return this.running.has(udid);
  }

  /**
   * Abort everything, for reload teardown.
   *
   * Waiting jobs are rejected rather than silently dropped: a caller awaiting a
   * run that will now never happen deserves to be told, and a reload is a
   * reason.
   */
  abortAll(reason = "Xcode Simulators reloaded while this was queued."): void {
    this.controller.abort();
    for (const pending of this.waiting.values()) {
      for (const entry of pending) entry.reject(new Error(reason));
    }
    this.waiting.clear();
    this.controller = new AbortController();
  }
}

function sameWork(a: JobKey, b: JobKey): boolean {
  return a.scopeKey === b.scopeKey && a.deviceKey === b.deviceKey;
}
