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
import { ActivityBanner as SimulatorBanner } from "../app/sim/ActivityBanner";
import { DiffTile } from "../app/sim/DiffTile";
import { FilmStrip } from "../app/sim/FilmStrip";
import { ControlBar } from "../app/sim/ControlBar";
import { EraseDialog } from "../app/sim/EraseDialog";
import { XcodeThreadRowBadge } from "../app/ThreadRowMetadata";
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

    withTooltips(
      <DiffTile row={row} onOpenFilmstrip={onFilmstrip} onAccept={onAccept} onZoom={onZoom} />,
    );

    const toggle = screen.getByRole("button", { name: "After" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Before" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Zoom" }));
    fireEvent.click(screen.getByRole("button", { name: "Filmstrip" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept this one" }));

    expect(onZoom).toHaveBeenCalledTimes(1);
    expect(onFilmstrip).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledTimes(1);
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
});
