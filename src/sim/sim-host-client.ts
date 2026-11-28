/**
 * Talking to the capture host over its loopback HTTP surface.
 *
 * Every call carries the per-boot secret. Every call that touches a
 * `/helper/…` route is preceded by a `Booted` confirmation from the caller,
 * because a UDID from our own cache is untrusted input — the user can shut the
 * device down between our poll and our request.
 *
 * `/health` is **not** a liveness probe: it is `sendJson(200, {status:"ok"})`
 * on a session that may be about to fail. Liveness is `/config` returning
 * non-zero dimensions.
 */
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface SimHostAddress {
  port: number;
  secret: string;
  /** Opens the MJPEG route only; see `SimHostHandle.streamToken`. */
  streamToken: string;
}

/** A single encoded simulator frame must remain bounded even if the child lies. */
export const MAX_JPEG_FRAME_BYTES = 32 * 1024 * 1024;
/** Upper ceiling for a single MP4 recording written to disk. */
export const MAX_RECORDING_BYTES = 128 * 1024 * 1024;

export class SimHostError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "SimHostError";
  }
}

interface RequestOptions {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * One request against the child, returning the raw response so a caller can
 * either read it as JSON or pipe it.
 *
 * The secret goes in a header rather than the query string, so it cannot end
 * up in an access log or a referrer. Only the separate, stream-only token has
 * a query-string form, for an image URL that cannot set headers.
 */
export function open(
  address: SimHostAddress,
  options: RequestOptions,
): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const payload = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body), "utf8");
    const req = request(
      {
        host: "127.0.0.1",
        port: address.port,
        method: options.method,
        path: options.path,
        headers: {
          "x-xcode-simulators-key": address.secret,
          ...(payload === null
            ? {}
            : { "content-type": "application/json", "content-length": String(payload.length) }),
        },
      },
      (response) => {
        // `timeoutMs` bounds waiting for response headers; once headers arrive,
        // clear the socket idle timer so long-lived static-screen streams do not
        // get torn down after 5 seconds of quiet pixels.
        req.setTimeout(0);
        resolve(response);
      },
    );
    if (options.timeoutMs !== undefined) {
      req.setTimeout(options.timeoutMs, () => {
        req.destroy(new SimHostError(`The capture host did not answer ${options.path} in time.`, null));
      });
    }
    const onAbort = (): void => {
      req.destroy(new Error("aborted"));
    };
    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      // AbortSignal does not replay an abort to listeners added afterward.
      // A browser can disconnect in the tick between constructing the route
      // controller and opening this request, so handle that state explicitly.
      if (options.signal.aborted) onAbort();
      req.once("close", () => options.signal?.removeEventListener("abort", onAbort));
    }
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function readBinaryBody(
  response: IncomingMessage,
  limit: number,
  timeoutMs?: number,
  path?: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      response.destroy(
        new SimHostError(`The capture host did not finish ${path ?? "the response"} in time.`, null),
      );
    }, timeoutMs);
    timer.unref?.();
  }
  try {
    for await (const chunk of response) {
      const buffer = chunk as Buffer;
      total += buffer.length;
      if (total > limit) {
        response.destroy();
        throw new SimHostError("The capture host returned more than we are willing to read.", response.statusCode ?? null);
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function readBody(
  response: IncomingMessage,
  limit = 8 * 1024 * 1024,
  timeoutMs?: number,
  path?: string,
): Promise<string> {
  return (await readBinaryBody(response, limit, timeoutMs, path)).toString("utf8");
}

async function json<T>(address: SimHostAddress, options: RequestOptions): Promise<T> {
  const response = await open(address, options);
  const body = await readBody(response, 8 * 1024 * 1024, options.timeoutMs, options.path);
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    throw new SimHostError(body.trim() || `The capture host answered ${status}.`, status);
  }
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new SimHostError(`The capture host did not return JSON from ${options.path}.`, status);
  }
}

/**
 * Start capturing a device, booting it if necessary.
 *
 * This blocks for the **entire boot** — `simctl boot` then `simctl bootstatus
 * -b` with a 180-second timeout inside serve-sim — so it is never awaited
 * inside an RPC handler. `liveStart` fires it into the background and returns
 * `{status: "booting"}` immediately.
 */
export async function startDevice(
  address: SimHostAddress,
  udid: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await json<{ ok?: boolean; error?: string }>(address, {
    method: "POST",
    path: "/grid/api/start",
    body: { udid },
    timeoutMs: 300_000,
    signal,
  });
  if (result.ok !== true) {
    throw new SimHostError(result.error ?? "The simulator did not start.", null);
  }
}

/**
 * Shut a device down *through the child*.
 *
 * serve-sim's own route calls `closeDeviceSession(udid)` before it shells out,
 * which is the only way to evict the child's cached capture session. Going
 * straight to `simctl shutdown` leaves the child holding a session bound to a
 * dead device, and the next start reuses it and produces no frames.
 *
 * That makes this the right call even for a device that is *already* down: the
 * `simctl` half fails harmlessly and the session is still evicted.
 */
export async function shutdownDevice(address: SimHostAddress, udid: string): Promise<void> {
  try {
    await json<{ ok?: boolean }>(address, {
      method: "POST",
      path: "/grid/api/shutdown",
      body: { udid },
      timeoutMs: 60_000,
    });
  } catch (error) {
    // A 500 here means `simctl shutdown` complained — usually because the
    // device was already down. The session eviction happened first regardless,
    // which is the part we came for.
    if (!(error instanceof SimHostError)) throw error;
  }
}

export interface DeviceConfig {
  width: number;
  height: number;
  orientation: string;
}

export function deviceConfig(address: SimHostAddress, udid: string): Promise<DeviceConfig> {
  return json<DeviceConfig>(address, {
    method: "GET",
    path: `/helper/${udid}/config`,
    timeoutMs: 5000,
  });
}

export interface HostStreamStatus {
  viewers: number;
  upstreamEncoders: 0 | 1;
  generation: number;
  restarts: number;
  slowViewerDrops: number;
  lastPacketAgeMs: number | null;
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Read fanout counters on demand through the master-header-only route.
 *
 * This is deliberately a question, not a health poll. The raw child has no
 * reason to wake merely so a dashboard can rediscover that nobody is watching;
 * capture and status tools ask at the moment their evidence is requested.
 */
export async function streamStatus(address: SimHostAddress, udid: string): Promise<HostStreamStatus> {
  const raw = await json<Record<string, unknown>>(address, {
    method: "GET",
    path: `/helper/${udid}/stream-status`,
    timeoutMs: 5000,
  });
  if (
    !counter(raw.viewers) ||
    (raw.upstreamEncoders !== 0 && raw.upstreamEncoders !== 1) ||
    !counter(raw.generation) ||
    !counter(raw.restarts) ||
    !counter(raw.slowViewerDrops) ||
    (raw.lastPacketAgeMs !== null && !counter(raw.lastPacketAgeMs))
  ) {
    throw new SimHostError("The capture host returned malformed stream counters.", 200);
  }
  return {
    viewers: raw.viewers,
    upstreamEncoders: raw.upstreamEncoders,
    generation: raw.generation,
    restarts: raw.restarts,
    slowViewerDrops: raw.slowViewerDrops,
    lastPacketAgeMs: raw.lastPacketAgeMs,
  };
}

export interface ForegroundApp {
  bundleId: string | null;
  pid: number | null;
}

/**
 * What is on screen right now.
 *
 * Answers 503 with `{error: "foreground_unavailable"}` while the simulator's
 * accessibility service is warming up, which is a normal state in the first
 * seconds after a boot rather than a failure worth surfacing.
 */
export async function foregroundApp(
  address: SimHostAddress,
  udid: string,
  signal?: AbortSignal,
): Promise<ForegroundApp> {
  try {
    const raw = await json<{ bundleId?: unknown; pid?: unknown }>(address, {
      method: "GET",
      path: `/helper/${udid}/foreground`,
      timeoutMs: 5000,
      signal,
    });
    return {
      bundleId: typeof raw.bundleId === "string" && raw.bundleId !== "" ? raw.bundleId : null,
      pid: typeof raw.pid === "number" ? raw.pid : null,
    };
  } catch {
    return { bundleId: null, pid: null };
  }
}

/**
 * The accessibility tree, raw.
 *
 * This endpoint returns the native bridge's tree unchanged — serve-sim's
 * normalizer runs only on its `/ax` **stream**, which is a subscription rather
 * than a question. `src/ax.ts` does the flattening, which also makes it
 * testable against a recorded tree with no simulator.
 */
export function accessibility(
  address: SimHostAddress,
  udid: string,
  signal?: AbortSignal,
): Promise<unknown> {
  return json<unknown>(address, {
    method: "GET",
    path: `/helper/${udid}/ax`,
    // The bridge can take a few seconds on a busy screen, and answering "not
    // found" because we gave up early is the worst possible failure here.
    timeoutMs: 20_000,
    signal,
  });
}

/**
 * Capture a single JPEG frame directly from the native addon's on-demand
 * `snapshot.jpg` route, avoiding spinning up an MJPEG encoder subscription.
 * Falls back to `grabFrame` when the host does not expose or cannot fulfill
 * the native snapshot route.
 */
export async function snapshotJpeg(
  address: SimHostAddress,
  udid: string,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) throw new SimHostError("Capture aborted.", null);
  try {
    const path = `/helper/${udid}/snapshot.jpg`;
    const response = await open(address, {
      method: "GET",
      path,
      timeoutMs,
      signal,
    });
    if ((response.statusCode ?? 0) === 200) {
      const body = await readBinaryBody(response, MAX_JPEG_FRAME_BYTES, timeoutMs, path);
      if (body.length > 0) return body;
    } else {
      response.destroy();
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    // Fall back to grabbing one frame off the MJPEG stream below.
  }
  return grabFrame(address, udid, timeoutMs, signal);
}

/**
 * A single JPEG frame, pulled off the MJPEG stream and then disconnected.
 *
 * There is no still-image endpoint; the stream is the only source of pixels.
 * The multipart boundary is `--frame` with a `Content-Length` header per part,
 * so one part can be read exactly rather than scanned for JPEG markers.
 */
export async function grabFrame(
  address: SimHostAddress,
  udid: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<Buffer> {
  const response = await open(address, {
    method: "GET",
    path: `/helper/${udid}/stream.mjpeg`,
    timeoutMs,
    signal,
  });
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    response.destroy();
    throw new SimHostError(`The simulator's stream answered ${status}.`, status);
  }

  if (signal?.aborted) {
    response.destroy();
    throw new SimHostError("Capture aborted.", null);
  }

  return new Promise<Buffer>((resolve, reject) => {
    let headerBuffer = Buffer.alloc(0);
    let expected: number | null = null;
    const bodyChunks: Buffer[] = [];
    let bodyBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      finish(new SimHostError("Capture aborted.", null));
    };

    const finish = (result: Buffer | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      response.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const consumeBody = (chunk: Buffer): void => {
      if (expected === null || settled) return;
      const remaining = expected - bodyBytes;
      if (remaining <= 0) return;
      const accepted = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      bodyChunks.push(accepted);
      bodyBytes += accepted.length;
      if (bodyBytes === expected) finish(Buffer.concat(bodyChunks, expected));
    };

    timer = setTimeout(
      () => finish(new SimHostError("No frame arrived from the simulator.", null)),
      timeoutMs,
    );
    timer.unref?.();

    response.on("data", (chunk: Buffer) => {
      if (expected === null) {
        headerBuffer = Buffer.concat([headerBuffer, chunk]);
        const headerEnd = headerBuffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          // A part header that never ends is a malformed stream, not a slow one.
          if (headerBuffer.length > 8192) {
            finish(new SimHostError("The simulator's stream sent no part header.", null));
          }
          return;
        }
        const header = headerBuffer.subarray(0, headerEnd).toString("ascii");
        const length = /content-length:\s*(\d+)/i.exec(header);
        if (length === null) {
          finish(new SimHostError("The simulator's stream sent no Content-Length.", null));
          return;
        }
        expected = Number.parseInt(length[1]!, 10);
        if (!Number.isSafeInteger(expected) || expected <= 0 || expected > MAX_JPEG_FRAME_BYTES) {
          finish(new SimHostError("The simulator's frame was larger than the safety limit.", null));
          return;
        }
        const firstBody = headerBuffer.subarray(headerEnd + 4);
        headerBuffer = Buffer.alloc(0);
        consumeBody(firstBody);
        return;
      }
      consumeBody(chunk);
    });
    response.on("error", (error) => {
      finish(error);
    });
    response.on("end", () => {
      finish(new SimHostError("The simulator's stream ended before a frame arrived.", null));
    });
    response.on("close", () => {
      finish(new SimHostError("The simulator's stream closed before a frame arrived.", null));
    });
  });
}

/**
 * The upstream path a proxy pulls from. Only the plugin's own routes compose one.
 *
 * `.avcc` is hardware-encoded H.264 and `.mjpeg` is serve-sim's software JPEG
 * fallback — 200 KB/s against 3.55 MB/s for the same motion on the same device.
 * The proxy carries both because the 18× matters most exactly where the proxy
 * is required: a remote bb panel.
 */
export function streamPath(udid: string, codec: "avcc" | "mjpeg" = "mjpeg"): string {
  return `/helper/${udid}/stream.${codec}`;
}

export interface RecordingStatus {
  recording: boolean;
  startedAt: string | null;
  limitReached: boolean;
  holdExpiresAt: string | null;
}

export interface RecordingOptions {
  codec?: "h264" | "hevc";
  fps?: number;
  bitrate?: number;
}

export interface RecordingStarted {
  recording: true;
  startedAt: string;
  token: string;
}

export interface RecordingStopResult {
  bytes: number;
  filename: string;
  meta: Record<string, unknown> | null;
}

export async function recordingStatus(
  address: SimHostAddress,
  udid: string,
  signal?: AbortSignal,
): Promise<RecordingStatus> {
  const response = await open(address, {
    method: "GET",
    path: `/helper/${udid}/recording`,
    timeoutMs: 5_000,
    signal,
  });
  const status = response.statusCode ?? 0;
  const text = (await readBinaryBody(response, 64 * 1024, 5_000, `/helper/${udid}/recording`)).toString("utf8");
  if (status !== 200) {
    throw new SimHostError(extractJsonError(text) ?? `Recording status returned ${status}.`, status);
  }
  const parsed = safeJsonObject(text);
  return {
    recording: parsed?.recording === true,
    startedAt: typeof parsed?.startedAt === "string" ? parsed.startedAt : null,
    limitReached: parsed?.limitReached === true,
    holdExpiresAt: typeof parsed?.holdExpiresAt === "string" ? parsed.holdExpiresAt : null,
  };
}

export async function recordingStart(
  address: SimHostAddress,
  udid: string,
  options: RecordingOptions = {},
  signal?: AbortSignal,
): Promise<RecordingStarted> {
  const params = new URLSearchParams();
  if (options.codec !== undefined) params.set("codec", options.codec);
  if (options.fps !== undefined) params.set("fps", String(Math.round(options.fps)));
  if (options.bitrate !== undefined) params.set("bitrate", String(Math.round(options.bitrate)));
  const query = params.toString();
  const path = `/helper/${udid}/recording/start${query === "" ? "" : `?${query}`}`;
  const response = await open(address, {
    method: "POST",
    path,
    body: {},
    timeoutMs: 15_000,
    signal,
  });
  const status = response.statusCode ?? 0;
  const text = (await readBinaryBody(response, 64 * 1024, 15_000, path)).toString("utf8");
  if (status !== 200) {
    throw new SimHostError(extractJsonError(text) ?? `Could not start recording (${status}).`, status);
  }
  const parsed = safeJsonObject(text);
  if (parsed?.recording !== true || typeof parsed.startedAt !== "string" || typeof parsed.token !== "string") {
    throw new SimHostError("The capture host returned an unexpected recording response.", status);
  }
  return { recording: true, startedAt: parsed.startedAt, token: parsed.token };
}

export const SAFE_RECORDING_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.mp4$/;

export function sanitizeRecordingFilename(raw: string | null | undefined, fallback: string): string {
  const safeFallback = SAFE_RECORDING_FILENAME_PATTERN.test(fallback) ? fallback : "simulator-recording.mp4";
  if (typeof raw !== "string") return safeFallback;
  const trimmed = raw.trim();
  if (!SAFE_RECORDING_FILENAME_PATTERN.test(trimmed) || trimmed.includes("..")) {
    return safeFallback;
  }
  return trimmed;
}

/**
 * Stop an active MP4 recording and stream the finalized bytes directly to a
 * private destination file without buffering the video on the Node heap.
 */
export async function recordingStopToFile(
  address: SimHostAddress,
  udid: string,
  destPath: string,
  options: { token?: string; maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RecordingStopResult> {
  if (options.signal?.aborted) {
    throw new SimHostError("Recording stop aborted.", null);
  }
  const maxBytes = options.maxBytes ?? MAX_RECORDING_BYTES;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const params = new URLSearchParams();
  if (options.token !== undefined && options.token !== "") params.set("token", options.token);
  const query = params.toString();
  const path = `/helper/${udid}/recording/stop${query === "" ? "" : `?${query}`}`;

  const response = await open(address, {
    method: "POST",
    path,
    body: {},
    timeoutMs,
    signal: options.signal,
  });
  const status = response.statusCode ?? 0;
  if (status !== 200) {
    const text = (await readBinaryBody(response, 64 * 1024, 10_000, path)).toString("utf8");
    throw new SimHostError(extractJsonError(text) ?? `Could not stop recording (${status}).`, status);
  }

  const rawLength = response.headers["content-length"];
  const declared =
    typeof rawLength === "string" && /^\d+$/.test(rawLength.trim())
      ? Number(rawLength.trim())
      : Number.NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.destroy();
    throw new SimHostError("The recording exceeded the safety size limit.", status);
  }
  if (options.signal?.aborted) {
    response.destroy();
    throw new SimHostError("Recording stop aborted.", null);
  }

  const rawMeta = response.headers["x-serve-sim-recording"];
  const meta = typeof rawMeta === "string" ? safeJsonObject(rawMeta) : null;
  const disposition = response.headers["content-disposition"];
  const filenameMatch = typeof disposition === "string" ? /filename="([^"]+)"/.exec(disposition) : null;
  const fallbackName = `simulator-${udid.slice(0, 8).toLowerCase()}.mp4`;
  const filename = sanitizeRecordingFilename(filenameMatch?.[1], fallbackName);

  const writer = createWriteStream(destPath, { flags: "wx", mode: 0o600 });
  const writerClosed = new Promise<void>((resolve) => {
    if (writer.closed) resolve();
    else writer.once("close", () => resolve());
  });
  let totalBytes = 0;
  const sizeLimiter = new Transform({
    transform(chunk, _encoding, callback) {
      const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk as Uint8Array);
      totalBytes += size;
      if (totalBytes > maxBytes) {
        callback(new SimHostError("The recording exceeded the safety size limit.", status));
        return;
      }
      callback(null, chunk);
    },
  });

  const controller = new AbortController();
  const onCallerAbort = (): void => {
    controller.abort(new SimHostError("Recording stop aborted.", null));
  };
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new SimHostError("Timed out reading the finalized MP4 recording.", null));
  }, timeoutMs);
  timer.unref?.();

  try {
    await pipeline(response, sizeLimiter, writer, { signal: controller.signal });
    if (!response.complete) {
      throw new SimHostError("The capture host ended the recording stream early.", status);
    }
    if (totalBytes === 0) {
      throw new SimHostError("The capture host returned an empty recording.", status);
    }
    if (Number.isFinite(declared) && declared > 0 && totalBytes !== declared) {
      throw new SimHostError(
        `The recording was truncated (${totalBytes} of ${declared} bytes received).`,
        status,
      );
    }
    return { bytes: totalBytes, filename, meta };
  } catch (error) {
    response.destroy();
    writer.destroy();
    await writerClosed;
    await rm(destPath, { force: true }).catch(() => undefined);
    if (controller.signal.aborted && controller.signal.reason instanceof Error) {
      throw controller.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

function safeJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractJsonError(text: string): string | null {
  const parsed = safeJsonObject(text);
  if (typeof parsed?.message === "string" && parsed.message.trim() !== "") return parsed.message.trim();
  if (typeof parsed?.error === "string" && parsed.error.trim() !== "") return parsed.error.trim();
  return null;
}
