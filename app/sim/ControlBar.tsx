/**
 * Controls, along the bottom edge.
 *
 * Controls last is deliberate: a destructive action should not be under your
 * cursor when a panel springs open.
 *
 * The overflow is split by a divider, because a device wipe and a party trick
 * are not one taxonomy. Above it, input affordances. Below it, under a heading
 * that names them, the two that end something.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EraseDialog } from "./EraseDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import type { LiveState, RecordingState } from "./useLive";
import type { Step } from "../../src/sim/steps.js";

export interface ControlBarProps {
  state: LiveState;
  onStep: (step: Step) => void;
  onCapture: () => void;
  onShutdown: () => void;
  onErase: () => void;
  /** What a shutdown would end right now, if anything. Drives the confirmation. */
  shutdownEnds: string | null;
  busy?: boolean;
  recording?: RecordingState | null;
  onStartRecording?: () => void;
  onStopRecording?: () => void;
}

function formatRecordingClock(startedAt: number | null, now: number): string {
  if (startedAt === null) return "0:00";
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  const min = Math.floor(sec / 60);
  return `${min}:${String(sec % 60).padStart(2, "0")}`;
}

export function ControlBar({
  state,
  onStep,
  onCapture,
  onShutdown,
  onErase,
  shutdownEnds,
  busy = false,
  recording = null,
  onStartRecording,
  onStopRecording,
}: ControlBarProps) {
  const [erasing, setErasing] = useState(false);
  const [confirmingShutdown, setConfirmingShutdown] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const isRecording =
    recording?.recording === true &&
    recording.udid !== null &&
    recording.udid === state.device?.udid;

  useEffect(() => {
    if (!isRecording) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isRecording]);

  const live = state.kind === "streaming" || state.kind === "waiting-frame";
  const device = state.device;
  const landscape = (state.screen?.orientation ?? "portrait").startsWith("landscape");

  return (
    <div className="flex items-center gap-1 border-t px-2 py-1.5">
      <Button size="sm" disabled={!live || busy} onClick={onCapture} className="gap-1.5 pointer-coarse:h-9">
        <Icon name="Eye" className="size-3.5" />
        Capture
      </Button>

      {onStartRecording && onStopRecording ? (
        isRecording ? (
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={onStopRecording}
            aria-label="Stop recording"
            className="gap-1.5 tabular-nums pointer-coarse:h-9"
          >
            <Icon name="Square" className="size-3" aria-hidden />
            {formatRecordingClock(recording?.startedAt ?? null, now)}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={!live || busy}
            onClick={onStartRecording}
            aria-label="Record MP4"
            className="gap-1.5 pointer-coarse:h-9"
          >
            <Icon name="Video" className="size-3.5" aria-hidden />
            Record
          </Button>
        )
      ) : null}

      <div className="ml-auto flex items-center gap-0.5">
        <Control
          icon="RotateCcw"
          label={landscape ? "Rotate to portrait" : "Rotate to landscape"}
          disabled={!live || busy}
          onClick={() =>
            onStep({ kind: "rotate", orientation: landscape ? "portrait" : "landscape_left" })
          }
        />
        <Control
          icon="Circle"
          label="Home"
          // Xcode 26+ silently drops the Indigo HID home button, so serve-sim
          // relaunches SpringBoard instead — which is neither instant nor
          // animated the way a real home press is. Saying so beats letting
          // someone conclude the button is broken.
          hint="relaunches SpringBoard"
          disabled={!live || busy}
          onClick={() => onStep({ kind: "button", name: "home" })}
        />
        <Control
          icon="Layers"
          label="App switcher"
          disabled={!live || busy}
          onClick={() => onStep({ kind: "button", name: "app_switcher" })}
        />
        <Control
          icon="Edit"
          label="Software keyboard"
          disabled={!live || busy}
          onClick={() => onStep({ kind: "keyboard" })}
        />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="size-7 p-0 pointer-coarse:size-9" aria-label="More controls">
              <Icon name="MoreHorizontal" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem
              disabled={!live || busy}
              onSelect={() => onStep({ kind: "button", name: "siri" })}
            >
              Siri
              {/* Held for ~300ms in the injector: a tap is ignored. */}
              <span className="ml-auto text-xs text-muted-foreground">holds 300ms</span>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!live || busy} onSelect={() => onStep({ kind: "button", name: "lock" })}>
              Lock
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!live || busy}
              onSelect={() => onStep({ kind: "button", name: "swipe_home" })}
            >
              Swipe home
            </DropdownMenuItem>

            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-destructive">Ends this session</DropdownMenuLabel>
            <DropdownMenuItem
              disabled={device === null || busy}
              onSelect={() => {
                // Shutdown is confirmed whenever it would end something, and the
                // confirmation says what.
                if (shutdownEnds !== null) setConfirmingShutdown(true);
                else onShutdown();
              }}
            >
              Shut down
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={device === null || busy}
              variant="destructive"
              onSelect={() => setErasing(true)}
            >
              Erase content and settings
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {device !== null ? (
        <>
          <EraseDialog
            open={erasing}
            deviceName={device.name}
            onOpenChange={setErasing}
            onConfirm={() => {
              setErasing(false);
              onErase();
            }}
          />
          <ConfirmDialog
            open={confirmingShutdown}
            title={`Shut down ${device.name}?`}
            body={shutdownEnds ?? ""}
            confirmLabel="Shut it down"
            onOpenChange={setConfirmingShutdown}
            onConfirm={() => {
              setConfirmingShutdown(false);
              onShutdown();
            }}
          />
        </>
      ) : null}
    </div>
  );
}

function Control({
  icon,
  label,
  hint,
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  hint?: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="size-7 p-0 pointer-coarse:size-9"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          <Icon name={icon} className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{hint === undefined ? label : `${label} (${hint})`}</TooltipContent>
    </Tooltip>
  );
}
