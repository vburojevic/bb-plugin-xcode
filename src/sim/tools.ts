/**
 * Agent tools.
 *
 * Names are globally unique across plugins, so everything is `simulator_`
 * prefixed. Registered only when `allowAgentCapture` is on, and checked again
 * on every invocation so switching the setting off revokes already-registered
 * tools immediately rather than waiting for a plugin reload.
 *
 * ## The image budget
 *
 * The whole thesis is "let the model see whether it is centred", and a
 * 1206×2622 @3x PNG is 2–4 MB of base64 per call. The host turns an image block
 * into a data URL and caps nothing; the cost lands on the context window and on
 * provider image limits that differ per provider. So every image is downscaled
 * to a 1024px long edge at JPEG q80, the total payload per call is capped, and
 * **the text summary stands alone** — a provider may reject image content
 * entirely, and load-bearing information must never live only in a picture.
 *
 * ## The network boundary
 *
 * The capture host listens only on loopback. Remote viewing stays inside the
 * main bb panel; tools never create or return a simulator share.
 */
import { z } from "zod";
import type { PluginAgentToolContext } from "@get-bb/plugin-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileBounded } from "../bounded-file.js";
import type { Ctx } from "./context.js";
import { captureNow } from "./rpc.js";
import { AGENT_IMAGE_BUDGET_BYTES, AGENT_JPEG_QUALITY, AGENT_LONG_EDGE, downscale } from "./image.js";
import { frameAbsolutePath } from "./framestore.js";
import { getFrame, getLook } from "./frames.js";
import { fitToBudget } from "./image.js";
import { executeStep, MAX_STEPS, stepSchema, type ResolvePoint } from "./steps.js";
import { describeMiss, findByLabel, flatten } from "./ax.js";
import { findDeviceByNameOrUdid } from "./devices.js";
import * as host from "./sim-host-client.js";
import { formatHostStreamStatus, formatStreamHealth, LiveStreamStatsStore } from "./live-stream-stats.js";

/**
 * MCP-style content parts, matching the host's own union exactly.
 *
 * A discriminated union rather than a loose bag: the host validates it, and a
 * text part carrying an accidental `data` field would be rejected at the call
 * rather than at the type.
 */
export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

/** Raw JPEG bytes whose base64 representation still fits the tool budget. */
export const MAX_AGENT_IMAGE_FILE_BYTES = Math.floor(AGENT_IMAGE_BUDGET_BYTES * 3 / 4);

export const captureParameters = z.object({
  udid: z.string().max(128).optional(),
  label: z.string().max(120).optional(),
  settleMs: z.number().int().min(0).max(5000).optional(),
});

export const CAPTURE_INSTRUCTIONS =
  "Optional args: udid picks a specific booted simulator when more than one is running; label names the frame (e.g. 'recipe list empty'); settleMs waits 0 to 5000 ms before capturing so an animation can finish.";

export interface CaptureToolDeps {
  capture: typeof captureNow;
  encode: typeof encodeForModel;
  status?: typeof host.streamStatus;
}

/**
 * Downscale a stored frame for a model, into a temporary file.
 *
 * Pixel-exact bytes stay on the HTTP route, where they belong. Returns `null`
 * when `sips` could not do it, and the caller falls back to text — an oversized
 * frame is worse than no frame, because it evicts the conversation that asked
 * for it.
 */
