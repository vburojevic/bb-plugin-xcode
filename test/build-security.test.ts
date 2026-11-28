import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpath } from "node:fs/promises";

import { confinedBuildCwd, validateBuildArguments } from "../src/build-security";
import { curatedChildEnv } from "../src/child-env";
import { trustedExecutable } from "../src/sim/exec";
import { pathExportLine, shellQuote } from "../src/shim";
import { resolveBuildArgv } from "../src/wrapped";

const temps: string[] = [];

function scratch(): { root: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), "bb-xcode-security-"));
  temps.push(base);
  const root = join(base, "checkout");
  const outside = join(base, "outside");
  mkdirSync(join(root, "App"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "App", "config.xcconfig"), "");
  writeFileSync(join(outside, "secret.xcconfig"), "");
  return { root, outside };
}

afterEach(() => {
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("the tracked build execution boundary", () => {
  it("accepts only the absolute system xcodebuild stub", () => {
    expect(resolveBuildArgv(["xcodebuild", "-scheme", "App", "build"])[0]).toBe(
      "/usr/bin/xcodebuild",
    );
    expect(() => resolveBuildArgv(["/bin/sh", "-c", "id"])).toThrow(/Only xcodebuild/);
    expect(() => resolveBuildArgv(["/tmp/xcodebuild", "build"])).toThrow(/Only xcodebuild/);
  });

  it("confines cwd through real paths, including symlinks", async () => {
    const { root, outside } = scratch();
    expect(await confinedBuildCwd(root, "App")).toBe(await realpath(join(root, "App")));
    await expect(confinedBuildCwd(root, outside)).rejects.toThrow(/inside this thread's checkout/);
    symlinkSync(outside, join(root, "escape"));
    await expect(confinedBuildCwd(root, "escape")).rejects.toThrow(/inside this thread's checkout/);
  });

  it("confines xcodebuild path options and their existing ancestors", async () => {
    const { root, outside } = scratch();
    await expect(
      validateBuildArguments(
        ["/usr/bin/xcodebuild", "-xcconfig", "config.xcconfig", "-derivedDataPath", "Derived", "build"],
        root,
        join(root, "App"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-xcconfig", join(outside, "secret.xcconfig"), "build"], root, root),
    ).rejects.toThrow(/must stay inside/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `-project=${join(outside, "App.xcodeproj")}`, "build"], root, root),
    ).rejects.toThrow(/must stay inside/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-derivedDataPath", "$(HOME)/Derived", "build"], root, root),
    ).rejects.toThrow(/deferred variable expansion/);
    symlinkSync(outside, join(root, "redirect"));
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-derivedDataPath", "redirect/new", "build"], root, root),
    ).rejects.toThrow(/resolves through/);
    // Dangling symlinks inside the checkout pointing outside must also fail closed.
    symlinkSync(join(outside, "escaped.json"), join(root, "dangling.json"));
    await expect(
      validateBuildArguments(
        ["/usr/bin/xcodebuild", "-test-enumeration-output-path", "dangling.json", "test"],
        root,
        root,
      ),
    ).rejects.toThrow(/resolves through/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-archivePath", "dangling.json", "archive"], root, root),
    ).rejects.toThrow(/resolves through/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "SYMROOT=dangling.json", "build"], root, root),
    ).rejects.toThrow(/resolves through/);
    // `<symlink>/..` must not collapse lexically before symlink resolution.
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-derivedDataPath", "redirect/..", "build"], root, root),
    ).rejects.toThrow(/resolves through/);
    await expect(confinedBuildCwd(root, "redirect/..")).rejects.toThrow(/inside this thread's checkout/);
  });

  it("rejects host-mutating modes and absolute build-setting escapes", async () => {
    const { root, outside } = scratch();
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-downloadAllPlatforms"], root, root),
    ).rejects.toThrow(/not available/);
    for (const option of [
      "-runFirstLaunch",
      "-deleteComponent",
      "-exportArchive",
      "-skipMacroValidation",
      "-collect-test-diagnostics",
    ]) {
      await expect(validateBuildArguments(["/usr/bin/xcodebuild", option], root, root)).rejects.toThrow(
        /not available/,
      );
    }
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-downloadPlatform=iOS"], root, root),
    ).rejects.toThrow(/not available/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `SYMROOT=${outside}`, "build"], root, root),
    ).rejects.toThrow(/build-setting path/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "SYMROOT=../outside", "build"], root, root),
    ).rejects.toThrow(/build-setting path/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "SYMROOT=$(HOME)/Products", "build"], root, root),
    ).rejects.toThrow(/deferred variable expansion/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "SYMROOT=$HOME/Products", "build"], root, root),
    ).rejects.toThrow(/deferred variable expansion/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-derivedDataPath", "~/Derived", "build"], root, root),
    ).rejects.toThrow(/tilde expansion/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-derivedDataPath", "$HOME/Derived", "build"], root, root),
    ).rejects.toThrow(/deferred variable expansion/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-IDECustomDerivedDataLocation=/tmp/x", "build"], root, root),
    ).rejects.toThrow(/IDE defaults overrides/);
    for (const option of ["-importLocalizations", "-convert-project", "-license"]) {
      await expect(validateBuildArguments(["/usr/bin/xcodebuild", option], root, root)).rejects.toThrow(
        /not available/,
      );
    }
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", "-codesizeProfileOutputDir", outside, "build"], root, root),
    ).rejects.toThrow(/must stay inside/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `@${join(outside, "args.txt")}`, "build"], root, root),
    ).rejects.toThrow(/must stay inside/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `-only-testing:@${join(outside, "tests.txt")}`, "test"], root, root),
    ).rejects.toThrow(/must stay inside/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `OTHER_CFLAGS=-I${outside}`, "build"], root, root),
    ).rejects.toThrow(/build-setting path/);
    symlinkSync(join(outside, "escaped.profraw"), join(root, "pwn"));
    for (const flagSetting of [
      `OTHER_CFLAGS=-iquote${outside}`,
      `OTHER_CFLAGS=-imacros${join(outside, "secret.h")}`,
      `OTHER_LDFLAGS=-Wl,-map,${join(outside, "escaped.map")}`,
      `OTHER_LDFLAGS=-Xlinker -map -Xlinker ${join(outside, "escaped.map")}`,
      `OTHER_CFLAGS=-fpass-plugin=${join(outside, "evil.dylib")}`,
      `OTHER_CFLAGS=-fmodules-cache-path=${outside}`,
      `OTHER_CFLAGS=-fprofile-instr-generate=pwn`,
      `OTHER_CFLAGS=-fprofile-instr-use=pwn`,
      `OTHER_CFLAGS=-opwn`,
      `OTHER_CFLAGS=-MF${join(outside, "out.d")}`,
      `OTHER_CFLAGS=--config=${join(outside, "evil.cfg")}`,
      `OTHER_SWIFT_FLAGS=-plugin-path=${outside}`,
      `OTHER_SWIFT_FLAGS=-load-plugin-executable=${join(outside, "p")}#Mod`,
      `OTHER_SWIFT_FLAGS=-external-plugin-path App#${join(outside, "evil-server")}`,
      `OTHER_SWIFT_FLAGS=-external-plugin-path=App#${join(outside, "evil-server")}`,
      `OTHER_SWIFT_FLAGS=-Xfrontend -load-resolved-plugin -Xfrontend App/lib#${join(outside, "evil")}#Mod`,
      `OTHER_CFLAGS=-o${join(outside, "out.o")}`,
    ]) {
      await expect(
        validateBuildArguments(["/usr/bin/xcodebuild", flagSetting, "build"], root, root),
        flagSetting,
      ).rejects.toThrow(/build-setting path/);
    }
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `OTHER_SWIFT_FLAGS=-plugin-path ${outside}`, "build"], root, root),
    ).rejects.toThrow(/build-setting path/);
    await expect(
      validateBuildArguments(["/usr/bin/xcodebuild", `HEADER_SEARCH_PATHS=App ${outside}`, "build"], root, root),
    ).rejects.toThrow(/build-setting path/);
    // Benign compiler flags without escaping paths remain allowed.
    await expect(
      validateBuildArguments(
        [
          "/usr/bin/xcodebuild",
          "OTHER_SWIFT_FLAGS=-O -warnings-as-errors -DDEBUG -strict-concurrency=complete",
          "OTHER_CFLAGS=-iquoteApp -Wl,-arch,arm64",
          "build",
        ],
        root,
        root,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("child-process inputs", () => {
  it("does not resolve Apple and system helpers through PATH", () => {
    expect(trustedExecutable("xcodebuild")).toBe("/usr/bin/xcodebuild");
    expect(trustedExecutable("xcrun")).toBe("/usr/bin/xcrun");
    expect(trustedExecutable("git")).toBe("/usr/bin/git");
    expect(trustedExecutable("/opt/plugin/bin/odiff")).toBe("/opt/plugin/bin/odiff");
  });

  it("drops server credentials while preserving the developer toolchain", () => {
    const env = curatedChildEnv({
      PATH: "/usr/bin",
      HOME: "/Users/test",
      DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer",
      XCODE_XCCONFIG_FILE: "/tmp/server-owned.xcconfig",
      BB_SERVER_TOKEN: "server-secret",
      OPENAI_API_KEY: "provider-secret",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.DEVELOPER_DIR).toContain("Xcode.app");
    expect(env.XCODE_XCCONFIG_FILE).toBeUndefined();
    expect(env.BB_SERVER_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it("quotes shim paths as one literal shell word", () => {
    expect(shellQuote("/tmp/a'$(touch nope)")).toBe("'/tmp/a'\"'\"'$(touch nope)'");
    expect(pathExportLine("/tmp/a'$(touch nope)")).toBe(
      "export PATH='/tmp/a'\"'\"'$(touch nope)':\"$PATH\"",
    );
  });
});
