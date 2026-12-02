// ─── One refresh entry point per reference source ───────────
// The References page button (POST /api/admin/reference-refresh), the older
// per-source admin routes and the cron all go through here, so every source is
// loaded by the same function whichever way it is started.
//
//   resumable  level_benchmarks, clia_waived: one call does up to ~45 s of work,
//              saves progress and answers status "partial" with next: true and
//              a progress label; call again until "loaded" or "failed".
//   single     everything else with a downloader (reference-refresh.ts): one call.
//   manual     licensed files (AMA CPT): no download, a note on how it is updated.

import { REFERENCE_SOURCES, sourceStatus, type ReferenceSource } from "./reference-sources";
import { refreshSource, hasRefresher } from "./reference-refresh";
import { refreshWave4, isWave4Key } from "./reference-wave4";
import { STEP_BUDGET_MS, type Fetcher } from "./reference-wave4-load";

export type LoaderKind = "resumable" | "single" | "manual";
export interface RefreshStep {
  key: string;
  status: "loaded" | "partial" | "failed" | "manual";
  next?: boolean;
  progress?: { label: string; done: number; total: number } | null;
  rows?: number;
  vintage?: string | null;
  sourceUrl?: string | null;
  problems?: string[];
  notes?: string[];
  error?: string;
  detail?: Record<string, any>;
}
export interface RefreshOpts { deadline?: number; only?: ("em" | "apc")[]; full?: boolean; restart?: boolean; url?: string | null; fetcher?: Fetcher }

/** How each manual source is kept current (shown instead of a button). */
export const MANUAL_NOTE: Record<string, string> = {
  cpt: "Updated by hand: AMA CPT is licensed, so the new CPT file is supplied each year.",
};
const RESUMABLE = new Set(["level_benchmarks", "clia_waived"]);
/** Sources whose file is so large a 60 s request may not finish (the GitHub Action loads them too). */
export const LARGE_SOURCES = new Set(["ncci_ptp", "ncci_mue", "hcpcs", "addendum_b", "addendum_a", "mpfs"]);

export function loaderKind(key: string): LoaderKind | null {
  const s = REFERENCE_SOURCES.find((x) => x.key === key);
  if (!s) return null;
  if (s.cadence === "manual" || !s.free) return "manual";
  if (RESUMABLE.has(key)) return "resumable";
  return hasRefresher(key) ? "single" : null;
}

/** HTTP status for a step: 200 loaded, 202 partial (call again), 400 manual, 422 failed. */
export const refreshStatusCode = (r: RefreshStep) => (r.status === "loaded" ? 200 : r.status === "partial" ? 202 : r.status === "manual" ? 400 : 422);

const errText = (p?: string[] | null, e?: string | null) => (e || (p || []).join("; ") || "").trim();

/**
 * Run one step of the refresh for `key`. A resumable source does at most one
 * time budget of work; a single source runs its whole refresh.
 */
export async function runReferenceStep(db: any, key: string, o: RefreshOpts = {}): Promise<RefreshStep> {
  const src: ReferenceSource | undefined = REFERENCE_SOURCES.find((x) => x.key === key);
  if (!src) return { key, status: "failed", error: `unknown reference source "${key}"` };
  const kind = loaderKind(key);
  if (kind === "manual") return { key, status: "manual", error: MANUAL_NOTE[key] || "This source is updated by hand." };
  if (!kind) return { key, status: "failed", error: `no loader for "${key}"` };
  const deadline = o.deadline ?? Date.now() + STEP_BUDGET_MS;
  try {
    if (isWave4Key(key)) {
      const r: any = await refreshWave4(db, key, { deadline, only: o.only, full: o.full, restart: o.restart, url: o.url, fetcher: o.fetcher });
      return { key, status: r.status, next: r.status === "partial" ? true : undefined, progress: r.progress ?? null, rows: r.rows, vintage: r.vintage ?? null, sourceUrl: r.sourceUrl ?? null, problems: r.problems, notes: r.notes, detail: r.detail, error: r.status === "failed" ? errText(r.problems) || "not loaded" : undefined };
    }
    const r = await refreshSource(sourceStatus(src));
    if (r.status === "refreshed") return { key, status: "loaded", rows: r.rows, vintage: r.vintage ?? null, sourceUrl: r.cmsUrl ?? null, notes: r.error ? [r.error] : [] };
    if (r.status === "partial") return { key, status: "partial", next: true, progress: r.error ? { label: r.error, done: 0, total: 0 } : null };
    return { key, status: "failed", error: r.status === "parser_pending" ? `no loader for "${key}"` : (r.error || "not loaded"), sourceUrl: r.cmsUrl ?? null };
  } catch (e: any) {
    return { key, status: "failed", error: e?.message || String(e) };
  }
}

/** Keep stepping a resumable source until it finishes or `deadline` (the cron's own loop). */
export async function runReferenceUntil(db: any, key: string, deadline: number, o: RefreshOpts = {}): Promise<RefreshStep> {
  let r: RefreshStep;
  let first = true;
  do {
    const left = deadline - Date.now();
    r = await runReferenceStep(db, key, { ...o, restart: first ? o.restart : false, deadline: Date.now() + Math.max(5_000, Math.min(STEP_BUDGET_MS, left)) });
    first = false;
  } while (r.status === "partial" && deadline - Date.now() > 10_000);
  return r;
}
