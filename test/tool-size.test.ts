import { describe, expect, it } from "vitest";
import { z } from "zod";

import { BUILD_INSTRUCTIONS, createTools } from "../src/tools";

// Antigravity loads every bb tool up front and, once a session's tools pass about 20,000 bytes, leaves out the
// largest ones, which then cannot be called. It counts each tool as the compact JSON of {name, description,
// parameters} that bb hands it, with < > & escaped; bb converts a zod schema with toJSONSchema (input side).
function stored(tool: { name: string; description: string; parameters: z.ZodType }): number {
  const parameters = z.toJSONSchema(tool.parameters, { io: "input" });
  return Buffer.byteLength(
    JSON.stringify({ name: tool.name, description: tool.description, parameters }).replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`),
  );
}

describe("agent tool sizes", () => {
  const tools = createTools({} as never);

  it("keeps each tool small enough that Antigravity keeps it", () => {
    expect(stored(tools.build)).toBeLessThanOrEqual(600);
    expect(stored(tools.status)).toBeLessThanOrEqual(600);
    expect(stored(tools.lastFailure)).toBeLessThanOrEqual(600);
  });

  it("still enforces xcode_build's limits and carries its guidance in instructions", () => {
    expect(tools.build.parameters.safeParse({ args: [] }).success).toBe(false);
    expect(tools.build.parameters.safeParse({ args: ["test"], timeoutSeconds: 5 }).success).toBe(false);
    expect(tools.build.parameters.safeParse({ args: ["-scheme", "App", "test"] }).success).toBe(true);
    expect(tools.build.instructions).toBe(BUILD_INSTRUCTIONS);
    expect(BUILD_INSTRUCTIONS).toMatch(/without the program name/);
    expect(BUILD_INSTRUCTIONS).toMatch(/Do not poll xcode_status/);
  });
});
