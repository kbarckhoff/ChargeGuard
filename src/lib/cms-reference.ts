// ─── CMS Reference Layer ─────────────────────────────────────
// Status Indicator (SI), APC payment, fee schedule, ASP, and retired-code
// reference data, keyed by normalized HCPCS. Starter set extracted from the reference methodology
// the expert's v9-3 CDM Analysis Report ("Hospital CDM + All Flags" tab); replace
// with full CMS source files (Addendum A/B, MPFS, CLFS, ASP) when available.
//
// Implements Formula Library Step 1 (HCPCS normalization) and Step 2/3
// (CPT-MPFS / CLFS-ASP lookups).

import referenceData from "./cms-reference-data.json";
// Part B ASP payment limit + HCPCS billing-unit (dosage) per J-code, from the CMS
// ASP pricing file. The main reference/DB carries SI/APC/MPFS but often lacks the
// billing-unit descriptor, without which the pharmacy billing-unit and UOM rules
// cannot run. This overlay backfills asp + dosage by normalized HCPCS.
import aspDosageData from "./asp-dosage.json";
import type { GpciRow } from "./locality";
import { loadWave4Aux, resetWave4 } from "./reference-wave4-lookup";

export interface CmsReference {
  short_desc?: string;
  si?: string;          // OPPS Status Indicator (Addendum B)
  apc_payment?: string; // OPPS Addendum A payment rate
  mc_fee?: string;      // Medicare (MPFS) fee schedule, non-facility
  mc_rvu?: string;
  pf_fee?: string;      // Professional fee (MPFS facility)
  pf_rvu?: string;
  clfs?: string;        // Clinical Lab Fee Schedule
  asp?: string;         // Part B ASP payment limit
  dosage?: string;      // HCPCS billing unit / dosage (e.g. "per 0.25 mg") from the ASP file
  retired?: string;     // "YES" if HCPCS retired / not in current CPT list
  term_date?: string;   // HCPCS termination date (YYYY-MM-DD), also for future terminations (HY-15)
  apc?: string;         // OPPS APC number from Addendum B (NT-1 New Technology APCs 1491-1599, 1901-1908)
  mue?: number;         // NCCI Medically Unlikely Edit — max units of service
  mue_mai?: string;     // MUE Adjudication Indicator (1 line / 2 date / 3 clinical)
  // MPFS RVU components (PPRRVU file), needed for locality-adjusted fees
  // (src/lib/locality.ts). Columns added by supabase-locality-levels-migration.sql;
  // NOT filled by the current MPFS refresher, so they are usually absent.
  work_rvu?: string;
  pe_rvu_nf?: string;   // non-facility PE RVU
  pe_rvu_fac?: string;  // facility PE RVU
  mp_rvu?: string;
  conv_factor?: string; // MPFS conversion factor for the RVU file's year
}

const REF: Record<string, CmsReference> = referenceData as Record<string, CmsReference>;
const ASP_DOSAGE: Record<string, { asp?: string; dosage?: string }> = aspDosageData as Record<string, { asp?: string; dosage?: string }>;

// Live overlay loaded from the cms_reference table when available. When set, it
// takes precedence over the bundled JSON so the automatic quarterly refresh
// takes effect without a redeploy. Falls back to REF (bundled) if the table is
// empty or unreachable.
let LIVE: Record<string, CmsReference> | null = null;
// When LIVE was last loaded (ms). Reused across scans in a warm serverless
// container so back-to-back scans don't re-pull the whole reference table.
let LIVE_AT = 0;
const LIVE_TTL_MS = 10 * 60 * 1000; // 10 min — reference only changes quarterly

const DB_COLUMNS = "hcpcs,short_desc,si,apc_payment,mc_fee,mc_rvu,pf_fee,pf_rvu,clfs,asp,dosage,retired,mue,mue_mai";
// With the RVU components (supabase-locality-levels-migration.sql). Falls back to
// DB_COLUMNS when the migration has not run.
const DB_COLUMNS_RVU = `${DB_COLUMNS},work_rvu,pe_rvu_nf,pe_rvu_fac,mp_rvu,conv_factor,term_date`;

