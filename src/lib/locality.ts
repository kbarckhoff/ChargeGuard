// ─── Locality (MAC + fee-schedule locality) and GPCI math ────
// Setup question q1 names the facility's A/B MAC jurisdiction and Medicare
// fee-schedule locality. Every Medicare Physician Fee Schedule (MPFS) amount the
// engine compares a CDM price against must be the amount for THAT locality, not
// the national amount:
//
//   locality fee = (work RVU x PW GPCI + PE RVU x PE GPCI + MP RVU x MP GPCI) x CF
//
// (facility or non-facility PE RVU by setting; CF = the year's conversion factor).
//
// The GPCIs come from the CMS "Geographic Practice Cost Indices" file (published
// with each PFS final rule as Addendum E and inside the quarterly RVU zip as
// GPCI<year>.csv). They are stored in cms_gpci (supabase-locality-levels-migration.sql)
// and uploaded by a platform owner (POST /api/admin/gpci). Nothing here ships GPCI
// numbers: when the table is empty, or the RVU components are not loaded, the
// MPFS-priced rules BLOCK ("awaiting locality-adjusted fee schedule"); they never
// fall back to the national amount.
//
// OPPS (APC) and CLFS amounts are national and are not adjusted here.
//
// Pure module: no I/O.

import { csvGrid, parseGpciGrid } from "./cms-rvu";

export interface GpciRow {
  year: number;
  mac: string;               // 5-digit MAC contractor number, e.g. "01112"
  locality_code: string;     // 2-digit locality number, e.g. "26"
  locality_name: string | null;
  state: string | null;
  pw_gpci: number;           // work GPCI (with the 1.0 floor where CMS applies it)
  pe_gpci: number;
  mp_gpci: number;
}

export interface RvuComponents { work: number; pe: number; mp: number; cf: number }

export type FeeSetting = "facility" | "nonfacility";

/** Text used on blocked_rules entries and in the report. */
export const LOCALITY_BLOCK_TEXT = "awaiting locality-adjusted fee schedule";

// ── Parsing the CMS GPCI file ───────────────────────────────
const normMac = (v: any) => { const d = String(v ?? "").replace(/\D/g, ""); return d ? d.padStart(5, "0") : ""; };
const normLoc = (v: any) => { const s = String(v ?? "").trim(); const d = s.replace(/\D/g, ""); return d ? d.padStart(2, "0") : ""; };

/**
 * Parse a CMS GPCI file (CSV). The parser itself (header matching, the 1.0-floor
 * PW column, footnotes skipped) lives in cms-rvu.ts so the RVU zip loader and the
 * GitHub Action use the same code.
 */
export function parseGpciCsv(text: string, opts: { year?: number } = {}): { rows: GpciRow[]; year: number | null; skipped: number; errors: string[] } {
  return parseGpciGrid(csvGrid(String(text || "")), opts);
}

// ── The setup answer (q1) ───────────────────────────────────
/** Canonical q1 answer written by the select list: "MAC 01112, locality 26 (CA, Los Angeles)". */
export function formatLocalityFact(g: Pick<GpciRow, "mac" | "locality_code" | "locality_name" | "state">): string {
  const where = [g.state, g.locality_name].filter(Boolean).join(", ");
  return `MAC ${g.mac}, locality ${g.locality_code}${where ? ` (${where})` : ""}`;
}

/** MAC number and locality code from a q1 answer (select-list or free text). */
export function parseLocalityFact(v: unknown): { mac: string | null; locality: string | null } {
  const s = String(v ?? "");
  const mac = s.match(/\bMAC\b\s*(?:number|no\.?|#|:)?\s*(\d{5})\b/i)?.[1] || s.match(/\b(\d{5})\b/)?.[1] || null;
  const loc = s.match(/\blocality\b\s*(?:number|no\.?|code|#|:)?\s*(\d{1,2})\b/i)?.[1] || null;
  return { mac: mac ? normMac(mac) : null, locality: loc ? normLoc(loc) : null };
}

export function findGpci(rows: GpciRow[] | null | undefined, mac: string | null, locality: string | null, year?: number | null): GpciRow | null {
  if (!rows?.length || !mac || !locality) return null;
  const hits = rows.filter((g) => g.mac === mac && g.locality_code === locality);
  if (!hits.length) return null;
  if (year) { const y = hits.find((g) => g.year === year); if (y) return y; }
  return hits.reduce((a, b) => (b.year > a.year ? b : a));   // newest year on file
}

export type LocalityStatus =
  | { ok: true; gpci: GpciRow; label: string }
  | { ok: false; reason: "unanswered" | "no_gpci" | "unparsed" | "no_match"; text: string };

/** Where the engagement stands on locality pricing, from the q1 answer and the GPCI table. */
export function resolveLocality(answer: unknown, gpci: GpciRow[] | null | undefined, year?: number | null): LocalityStatus {
  const s = String(answer ?? "").trim();
  if (!s || /^(unknown|not answered)$/i.test(s)) return { ok: false, reason: "unanswered", text: "the MAC and locality are not answered (setup question 1)" };
  if (!gpci?.length) return { ok: false, reason: "no_gpci", text: `${LOCALITY_BLOCK_TEXT}: the CMS GPCI file has not been loaded` };
  const { mac, locality } = parseLocalityFact(s);
  if (!mac || !locality) return { ok: false, reason: "unparsed", text: `${LOCALITY_BLOCK_TEXT}: the setup answer does not name a MAC number and locality code` };
  const g = findGpci(gpci, mac, locality, year);
  if (!g) return { ok: false, reason: "no_match", text: `${LOCALITY_BLOCK_TEXT}: MAC ${mac} locality ${locality} is not in the loaded GPCI file` };
  return { ok: true, gpci: g, label: `locality ${g.locality_code}${g.locality_name ? ` (${g.locality_name})` : ""}, MAC ${g.mac}` };
}

// ── The math ────────────────────────────────────────────────
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Locality-adjusted MPFS amount: (wRVU x PW + peRVU x PE + mpRVU x MP) x CF, to the cent. */
export function localityFee(c: RvuComponents, g: Pick<GpciRow, "pw_gpci" | "pe_gpci" | "mp_gpci">): number {
  return r2((c.work * g.pw_gpci + c.pe * g.pe_gpci + c.mp * g.mp_gpci) * c.cf);
}

const pos = (v: any) => { const n = parseFloat(String(v ?? "")); return Number.isFinite(n) ? n : NaN; };

/**
 * RVU components for a reference row and setting, or null when any piece is
 * missing (no work / PE / MP RVU or no conversion factor on file). Zero RVUs are
 * valid (many codes carry 0 work RVU); missing is not zero.
 */
export function componentsFor(ref: { work_rvu?: any; pe_rvu_nf?: any; pe_rvu_fac?: any; mp_rvu?: any; conv_factor?: any } | null | undefined, setting: FeeSetting): RvuComponents | null {
  if (!ref) return null;
  const work = pos(ref.work_rvu), mp = pos(ref.mp_rvu), cf = pos(ref.conv_factor);
  const pe = pos(setting === "facility" ? ref.pe_rvu_fac : ref.pe_rvu_nf);
  if (![work, pe, mp].every((n) => Number.isFinite(n) && n >= 0) || !(cf > 0)) return null;
  return { work, pe, mp, cf };
}
