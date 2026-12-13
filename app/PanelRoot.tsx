/**
 * One nav panel for the whole plugin: Builds, Live, and Stills under a single
 * sidebar entry, with the tab living in the `subPath` so browser back and
 * forward walk panel history. `app/sim/route.ts` owns the namespace and why
 * run ids cannot collide with the tab segments.
 *
 * The body components are unchanged — `XcodePanel` still owns builds and its
 * run drill-in, `SimulatorsPanel` still owns live/stills/doctor. This file is
 * only the seam: one header, one route split, no duplicated state.
 *
 * The body is loaded lazily from `app.tsx`, so this module and everything it
 * pulls in (history, trends, run detail, the live and stills panels) stay out
 * of the bundle every bb window evaluates at startup. The header renders in
 * the host's title bar and lives in `PanelHeader.tsx`.
 */
import { XcodePanel } from "./XcodePanel";
import { SimulatorsPanel } from "./sim/SimulatorsPanel";
import { tabOf } from "./sim/route";

export function PanelRoot({ subPath = "" }: { subPath?: string }) {
  const tab = tabOf(subPath);
  if (tab === "builds") return <XcodePanel subPath={subPath} />;
  return <SimulatorsPanel subPath={subPath} />;
}

export default PanelRoot;
