import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * The suite defaults to pure Node: parsers, the reconciler, and an in-memory
 * SQLite. Component tests opt into jsdom explicitly via `// @vitest-environment jsdom`.
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./", import.meta.url)) },
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // `abandoned.test.ts` drives a real Collector over a temp directory tree,
    // which is slower than the parser tests but still well inside this bound.
    testTimeout: 20_000,
  },
});
