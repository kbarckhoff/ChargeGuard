// ─── Level distribution (X1 to X4) ───────────────────────────
// Share of visits / cases at each level, compared with a peer benchmark and with
// the facility's own prior engagement, in both directions. Every flag is a
// review prompt, never a finding of error: no verdict on a level without the
// facility's leveling criteria and a chart review.
//
//   X1  ED visits: 99281-99285 and critical care 99291 (Type A); G0380-G0384 (Type B).
//       From the claims extract, so it runs in a Rapid Assessment (facility-only there;
//       the peer comparison is Full Diagnostic).
//   X2  Outpatient clinic E/M: G0463 and 99202-99215, by clinic revenue code (department).
//   X3  Surgery: OR-time / case tiers built in the CDM (revenue 036x lines whose
//       description names a level), volume from R&U; and, when the CMS HCPCS to
//       APC map is loaded (apc_hcpcs_map), the surgical APC level families
//       (for example Musculoskeletal 5112-5116): CDM lines mapped to an APC by
//       HCPCS, volume from R&U (measureApcLevels).
//   X4  Endoscopy: diagnostic vs therapeutic mix by family (upper GI, colonoscopy,
//       sigmoidoscopy, bronchoscopy, cystoscopy) and CDM tiers (075x), volume from R&U.
//
// Two steps, so the scan's rule stage (which has the data) and its fields stage
// (which has the setup answers and the comparison data) can each do their part:
//   1. measure*()  -> LevelDist "carrier" results (rule id LVL.<X>) holding counts
//   2. levelFindings() -> X<n>.over / X<n>.under / X<n>.dist findings
//
// Valuation (Greg, Build Guide Part 3B): the shift to the peer median valued at
// the facility's own average paid amount per level. Only when BOTH a peer
// benchmark and paid amounts exist; otherwise count and share deltas only.
// Benchmark shares are never invented: they come from level_benchmarks
// (supabase-locality-levels-migration.sql), loaded from the CMS national files
// on the References page (reference-wave4-load.ts: E/M, ED and endoscopy from
// the physician file, facility setting; surgical APC levels from the outpatient
// hospital file) or uploaded by a platform owner. Scope is national for now
// (level_benchmarks.scope); a state or peer-group benchmark can be added later.
//
// Pure module: no I/O.

import type { RuleResult } from "./cdm-reference-rules";
import { normalizeHcpcs } from "./cms-reference";

export type LevelRef = "X1" | "X2" | "X3" | "X4";
export const LEVEL_CARRIER = "LVL.";

export interface LevelCount {
  code: string;          // level code ("99284", "L3", "THER")
  label: string;
  n: number;             // visits / cases (R&U units for X3, X4)
  paidSum: number;       // paid amount on paid, non-denied lines
  paidN: number;
  paidByPayer: Record<string, { sum: number; n: number; visits: number }>;
}

export interface LevelDist {
  ref: LevelRef;
  key: string;           // distribution key, also the prior-engagement key
  benchKey: string;      // level_benchmarks.service_line
  label: string;         // plain-language name ("ED visits")
  source: "claims" | "ru";
  levels: LevelCount[];  // in level order
  high: string[];        // level codes on the "higher" side
  low: string[];         // level codes on the "lower" side
  total: number;
}

// ── Level sets ──────────────────────────────────────────────
const ED_A = [["99281", "Level 1"], ["99282", "Level 2"], ["99283", "Level 3"], ["99284", "Level 4"], ["99285", "Level 5"], ["99291", "Critical care"]] as const;
const ED_B = [["G0380", "Type B level 1"], ["G0381", "Type B level 2"], ["G0382", "Type B level 3"], ["G0383", "Type B level 4"], ["G0384", "Type B level 5"]] as const;
const EM_NEW = [["99202", "New, level 2"], ["99203", "New, level 3"], ["99204", "New, level 4"], ["99205", "New, level 5"]] as const;
const EM_EST = [["99211", "Established, level 1"], ["99212", "Established, level 2"], ["99213", "Established, level 3"], ["99214", "Established, level 4"], ["99215", "Established, level 5"]] as const;

