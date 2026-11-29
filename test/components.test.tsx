// @vitest-environment jsdom

import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";

const rpcCallMock = vi.fn();
const copyToClipboardMock = vi.fn(async (_content: unknown) => true);
const navigateToPluginPanelMock = vi.fn();
const toastSuccessMock = vi.fn();
const stableRpc = { call: rpcCallMock };
const stableContext = { threadId: "thr_test", projectId: "proj_test" };
const stableNavigate = { toPluginPanel: navigateToPluginPanelMock };

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: vi.fn(),
    message: vi.fn(),
  },
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => stableRpc,
  useRealtime: vi.fn(),
  useRealtimeConnectionState: () => "connected",
  useBbContext: () => stableContext,
  useBbNavigate: () => stableNavigate,
  experimental_copyToClipboard: (content: unknown) => copyToClipboardMock(content),
  experimental_Icon: ({ name, ...props }: { name: string } & Record<string, unknown>) =>
    React.createElement("span", { "data-icon": name, ...props }),
  experimental_FileLink: ({
    target,
    location,
    children,
    ...rest
  }: {
    target: { kind: string; hostId?: string; path: string };
    location?: { kind: string; line?: number } | null;
    children?: React.ReactNode;
  } & Record<string, unknown>) =>
    React.createElement(
      "a",
      {
        href: `file://${target.path}${location?.line ? `#L${location.line}` : ""}`,
        "data-file-target": JSON.stringify(target),
        "data-file-line": location?.line ?? "",
        ...rest,
      },
      children,
    ),
  experimental_ImageLightbox: ({
    isOpen,
    imageSrc,
    title,
    navigationStatus,
    onClose,
    onNext,
    onPrevious,
  }: {
    isOpen?: boolean;
    imageSrc: string | null;
    title: string;
    navigationStatus?: string;
    onClose: () => void;
    onNext?: () => void;
    onPrevious?: () => void;
  }) =>
    isOpen
      ? React.createElement(
          "div",
          { role: "dialog", "aria-label": `Lightbox: ${title}` },
          React.createElement("img", { src: imageSrc ?? "", alt: title }),
          navigationStatus ? React.createElement("span", null, navigationStatus) : null,
          onPrevious ? React.createElement("button", { type: "button", onClick: onPrevious }, "Prev") : null,
          onNext ? React.createElement("button", { type: "button", onClick: onNext }, "Next") : null,
          React.createElement("button", { type: "button", onClick: onClose }, "Close lightbox"),
        )
      : null,
  experimental_CollapsibleStackCard: ({
    label,
    title,
    dismiss,
    children,
  }: {
    label: string;
    title: string;
    dismiss?: { label: string; onDismiss: () => Promise<void> };
    children: React.ReactNode;
  }) => {
    const [open, setOpen] = React.useState(false);
    return React.createElement(
      "section",
      { "aria-label": label },
      React.createElement(
        "button",
        { type: "button", "aria-expanded": open, onClick: () => setOpen((v) => !v) },
        title,
      ),
      dismiss
        ? React.createElement(
            "button",
            {
              type: "button",
              "aria-label": dismiss.label,
              onClick: () => void dismiss.onDismiss(),
            },
            "Dismiss",
          )
        : null,
      open ? React.createElement("div", null, children) : null,
    );
  },
}));

import { RunDetailPanel } from "../app/RunDetailPanel";
import { Trends } from "../app/Trends";
import { useLiveTick } from "../app/useChatStatus";
import { isSafeLineNumber, isSafePosixHostPath } from "../app/format";
import { ActivityBanner as SimulatorBanner } from "../app/sim/ActivityBanner";
import { DiffTile } from "../app/sim/DiffTile";
import { FilmStrip } from "../app/sim/FilmStrip";
import { FramesStrip, type StripFrame } from "../app/sim/FramesStrip";
import { ControlBar } from "../app/sim/ControlBar";
import { DevicePicker } from "../app/sim/DevicePicker";
import { triggerRecordingDownload } from "../app/sim/live-actions";
import { EraseDialog } from "../app/sim/EraseDialog";
import { useXcodeThreadRowMetadata, XcodeThreadRowBadge } from "../app/ThreadRowMetadata";
import type { VerdictRow } from "../app/sim/useStills";
import type { LiveState } from "../app/sim/useLive";