/**
 * Load the reference table from Supabase into the in-memory overlay. Call once
 * at the start of a scan with a service-role client. Returns the row count
 * loaded (0 = kept the bundled fallback). Never throws.
 */
export async function loadReferenceFromDb(db: any): Promise<number> {
  const n = await loadMainReference(db);
  // Small side tables (GPCI, level benchmarks) are read on every call; they are
  // tiny and must reflect an upload made a minute ago.
  await loadAuxReference(db);
  return n;
}

async function loadMainReference(db: any): Promise<number> {
  try {
    // Warm-container reuse: skip the reload if we loaded it very recently.
    if (LIVE && Date.now() - LIVE_AT < LIVE_TTL_MS) return Object.keys(LIVE).length;
    const map: Record<string, CmsReference> = {};
    // Newest column set first; older sets when a migration has not run yet.
    const COLSETS = [`${DB_COLUMNS_RVU},apc`, DB_COLUMNS_RVU, DB_COLUMNS];
    let cols = COLSETS[0];
    for (let off = 0; ; off += 1000) {
      let { data, error } = await db.from("cms_reference").select(cols).range(off, off + 999);
      for (let k = 1; error && off === 0 && k < COLSETS.length; k++) {
        cols = COLSETS[k];
        ({ data, error } = await db.from("cms_reference").select(cols).range(off, off + 999));
      }
      if (error || !data || data.length === 0) break;
      for (const row of data) {
        const { hcpcs, ...rest } = row as any;
        if (hcpcs) map[String(hcpcs)] = rest as CmsReference;
      }
      if (data.length < 1000) break;
    }
    if (Object.keys(map).length > 0) { LIVE = map; LIVE_AT = Date.now(); return Object.keys(map).length; }
    return 0;
  } catch {
    return 0; // keep bundled fallback
  }
}

/** Every HCPCS in the loaded reference (the live table when loaded, else the bundled seed). NT-1 builds its code lists from it. */
export function allReferenceCodes(): string[] { return Object.keys(LIVE || REF); }

/** Forget the loaded overlay (tests that load a different reference set). */
export function resetReferenceCache(): void { LIVE = null; LIVE_AT = 0; AUX = { gpci: [], levelBenchmarks: [], gpciTable: false, benchmarkTable: false }; resetWave4(); }

// ── Side reference tables: GPCI and level-distribution benchmarks ──
// Loaded with the CMS reference so a scan step that has the reference also has
// these. Empty when the tables are empty or the migration has not run.
export interface LevelBenchmarkRow { service_line: string; level_code: string; share: number; source: string | null; year: number | null }
let AUX: { gpci: GpciRow[]; levelBenchmarks: LevelBenchmarkRow[]; gpciTable: boolean; benchmarkTable: boolean } = { gpci: [], levelBenchmarks: [], gpciTable: false, benchmarkTable: false };

async function readAll(db: any, table: string, cols: string): Promise<{ rows: any[]; ok: boolean }> {
  const rows: any[] = [];
  try {
    for (let off = 0; ; off += 1000) {
      const { data, error } = await db.from(table).select(cols).range(off, off + 999);
      if (error) return { rows: [], ok: false };
      if (!data || !data.length) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }
    return { rows, ok: true };
  } catch { return { rows: [], ok: false }; }
}

export async function loadAuxReference(db: any): Promise<void> {
  const g = await readAll(db, "cms_gpci", "year,mac,locality_code,locality_name,state,pw_gpci,pe_gpci,mp_gpci");
  const b = await readAll(db, "level_benchmarks", "service_line,level_code,share,source,year");
  AUX = {
    gpci: g.rows.map((r) => ({ year: Number(r.year) || 0, mac: String(r.mac), locality_code: String(r.locality_code), locality_name: r.locality_name ?? null, state: r.state ?? null, pw_gpci: Number(r.pw_gpci), pe_gpci: Number(r.pe_gpci), mp_gpci: Number(r.mp_gpci) }))
      .filter((r) => r.pw_gpci > 0 && r.pe_gpci > 0 && r.mp_gpci > 0),
    levelBenchmarks: b.rows.map((r) => ({ service_line: String(r.service_line), level_code: String(r.level_code), share: Number(r.share), source: r.source ?? null, year: r.year == null ? null : Number(r.year) }))
      .filter((r) => Number.isFinite(r.share) && r.share >= 0),
    gpciTable: g.ok, benchmarkTable: b.ok,
  };
  // Wave 4: the CLIA waived-test list and the HCPCS to APC map (reference-wave4-lookup.ts).
  await loadWave4Aux(db);
}

