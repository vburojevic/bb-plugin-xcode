/**
 * Deleted DerivedData roots are left out of sweeps for a while.
 *
 * Roots stay in the table for the whole history window, and most are the
 * build folders of worktrees removed long ago. `LocalMachine` remembers a
 * root it found gone and skips it until `MISSING_ROOT_RECHECK_MS` passes or a
 * live build names it again — never longer, because a root that comes back
 * must have its manifests and result bundles read.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { LocalMachine, MISSING_ROOT_RECHECK_MS } from "../src/machine";
import type { ProcessObserver } from "../src/observe";
import type { LiveActivity } from "../src/types";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const START = 1_700_000_000_000;
const APPLE = (START - Date.UTC(2001, 0, 1)) / 1000;

function manifest(id: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>logs</key><dict>
  <key>${id}</key><dict><key>uniqueIdentifier</key><string>${id}</string><key>title</key><string>Build App</string><key>timeStartedRecording</key><real>${APPLE}</real><key>timeStoppedRecording</key><real>${APPLE + 5}</real></dict>
</dict></dict></plist>`;
}

/** A root that exists, with one Build manifest entry and one result bundle. */
function createRoot(root: string): void {
  mkdirSync(join(root, "Logs", "Build"), { recursive: true });
  writeFileSync(join(root, "Logs", "Build", "LogStoreManifest.plist"), manifest("entry"));
  mkdirSync(join(root, "Logs", "Test", "Run.xcresult"), { recursive: true });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bb-missing-roots-"));
  temps.push(dir);
  let now = START;
  let liveRoots: string[] = [];
  const observer = {
    snapshot: async () =>
      liveRoots.length === 0 ? [] : [{ pid: 1, roots: liveRoots } as unknown as LiveActivity],
    services: () => null,
  } as unknown as ProcessObserver;
  const machine = new LocalMachine({
    dataDir: join(dir, "data"),
    resolveTool: async () => null,
    observer,
    now: () => now,
  });
  const read = async (root: string) =>
    (await machine.readManifests([{ path: root, ifModifiedSince: null }])).map((entry) =>
      entry.domains.flatMap((domain) => domain.entries.map((e) => e.uniqueIdentifier)),
    );
  const bundles = async (root: string) => (await machine.listBundles([root], [])).candidates;
  return {
    root: join(dir, "DerivedData", "App"),
    machine,
    read,
    bundles,
    advance: (ms: number) => {
      now += ms;
    },
    building: (roots: string[]) => {
      liveRoots = roots;
    },
  };
}

describe("LocalMachine and deleted roots", () => {
  it("reads a root that exists as before", async () => {
    const t = setup();
    createRoot(t.root);
    expect(await t.read(t.root)).toEqual([["entry"]]);
    expect(await t.bundles(t.root)).toEqual([join(t.root, "Logs", "Test", "Run.xcresult")]);
  });

  it("leaves a deleted root out until the recheck interval passes", async () => {
    const t = setup();
    expect(await t.read(t.root)).toEqual([]);
    // Back on disk, but not looked at again yet.
    createRoot(t.root);
    expect(await t.read(t.root)).toEqual([]);
    expect(await t.bundles(t.root)).toEqual([]);
    t.advance(MISSING_ROOT_RECHECK_MS - 1);
    expect(await t.read(t.root)).toEqual([]);
    t.advance(1);
    expect(await t.read(t.root)).toEqual([["entry"]]);
    expect(await t.bundles(t.root)).toHaveLength(1);
  });

  it("looks again at once when a live build names the root", async () => {
    const t = setup();
    expect(await t.read(t.root)).toEqual([]);
    createRoot(t.root);
    t.building([t.root]);
    await t.machine.snapshot(START);
    expect(await t.read(t.root)).toEqual([["entry"]]);
    expect(await t.bundles(t.root)).toHaveLength(1);
  });

  it("keeps reading a root that exists but has no logs yet", async () => {
    const t = setup();
    mkdirSync(t.root, { recursive: true });
    expect(await t.read(t.root)).toEqual([[]]);
    createRoot(t.root);
    expect(await t.read(t.root)).toEqual([["entry"]]);
  });
});
