import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PluginAgentToolContext } from "@get-bb/plugin-sdk";

import { BUILD_INSTRUCTIONS, createTools } from "../src/tools";
import {
  CAPTURE_INSTRUCTIONS,
  DRIVE_INSTRUCTIONS,
  makeCaptureTool,
  makeDriveTool,
  makeStillsTool,
  makeStreamStatusTool,
  STILLS_INSTRUCTIONS,
} from "../src/sim/tools";
import type { Ctx } from "../src/sim/context";

// Antigravity loads every bb tool up front and, once a session's tools pass about 20,000 bytes, leaves out the
// largest ones, which then cannot be called. It counts each tool as the compact JSON of {name, description,
// parameters} that bb hands it, with < > & escaped; bb converts a zod schema with toJSONSchema (input side).
function stored(tool: { name: string; description: string; parameters: z.ZodType }): number {
  const parameters = z.toJSONSchema(tool.parameters, { io: "input" });
  return Buffer.byteLength(
    JSON.stringify({ name: tool.name, description: tool.description, parameters }).replace(
      /[<>&]/g,
      (c) => `\\u00${c.charCodeAt(0).toString(16)}`,
    ),
  );
}

describe("agent tool sizes", () => {
  const buildTools = createTools({} as never);
  const simCtx = {} as Ctx;
  const captureTool = makeCaptureTool(simCtx);
  const streamStatusTool = makeStreamStatusTool(simCtx);
  const driveTool = makeDriveTool(simCtx);
  const stillsTool = makeStillsTool(simCtx);

  it("keeps build and non-union simulator tools within the 600-byte Antigravity budget", () => {
    expect(stored(buildTools.build)).toBeLessThanOrEqual(600);
    expect(stored(buildTools.status)).toBeLessThanOrEqual(600);
    expect(stored(buildTools.lastFailure)).toBeLessThanOrEqual(600);
    expect(stored(captureTool)).toBeLessThanOrEqual(600);
    expect(stored(streamStatusTool)).toBeLessThanOrEqual(600);
    expect(stored(stillsTool)).toBeLessThanOrEqual(600);
    // simulator_drive carries a 12-variant discriminated union schema; keep its description tight.
    expect(Buffer.byteLength(driveTool.description)).toBeLessThanOrEqual(120);
  });

  it("still enforces parameter limits and carries guidance in tool instructions", () => {
    expect(buildTools.build.parameters.safeParse({ args: [] }).success).toBe(false);
    expect(buildTools.build.parameters.safeParse({ args: ["test"], timeoutSeconds: 5 }).success).toBe(false);
    expect(buildTools.build.parameters.safeParse({ args: ["-scheme", "App", "test"] }).success).toBe(true);
    expect(buildTools.build.instructions).toBe(BUILD_INSTRUCTIONS);
    expect(BUILD_INSTRUCTIONS).toMatch(/without the program name/);
    expect(BUILD_INSTRUCTIONS).toMatch(/Do not poll xcode_status/);
    expect(captureTool.instructions).toBe(CAPTURE_INSTRUCTIONS);
    expect(driveTool.instructions).toBe(DRIVE_INSTRUCTIONS);
    expect(stillsTool.instructions).toBe(STILLS_INSTRUCTIONS);
  });

  it("forwards udid, threadId, and signal from simulator_capture", async () => {
    const capture = vi.fn(async () => ({
      lookId: "lk_1",
      frameId: "fr_1",
      identity: "capture:test",
      relPath: "test.jpg",
      width: 100,
      height: 100,
      bytes: 10,
      foregroundBundleId: "com.example.App",
      summary: "com.example.App is in the foreground on iPhone.",
    }));
    const encode = vi.fn(async () => ({ data: "/9j/2Q==", mimeType: "image/jpeg", bytes: 4 }));
    const release = vi.fn();
    const acquire = vi.fn(() => ({ ok: true as const, release }));
    const ctx = {
      settings: () => ({ allowAgentCapture: true }),
      leases: { acquire },
      live: {
        state: () => ({ device: { udid: "LIVE-UDID" }, generation: 1 }),
        address: () => null,
      },
    } as unknown as Ctx;
    const controller = new AbortController();
    const tool = makeCaptureTool(ctx, undefined, {
      capture: capture as never,
      encode: encode as never,
    });
    const res = await tool.execute(
      { udid: "TARGET-UDID", label: "after tap", settleMs: 100 },
      { threadId: "thr_42", projectId: "proj_1", signal: controller.signal },
    );
    expect(acquire).toHaveBeenCalledWith("thr_42", "TARGET-UDID");
    expect(capture).toHaveBeenCalledWith(ctx, "after tap", 100, {
      threadId: "thr_42",
      projectId: "proj_1",
      udid: "TARGET-UDID",
      signal: controller.signal,
    });
    // Non-live target capture omits the live stream's unrelated health text.
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toBe("com.example.App is in the foreground on iPhone.");
    expect(release).toHaveBeenCalledOnce();

    // Blank threadId is rejected before acquiring a lease.
    const missing = await tool.execute({}, { threadId: "   " });
    expect(missing.isError).toBe(true);
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("enforces calling thread and projectId validation in simulator_drive", async () => {
    const scopeForInvocation = vi.fn(async () => ({
      projectId: "proj_other",
      checkoutElsewhere: null,
      scope: { scopeKey: "k", repoKey: "r", repoKeySource: "project" as const, subPath: "", checkoutPath: "/repo" },
    }));
    const acquire = vi.fn(() => ({ ok: true as const, release: vi.fn() }));
    const ctx = {
      settings: () => ({ allowAgentCapture: true }),
      scopeForInvocation,
      leases: { acquire },
      live: { currentDevice: () => ({ udid: "U1", name: "iPhone", osVersion: "26.5" }) },
    } as unknown as Ctx;

    const tool = makeDriveTool(ctx);
    const noThread = await tool.execute({ steps: [{ kind: "wait", ms: 100 }] }, { threadId: "" });
    expect(noThread.isError).toBe(true);
    expect(acquire).not.toHaveBeenCalled();

    const wrongProject = await tool.execute(
      { steps: [{ kind: "wait", ms: 100 }] },
      { threadId: "thr_1", projectId: "proj_expected" },
    );
    expect(wrongProject.isError).toBe(true);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("uses accurate omission copy when simulator_stills runs with scope all", async () => {
    const scope = {
      projectId: "proj_1",
      checkoutElsewhere: null,
      scope: {
        scopeKey: "s",
        repoKey: "r",
        repoKeySource: "project" as const,
        subPath: ".",
        checkoutPath: "/repo",
      },
    };
    const rows = Array.from({ length: 6 }, (_, i) => ({
      identity: `preview:A_${i}.png`,
      displayName: `A_${i}`,
      groupName: "",
      status: "unchanged",
      frame: null,
    }));
    const ctx = {
      settings: () => ({ allowAgentCapture: true }),
      scopeForThread: async () => scope,
      stills: {
        run: async () => ({
          lookId: "lk_1",
          status: "ok",
          sentence: "Everything looks the same.",
          rekey: null,
          truncation: null,
          rows,
        }),
      },
    } as unknown as Ctx;
    const tool = makeStillsTool(ctx);
    const result = await tool.execute(
      { scope: "all" },
      { threadId: "th_1", projectId: "proj_1", signal: new AbortController().signal } as PluginAgentToolContext,
    );
    expect(result.isError).not.toBe(true);
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("(6 more previews; open the panel)");
    expect(text).not.toContain("more changed");
  });
});