function withTooltips(ui: React.ReactElement) {
  return render(<TooltipProvider>{ui}</TooltipProvider>);
}

beforeEach(() => {
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
  }
  rpcCallMock.mockReset();
  copyToClipboardMock.mockClear();
  navigateToPluginPanelMock.mockClear();
  toastSuccessMock.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("RunDetailPanel", () => {
  it("renders clickable FileLink targets on findings and copies cmdline via bb clipboard API", async () => {
    rpcCallMock.mockResolvedValue({
      run: {
        id: "r1",
        status: "failed",
        kind: "build",
        scheme: "Almanac",
        container: "/repo/Almanac.xcworkspace",
        configuration: "Debug",
        destination: null,
        destinationLabel: "iPhone 17 Pro · iOS 26.5",
        projectName: "Almanac",
        branch: "main",
        worktree: "repo",
        root: "/dd/Almanac",
        cwd: "/repo",
        cmdline: "xcodebuild -scheme Almanac build",
        startedAt: 1_000,
        endedAt: 5_000,
        durationMs: 4_000,
        errorCount: 1,
        warningCount: 0,
        analyzerCount: 0,
        testTotal: null,
        testFailed: null,
        testSkipped: null,
        bundlePath: null,
        detailed: true,
      },
      fileHostId: "host_primary",
      findings: [
        {
          severity: "error",
          message: "Cannot find 'Foo' in scope",
          filePath: "/repo/Sources/App.swift",
          line: 42,
          target: "Almanac",
        },
      ],
      tests: [],
    });

    withTooltips(<RunDetailPanel runId="r1" onClose={() => undefined} showBack={false} />);

    const fileLink = await screen.findByRole("link", { name: "App.swift:42" });
    expect(fileLink.getAttribute("data-file-target")).toContain("host_primary");
    expect(fileLink.getAttribute("data-file-line")).toBe("42");
    expect(fileLink.getAttribute("title")).toBe("/repo/Sources/App.swift");

    // Switch to Command tab and click Copy.
    const commandTab = screen.getByRole("tab", { name: "Command" });
    fireEvent.mouseDown(commandTab);
    fireEvent.click(commandTab);

    const copyBtn = await screen.findByRole("button", { name: /copy/i });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyToClipboardMock).toHaveBeenCalledWith({
        text: "xcodebuild -scheme Almanac build",
      });
    });
  });

  it("refuses FileLink for unsafe host paths (UNC, traversal, control chars)", () => {
    expect(isSafePosixHostPath("/repo/Sources/App.swift")).toBe(true);
    expect(isSafePosixHostPath("//attacker/share/App.swift")).toBe(false);
    expect(isSafePosixHostPath("/repo/../etc/passwd")).toBe(false);
    expect(isSafePosixHostPath("/repo/./App.swift")).toBe(false);
    expect(isSafePosixHostPath("/repo/App\x00.swift")).toBe(false);
    expect(isSafePosixHostPath("/repo/App\\name.swift")).toBe(false);
    expect(isSafePosixHostPath("relative/App.swift")).toBe(false);
    expect(isSafeLineNumber(1)).toBe(true);
    expect(isSafeLineNumber(0)).toBe(false);
    expect(isSafeLineNumber(-4)).toBe(false);
    expect(isSafeLineNumber(Number.NaN)).toBe(false);
  });
});

describe("Simulator ActivityBanner", () => {
  it("renders CollapsibleStackCard, opens Stills on action, and calls bannerDismiss", async () => {
    rpcCallMock.mockImplementation(async (method: string) => {
      if (method === "bannerState") {
        return {
          rows: [
            {
              id: "row-1",
              kind: "run",
              sentence: "2 previews changed since baseline.",
              tone: "neutral",
              dismissible: true,
              lookId: "lk_123",
              watermark: "wm_1",
            },
          ],
        };
      }
      if (method === "bannerDismiss") return { ok: true };
      return {};
    });

    withTooltips(<SimulatorBanner />);

    const header = await screen.findByRole("button", {
      name: "2 previews changed since baseline.",
    });
    fireEvent.click(header);

    const openBtn = await screen.findByRole("button", { name: "Open in Stills" });
    fireEvent.click(openBtn);
    expect(navigateToPluginPanelMock).toHaveBeenCalledWith("xcode", {
      subPath: "stills/lk_123",
    });

    const dismissBtn = screen.getByRole("button", { name: "Dismiss simulator banner" });
    fireEvent.click(dismissBtn);
    await waitFor(() => {
      expect(rpcCallMock).toHaveBeenCalledWith("bannerDismiss", {
        threadId: "thr_test",
        lookId: "lk_123",
        watermark: "wm_1",
      });
    });
  });
});

