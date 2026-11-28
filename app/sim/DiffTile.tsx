/**
 * One changed preview.
 *
 * The thumbnail with the diff mask overlaid at 40%, press-and-hold to see the
 * base, and the diff percentage as a tabular number so a column of them lines
 * up.
 *
 * A `layout-changed` tile is **side by side with both dimensions labelled and
 * no overlay**, because odiff produces no mask for a dimension mismatch and a
 * fabricated one would be a lie.
 *
 * Tile controls appear on hover along the bottom edge, benign first:
 * `Open filmstrip`, then `Accept this one` last.
 */
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatRatio } from "../../src/sim/format.js";
import type { VerdictRow } from "./useStills";

export interface DiffTileProps {
  row: VerdictRow;
  onOpenFilmstrip: () => void;
  onAccept: () => void;
  onZoom?: () => void;
}

export function DiffTile({ row, onOpenFilmstrip, onAccept, onZoom }: DiffTileProps) {
  const [heldBase, setHeldBase] = useState(false);
  const [pinnedBase, setPinnedBase] = useState(false);
  const [brokenHeadUrl, setBrokenHeadUrl] = useState<string | null>(null);
  const [brokenBaseUrl, setBrokenBaseUrl] = useState<string | null>(null);
  const [brokenMaskUrl, setBrokenMaskUrl] = useState<string | null>(null);
  const frame = row.frame;
  const ratio = row.diffRatio;
  const headSrc = frame === null ? null : (frame.thumbUrl ?? frame.url);
  const baseSrc = row.baseUrl;
  const headBroken = headSrc !== null && brokenHeadUrl === headSrc;
  const baseBroken = baseSrc !== null && brokenBaseUrl === baseSrc;
  const maskBroken = row.maskUrl !== null && brokenMaskUrl === row.maskUrl;
  const canCompare =
    row.status !== "layout-changed" &&
    baseSrc !== null &&
    headSrc !== null &&
    !headBroken &&
    !baseBroken;
  const showingBase = canCompare && (heldBase || pinnedBase);

  return (
    <figure className="group relative overflow-hidden rounded-md border">
      {row.status === "layout-changed" ? (
        <div className="flex gap-1 bg-muted p-1">
          <Side url={row.baseUrl} width={row.baseWidth} height={row.baseHeight} label="before" />
          <Side url={frame?.thumbUrl ?? frame?.url ?? null} width={frame?.width ?? null} height={frame?.height ?? null} label="after" />
        </div>
      ) : (
        <div
          className="relative select-none"
          tabIndex={canCompare ? 0 : undefined}
          role={canCompare ? "button" : undefined}
          aria-pressed={canCompare ? showingBase : undefined}
          aria-label={
            canCompare
              ? `${row.displayName}: ${showingBase ? "showing before baseline" : "showing after change"}. Press Space or Enter to toggle.`
              : undefined
          }
          // Press and hold on pointer, or toggle via keyboard/button, to crossfade to the base.
          onPointerDown={() => {
            if (canCompare) setHeldBase(true);
          }}
          onPointerUp={() => setHeldBase(false)}
          onPointerCancel={() => setHeldBase(false)}
          onPointerLeave={() => setHeldBase(false)}
          onKeyDown={(event) => {
            if (!canCompare) return;
            if (event.key === " " || event.key === "Enter") {
              event.preventDefault();
              setPinnedBase((current) => !current);
            }
          }}
        >
          {frame === null || headSrc === null || headBroken ? (
            <div
              className="bbxs-skeleton w-full"
              style={{
                aspectRatio: frame === null ? "9 / 19.5" : `${frame.width} / ${frame.height}`,
              }}
              aria-label="This frame is no longer on disk"
            />
          ) : (
            <>
              <img
                src={headSrc}
                alt={row.displayName}
                loading="lazy"
                onError={() => setBrokenHeadUrl(headSrc)}
                className="block w-full"
                style={{ aspectRatio: `${frame.width} / ${frame.height}` }}
              />
              {baseSrc !== null && !baseBroken ? (
                <img
                  src={baseSrc}
                  alt=""
                  aria-hidden
                  loading="lazy"
                  onError={() => setBrokenBaseUrl(baseSrc)}
                  className={cn(
                    "bbxs-tile-crossfade pointer-events-none absolute inset-0 block size-full object-cover",
                    showingBase ? "opacity-100" : "opacity-0",
                  )}
                />
              ) : null}
              {/* Painted over the head frame, which is why odiff runs with
                  --diff-mask: its default output is the whole comparison image
                  with changed pixels tinted, and overlaying that renders a
                  washed-out second copy of the frame rather than a highlight. */}
              {row.maskUrl !== null && !maskBroken ? (
                <img
                  src={row.maskUrl}
                  alt=""
                  aria-hidden
                  data-hidden={showingBase ? "true" : undefined}
                  onError={() => setBrokenMaskUrl(row.maskUrl)}
                  className="bbxs-mask bbxs-tile-crossfade"
                />
              ) : null}
            </>
          )}
        </div>
      )}

      <figcaption className="space-y-0.5 px-2 py-1.5">
        <p className="truncate text-xs font-medium">{row.displayName}</p>
        {row.groupName !== "" ? (
          <p className="truncate text-[11px] text-muted-foreground">{row.groupName}</p>
        ) : null}
        {row.flakyDetail !== null ? (
          // The fact, which is shorter than defending the word "flaky".
          <p className="text-[11px] text-muted-foreground">{row.flakyDetail}</p>
        ) : null}
        {ratio !== null ? (
          <p className="font-mono text-[11px] tabular-nums text-muted-foreground">{formatRatio(ratio)}</p>
        ) : null}
      </figcaption>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap justify-end gap-1 bg-gradient-to-t from-black/45 to-transparent p-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
        {canCompare ? (
          <Button
            size="sm"
            variant={showingBase ? "default" : "secondary"}
            className="h-6 px-2 text-[11px]"
            aria-pressed={showingBase}
            onClick={() => setPinnedBase((current) => !current)}
          >
            {showingBase ? "Before" : "After"}
          </Button>
        ) : null}
        {onZoom && frame !== null ? (
          <Button size="sm" variant="secondary" className="h-6 px-2 text-[11px]" onClick={onZoom}>
            Zoom
          </Button>
        ) : null}
        <Button size="sm" variant="secondary" className="h-6 px-2 text-[11px]" onClick={onOpenFilmstrip}>
          Filmstrip
        </Button>
        <Button size="sm" variant="secondary" className="h-6 px-2 text-[11px]" onClick={onAccept}>
          Accept this one
        </Button>
      </div>
    </figure>
  );
}

function Side({
  url,
  width,
  height,
  label,
}: {
  url: string | null;
  width: number | null;
  height: number | null;
  label: string;
}) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const broken = url !== null && brokenUrl === url;
  return (
    <div className="min-w-0 flex-1">
      {url === null || broken ? (
        <div
          className="bbxs-skeleton w-full"
          style={{
            aspectRatio: width && height ? `${width} / ${height}` : "9 / 19.5",
          }}
          aria-hidden
        />
      ) : (
        <img
          src={url}
          alt=""
          loading="lazy"
          onError={() => setBrokenUrl(url)}
          className="block w-full"
        />
      )}
      <p className="mt-0.5 text-center font-mono text-[10px] tabular-nums text-muted-foreground">
        {label} {width ?? "?"}×{height ?? "?"}
      </p>
    </div>
  );
}
