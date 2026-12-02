// ─── Wave 4 reference sources: app-side wiring ──────────────
// Thin wrappers around reference-wave4-load.ts (which the GitHub Action script
// also loads directly): the app's spreadsheet reader, and the RefreshOutcome
// shape the cron route reports. Server only.

import type { ReadSheets, LoadResult, StepResult, StepOpts } from "./reference-wave4-load";
import { stepLevelBenchmarks, stepCliaWaived, loadLabNcd } from "./reference-wave4-load";

/** The app's xlsx / csv reader in the shape the loaders expect. */
export const appReadSheets: ReadSheets = async (buf) => {
  const { readWorkbook, sheetRows } = await import("./sheet");
  const wb = await readWorkbook(buf);
  return wb.sheetNames.map((n) => ({ name: n, rows: sheetRows(wb.sheets[n], { raw: true, blankRows: false }) as any[][] }));
};

export const WAVE4_KEYS = ["level_benchmarks", "clia_waived", "lab_ncd"] as const;
export type Wave4Key = (typeof WAVE4_KEYS)[number];
export const isWave4Key = (k: string): k is Wave4Key => (WAVE4_KEYS as readonly string[]).includes(k);

/**
 * One request's worth of a wave 4 source: level benchmarks and the CLIA crawl
 * are resumable (they may answer "partial"; call again to continue), the Lab
 * NCD zip loads in one go.
 */
export async function refreshWave4(db: any, key: Wave4Key, o: { url?: string | null; deadline?: number; only?: ("em" | "apc")[]; full?: boolean; restart?: boolean } & StepOpts = {}): Promise<StepResult | LoadResult> {
  if (key === "level_benchmarks") return stepLevelBenchmarks(db, { ...o, only: o.only });
  if (key === "clia_waived") return stepCliaWaived(db, { ...o, readSheets: appReadSheets });
  return loadLabNcd(db, { url: o.url ?? null, readSheets: appReadSheets });
}
