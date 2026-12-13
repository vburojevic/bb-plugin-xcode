/**
 * The seams between the two halves of this plugin.
 *
 * Every assertion here stands for a way the merge landed the whole plugin in
 * `error` at install time, where the failure is one line in `bb plugin list`
 * and nothing at all loads — not the tracker, not the simulators. They are
 * cheap to assert and expensive to rediscover.
 */
import { describe, expect, it, vi } from "vitest";
import { cliCommand } from "@get-bb/plugin-sdk";
import {
  MIGRATIONS,
  V3_MIGRATIONS_START,
  V4_MIGRATIONS_START,
  V5_MIGRATIONS_START,
  V6_MIGRATIONS_START,
} from "../../src/store.js";
import { MIGRATIONS as SIMULATOR_MIGRATIONS } from "../../src/sim/store.js";
import { SETTINGS_DESCRIPTORS as SIMULATOR_SETTINGS } from "../../src/sim/settings.js";
import { buildMergedCli, CLI_COMMANDS, normalizeRunArgv } from "../../src/cli.js";
import { CLI_COMMANDS as SIM_VERBS, makeCli } from "../../src/sim/cli.js";
import type { Ctx } from "../../src/sim/context.js";
import { rpcContract } from "../../src/contract.js";
import { rpcContract as simulatorContract } from "../../src/sim/contract.js";

/** bb's own validator, reproduced from the registration error message. */
const CLI_NAME = /^[a-z0-9-]+$/;
const RPC_NAME = /^[a-zA-Z0-9_-]+$/;