/** GPCI rows loaded with the reference (empty = not loaded). */
export function gpciRows(): GpciRow[] { return AUX.gpci; }
/** Level-distribution peer benchmark rows loaded with the reference (empty = not loaded). */
export function levelBenchmarkRows(): LevelBenchmarkRow[] { return AUX.levelBenchmarks; }
/** Whether the side tables exist (false = migration not run or unreadable). */
export function auxReferenceState() { return { gpciTable: AUX.gpciTable, benchmarkTable: AUX.benchmarkTable, gpciRows: AUX.gpci.length, benchmarkRows: AUX.levelBenchmarks.length }; }

/** Which reference set the lookups are currently using. */
export function referenceSource(): "db" | "bundled" {
  return LIVE ? "db" : "bundled";
}

/**
 * Normalize a raw HCPCS/CPT value to the canonical key used by the reference
 * table (Formula Library Step 1a). Numeric codes are zero-padded to 5 chars;
 * letter-prefixed codes (J/G/Q/C/A...) and anesthesia codes keep their form.
 * Strips trailing ".0" that appears when codes are read back from floats.
 */
export function normalizeHcpcs(raw: string | null | undefined): string {
  if (raw == null) return "";
  let s = String(raw).trim().toUpperCase();
  if (!s) return "";
  // strip trailing .0 / .00 (float artifact)
  s = s.replace(/\.0+$/, "");
  // pure-numeric → zero-pad to 5
  if (/^\d+$/.test(s)) return s.padStart(5, "0");
  // alpha-prefixed HCPCS (e.g. J1885, G0008, C1778) → letter + zero-padded digits
  const m = s.match(/^([A-Z])(\d+)$/);
  if (m) return m[1] + m[2].padStart(4, "0");
  return s;
}

/** Look up CMS reference data for a raw HCPCS value. Returns null if unknown. */
export function getReference(rawHcpcs: string | null | undefined): CmsReference | null {
  const key = normalizeHcpcs(rawHcpcs);
  if (!key) return null;
  const base = (LIVE ?? REF)[key] ?? null;
  const od = ASP_DOSAGE[key];
  if (!od) return base;
  // Backfill asp + dosage from the ASP file when the primary reference is missing
  // them (the DB/bundled reference carries SI/MPFS but usually not the billing unit).
  if (!base) return { ...od };
  return {
    ...base,
    // A live value that is not a dollar amount (a shifted column) is ignored.
    asp: (base.asp != null && /^\$?\s*\d[\d,]*(\.\d+)?$/.test(String(base.asp).trim())) ? base.asp : od.asp,
    dosage: (base.dosage != null && String(base.dosage).trim() !== "") ? base.dosage : od.dosage,
  };
}

/** Parse a possibly-blank numeric reference field to a number (0 if blank/NaN). */
export function refNum(v: string | undefined): number {
  if (v == null || v === "") return 0;
  const n = parseFloat(v);
  return isNaN(n) ? 0 : n;
}

export const referenceCodeCount = Object.keys(REF).length;

/** Coverage counts per fee schedule — how many codes carry each reference value.
 * Used by the Benchmarks page so the numbers reflect the actual bundled data. */
export function referenceCoverage() {
  const keys = Object.keys(REF);
  const nonEmpty = (v: string | undefined) => v != null && String(v).trim() !== "";
  return {
    total: keys.length,
    si: keys.filter((k) => nonEmpty(REF[k].si)).length,
    apc: keys.filter((k) => nonEmpty(REF[k].apc_payment)).length,
    mpfs: keys.filter((k) => nonEmpty(REF[k].mc_fee)).length,
    clfs: keys.filter((k) => nonEmpty(REF[k].clfs)).length,
    asp: keys.filter((k) => nonEmpty(REF[k].asp)).length,
    retired: keys.filter((k) => String(REF[k].retired || "").toUpperCase() === "YES").length,
  };
}
