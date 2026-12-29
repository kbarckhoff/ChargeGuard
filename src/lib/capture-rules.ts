// ─── New technology and remote-monitoring capture (build guide Part 3E) ──────
// NT-1: New Technology APC codes, pass-through drugs and devices (SI=G / H) and
// Category III codes Medicare pays separately. Part A lists every such code the
// CDM does not carry; Part B checks the ones it carries against R&U and claims.
// TH-1: remote monitoring and telehealth code rows (telehealth-reference.ts) with
// codes missing from the CDM. Both are review lists routed to revenue integrity.

import { allReferenceCodes, getReference, normalizeHcpcs } from "./cms-reference";
import { TELEHEALTH_REF } from "./telehealth-reference";
import { DEFAULT_THRESHOLDS, type RuleThresholds } from "./rule-thresholds";
import type { RuleResult } from "./cdm-reference-rules";

const num = (v: any) => { const n = parseFloat(String(v ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) ? n : 0; };
const str = (v: any) => String(v ?? "").trim();
const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const codeOf = (it: any) => str(it.procedure_number);
const isActive = (it: any) => it.is_active !== false;

/** Category III codes Medicare pays separately: any payable status indicator (not packaged, excluded or non-OPPS). */
const CAT3_PAID_SI = new Set(["J1", "J2", "S", "T", "V", "Q1", "Q2", "Q3", "P", "R", "U"]);
const isNewTechApc = (apc: string) => { const n = Number(apc); return (n >= 1491 && n <= 1599) || (n >= 1901 && n <= 1908); };

export type NtList = "new_tech" | "pt_drug" | "pt_device" | "cat3";
const NT_LABEL: Record<NtList, string> = {
  new_tech: "New Technology APC code", pt_drug: "pass-through drug or biological (SI=G)", pt_device: "pass-through device (SI=H)", cat3: "Category III code Medicare pays separately",
};

/** Which NT-1 list a code belongs to (null = none). Terminated codes are left out. */
/** The claim lines a claims-based NT-1 finding rests on (its evidence, and how the client report counts each line's dollars once). */
const ntLines = (cl: any[]) => cl.map((c) => ({ claim_id: String(c.claim_id ?? "").trim(), line: String(c.line_control ?? "").trim() || null, detail: `billed ${Number(c.billed_amount || 0).toLocaleString("en-US", { style: "currency", currency: "USD" })}, paid ${Number(c.paid_amount || 0).toLocaleString("en-US", { style: "currency", currency: "USD" })}` }));

export function ntListOf(hcpcs: string, asOf?: Date): NtList | null {
  const ref = getReference(hcpcs);
  if (!ref) return null;
  if (str(ref.retired).toUpperCase() === "YES") return null;
  if (ref.term_date && asOf && new Date(ref.term_date) < asOf) return null;
  const si = str(ref.si).toUpperCase();
  if (ref.apc && isNewTechApc(str(ref.apc))) return "new_tech";
  if (si === "G") return "pt_drug";
  if (si === "H") return "pt_device";
  if (/^\d{4}T$/.test(hcpcs) && CAT3_PAID_SI.has(si)) return "cat3";
  return null;
}

export interface CaptureInputs { items: any[]; usageByCode?: Map<string, any>; claimsExtract?: any[] }
export interface CaptureOpts { thresholds?: RuleThresholds; extractDate?: Date }

/** NT-1 Parts A and B. */
export function runNewTechRules(inp: CaptureInputs, opts: CaptureOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const asOf = opts.extractDate;
  const items = (inp.items || []).filter(isActive);
  const usage = inp.usageByCode || new Map();
  const out: RuleResult[] = [];
  const onCdm = new Map<string, any[]>();
  for (const it of items) { const h = normalizeHcpcs(it.hcpcs_cpt_code); if (h) onCdm.set(h, [...(onCdm.get(h) || []), it]); }

  // Part A: codes on the lists that no CDM line carries.
  for (const h of allReferenceCodes().sort()) {
    if (onCdm.has(h)) continue;
    const list = ntListOf(h, asOf);
    if (!list) continue;
    const ref = getReference(h)!;
    const rate = num(ref.apc_payment);
    out.push({
      rule_id: "NT-1", charge_item_id: "",
      title: `${h} not on the CDM (${NT_LABEL[list]})`,
      description: `${h}${ref.short_desc ? ` (${ref.short_desc})` : ""} is a ${NT_LABEL[list]} in the current OPPS Addendum B (SI ${str(ref.si) || "?"}${ref.apc ? `, APC ${ref.apc}` : ""}${rate ? `, payment rate ${money(rate)}` : ""}) and no CDM line carries it.${list === "pt_drug" ? " Also listed for the Pharmacy review." : ""} If the facility performs or supplies it, it needs a CDM line to be billed.`,
      severity: "low", category: "New Tech Capture",
      recommendation: "Confirm whether the service is performed or the item supplied. If it is, build a CDM line with this code and the matching revenue code.",
      payload: { nt_list: list, hcpcs: h, si: ref.si || null, apc: ref.apc || null, rate: rate || null },
    } as RuleResult);
  }

  // Part B: codes on the CDM. No R&U volume = nothing to validate (dormant); otherwise check claims and the charge.
  const claimsBy = new Map<string, any[]>();
  for (const c of inp.claimsExtract || []) { const h = normalizeHcpcs(String(c.hcpcs ?? "")); if (h) claimsBy.set(h, [...(claimsBy.get(h) || []), c]); }
  const hasRu = usage.size > 0;
  for (const [h, lines] of onCdm) {
    const list = ntListOf(h, asOf);
    if (!list) continue;
    const ref = getReference(h)!;
    const rate = num(ref.apc_payment);
    for (const it of lines) {
      const code = codeOf(it);
      const ru = usage.get(code);
      const ruUnits = num(ru?.units);
      const price = num(it.gross_charge);
      const base = `"${str(it.charge_description) || h}" (${code}, ${h}, ${NT_LABEL[list]})`;
      if (hasRu && ruUnits <= 0) {
        out.push({ rule_id: "NT-1", charge_item_id: it.id, title: `${h} on the CDM with no R&U volume - ${code}`,
          description: `${base} has no units in the R&U file, so there is no payment to validate. The line is also reported as dormant (HY-9).`,
          severity: "low", category: "New Tech Capture", recommendation: "Confirm whether the service is still offered; keep or inactivate the line.", payload: { nt_list: list, part: "B", reason: "no_volume" } } as RuleResult);
        continue;
      }
      // The charge caps payment: a charge below the Addendum B rate loses the difference on every unit.
      if (rate > 0 && price > 0 && price < rate && list !== "pt_device") {
        const lost = (rate - price) * Math.max(ruUnits, 0);
        out.push({ rule_id: "NT-1", charge_item_id: it.id, title: `${h} charge below the CMS rate - ${code}`,
          description: `${base} is charged ${money(price)}, below the Addendum B rate of ${money(rate)}. Medicare pays the lower of the charge and the rate, so each unit loses ${money(rate - price)}.${ruUnits ? ` ${ruUnits.toLocaleString("en-US")} R&U units.` : ""}`,
          severity: "medium", category: "New Tech Capture", financial_impact: lost > 0 ? lost : undefined,
          recommendation: `Raise the charge to at least ${money(rate)}.`, payload: { nt_list: list, part: "B", reason: "charge_below_rate" } } as RuleResult);
      }
      if (list === "pt_device" || !rate) continue;  // devices have no separate rate in Addendum B
      const cl = claimsBy.get(h) || [];
      if (!cl.length) continue;
      const units = cl.reduce((s, c) => s + (num(c.units) || 1), 0);
      const allowed = cl.reduce((s, c) => s + num(c.allowed_amount), 0);
      const zero = cl.filter((c) => num(c.allowed_amount) <= 0 && num(c.paid_amount) <= 0).length;
      const expected = rate * units;
      if (zero === cl.length) {
        out.push({ rule_id: "NT-1", charge_item_id: it.id, title: `${h} billed with no payment - ${code}`,
          description: `${base}: ${cl.length} claim line${cl.length === 1 ? "" : "s"} (${units.toLocaleString("en-US")} units) carry the code and none was paid. Expected about ${money(expected)} at the Addendum B rate of ${money(rate)}.${cl.some((c) => str(c.denial_code)) ? ` Denial codes: ${[...new Set(cl.map((c) => str(c.denial_code)).filter(Boolean))].join(", ")}.` : ""}`,
          severity: "high", category: "New Tech Capture", financial_impact: expected,
          recommendation: "Work the denials: check the code is billed with the right revenue code, units and modifiers, and that the payer recognizes the pass-through or New Technology status.", payload: { nt_list: list, part: "B", reason: "no_payment", failed_lines: ntLines(cl) } } as RuleResult);
      } else if (expected > 0 && allowed < expected * th.ntPaidFloor) {
        out.push({ rule_id: "NT-1", charge_item_id: it.id, title: `${h} paid far below the CMS rate - ${code}`,
          description: `${base}: ${cl.length} claim lines (${units.toLocaleString("en-US")} units) were allowed ${money(allowed)}, ${Math.round((allowed / expected) * 100)}% of the ${money(expected)} expected at the Addendum B rate of ${money(rate)}.`,
          severity: "medium", category: "New Tech Capture", financial_impact: expected - allowed,
          recommendation: "Check the units and billing unit, the payer contract terms for new technology, and whether the code was packaged.", payload: { nt_list: list, part: "B", reason: "paid_below_rate", failed_lines: ntLines(cl) } } as RuleResult);
      }
    }
  }
  return out;
}

/** Expand "93228–93229"-style codes already listed one by one in the reference. */
const expand = (codes: string[]) => codes.map((c) => normalizeHcpcs(c)).filter(Boolean);

/** TH-1: remote monitoring and telehealth rows with codes missing from the CDM. */
export function runRemoteMonitoringRules(inp: CaptureInputs): RuleResult[] {
  const items = (inp.items || []).filter(isActive);
  const usage = inp.usageByCode || new Map();
  const present = new Map<string, any[]>();
  for (const it of items) { const h = normalizeHcpcs(it.hcpcs_cpt_code); if (h) present.set(h, [...(present.get(h) || []), it]); }
  const out: RuleResult[] = [];
  for (const row of TELEHEALTH_REF) {
    const codes = expand(row.codes);
    const have = codes.filter((c) => present.has(c));
    const missing = codes.filter((c) => !present.has(c));
    if (!missing.length) continue;
    // Rank by the volume on the related lines the CDM already has (same row).
    const related = have.flatMap((c) => present.get(c) || []).reduce((s, it) => s + num(usage.get(codeOf(it))?.units), 0);
    out.push({
      rule_id: "TH-1", charge_item_id: "",
      title: `${row.group}: ${missing.length === codes.length ? "no codes" : "some codes"} on the CDM (${missing.join(", ")})`,
      description: `${row.service}. Missing from the CDM: ${missing.join(", ")}${have.length ? `; on the CDM: ${have.join(", ")}` : ""}. Department most likely to bill it: ${row.dept}. Status: ${row.status}.${row.payerNote ? ` Payer note: ${row.payerNote}.` : ""}${related ? ` Related R&U volume: ${related.toLocaleString("en-US")} units.` : ""}`,
      severity: "low", category: "Remote Monitoring Codes",
      recommendation: "Review with the department: if it runs the program, add CDM lines for the missing codes. Payer coverage varies.",
      payload: { group: row.group, dept: row.dept, missing, present: have, related_units: related },
    } as RuleResult);
  }
  return out;
}
