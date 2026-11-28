/**
 * The simulator composer banner.
 *
 * Rendered via bb's host-owned `experimental_CollapsibleStackCard` inside a
 * `chrome: "bare"` thread composer banner slot so it shares native spacing,
 * collapse behavior, and dismiss error handling with bb's own stack cards.
 */
import { useCallback, useEffect, useState } from "react";
import {
  experimental_CollapsibleStackCard as CollapsibleStackCard,
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import type { rpcContract } from "../../src/sim/wire";
import { PANEL_PATH } from "./route";

interface Row {
  id: string;
  kind: "failure" | "run";
  sentence: string;
  tone: "neutral" | "dead";
  dismissible: boolean;
  lookId: string | null;
  watermark: string | null;
}

export function ActivityBanner() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { threadId } = useBbContext();
  const [rows, setRows] = useState<Row[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());

  const refresh = useCallback(() => {
    void rpc
      .call("bannerState", { threadId: threadId ?? null })
      .then((result) => setRows((result as { rows: Row[] }).rows))
      .catch(() => {
        // A failed read renders no banner and logs server-side. The banner is
        // an offer; the panel is the surface that must never lie.
        setRows([]);
      });
  }, [rpc, threadId]);

  useEffect(refresh, [refresh]);
  useRealtime("simulator-changed", refresh);

  const visible = rows.filter((row) => !hidden.has(row.id));
  if (visible.length === 0) return null;

  return (
    <>
      {visible.map((row) => (
        <CollapsibleStackCard
          key={row.id}
          label="Xcode Simulators"
          title={row.sentence}
          icon={row.tone === "dead" ? "AlertTriangle" : "Smartphone"}
          isActive={row.tone !== "dead"}
          dismiss={
            row.dismissible
              ? {
                  label: "Dismiss simulator banner",
                  failureMessage: "Could not dismiss simulator banner.",
                  onDismiss: async () => {
                    if (threadId != null && row.lookId !== null && row.watermark !== null) {
                      await rpc.call("bannerDismiss", {
                        threadId,
                        lookId: row.lookId,
                        watermark: row.watermark,
                      });
                    }
                    setHidden((current) => new Set(current).add(row.id));
                  },
                }
              : undefined
          }
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
            <p className="min-w-0 flex-1">{row.sentence}</p>
            {row.lookId !== null ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() =>
                  navigate.toPluginPanel(PANEL_PATH, { subPath: `stills/${row.lookId ?? ""}` })
                }
              >
                Open in Stills
              </Button>
            ) : row.kind === "failure" ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "doctor" })}
              >
                Open Doctor
              </Button>
            ) : null}
          </div>
        </CollapsibleStackCard>
      ))}
    </>
  );
}