describe("DiffTile", () => {
  const row: VerdictRow = {
    identity: "preview:HomeView.png",
    displayName: "HomeView",
    groupName: "Home",
    status: "changed",
    diffRatio: 0.042,
    flaky: false,
    flakyDetail: null,
    frame: {
      id: "fr_1",
      lookId: "lk_1",
      identity: "preview:HomeView.png",
      source: "preview",
      displayName: "HomeView",
      groupName: "Home",
      width: 390,
      height: 844,
      bytes: 12000,
      foregroundBundleId: null,
      capturedAt: 1_000,
      url: "/api/frame/1",
      thumbUrl: "/api/thumb/1",
    },
    maskUrl: "/api/mask/1",
    baseUrl: "/api/base/1",
    baseWidth: 390,
    baseHeight: 844,
  };

  it("supports accessible Before/After crossfade toggle, Zoom, Filmstrip, and Accept", () => {
    const onFilmstrip = vi.fn();
    const onAccept = vi.fn();
    const onZoom = vi.fn();

    const { container } = withTooltips(
      <DiffTile row={row} onOpenFilmstrip={onFilmstrip} onAccept={onAccept} onZoom={onZoom} />,
    );

    const maskImg = container.querySelector("img.bbxs-mask") as HTMLImageElement;
    expect(maskImg.getAttribute("data-hidden")).toBeNull();

    const toggle = screen.getByRole("button", { name: "After" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Before" }).getAttribute("aria-pressed")).toBe("true");
    expect(maskImg.getAttribute("data-hidden")).toBe("true");

    // Space key on the tile container toggles back to After.
    const compareRegion = screen.getByRole("button", { name: /HomeView: showing before baseline/ });
    fireEvent.keyDown(compareRegion, { key: " " });
    expect(screen.getByRole("button", { name: "After" }).getAttribute("aria-pressed")).toBe("false");
    expect(maskImg.getAttribute("data-hidden")).toBeNull();

    // If the base image fails to load, Before/After comparison disables cleanly.
    const baseImg = container.querySelector('img[src="/api/base/1"]') as HTMLImageElement;
    fireEvent.error(baseImg);
    expect(screen.queryByRole("button", { name: "After" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Zoom" }));
    fireEvent.click(screen.getByRole("button", { name: "Filmstrip" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept this one" }));

    expect(onZoom).toHaveBeenCalledTimes(1);
    expect(onFilmstrip).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledTimes(1);
  });
});

describe("FramesStrip", () => {
  const makeFrame = (id: string): StripFrame => ({
    id,
    lookId: "lk_1",
    displayName: id,
    width: 390,
    height: 844,
    foregroundBundleId: "com.example.App",
    capturedAt: 1_000,
    url: `/img/${id}`,
    thumbUrl: `/thumb/${id}`,
  });

  it("keeps the lightbox pinned to the same frame id when a newer capture prepends", () => {
    const f1 = makeFrame("fr_1");
    const f2 = makeFrame("fr_2");
    const { rerender } = withTooltips(<FramesStrip frames={[f1]} now={2_000} />);

    fireEvent.click(screen.getByRole("button", { name: /Captured while App/ }));
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe("/img/fr_1");

    // A new capture prepends at index 0; the lightbox must stay on fr_1 (now 2 / 2).
    rerender(
      <TooltipProvider>
        <FramesStrip frames={[f2, f1]} now={3_000} />
      </TooltipProvider>,
    );
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe("/img/fr_1");
    expect(screen.getByText("2 / 2")).toBeTruthy();
  });
});

describe("FilmStrip", () => {
  it("loads scoped history, renders horizontal scroll strip, and opens ImageLightbox", async () => {
    rpcCallMock.mockResolvedValue({
      identity: "preview:HomeView.png",
      entries: [
        {
          frame: {
            id: "fr_1",
            lookId: "lk_1",
            identity: "preview:HomeView.png",
            source: "preview",
            displayName: "HomeView",
            groupName: "Home",
            width: 390,
            height: 844,
            bytes: 12000,
            foregroundBundleId: null,
            capturedAt: Date.now() - 60_000,
            url: "/api/full/1",
            thumbUrl: "/api/thumb/1",
          },
          lookId: "lk_1",
          commitSha: "abcdef123456",
          capturedAt: Date.now() - 60_000,
          status: "changed",
        },
      ],
    });

    withTooltips(<FilmStrip identity="preview:HomeView.png" onBack={() => undefined} />);

    const openBtn = await screen.findByRole("button", { name: /Open HomeView from abcdef1/ });
    expect(rpcCallMock).toHaveBeenCalledWith("stillsIdentityHistory", {
      identity: "preview:HomeView.png",
      threadId: "thr_test",
      projectId: "proj_test",
    });

    const list = screen.getByRole("list", { name: "History for HomeView" });
    expect(list.className).toContain("bbxs-scroll-x");

    fireEvent.click(openBtn);
    expect(screen.getByRole("dialog", { name: /Lightbox: HomeView/ })).toBeTruthy();
  });
});

describe("ControlBar and EraseDialog", () => {
  const liveState: LiveState = {
    kind: "streaming",
    device: { udid: "U1", name: "iPhone 17 Pro", osVersion: "26.5" },
    screen: { width: 390, height: 844, orientation: "portrait" },
    foregroundBundleId: null,
    reason: null,
    crashes: 0,
    slowBoot: false,
    streamUrl: "/stream",
    directStreamUrl: null,
    generation: 1,
    showDeviceChrome: false,
  };

  it("disables controls when busy", () => {
    withTooltips(
      <ControlBar
        state={liveState}
        busy
        onStep={vi.fn()}
        onCapture={vi.fn()}
        onShutdown={vi.fn()}
        onErase={vi.fn()}
        shutdownEnds={null}
      />,
    );

    expect((screen.getByRole("button", { name: "Capture" }) as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Rotate to landscape" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("toggles between Record and Stop MP4 recording states in ControlBar", () => {
    const onStartRecording = vi.fn();
    const onStopRecording = vi.fn();

    const { rerender } = withTooltips(
      <ControlBar
        state={liveState}
        busy={false}
        recording={{ recording: false, udid: null, deviceName: null, startedAt: null, last: null }}
        onStep={vi.fn()}
        onCapture={vi.fn()}
        onStartRecording={onStartRecording}
        onStopRecording={onStopRecording}
        onShutdown={vi.fn()}
        onErase={vi.fn()}
        shutdownEnds={null}
      />,
    );

    const recordBtn = screen.getByRole("button", { name: "Record MP4" });
    fireEvent.click(recordBtn);
    expect(onStartRecording).toHaveBeenCalledTimes(1);

    rerender(
      <TooltipProvider>
        <ControlBar
          state={liveState}
          busy={false}
          recording={{
            recording: true,
            udid: "U1",
            deviceName: "iPhone 17 Pro",
            startedAt: Date.now() - 3_000,
            last: null,
          }}
          onStep={vi.fn()}
          onCapture={vi.fn()}
          onStartRecording={onStartRecording}
          onStopRecording={onStopRecording}
          onShutdown={vi.fn()}
          onErase={vi.fn()}
          shutdownEnds={null}
        />
      </TooltipProvider>,
    );

    const stopBtn = screen.getByRole("button", { name: "Stop recording" });
    fireEvent.click(stopBtn);
    expect(onStopRecording).toHaveBeenCalledTimes(1);
  });

  it("validates recording download URLs and rejects unsafe schemes", () => {
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    try {
      expect(
        triggerRecordingDownload({
          id: "rec_0123456789abcdef",
          udid: "U1",
          deviceName: "iPhone",
          bytes: 128,
          startedAt: 1,
          endedAt: 2,
          durationMs: 1,
          filename: "clip.mp4",
          downloadUrl: "javascript:alert(1)",
        }),
      ).toBe(false);
      expect(clickSpy).not.toHaveBeenCalled();
      expect(
        triggerRecordingDownload({
          id: "rec_0123456789abcdef",
          udid: "U1",
          deviceName: "iPhone",
          bytes: 128,
          startedAt: 1,
          endedAt: 2,
          durationMs: 1,
          filename: "clip.mp4",
          downloadUrl: "/api/v1/plugins/xcode/http/recording?id=rec_0123456789abcdef",
        }),
      ).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
    }
  });

  it("renders remote Mac simulators in DevicePicker and dispatches capture/boot actions", async () => {
    const onPick = vi.fn();
    const onRemoteCapture = vi.fn();
    const onRemoteBoot = vi.fn();

    withTooltips(
      <DevicePicker
        devices={{
          devices: [
            {
              udid: "11111111-2222-3333-4444-555555555555",
              name: "Local iPhone",
              state: "Booted",
              osVersion: "26.5",
              platform: "iOS",
              family: "iphone",
              isAvailable: true,
              lastBootedAt: null,
              lastBuiltAt: null,
            },
          ],
          bootedUdids: ["11111111-2222-3333-4444-555555555555"],
          suggested: null,
          hasDrivableRuntime: true,
          installedPlatforms: ["iOS"],
          machine: "MacBook",
          otherMachines: ["Scaleway Mini"],
          remoteMachines: [
            {
              hostId: "host-mini",
              name: "Scaleway Mini",
              online: true,
              devices: [
                {
                  udid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
                  name: "Remote iPhone",
                  state: "Booted",
                  osVersion: "26.5",
                  platform: "iOS",
                  family: "iphone",
                  isAvailable: true,
                  lastBootedAt: null,
                },
                {
                  udid: "BBBBBBBB-CCCC-DDDD-EEEE-FFFFFFFFFFFF",
                  name: "Remote iPad",
                  state: "Shutdown",
                  osVersion: "26.5",
                  platform: "iPadOS",
                  family: "ipad",
                  isAvailable: true,
                  lastBootedAt: null,
                },
              ],
              bootedUdids: ["AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"],
              error: null,
            },
          ],
          error: null,
        }}
        liveUdid={null}
        onPick={onPick}
        onRemoteCapture={onRemoteCapture}
        onRemoteBoot={onRemoteBoot}
        label="Local iPhone"
      />,
    );

    const trigger = screen.getByRole("button", { name: /Choose a simulator/ });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    expect(await screen.findByText(/On Scaleway Mini · remote/)).toBeTruthy();
    const remoteIphone = await screen.findByText("Remote iPhone");
    fireEvent.click(remoteIphone);
    expect(onRemoteCapture).toHaveBeenCalledWith(
      "host-mini",
      "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    );

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const remoteIpad = await screen.findByText("Remote iPad");
    fireEvent.click(remoteIpad);
    expect(onRemoteBoot).toHaveBeenCalledWith(
      "host-mini",
      "BBBBBBBB-CCCC-DDDD-EEEE-FFFFFFFFFFFF",
    );
  });

  it("requires exact device name and supports Enter form submission in EraseDialog", () => {
    const onConfirm = vi.fn();
    withTooltips(
      <EraseDialog open deviceName="iPhone 17 Pro" onOpenChange={vi.fn()} onConfirm={onConfirm} />,
    );

    const input = screen.getByLabelText(/Type iPhone 17 Pro to confirm/);
    const submit = screen.getByRole("button", { name: "Erase it" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "iPhone 17" } });
    expect(submit.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "iPhone 17 Pro" } });
    expect(submit.disabled).toBe(false);

    fireEvent.submit(input.closest("form")!);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("XcodeThreadRowBadge", () => {
  const thread = { id: "t1" } as Parameters<typeof XcodeThreadRowBadge>[0]["thread"];

  it("shows active building and failure badges and hides quiet passed runs", () => {
    const { rerender } = withTooltips(
      <XcodeThreadRowBadge
        thread={thread}
        data={{
          t1: {
            runId: "r1",
            status: "running",
            kind: "build",
            scheme: "Almanac",
            errorCount: 0,
            warningCount: 0,
            testFailed: null,
            startedAt: 100,
          },
        }}
      />,
    );
    expect(screen.getByText("Building")).toBeTruthy();

    rerender(
      <TooltipProvider>
        <XcodeThreadRowBadge
          thread={thread}
          data={{
            t1: {
              runId: "r2",
              status: "failed",
              kind: "test",
              scheme: "Almanac",
              errorCount: 0,
              warningCount: 0,
              testFailed: 3,
              startedAt: 200,
            },
          }}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText("3 failed")).toBeTruthy();

    rerender(
      <TooltipProvider>
        <XcodeThreadRowBadge
          thread={thread}
          data={{
            t1: {
              runId: "r3",
              status: "passed",
              kind: "build",
              scheme: "Almanac",
              errorCount: 0,
              warningCount: 0,
              testFailed: null,
              startedAt: 300,
            },
          }}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByText("Almanac")).toBeNull();
    expect(screen.queryByText("Building")).toBeNull();
  });

  it("invalidates in-flight threadStatuses responses when the sidebar thread list empties", async () => {
    let resolvePending!: (value: unknown) => void;
    rpcCallMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    function Harness({ ids }: { ids: string[] }) {
      const data = useXcodeThreadRowMetadata({
        threads: ids.map((id) => ({ id }) as never),
      });
      return <span data-testid="keys">{Object.keys(data).join(",")}</span>;
    }

    const { rerender } = render(<Harness ids={["t1"]} />);
    expect(rpcCallMock).toHaveBeenCalledWith("threadStatuses", { threadIds: ["t1"] });

    // Empty the thread list before the RPC resolves.
    rerender(<Harness ids={[]} />);
    resolvePending({
      statuses: {
        t1: {
          runId: "r1",
          status: "running",
          kind: "build",
          scheme: "Almanac",
          errorCount: 0,
          warningCount: 0,
          testFailed: null,
          startedAt: 100,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByTestId("keys").textContent).toBe("");
  });
});

describe("Trends chart theme fallbacks", () => {
  it("falls back from optional --chart-* variables to live host semantic tokens", async () => {
    rpcCallMock.mockResolvedValueOnce({
      durations: [
        { at: 1_700_000_000_000, durationMs: 12_000, status: "passed", scheme: "App", kind: "build" },
        { at: 1_700_086_400_000, durationMs: 24_000, status: "failed", scheme: "App", kind: "test" },
      ],
      daily: [
        { day: "2026-11-18", total: 2, passed: 1, failed: 1, avgDurationMs: 18_000 },
      ],
      flakyTests: [],
    });

    const { container } = render(<Trends projectId={null} />);
    await waitFor(() => {
      expect(screen.getByText("Build duration")).toBeTruthy();
    });

    const durationStroke = container.querySelector('path[fill="none"]');
    expect(durationStroke?.getAttribute("stroke")).toContain("var(--primary)");

    const gradientStops = Array.from(container.querySelectorAll("linearGradient stop"));
    expect(gradientStops.length).toBeGreaterThan(0);
    for (const stop of gradientStops) {
      expect(stop.getAttribute("stop-color")).toContain("var(--primary)");
    }

    const barPaths = Array.from(container.querySelectorAll("svg[aria-label*='stacked bar'] path"));
    const fills = barPaths.map((el) => el.getAttribute("fill") ?? "");
    expect(fills.some((f) => f.includes("var(--success"))).toBe(true);
    expect(fills.some((f) => f.includes("var(--destructive)"))).toBe(true);
  });
});

describe("useLiveTick timer gating", () => {
  it("registers no interval when disabled, 60s when idle-visible, and 1s when active", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    function TickHarness({ active, enabled }: { active: boolean; enabled: boolean }) {
      useLiveTick(active, enabled);
      return null;
    }

    const { rerender, unmount } = render(<TickHarness active={false} enabled={false} />);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    rerender(<TickHarness active={false} enabled={true} />);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);

    setIntervalSpy.mockClear();
    rerender(<TickHarness active={true} enabled={true} />);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1_000);

    unmount();
    setIntervalSpy.mockRestore();
  });
});