const ED_REVS = /^045\d$/;
const CLINIC_REV = /^05[12]\d$|^0761$/;   // clinic 051x, FQHC/RHC 052x, treatment room 0761

const norm4 = (v: any) => { const d = String(v ?? "").replace(/\D/g, ""); return d ? (d.length >= 4 ? d.slice(0, 4) : d.padStart(4, "0")) : ""; };
const isDenied = (c: any) => !!String(c.denial_code ?? "").trim() && !/^(CO-?)?45$|^(PR-?)?[123]$/i.test(String(c.denial_code).trim());

function blank(code: string, label: string): LevelCount { return { code, label, n: 0, paidSum: 0, paidN: 0, paidByPayer: {} }; }

function addClaim(lc: LevelCount, c: any, newVisit: boolean) {
  if (newVisit) lc.n++;
  const paid = Number(c.paid_amount);
  const payer = String(c.payer ?? "").trim() || "(unknown)";
  const pp = lc.paidByPayer[payer] || (lc.paidByPayer[payer] = { sum: 0, n: 0, visits: 0 });
  if (newVisit) pp.visits++;
  if (!isDenied(c) && Number.isFinite(paid) && paid > 0) { lc.paidSum += paid; lc.paidN++; pp.sum += paid; pp.n++; }
}

function distFrom(ref: LevelRef, key: string, benchKey: string, label: string, source: LevelDist["source"], set: readonly (readonly [string, string])[], high: string[], low: string[]): LevelDist {
  return { ref, key, benchKey, label, source, levels: set.map(([c, l]) => blank(c, l)), high, low, total: 0 };
}