export async function encodeForModel(
  ctx: Ctx,
  frameId: string,
): Promise<{ data: string; mimeType: string; bytes: number } | null> {
  const frame = getFrame(ctx.db, frameId);
  if (frame === null) return null;
  const look = getLook(ctx.db, frame.lookId);
  if (look === null) return null;

  const source = frameAbsolutePath(ctx.framesRoot, {
    scopeKey: look.scopeKey,
    lookId: frame.lookId,
    relPath: frame.relPath,
  });
  if (source === null) return null;

  const scratch = await mkdtemp(join(tmpdir(), "xcsim-agent-"));
  const target = join(scratch, "frame.jpg");
  try {
    const ok = await downscale(source, target, AGENT_LONG_EDGE, AGENT_JPEG_QUALITY);
    if (!ok) return null;
    const bytes = await readFileBounded(target, MAX_AGENT_IMAGE_FILE_BYTES, { noFollow: true });
    return { data: bytes.toString("base64"), mimeType: "image/jpeg", bytes: bytes.byteLength };
  } catch {
    return null;
  } finally {
    // Private, unpredictable scratch avoids following an attacker-controlled
    // symlink in a shared temp directory. Cleanup remains best effort.
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

function currentStreamHealth(ctx: Ctx, streamStats: LiveStreamStatsStore) {
  const state = ctx.live.state();
  return streamStats.read({
    ...(state.device === null ? {} : { deviceUdid: state.device.udid }),
    hostGeneration: state.generation,
  });
}

async function currentHostStreamStatus(ctx: Ctx, status: typeof host.streamStatus) {
  const state = ctx.live.state();
  // Tool dependencies are also used by recorder/import tests whose deliberately
  // narrow live facade predates host addressing. No address means no child
  // evidence, not a failed capture.
  const address = typeof ctx.live.address === "function" ? ctx.live.address() : null;
  if (state.device === null || address === null) return null;
  return status(address, state.device.udid).catch(() => null);
}

export function makeCaptureTool(
  ctx: Ctx,
  streamStats = new LiveStreamStatsStore(),
  deps: CaptureToolDeps = { capture: captureNow, encode: encodeForModel, status: host.streamStatus },
) {
  return {
    name: "simulator_capture",
    description:
      "Take a screenshot of a running iOS simulator and name the foreground app.",
    instructions: CAPTURE_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Looking at the simulator",
        completed: "Looked at the simulator",
      },
    },
    parameters: captureParameters,
    async execute(
      args: z.infer<typeof captureParameters>,
      context: Pick<PluginAgentToolContext, "threadId"> & {
        projectId?: string;
        signal?: AbortSignal;
      },
    ): Promise<ToolResult> {
      if (!ctx.settings().allowAgentCapture) {
        return textError("Simulator agent access is disabled in Xcode plugin settings.");
      }
      const threadId = context?.threadId?.trim();
      if (!threadId) {
        return textError("Xcode Simulators requires a calling thread to capture a simulator.");
      }
      if (context.signal?.aborted) return textError("Capture aborted.");

      const liveDevice = ctx.live.state().device;
      const wantedUdid = args.udid?.trim() ?? "";
      // Check whether this thread's checkout lives on an enrolled remote Mac.
      // Remote captures acquire their own `remote:<hostId>:<udid>` lease inside
      // `captureNow` and must not contend with an unrelated local simulator lease.
      let willRouteRemote = false;
      if (ctx.remote !== undefined && typeof ctx.scopeForInvocation === "function") {
        try {
          const scope = await ctx.scopeForInvocation({
            threadId,
            ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
          });
          if (scope !== null && scope.checkoutElsewhere !== null && scope.hostId != null) {
            const remotes = await ctx.remote.listRemoteHosts();
            willRouteRemote = remotes.some((entry) => entry.id === scope.hostId);
          }
        } catch {
          // Fall through and let captureNow surface scope/host errors cleanly.
        }
      }

      let leaseUdid: string | null = liveDevice?.udid ?? null;
      let targetingOtherDevice = willRouteRemote;
      if (!willRouteRemote && wantedUdid !== "") {
        if (liveDevice !== null && liveDevice.udid.toLowerCase() === wantedUdid.toLowerCase()) {
          leaseUdid = liveDevice.udid;
        } else {
          targetingOtherDevice = true;
          let resolved = wantedUdid;
          if (typeof ctx.driver?.list === "function") {
            try {
              const devices = await ctx.driver.list(context.signal);
              const matched = findDeviceByNameOrUdid(devices, wantedUdid);
              if (matched !== null) {
                resolved = matched.udid;
                if (liveDevice !== null && liveDevice.udid.toLowerCase() === matched.udid.toLowerCase()) {
                  targetingOtherDevice = false;
                }
              }
            } catch {
              // Let captureNow surface device errors consistently.
            }
          }
          leaseUdid = resolved;
        }
      }

      const lease = willRouteRemote
        ? ({ ok: true as const, release: () => undefined })
        : ctx.leases.acquire(threadId, leaseUdid);
      if (!lease.ok) return textError(lease.reason);

      try {
        const result = await deps.capture(ctx, args.label ?? null, args.settleMs, {
          threadId,
          ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
          ...(args.udid !== undefined ? { udid: args.udid } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        });
        const image = await deps.encode(ctx, result.frameId);
        // The text stands alone. If the image had to be dropped, the caller
        // still learns what happened and where to look.
        const captureText =
          image === null
            ? `${result.summary} The frame was saved but could not be downscaled for this reply — open the Xcode panel to see it.`
            : result.summary;
        let text = captureText;
        const capturedRemotely = liveDevice === null || result.summary.includes(" (on ");
        if (!targetingOtherDevice && !capturedRemotely) {
          const hostStatus = await currentHostStreamStatus(ctx, deps.status ?? host.streamStatus);
          // The durable JPEG came from the capture host independently of the
          // viewer canvas. Correlation belongs in text only: changing capture
          // bytes here would quietly turn pixel evidence into a stream grab.
          const hostText = hostStatus === null ? "" : ` ${formatHostStreamStatus(hostStatus)}`;
          text = `${captureText} ${formatStreamHealth(currentStreamHealth(ctx, streamStats))}${hostText}`;
        }
        const content: ToolContent[] = [{ type: "text", text }];
        if (image !== null) {
          content.push({ type: "image", data: image.data, mimeType: image.mimeType });
        }
        return { content };
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      } finally {
        lease.release();
      }
    },
  };
}

export interface StreamStatusToolDeps {
  status: typeof host.streamStatus;
}

export function makeStreamStatusTool(
  ctx: Ctx,
  streamStats = new LiveStreamStatsStore(),
  deps: StreamStatusToolDeps = { status: host.streamStatus },
) {
  return {
    name: "simulator_stream_status",
    description:
      "Inspect iOS simulator stream transport and decode health.",
    instructions:
      "Treat sourceFps as approximate because v1 AVCC supplies synthetic cadence. Use excessLatencyMs only as approximate queue/decode/presentation backlog above this viewer's best observed clock offset; it is never absolute end-to-end latency.",
    presentation: {
      label: {
        pending: "Inspecting simulator stream health",
        completed: "Inspected simulator stream health",
      },
    },
    parameters: z.object({}),
    async execute(): Promise<ToolResult> {
      if (!ctx.settings().allowAgentCapture) {
        return textError("Simulator agent access is disabled in Xcode plugin settings.");
      }
      const health = currentStreamHealth(ctx, streamStats);
      const hostStatus = await currentHostStreamStatus(ctx, deps.status);
      return {
        content: [
          {
            type: "text",
            text: `${formatStreamHealth(health)} ${formatHostStreamStatus(hostStatus)}\n${JSON.stringify({ viewerHealth: health, host: hostStatus }, null, 2)}`,
          },
        ],
      };
    },
  };
}

export function textError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Instructions contributed to every thread, not only to threads that use these
 * tools.
 *
 * Simulator input also arrives via `simctl`, AXe and xcodebuildmcp, so the
 * contract has to reach threads that never touch this plugin. The text is
 * negative on purpose: it exists to suppress duplication, not to advertise.
 */
export const GLOBAL_INSTRUCTIONS = [
  "When you have changed SwiftUI and want to show the result, call simulator_capture or simulator_drive instead of describing the screen in prose; never claim a screen \"looks correct\" without a frame.",
  "Preview renders report themselves in the panel and in the prompt stack above the composer, so never paste a list of changed previews into chat; the user is already looking at it.",
  "The simulator is shared: if a call reports another thread is driving it, wait rather than retrying.",
  "The simulator capture port is loopback-only. Never share or tunnel it; remote viewing belongs inside the main bb panel.",
].join(" ");

export const driveParameters = z.object({
  steps: z.array(stepSchema).min(1).max(MAX_STEPS),
  label: z.string().max(120).optional(),
});

export const DRIVE_INSTRUCTIONS =
  "Use this to demonstrate a flow rather than to assert one. Up to 24 steps run in order; coordinates are screen fractions from 0 to 1, and preferring an on-screen element label or accessibility identifier beats guessing coordinates. Optional label names the final frame.";

/**
 * Resolve element labels against the device's accessibility tree.
 *
 * Fetched **once per drive** rather than per step: the tree costs a round trip
 * and a screen rarely changes between two steps that both name elements — and
 * when it does, the second lookup would be against a screen the first step
 * already left. Steps that move the screen invalidate it explicitly.
 */
export function makeResolver(
  ctx: Ctx,
  udid: string,
  signal?: AbortSignal,
): ResolvePoint & { invalidate(): void } {
  let snapshot: ReturnType<typeof flatten> | null = null;
  const resolve = (async (point) => {
    if ("x" in point) return { x: point.x, y: point.y };
    if (signal?.aborted) throw new Error("Drive aborted.");
    const address = ctx.live.address();
    if (address === null) throw new Error("The capture host is not running.");
    if (snapshot === null) {
      try {
        snapshot = flatten(await host.accessibility(address, udid, signal));
      } catch (error) {
        throw new Error(
          `Could not read the screen's accessibility tree, so "${point.element.label}" cannot be found: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const match = findByLabel(snapshot, point.element.label);
    if (match === null) throw new Error(describeMiss(snapshot, point.element.label));
    return match.point;
  }) as ResolvePoint & { invalidate(): void };
  resolve.invalidate = () => {
    snapshot = null;
  };
  return resolve;
}

/** A step that changes what is on screen makes a cached tree a lie. */
export function movesTheScreen(kind: string): boolean {
  return kind !== "wait" && kind !== "keyboard";
}

export function makeDriveTool(ctx: Ctx) {
  return {
    name: "simulator_drive",
    description:
      "Run gestures on the running iOS simulator and return a step log plus final screenshot.",
    instructions: DRIVE_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Driving the simulator",
        completed: "Drove the simulator",
      },
    },
    parameters: driveParameters,
    async execute(
      args: z.infer<typeof driveParameters>,
      context: Pick<PluginAgentToolContext, "threadId"> & {
        projectId?: string;
        signal?: AbortSignal;
      },
    ): Promise<ToolResult> {
      if (!ctx.settings().allowAgentCapture) {
        return textError("Simulator agent access is disabled in Xcode plugin settings.");
      }
      const threadId = context?.threadId?.trim();
      if (!threadId) {
        return textError("Xcode Simulators requires a calling thread to drive the simulator.");
      }
      if (context.signal?.aborted) return textError("Drive aborted.");
      if (context.projectId !== undefined && typeof ctx.scopeForInvocation === "function") {
        const scope = await ctx.scopeForInvocation({
          threadId,
          projectId: context.projectId,
        });
        if (scope === null || scope.projectId !== context.projectId) {
          return textError("Xcode Simulators could not work out which project this is.");
        }
      }
      const device = ctx.live.currentDevice();
      if (device === null) return textError("No simulator is running.");

      const lease = ctx.leases.acquire(threadId, device.udid);
      if (!lease.ok) return textError(lease.reason);

      const resolver = makeResolver(ctx, device.udid, context.signal);
      const log: string[] = [];
      try {
        const socket = ctx.live.requireSocket();
        for (const [index, step] of args.steps.entries()) {
          if (context.signal?.aborted) {
            return {
              content: [
                {
                  type: "text",
                  text: `Aborted before step ${index + 1} of ${args.steps.length}.${log.length > 0 ? `\n${log.join("\n")}` : ""}`,
                },
              ],
              isError: true,
            };
          }
          try {
            const result = await executeStep(socket, step, resolver, {
              pasteText: (text) => ctx.live.pasteText(text),
            });
            log.push(`${index + 1}. ${result.log}`);
          } catch (error) {
            // Stop at the first failure and say where. A drive that carried on
            // past a missed tap would report success for a flow that never
            // happened.
            log.push(`${index + 1}. ${step.kind} failed: ${error instanceof Error ? error.message : String(error)}`);
            return {
              content: [
                { type: "text", text: `Stopped at step ${index + 1} of ${args.steps.length}.\n${log.join("\n")}` },
              ],
              isError: true,
            };
          }
          if (movesTheScreen(step.kind)) resolver.invalidate();
        }

        if (context.signal?.aborted) return textError("Drive aborted.");
        const result = await captureNow(ctx, args.label ?? null, undefined, {
          threadId,
          ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
          udid: device.udid,
          localOnly: true,
          signal: context.signal,
        });
        const image = await encodeForModel(ctx, result.frameId);
        const text = [log.join("\n"), "", result.summary].join("\n");
        const content: ToolContent[] = [{ type: "text", text }];
        if (image !== null) {
          content.push({ type: "image", data: image.data, mimeType: image.mimeType });
        }
        return { content };
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      } finally {
        lease.release();
      }
    },
  };
}

export const stillsParameters = z.object({
  scope: z.enum(["changed", "all"]).optional(),
  device: z.string().max(128).optional(),
});

export const STILLS_INSTRUCTIONS =
  "Optional args: scope is 'changed' (default, returns only previews that moved) or 'all' (returns every preview); device selects which simulator to render on.";

/** How many changed frames a tool reply carries before the text has to do the rest. */
export const MAX_TOOL_FRAMES = 4;

export function makeStillsTool(ctx: Ctx) {
  return {
    name: "simulator_stills",
    description:
      "Render SwiftUI previews in this project and report what changed since the last run.",
    instructions: STILLS_INSTRUCTIONS,
    presentation: {
      label: {
        pending: "Rendering previews",
        completed: "Rendered previews",
      },
    },
    parameters: stillsParameters,
    async execute(
      args: z.infer<typeof stillsParameters>,
      toolCtx: PluginAgentToolContext,
    ): Promise<ToolResult> {
      if (!ctx.settings().allowAgentCapture) {
        return textError("Simulator agent access is disabled in Xcode plugin settings.");
      }
      if (!toolCtx?.threadId?.trim() || !toolCtx.projectId?.trim()) {
        return textError("Xcode Simulators requires a calling thread and project to render previews.");
      }
      if (toolCtx.signal?.aborted) return textError("Preview render aborted.");
      let summary;
      try {
        const scope = await ctx.scopeForThread(toolCtx.threadId);
        if (scope === null || scope.projectId !== toolCtx.projectId) {
          return textError("Xcode Simulators could not work out which project this is.");
        }
        summary = await ctx.stills.run(scope, args.device ?? null, toolCtx.signal);
      } catch (error) {
        // On an un-onboarded project this is a tool **error** whose message is
        // the onboarding text, so the model can offer to run `bb xcode sim onboard`
        // instead of inventing a reason.
        return textError(error instanceof Error ? error.message : String(error));
      }
      if (summary === null) return textError("The render did not finish.");

      const changed = summary.rows.filter(
        (row) => row.status === "changed" || row.status === "layout-changed",
      );
      const missing = summary.rows.filter(
        (row) => row.status === "missing" || row.status === "errored",
      );

      const lines = [summary.sentence];
      if (summary.truncation !== null) lines.push(summary.truncation.sentence);
      if (summary.rekey !== null) lines.push(summary.rekey.sentence);
      // Missing first, because a preview that produced nothing is the most
      // alarming thing this can report.
      for (const row of missing.slice(0, 10)) {
        lines.push(`did not render: ${row.groupName === "" ? row.displayName : `${row.groupName} / ${row.displayName}`}`);
      }
      for (const row of changed.slice(0, 20)) {
        lines.push(`changed: ${row.groupName === "" ? row.displayName : `${row.groupName} / ${row.displayName}`}`);
      }

      const wanted = args.scope === "all" ? summary.rows : changed;
      const encodable = wanted.filter((row) => row.frame !== null).slice(0, MAX_TOOL_FRAMES);
      const content: ToolContent[] = [];
      let omitted = wanted.length - encodable.length;

      const encoded: Array<{ data: string; mimeType: string; bytes: number }> = [];
      for (const row of encodable) {
        const image = await encodeForModel(ctx, row.frame!.id);
        if (image !== null) encoded.push(image);
      }
      const { included, omitted: overBudget } = fitToBudget(encoded);
      omitted += overBudget;

      // The text goes first and stands alone: a provider may reject image
      // content entirely, and load-bearing information must never live only in
      // a picture.
      if (omitted > 0) {
        const noun = args.scope === "all" ? "previews" : "changed";
        lines.push(`(${omitted} more ${noun}; open the panel)`);
      }
      content.push({ type: "text", text: lines.join("\n") });
      for (const image of included) {
        content.push({ type: "image", data: image.data, mimeType: image.mimeType });
      }
      return { content };
    },
  };
}
