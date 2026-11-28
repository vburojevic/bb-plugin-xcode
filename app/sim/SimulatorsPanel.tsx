/**
 * The nav panel: one route, two tabs, full-bleed body.
 *
 * Tab state is the `subPath`, navigated with `toPluginPanel` so browser back
 * and forward walk panel history rather than dead-ending:
 *
 *   ""                              → Live
 *   "stills"                        → the latest run
 *   "stills/<lookId>"               → one run
 *   "stills/<lookId>/<identity>"    → one preview's filmstrip
 *   "doctor"                        → every prerequisite and its fix
 *
 * The host renders the title, so nothing in here repeats it.
 */
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { LivePanel } from "./LivePanel";
import { ControlBar } from "./ControlBar";
import { FramesStrip } from "./FramesStrip";
import { StillsPanel } from "./StillsPanel";
import { FilmStrip } from "./FilmStrip";
import { Onboarding } from "./Onboarding";
import { Doctor } from "./Doctor";
import { useLive, type SavedRecording } from "./useLive";
import { isOnboarded, useStills } from "./useStills";
import { PANEL_PATH } from "./route";
import { formatBytes } from "../../src/sim/format.js";
import type { Step } from "../../src/sim/steps.js";

export function triggerRecordingDownload(saved: SavedRecording): void {
  if (typeof document === "undefined") return;
  const link = document.createElement("a");
  link.href = saved.downloadUrl;
  link.download = saved.filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** `stills/<lookId>/<identity>` — the identity may contain slashes. */
export function parseStillsPath(subPath: string): { lookId?: string; identity?: string } {
  const rest = subPath.replace(/^stills\/?/, "");
  if (rest === "") return {};
  const slash = rest.indexOf("/");
  if (slash === -1) return { lookId: rest };
  const rawIdentity = rest.slice(slash + 1);
  let identity = rawIdentity;
  try {
    identity = decodeURIComponent(rawIdentity);
  } catch {
    // Malformed percent-encoding falls back to the literal slice.
  }
  return { lookId: rest.slice(0, slash), identity };
}

export function SimulatorsPanel({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const go = useCallback(
    (next: string) => navigate.toPluginPanel(PANEL_PATH, { subPath: next }),
    [navigate],
  );

  if (subPath === "doctor") {
    return (
      <div className="bbxs-scroll h-full">
        <Doctor />
      </div>
    );
  }
  if (subPath.startsWith("stills")) {
    return <StillsRoute subPath={subPath} go={go} />;
  }
  return <LiveRoute go={go} />;
}

function LiveRoute({ go }: { go: (next: string) => void }) {
  const live = useLive();
  const [busy, setBusy] = useState(false);

  /**
   * Input is fire-and-forget with one exception: a refusal is worth saying out
   * loud, because the alternative is a tap that appears to do nothing.
   */
  const onStep = useCallback(
    (step: Step) => {
      void live.input(step).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [live],
  );

  return (
    <LivePanel
      state={live.state}
      devices={live.devices}
      onStart={(device) =>
        live.start(device).catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : String(error));
        })
      }
      onReattach={live.start}
      onRefresh={live.refresh}
      onStall={live.reportStall}
      onAlive={live.reportAlive}
      onInput={live.stream}
      onOpenDoctor={() => go("doctor")}
      onStep={onStep}
      belowMeta={<FramesStrip frames={live.frames} now={Date.now()} />}
      controls={
        live.state === null ? null : (
          <ControlBar
            state={live.state}
            busy={busy}
            recording={live.recording}
            onStep={onStep}
            onCapture={() => {
              setBusy(true);
              void live
                .capture()
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : String(error));
                })
                .finally(() => setBusy(false));
            }}
            onStartRecording={() => {
              setBusy(true);
              void live
                .startRecording()
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : String(error));
                })
                .finally(() => setBusy(false));
            }}
            onStopRecording={() => {
              setBusy(true);
              void live
                .stopRecording()
                .then((saved) => {
                  triggerRecordingDownload(saved);
                  toast.success(`Saved ${saved.filename} (${formatBytes(saved.bytes)})`);
                })
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : String(error));
                })
                .finally(() => setBusy(false));
            }}
            shutdownEnds={null}
            onShutdown={() => {
              const udid = live.state?.device?.udid;
              if (udid === undefined) return;
              setBusy(true);
              void live
                .shutdown(udid)
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : String(error));
                })
                .finally(() => setBusy(false));
            }}
            onErase={() => {
              const udid = live.state?.device?.udid;
              if (udid === undefined) return;
              setBusy(true);
              void live
                .erase(udid)
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : String(error));
                })
                .finally(() => setBusy(false));
            }}
          />
        )
      }
    />
  );
}

function StillsRoute({ subPath, go }: { subPath: string; go: (next: string) => void }) {
  const { lookId, identity } = parseStillsPath(subPath);
  const stills = useStills(lookId);
  const [busy, setBusy] = useState(false);

  const guard = useCallback(<T,>(work: Promise<T>): Promise<T | null> => {
    setBusy(true);
    return work
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
        return null;
      })
      .finally(() => setBusy(false));
  }, []);

  if (identity !== undefined && lookId !== undefined) {
    return (
      <FilmStrip
        identity={identity}
        onBack={() => go(`stills/${lookId}`)}
      />
    );
  }

  return (
    <StillsPanel
      summary={stills.summary}
      isOnboarded={isOnboarded(stills.plan)}
      onboarding={
        <Onboarding
          plan={stills.plan}
          busy={busy}
          onApply={async () => {
            const result = await guard(stills.applyOnboarding());
            return result?.written ?? null;
          }}
          onChoose={() => {
            toast.message("Set the project path in this plugin's settings to switch project.");
          }}
        />
      }
      busy={busy}
      baselineReplaces={
        stills.baseline?.lookId != null && stills.baseline.lookId !== stills.summary?.lookId
          ? (stills.baseline.commitSha?.slice(0, 7) ?? stills.baseline.lookId)
          : null
      }
      onRun={() => guard(stills.run())}
      onSetBaseline={() => guard(stills.setBaseline())}
      onAcceptIdentity={(id) => guard(stills.acceptIdentity(id))}
      onOpenFilmstrip={(id) =>
        go(`stills/${stills.summary?.lookId ?? ""}/${encodeURIComponent(id)}`)
      }
    />
  );
}