/** X1 + X2 from the claims extract. */
export function measureClaimsLevels(claims: any[]): LevelDist[] {
  const edA = distFrom("X1", "ED", "ED", "ED visits", "claims", ED_A, ["99284", "99285", "99291"], ["99281", "99282"]);
  const edB = distFrom("X1", "ED_TYPE_B", "ED_TYPE_B", "Type B ED visits", "claims", ED_B, ["G0383", "G0384"], ["G0380", "G0381"]);
  const clinics = new Map<string, { nw: LevelDist; est: LevelDist; g0463: number }>();
  const seen = new Set<string>();
  let row = 0;
  const idxA = new Map<string, number>(ED_A.map(([c], i) => [c, i])), idxB = new Map<string, number>(ED_B.map(([c], i) => [c, i]));
  const idxN = new Map<string, number>(EM_NEW.map(([c], i) => [c, i])), idxE = new Map<string, number>(EM_EST.map(([c], i) => [c, i]));
  for (const c of claims || []) {
    const h = normalizeHcpcs(String(c.hcpcs ?? ""));
    if (!h) continue;
    row++;
    const visitKey = `${c.claim_id ?? c.id ?? "row" + row}|${h}`;
    const isNew = !seen.has(visitKey);
    seen.add(visitKey);
    if (idxA.has(h)) { addClaim(edA.levels[idxA.get(h)!], c, isNew); continue; }
    if (idxB.has(h)) { addClaim(edB.levels[idxB.get(h)!], c, isNew); continue; }
    if (h === "G0463" || idxN.has(h) || idxE.has(h)) {
      const rev = norm4(c.rev_code);
      const revKey = rev && CLINIC_REV.test(rev) ? rev : rev && ED_REVS.test(rev) ? "" : rev || "unknown";
      if (!revKey) continue;              // E/M billed under an ED revenue code is not a clinic visit
      // A clinic department on the file (a clinic level file) splits the mix by clinic, not only by revenue code.
      const clinicName = String(c.clinic_department ?? "").trim();
      const dept = clinicName ? `${revKey}|${clinicName}` : revKey;
      let g = clinics.get(dept);
      if (!g) {
        const lbl = clinicName ? `${clinicName} (revenue code ${revKey})` : revKey === "unknown" ? "clinic (no revenue code)" : `clinic revenue code ${revKey}`;
        g = {
          nw: distFrom("X2", `CLINIC_NEW|${dept}`, "CLINIC_NEW", `New-patient visits, ${lbl}`, "claims", EM_NEW, ["99204", "99205"], ["99202"]),
          est: distFrom("X2", `CLINIC_EST|${dept}`, "CLINIC_EST", `Established-patient visits, ${lbl}`, "claims", EM_EST, ["99214", "99215"], ["99211", "99212"]),
          g0463: 0,
        };
        clinics.set(dept, g);
      }
      if (h === "G0463") { if (isNew) g.g0463++; continue; }
      if (idxN.has(h)) addClaim(g.nw.levels[idxN.get(h)!], c, isNew);
      else addClaim(g.est.levels[idxE.get(h)!], c, isNew);
    }
  }
  const out: LevelDist[] = [];
  for (const d of [edA, edB]) { d.total = d.levels.reduce((s, l) => s + l.n, 0); if (d.total) out.push(d); }
  for (const [, g] of [...clinics.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    for (const d of [g.nw, g.est]) {
      d.total = d.levels.reduce((s, l) => s + l.n, 0);
      // A clinic that bills only G0463 has no level mix to report.
      if (d.total) out.push({ ...d, label: g.g0463 ? `${d.label} (plus ${g.g0463} single-level G0463 visits)` : d.label });
    }
  }
  return out;
}

// ── X3 / X4 from the CDM and R&U ────────────────────────────
const TIER_RE = /\b(?:LEVEL|LVL|LEV|TIER|LV)\s*[-#]?\s*([1-9])\b/i;
export const ENDO_FAMILIES: { key: string; label: string; diag: string[]; ther: (c: number) => boolean }[] = [
  { key: "UPPER_GI", label: "Upper GI endoscopy (EGD)", diag: ["43235"], ther: (c) => c >= 43236 && c <= 43270 },
  { key: "COLONOSCOPY", label: "Colonoscopy", diag: ["45378"], ther: (c) => c >= 45379 && c <= 45398 },
  { key: "SIGMOIDOSCOPY", label: "Flexible sigmoidoscopy", diag: ["45330"], ther: (c) => c >= 45331 && c <= 45350 },
  { key: "BRONCHOSCOPY", label: "Bronchoscopy", diag: ["31622"], ther: (c) => c >= 31623 && c <= 31661 },
  { key: "CYSTOSCOPY", label: "Cystoscopy", diag: ["52000"], ther: (c) => c >= 52001 && c <= 52356 },
];

const unitsOf = (usage: Map<string, any> | undefined, it: any) => {
  const u = usage?.get(String(it.procedure_number ?? "").trim());
  const n = u ? parseFloat(u.units) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function tierDist(ref: LevelRef, key: string, label: string, lines: { level: number; units: number }[]): LevelDist | null {
  if (!lines.length) return null;
  const max = Math.max(...lines.map((l) => l.level));
  const set = Array.from({ length: max }, (_, i) => [`L${i + 1}`, `Level ${i + 1}`] as const);
  const mid = (1 + max) / 2;
  const d = distFrom(ref, key, key, label, "ru", set, set.map(([c]) => c).filter((_, i) => i + 1 > mid), set.map(([c]) => c).filter((_, i) => i + 1 < mid));
  for (const l of lines) d.levels[l.level - 1].n += l.units;
  d.total = d.levels.reduce((s, l) => s + l.n, 0);
  return d.total > 0 ? d : null;
}

/** X3 (surgery tiers) and X4 (endoscopy mix + tiers) from the CDM and R&U units. */
export function measureCdmLevels(items: any[], usage: Map<string, any> | undefined): LevelDist[] {
  const out: LevelDist[] = [];
  const orTiers: { level: number; units: number }[] = [], endoTiers: { level: number; units: number }[] = [];
  const fam = new Map<string, LevelDist>();
  for (const it of items || []) {
    const rev = norm4(it.revenue_code);
    const units = unitsOf(usage, it);
    const m = String(it.charge_description ?? "").match(TIER_RE);
    const isProc = !!normalizeHcpcs(it.hcpcs_cpt_code);
    // Tier lines are the time / level charges themselves (usually no CPT).
    if (m && !isProc) {
      if (/^036\d$/.test(rev)) orTiers.push({ level: parseInt(m[1], 10), units });
      else if (/^075\d$/.test(rev)) endoTiers.push({ level: parseInt(m[1], 10), units });
    }
    const code = normalizeHcpcs(it.hcpcs_cpt_code);
    const n = /^\d{5}$/.test(code) ? parseInt(code, 10) : NaN;
    if (!Number.isFinite(n)) continue;
    for (const f of ENDO_FAMILIES) {
      const diag = f.diag.includes(code), ther = !diag && f.ther(n);
      if (!diag && !ther) continue;
      let d = fam.get(f.key);
      if (!d) { d = distFrom("X4", `ENDO_${f.key}`, `ENDO_${f.key}`, `${f.label}, diagnostic vs therapeutic`, "ru", [["DIAG", "Diagnostic"], ["THER", "Therapeutic"]], ["THER"], ["DIAG"]); fam.set(f.key, d); }
      d.levels[diag ? 0 : 1].n += units;
    }
  }
  const s = tierDist("X3", "SURGERY_TIER", "Surgery (OR time / case tiers in the CDM)", orTiers);
  if (s) out.push(s);
  for (const f of ENDO_FAMILIES) { const d = fam.get(f.key); if (d) { d.total = d.levels.reduce((a, l) => a + l.n, 0); if (d.total > 0) out.push(d); } }
  const e = tierDist("X4", "ENDOSCOPY_TIER", "Endoscopy (procedure tiers in the CDM)", endoTiers);
  if (e) out.push(e);
  return out;
}

// ── X3 by APC level (CMS HCPCS to APC map) ──────────────────
export interface ApcLevelMapRow { hcpcs: string; apc: string; family: string; family_label: string; level_no: number }

/**
 * X3 by surgical APC level family: each CDM line whose HCPCS the CMS outpatient
 * file maps to a surgical APC level counts its R&U units at that level. The map
 * holds comprehensive APCs only (the CMS file reports those), so a family's
 * distribution is across the levels the file reports. Families with fewer than
 * two levels on the map are not a distribution and are skipped.
 */
export function measureApcLevels(items: any[], usage: Map<string, any> | undefined, map: ApcLevelMapRow[] | null | undefined): LevelDist[] {
  if (!map?.length) return [];
  const byH = new Map<string, ApcLevelMapRow>();
  const fams = new Map<string, { label: string; levels: Map<string, number> }>();
  for (const r of map) {
    const h = normalizeHcpcs(r.hcpcs);
    if (h && !byH.has(h)) byH.set(h, r);
    const f = fams.get(r.family) || { label: r.family_label || r.family, levels: new Map<string, number>() };
    f.levels.set(String(r.apc), Number(r.level_no) || 0);
    fams.set(r.family, f);
  }
  const units = new Map<string, Map<string, number>>();   // family -> apc -> units
  for (const it of items || []) {
    const r = byH.get(normalizeHcpcs(it.hcpcs_cpt_code));
    if (!r) continue;
    const u = unitsOf(usage, it);
    if (!(u > 0)) continue;
    const m = units.get(r.family) || new Map<string, number>();
    m.set(String(r.apc), (m.get(String(r.apc)) || 0) + u);
    units.set(r.family, m);
  }
  const out: LevelDist[] = [];
  for (const [fam, f] of [...fams.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const got = units.get(fam);
    if (!got) continue;
    const lv = [...f.levels.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    if (lv.length < 2) continue;
    const set = lv.map(([apc, n]) => [apc, `Level ${n} (APC ${apc})`] as const);
    const mid = (1 + set.length) / 2;
    const codes = set.map(([c]) => c);
    const d = distFrom("X3", `APC_${fam}`, `APC_${fam}`, `Surgery, ${f.label} (APC levels)`, "ru", set, codes.filter((_, i) => i + 1 > mid), codes.filter((_, i) => i + 1 < mid));
    for (const l of d.levels) l.n = got.get(l.code) || 0;
    d.total = d.levels.reduce((s, l) => s + l.n, 0);
    if (d.total > 0) out.push(d);
  }
  return out;
}
/** Is this an X3 distribution by APC level (not CDM tiers)? */
export const isApcLevelDist = (d: LevelDist) => d.ref === "X3" && d.key.startsWith("APC_");

/** One carrier result per distribution (the engine turns them into findings). */
export function levelCarriers(dists: LevelDist[]): RuleResult[] {
  return dists.map((d) => ({ rule_id: LEVEL_CARRIER + d.ref, charge_item_id: "", title: "", description: "", severity: "info" as const, category: "", recommendation: "", payload: { level: d } }));
}

// ── Findings ────────────────────────────────────────────────
export interface LevelBenchmark { service_line: string; level_code: string; share: number; source?: string | null; year?: number | null; scope?: string | null }
/** The CMS national files loaded from the References page name their source "CMS ...". */
export const isCmsNationalSource = (src: string | null | undefined) => /^CMS\b/.test(String(src || ""));
export type PriorLevels = Record<string, Record<string, number>>;   // dist key -> level code -> count

export interface LevelOptions {
  peer: LevelBenchmark[] | null;        // null = peer comparison not allowed (Rapid, or peer group not set)
  peerNote: string | null;              // why there is no peer comparison
  prior: PriorLevels | null;
  bandPp: number;                       // flag when a side's share moves by at least this many points
  minVisits: number;                    // below this, distribution only
  payerByLevel: ((payer: string) => boolean) | null;   // X2 valuation filter (q19); null = every payer
}

export const LEVEL_TEXT: Record<LevelRef, { category: string; noun: string }> = {
  X1: { category: "ED Level Distribution", noun: "visits" },
  X2: { category: "OP E/M Level Distribution", noun: "visits" },
  X3: { category: "Surgery Level Distribution", noun: "cases" },
  X4: { category: "Endoscopy Level Distribution", noun: "cases" },
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} points`;

/** Peer shares for a distribution, normalized to fractions summing to 1, or null when the benchmark does not cover it. */
export function peerShares(d: LevelDist, rows: LevelBenchmark[] | null): { shares: Record<string, number>; source: string } | null {
  if (!rows?.length) return null;
  const mine = rows.filter((r) => r.service_line === d.benchKey && d.levels.some((l) => l.code === r.level_code));
  if (!mine.length) return null;
  // newest year only
  const yr = Math.max(...mine.map((r) => Number(r.year) || 0));
  let use = mine.filter((r) => (Number(r.year) || 0) === yr);
  // One source per distribution (shares from two sources must not be summed). An
  // upload made on purpose by a platform owner wins over the CMS national file.
  const srcs0 = [...new Set(use.map((r) => String(r.source ?? "")))];
  if (srcs0.length > 1) {
    const pickSrc = srcs0.filter((x) => !isCmsNationalSource(x)).sort()[0] ?? srcs0.sort()[0];
    use = use.filter((r) => String(r.source ?? "") === pickSrc);
  }
  let sum = use.reduce((s, r) => s + Number(r.share), 0);
  if (!(sum > 0)) return null;
  const shares: Record<string, number> = {};
  for (const r of use) shares[r.level_code] = Number(r.share) / sum;
  const srcs = [...new Set(use.map((r) => r.source).filter(Boolean))];
  return { shares, source: `${srcs.join("; ") || "peer benchmark"}${yr ? ` (${yr})` : ""}` };
}

function sharesOf(d: LevelDist): Record<string, number> {
  const s: Record<string, number> = {};
  for (const l of d.levels) s[l.code] = d.total ? l.n / d.total : 0;
  return s;
}
const sideShare = (sh: Record<string, number>, codes: string[]) => codes.reduce((s, c) => s + (sh[c] || 0), 0);

/** Average paid per level (optionally only payers that pay by level); null for a level with no paid lines. */
function avgPaid(d: LevelDist, payerOk: ((p: string) => boolean) | null): { avg: Record<string, number | null>; visits: number } {
  const avg: Record<string, number | null> = {};
  let visits = 0;
  for (const l of d.levels) {
    let sum = 0, n = 0;
    for (const [p, v] of Object.entries(l.paidByPayer)) { if (payerOk && !payerOk(p)) continue; sum += v.sum; n += v.n; visits += v.visits; }
    avg[l.code] = n > 0 ? sum / n : null;
  }
  return { avg, visits };
}

/**
 * The value of moving the facility's mix to the peer mix at the facility's own
 * average paid per level: sum over levels of (peer share - facility share) x
 * visits x avg paid. Positive = the peer mix would pay more (under-leveling
 * revenue); negative = the facility's mix pays more than peers (over-leveling
 * exposure). Null when any level whose share differs has no paid amount.
 */
export function valueShift(d: LevelDist, peer: Record<string, number>, payerOk: ((p: string) => boolean) | null): number | null {
  if (d.source !== "claims") return null;
  const fac = sharesOf(d);
  const { avg, visits } = avgPaid(d, payerOk);
  if (!visits) return null;
  let v = 0;
  for (const l of d.levels) {
    const delta = (peer[l.code] || 0) - (fac[l.code] || 0);
    if (Math.abs(delta) < 1e-9) continue;
    const a = avg[l.code];
    if (a == null) return null;
    v += delta * visits * a;
  }
  return Math.round(v * 100) / 100;
}

function table(d: LevelDist, cmp: Record<string, number> | null, cmpName: string): string {
  const fac = sharesOf(d);
  return d.levels.map((l) => `${l.label} ${l.n.toLocaleString("en-US")} (${pct(fac[l.code])}${cmp ? `, ${cmpName} ${pct(cmp[l.code] || 0)}` : ""})`).join("; ");
}

/** Findings for one distribution. `basis` text goes on payload.basis (engine shows it as the finding basis). */
export function levelFindings(d: LevelDist, o: LevelOptions): RuleResult[] {
  const out: RuleResult[] = [];
  const t = LEVEL_TEXT[d.ref];
  const basis = d.source === "claims"
    ? `Level distribution across ${d.total.toLocaleString("en-US")} ${t.noun} in the claims extract. Not tied to a single CDM line.`
    : `Level distribution across ${d.total.toLocaleString("en-US")} R&U units on the CDM lines for these services. Not tied to a single CDM line.`;
  const payload = (extra: Record<string, any> = {}) => ({ basis, levelDist: { key: d.key, levels: Object.fromEntries(d.levels.map((l) => [l.code, l.n])) }, ...extra });
  const fac = sharesOf(d);
  const peer = o.peer ? peerShares(d, o.peer) : null;
  const priorCounts = o.prior?.[d.key] || null;
  const priorTotal = priorCounts ? Object.values(priorCounts).reduce((s, n) => s + (Number(n) || 0), 0) : 0;
  const prior = priorCounts && priorTotal > 0 ? Object.fromEntries(Object.entries(priorCounts).map(([k, n]) => [k, (Number(n) || 0) / priorTotal])) : null;
  const notes: string[] = [];
  if (!peer) notes.push(o.peer === null ? (o.peerNote || "No peer comparison in this engagement.") : "Peer benchmark not loaded for these levels, so there is no peer comparison (count only). The national CMS level benchmarks are loaded on the References page.");
  if (!prior) notes.push("No prior engagement to compare with.");
  if (d.total < o.minVisits) notes.push(`Fewer than ${o.minVisits} ${t.noun}, so no comparison is flagged.`);

  out.push({
    rule_id: `${d.ref}.dist`, charge_item_id: "",
    title: `${d.label}: level distribution`,
    description: `${d.label}: ${d.total.toLocaleString("en-US")} ${t.noun}. ${table(d, peer?.shares || null, "peer")}.${notes.length ? " " + notes.join(" ") : ""}`,
    severity: "info", category: t.category,
    recommendation: "For reference. Level shares are compared with peers and with the last engagement when that data is loaded.",
    payload: payload({ peerLoaded: !!peer }),
  });
  if (d.total < o.minVisits) return out;

  const compare = (cmp: Record<string, number>, kind: "peer" | "prior", cmpSource: string) => {
    const hiD = sideShare(fac, d.high) - sideShare(cmp, d.high);
    const loD = sideShare(fac, d.low) - sideShare(cmp, d.low);
    const band = o.bandPp / 100;
    const value = kind === "peer" ? valueShift(d, cmp, d.ref === "X2" ? o.payerByLevel : null) : null;
    const vs = kind === "peer" ? (peer && isCmsNationalSource(peer.source) ? "the national Medicare benchmark" : "the peer benchmark") : "the last engagement";
    const hiLabels = d.levels.filter((l) => d.high.includes(l.code)).map((l) => l.label.toLowerCase()).join(", ");
    const loLabels = d.levels.filter((l) => d.low.includes(l.code)).map((l) => l.label.toLowerCase()).join(", ");
    const valText = value == null
      ? (kind === "peer" ? " Not valued: valuation needs paid amounts for every level that differs." : "")
      : ` Moving to the peer mix at the facility's own average paid per level would ${value >= 0 ? "add" : "reduce payment by"} about $${Math.abs(value).toLocaleString("en-US", { maximumFractionDigits: 0 })} on the volume in this extract.`;
    const common = `${table(d, cmp, kind === "peer" ? "peer" : "last engagement")}. Source: ${cmpSource}.`;
    if (hiD >= band) out.push({
      rule_id: `${d.ref}.over`, charge_item_id: "",
      title: `${d.label}: more at the higher levels than ${vs}`,
      description: `${d.label}: ${pct(sideShare(fac, d.high))} at ${hiLabels} vs ${pct(sideShare(cmp, d.high))} for ${vs} (${pts(hiD)}). ${common}${valText} A review prompt, not a finding of error: levels are confirmed only against the facility's leveling criteria and the chart.`,
      severity: "medium", category: t.category,
      financial_impact: value != null && value < 0 ? -value : undefined,
      recommendation: `Review a sample of ${hiLabels} ${t.noun} against the facility's leveling criteria to confirm the documentation supports the level.`,
      payload: payload({ direction: "over", comparison: kind, deltaHigh: hiD, value }),
    });
    if (loD >= band) out.push({
      rule_id: `${d.ref}.under`, charge_item_id: "",
      title: `${d.label}: more at the lower levels than ${vs}`,
      description: `${d.label}: ${pct(sideShare(fac, d.low))} at ${loLabels} vs ${pct(sideShare(cmp, d.low))} for ${vs} (${pts(loD)}). ${common}${valText} A review prompt, not a finding of error: under-leveling is confirmed only against the facility's leveling criteria and the chart.`,
      severity: "medium", category: t.category,
      financial_impact: value != null && value > 0 ? value : undefined,
      recommendation: `Review a sample of ${loLabels} ${t.noun} for services that support a higher level (missed charges or under-leveling).`,
      payload: payload({ direction: "under", comparison: kind, deltaLow: loD, value }),
    });
  };
  if (peer) compare(peer.shares, "peer", peer.source);
  if (prior) compare(prior, "prior", "the facility's own prior engagement");
  return out;
}

/** Counts by level for every distribution (stored so the next engagement can compare). */
export function priorLevelsFrom(dists: LevelDist[]): PriorLevels {
  return Object.fromEntries(dists.map((d) => [d.key, Object.fromEntries(d.levels.map((l) => [l.code, l.n]))]));
}

/** Does the q19 answer name this payer as paying by level? (case-insensitive, either way round) */
export function payerByLevelMatcher(answer: unknown): ((payer: string) => boolean) | null {
  const a = String(answer ?? "").toLowerCase();
  if (!a.trim()) return null;
  return (payer: string) => { const p = payer.toLowerCase().trim(); return !!p && p !== "(unknown)" && a.includes(p); };
}
