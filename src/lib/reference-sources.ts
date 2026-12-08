// ─── Public CMS Reference Source Registry ────────────────────
// Single source of truth for every public data source Converge benchmarks
// against: its update cadence, the canonical CMS download page, the currently
// loaded vintage, and the logic that computes when the next release is due.
//
// The Benchmarks page renders live status from this registry, and the refresh
// cron (/api/cron/refresh-reference) uses `dueSources()` to decide what to pull.

export type Cadence = "quarterly" | "annual" | "manual";

export interface ReferenceSource {
  key: string;            // stable id used by the refresher + metadata table
  name: string;
  abbr: string;
  cadence: Cadence;
  free: boolean;          // false = licensed (e.g. AMA CPT) — never auto-pulled
  cmsUrl: string;         // canonical CMS download page
  vintage: string;        // human label for the currently loaded release
  effective: string;      // ISO date that loaded release took effect
  note?: string;
}

// Loaded vintages reflect the bundled reference set (extracted from the Apr-2026
// OPPS release cycle). The refresh cron updates these in the metadata table as
// new releases are ingested.
export const REFERENCE_SOURCES: ReferenceSource[] = [
  { key: "addendum_b", name: "OPPS Status Indicators", abbr: "Addendum B", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/payment/prospective-payment-systems/hospital-outpatient/addendum-and-addendum-b-updates",
    vintage: "2026 April", effective: "2026-04-01" },
  { key: "addendum_a", name: "OPPS APC payment rates", abbr: "Addendum A", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/payment/prospective-payment-systems/hospital-outpatient/addendum-and-addendum-b-updates",
    vintage: "2026 April", effective: "2026-04-01" },
  { key: "mpfs", name: "Physician Fee Schedule (RVU)", abbr: "MPFS", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/payment/fee-schedules/physician/pfs-relative-value-files",
    vintage: "Jul 2026", effective: "2026-07-01", note: "RVU components, conversion factor and national rates from the PPRRVU file; the GPCI file in the same zip loads the locality table." },
  { key: "clfs", name: "Clinical Lab Fee Schedule", abbr: "CLFS", cadence: "annual", free: true,
    cmsUrl: "https://www.cms.gov/medicare/payment/fee-schedules/clinical-laboratory-fee-schedule/clinical-laboratory-fee-schedule-files",
    vintage: "2026 Q2", effective: "2026-04-01" },
  { key: "asp", name: "Part B ASP drug pricing", abbr: "ASP", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/payment/part-b-drugs/asp-pricing-files",
    vintage: "Jul 2026", effective: "2026-07-01" },
  { key: "hcpcs", name: "HCPCS quarterly update", abbr: "HCPCS", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system/quarterly-update",
    vintage: "2026 Q3", effective: "2026-07-01", note: "New / revised / deleted HCPCS; drives retired-code flags." },
  { key: "vaccine", name: "Vaccine admin fee schedule", abbr: "Vaccine", cadence: "annual", free: true,
    cmsUrl: "https://www.cms.gov/medicare/payment/part-b-drugs/vaccine-pricing",
    vintage: "2026", effective: "2026-01-01", note: "National payment allowances from the CMS Vaccine Pricing page tables." },
  { key: "ncci_ptp", name: "NCCI Procedure-to-Procedure edits (hospital outpatient)", abbr: "NCCI PTP", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/coding-billing/national-correct-coding-initiative-ncci-edits/medicare-ncci-procedure-procedure-ptp-edits",
    vintage: "2026 Q3", effective: "2026-07-01", note: "Code-pair unbundling edits; drives the NCCI PTP rule. Large file, also pulled by the scheduled Action." },
  { key: "ncci_mue", name: "NCCI Medically Unlikely Edits (hospital outpatient)", abbr: "NCCI MUE", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/coding-billing/national-correct-coding-initiative-ncci-edits/medicare-ncci-medically-unlikely-edits",
    vintage: "2026 Q3", effective: "2026-07-01", note: "Per-HCPCS unit caps; drives the MUE unit-cap rule." },
  { key: "level_benchmarks", name: "Level distribution benchmarks (national)", abbr: "Level mix", cadence: "annual", free: true,
    cmsUrl: "https://data.cms.gov/provider-summary-by-type-of-service/medicare-physician-other-practitioners/medicare-physician-other-practitioners-by-geography-and-service",
    vintage: "Not loaded yet", effective: "2000-01-01",
    note: "National level mix from data.cms.gov: E/M, ED and endoscopy shares from Medicare Physician & Other Practitioners by Geography and Service (facility setting); surgical APC level families and the HCPCS to APC map from Medicare Outpatient Hospitals by Geography and Service. Newest year resolved from the data.cms.gov catalog." },
  { key: "clia_waived", name: "CLIA waived tests (QW)", abbr: "CLIA", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/regulations-guidance/transmittals",
    vintage: "Not loaded yet", effective: "2000-01-01",
    note: "Built from CMS New Waived Tests change requests (CMS retired the single list): which lab codes take modifier QW, with the change request that added each code. Drives the QW rule; a bundled list of 13 common tests is used until it is loaded." },
  { key: "lab_ncd", name: "Lab NCDs (ICD-10 code lists)", abbr: "Lab NCD", cadence: "quarterly", free: true,
    cmsUrl: "https://www.cms.gov/medicare/coverage/determination-process/basics/lab-ncds-icd-10",
    vintage: "Not loaded yet", effective: "2000-01-01",
    note: "Per lab NCD: the covered HCPCS and the ICD-10-CM codes that support or do not support coverage. Drives the medical necessity review list. Local MAC LCDs are not loaded." },
  { key: "cpt", name: "AMA CPT annual update", abbr: "CPT", cadence: "manual", free: false,
    cmsUrl: "https://www.ama-assn.org/practice-management/cpt",
    vintage: "2026", effective: "2026-01-01", note: "AMA-licensed, not a free public download. Supply the CPT file each year." },
];

