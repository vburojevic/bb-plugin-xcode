/**
 * Shared client actions for simulator MP4 recording downloads and remote Mac
 * simulator controls. Kept as a leaf module so `ThreadSimulator`,
 * `SimulatorsPanel`, and `PanelRoot` stay decoupled.
 */
import { toast } from "sonner";
import { formatBytes } from "../../src/sim/format.js";
import type { LiveApi, SavedRecording } from "./useLive";

const SAFE_RECORDING_URL_PATTERN = /^\/api\/v1\/plugins\/[^/]+\/http\/recording\?id=rec_[0-9a-f]{16}$/;
const SAFE_DOWNLOAD_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.mp4$/;

export function triggerRecordingDownload(saved: SavedRecording): boolean {
  if (typeof document === "undefined") return false;
  if (!SAFE_RECORDING_URL_PATTERN.test(saved.downloadUrl)) return false;
  const filename =
    SAFE_DOWNLOAD_NAME_PATTERN.test(saved.filename) && !saved.filename.includes("..")
      ? saved.filename
      : `simulator-${saved.id}.mp4`;
  const link = document.createElement("a");
  link.href = saved.downloadUrl;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  return true;
}

export function runStartRecording(live: Pick<LiveApi, "startRecording">, setBusy: (busy: boolean) => void): void {
  setBusy(true);
  void live
    .startRecording()
    .catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error));
    })
    .finally(() => setBusy(false));
}

export function runStopRecording(live: Pick<LiveApi, "stopRecording">, setBusy: (busy: boolean) => void): void {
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
}

export function runRemoteCapture(
  live: Pick<LiveApi, "remoteCapture">,
  hostId: string,
  udid: string,
): void {
  void live
    .remoteCapture(hostId, udid)
    .then((res) => toast.success(res.summary))
    .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
}

export function runRemoteBoot(
  live: Pick<LiveApi, "remoteBoot">,
  hostId: string,
  udid: string,
): void {
  void live
    .remoteBoot(hostId, udid)
    .then((res) => (res.ok ? toast.success(res.message) : toast.error(res.message)))
    .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
}