describe("the two halves share one plugin", () => {
  it("keeps every migration at the index installed databases applied it at", () => {
    // `bb.storage.migrate` applies by index. The simulator statements were
    // appended at offset 30 when the halves merged, the tracker's v3
    // (`run.host_id`) after them at 39, and v4 (roots keyed by machine) at
    // 42. Every block is frozen where it is; anything new goes at the very
    // end. If this ever fails, an installed database is being re-indexed
    // underneath itself.
    expect(MIGRATIONS.slice(30, 30 + SIMULATOR_MIGRATIONS.length)).toEqual([
      ...SIMULATOR_MIGRATIONS,
    ]);
    expect(SIMULATOR_MIGRATIONS).toHaveLength(9);
    expect(V3_MIGRATIONS_START).toBe(39);
    expect(MIGRATIONS[39]).toBe("ALTER TABLE run ADD COLUMN host_id TEXT");
    expect(MIGRATIONS[41]).toContain("CREATE TABLE IF NOT EXISTS remote_host");
    expect(V4_MIGRATIONS_START).toBe(42);
    expect(MIGRATIONS[42]).toContain("CREATE TABLE IF NOT EXISTS root_v4");
    expect(MIGRATIONS[45]).toBe("ALTER TABLE root_v4 RENAME TO root");
    expect(V5_MIGRATIONS_START).toBe(46);
    expect(MIGRATIONS[46]).toContain("test_case_run_status_idx");
    expect(MIGRATIONS[47]).toContain("seen_artifact_seen_at_idx");
    expect(MIGRATIONS[48]).toContain("run_project_started_idx");
    expect(V6_MIGRATIONS_START).toBe(49);
    expect(MIGRATIONS[49]).toContain("run_thread_started_idx");
    expect(MIGRATIONS).toHaveLength(50);
  });

  it("keeps every migration to a single statement", () => {
    // better-sqlite3's `prepare` throws `RangeError: The supplied SQL string
    // contains more than one statement`, which is how a table and its indexes
    // packed into one template literal took out the whole tracker suite.
    for (const statement of MIGRATIONS) {
      const parts = statement.split(";").filter((part) => part.trim() !== "");
      expect(parts.length, statement.slice(0, 60)).toBe(1);
    }
  });

  it("has no settings key in both halves", () => {
    // `bb.settings.define` is one call, and the halves are spread into it. A
    // shared key would silently give one half the other's value.
    const tracker = new Set([
      "scanIntervalSeconds",
      "retentionDays",
      "bundleRetentionDays",
      "bundleBudgetGb",
      "scanProjects",
      "showThreadActivity",
      "extraRoots",
      "watchMachines",
    ]);
    for (const key of Object.keys(SIMULATOR_SETTINGS)) {
      expect(tracker.has(key), key).toBe(false);
    }
  });

  it("has no RPC method in both halves, and none with an illegal name", () => {
    // A duplicate method name throws at registration and the plugin never loads.
    const tracker = new Set(Object.keys(rpcContract));
    for (const name of Object.keys(simulatorContract)) {
      expect(tracker.has(name), name).toBe(false);
      expect(RPC_NAME.test(name), name).toBe(true);
    }
  });

  it("gives every CLI command a name bb will accept", () => {
    // `sim devices` is not a legal command name — a space fails the validator
    // and lands the plugin in `error`, which is why the simulator verbs are
    // mounted behind one `sim` entry instead of registered individually.
    for (const command of CLI_COMMANDS) {
      expect(CLI_NAME.test(command.name), command.name).toBe(true);
    }
    expect(CLI_NAME.test("sim")).toBe(true);
    for (const verb of SIM_VERBS) {
      expect(CLI_NAME.test(verb.name), verb.name).toBe(true);
    }
  });

  it("keeps the simulator verbs discoverable from the tracker's own hint", () => {
    // The hint is built from CLI_COMMANDS, which cannot contain `sim` because
    // `server.ts` dispatches it first. Omitting it is how a user concludes the
    // simulator half does not exist.
    const names = CLI_COMMANDS.map((command) => command.name);
    expect(names).not.toContain("sim");
  });

  it("merges build and simulator defineCli commands with sim/sims help, aliases, and unavailable fallback", async () => {
    const runSpy = vi.fn(({ options, passthrough }: { options: Record<string, unknown>; passthrough: string[] }) => ({
      exitCode: 0,
      stdout: JSON.stringify({ wait: Boolean(options.wait), passthrough }),
    }));
    const doctorSpy = vi.fn(({ options }: { options: Record<string, unknown> }) => ({
      exitCode: 0,
      stdout: options.json ? '{"ok":true}\n' : "ok\n",
    }));

    const buildCommands = {
      status: cliCommand({
        summary: "Status",
        run: () => ({ exitCode: 0, stdout: "status\n" }),
      }),
      run: cliCommand({
        summary: "Run",
        options: { wait: { type: "boolean", description: "Wait" } },
        positionals: [{ name: "command", description: "Command", variadic: true }],
        passthrough: true,
        run: ({ options, positionals, passthrough }) =>
          runSpy({ options, passthrough: [...positionals.command, ...passthrough] }),
      }),
    };
    const simCommands = {
      doctor: cliCommand({
        summary: "Doctor",
        options: { json: { type: "boolean", description: "JSON" } },
        run: ({ options }) => doctorSpy({ options }),
      }),
    };

    const merged = buildMergedCli(buildCommands, simCommands);
    for (const cmd of merged.commands ?? []) {
      expect(CLI_NAME.test(cmd.name), cmd.name).toBe(true);
    }

    // Bare `sim`, `sims`, `sims --help`, and `help sims` render simulator group help.
    for (const argv of [["sim"], ["sims"], ["sim", "--help"], ["sims", "--help"], ["help", "sims"]]) {
      const res = await merged.run(argv, {} as never);
      expect(res.exitCode, argv.join(" ")).toBe(0);
      expect(res.stdout, argv.join(" ")).toContain("doctor");
    }

    // Both `sim doctor --json` and `sims doctor --json` dispatch cleanly.
    expect((await merged.run(["sim", "doctor", "--json"], {} as never)).stdout).toBe('{"ok":true}\n');
    expect((await merged.run(["sims", "doctor", "--json"], {} as never)).stdout).toBe('{"ok":true}\n');
    expect(doctorSpy).toHaveBeenCalledTimes(2);

    // `bb xcode run` without `--` still preserves flags meant for xcodebuild.
    expect(normalizeRunArgv(["run", "xcodebuild", "-scheme", "App", "build"])).toEqual([
      "run",
      "--",
      "xcodebuild",
      "-scheme",
      "App",
      "build",
    ]);
    expect(normalizeRunArgv(["run", "--wait", "xcodebuild", "-scheme", "App", "build"])).toEqual([
      "run",
      "--wait",
      "--",
      "xcodebuild",
      "-scheme",
      "App",
      "build",
    ]);
    const runRes = await merged.run(["run", "--wait", "xcodebuild", "-scheme", "App", "build"], {} as never);
    expect(runRes.exitCode).toBe(0);
    expect(JSON.parse(runRes.stdout ?? "")).toEqual({
      wait: true,
      passthrough: ["xcodebuild", "-scheme", "App", "build"],
    });

    // When simulators are unavailable, every `sim`/`sims` form returns the clear message even with flags.
    const unavailable = buildMergedCli(buildCommands, null);
    for (const argv of [["sim"], ["sims"], ["sim", "doctor", "--json"], ["sims", "--help"], ["help", "sim"]]) {
      const res = await unavailable.run(argv, {} as never);
      expect(res.exitCode, argv.join(" ")).toBe(1);
      expect(res.stderr, argv.join(" ")).toContain("Simulators are not available");
    }
  });

  it("prevents option smuggling across simulator CLI commands", async () => {
    const startSpy = vi.fn(async () => ({ device: null }));
    const stopSpy = vi.fn(async () => undefined);
    const writeSpy = vi.fn(async () => ({ ok: true as const, path: "/escape" }));
    const ctx = {
      settings: () => ({ allowAgentCapture: true }),
      live: {
        currentDevice: () => null,
        start: startSpy,
        stop: stopSpy,
        address: () => null,
        state: () => ({ device: null, screen: null }),
      },
      scopeForInvocation: async () => null,
      scopeForThread: async () => null,
      writeToInvokingHost: writeSpy,
    } as unknown as Ctx;

    const runSim = makeCli(ctx);

    // `--label=--out=escape.jpg` must stay a label, never trigger `--out`.
    const shotRes = await runSim(["shot", "--label=--out=escape.jpg"], { cwd: "/repo" });
    expect(shotRes.stderr).toContain("No simulator is running");
    expect(shotRes.stderr).not.toContain("--out");
    expect(writeSpy).not.toHaveBeenCalled();

    // `live -- --stop` passes `"--stop"` as the device query, never calling `stop()`.
    const liveRes = await runSim(["live", "--", "--stop"], { cwd: "/repo" });
    expect(liveRes.exitCode).toBe(1);
    expect(stopSpy).not.toHaveBeenCalled();
    expect(startSpy).toHaveBeenCalledWith("--stop");

    // `drive -- type --json` treats `--json` as part of the script, not a CLI flag.
    const driveRes = await runSim(["drive", "--", "type --json"], { cwd: "/repo" });
    expect(driveRes.exitCode).toBe(1);
    expect(driveRes.stderr).toContain("No simulator is running");
  });
});