/** The quarterly release boundaries (month is 0-based for Date). */
const Q_MONTHS = [0, 3, 6, 9]; // Jan, Apr, Jul, Oct

/**
 * The next release date strictly after `from`, for a given cadence.
 * quarterly → next Jan/Apr/Jul/Oct 1; annual → next Jan 1; manual → null.
 */
export function nextRelease(cadence: Cadence, from: Date): Date | null {
  if (cadence === "manual") return null;
  const y = from.getUTCFullYear();
  if (cadence === "annual") {
    // next Jan 1 strictly after `from`
    const jan = Date.UTC(y, 0, 1);
    return new Date(from.getTime() >= jan ? Date.UTC(y + 1, 0, 1) : jan);
  }
  // quarterly
  for (const m of Q_MONTHS) {
    const d = Date.UTC(y, m, 1);
    if (d > from.getTime()) return new Date(d);
  }
  return new Date(Date.UTC(y + 1, 0, 1));
}

/** The most recent release date on or before `now` (quarterly: Jan/Apr/Jul/Oct 1; annual: Jan 1). */
export function lastRelease(cadence: Cadence, now: Date = new Date()): Date | null {
  if (cadence === "manual") return null;
  const y = now.getUTCFullYear();
  if (cadence === "annual") return new Date(Date.UTC(y, 0, 1));
  let best = Date.UTC(y, 0, 1);
  for (const m of Q_MONTHS) { const d = Date.UTC(y, m, 1); if (d <= now.getTime()) best = d; }
  return new Date(best);
}

/** A loaded-source row (cms_reference_sources) as the scheduler reads it. */
export interface LoadedSourceRow { key: string; status: string | null; last_refreshed: string | null; vintage?: string | null }

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
/** Quarter (year*10 + q) named by a release label like "October 2026" or "2026 Q4"; null when the label names no quarter. */
export function vintageQuarter(v: string | null | undefined): number | null {
  const t = String(v || "").toLowerCase();
  let m = t.match(/(20\d\d)\s*q([1-4])/) || null;
  if (m) return +m[1] * 10 + +m[2];
  m = t.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+(20\d\d)/);
  if (m) return +m[2] * 10 + Math.floor(MONTHS.indexOf(m[1]) / 3) + 1;
  return null;
}
/** Sources whose label is not a CMS release quarter (CLIA = newest change request; level mix = data year). */
const NO_QUARTER_CHECK = new Set(["clia_waived", "level_benchmarks"]);
const RETRY_BEHIND_MS = 3 * 86400000;

/**
 * Sources the daily refresh should run, from what is actually loaded: never
 * loaded, last load failed, or loaded before the latest CMS release date. A
 * source that loaded fine after the latest release is left alone, so a daily
 * check costs nothing until CMS publishes again; a failed load retries the
 * next day instead of waiting for the next quarter.
 */
export function dueFromLoaded(rows: LoadedSourceRow[], now: Date = new Date()): SourceStatus[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return allSourceStatus(now).filter((s) => {
    if (!s.free || s.cadence === "manual") return false;
    const r = byKey.get(s.key);
    if (!r || r.status !== "ok" || !r.last_refreshed) return true;
    const rel = lastRelease(s.cadence, now);
    if (rel && new Date(r.last_refreshed).getTime() < rel.getTime()) return true;
    // Loaded after the release date but CMS had not posted the new quarter yet
    // (the load fell back to the previous one): try again every few days until it appears.
    const q = s.cadence === "quarterly" && !NO_QUARTER_CHECK.has(s.key) ? vintageQuarter(r.vintage) : null;
    const curQ = now.getUTCFullYear() * 10 + Math.floor(now.getUTCMonth() / 3) + 1;
    return q != null && q < curQ && now.getTime() - new Date(r.last_refreshed).getTime() >= RETRY_BEHIND_MS;
  });
}

export interface SourceStatus extends ReferenceSource {
  nextDue: Date | null;   // when the next release should be ingested
  overdue: boolean;       // a release after the loaded one is already out
  daysUntil: number | null;
}

/** Compute live status for one source relative to `now`. */
export function sourceStatus(s: ReferenceSource, now: Date = new Date()): SourceStatus {
  const eff = new Date(s.effective + "T00:00:00Z");
  const nextDue = nextRelease(s.cadence, eff);
  const overdue = s.cadence !== "manual" && nextDue != null && now.getTime() >= nextDue.getTime();
  const daysUntil = nextDue ? Math.round((nextDue.getTime() - now.getTime()) / 86400000) : null;
  return { ...s, nextDue, overdue, daysUntil };
}

export function allSourceStatus(now: Date = new Date()): SourceStatus[] {
  return REFERENCE_SOURCES.map((s) => sourceStatus(s, now));
}

/** Free, non-manual sources whose next release is already out — what the cron pulls. */
export function dueSources(now: Date = new Date()): SourceStatus[] {
  return allSourceStatus(now).filter((s) => s.free && s.cadence !== "manual" && s.overdue);
}
