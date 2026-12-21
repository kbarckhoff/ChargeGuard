// ─── Reference-Driven CDM Rules ──────────────────────────────
// an expert consultant methodology, the rules that require CMS reference data
// (Status Indicator, APC, fee schedule, ASP). Complements the self-contained
// structural rules in the scan route. Each function returns RuleResult[] using
// the same shape the scan route inserts as Findings.
//
// Coverage: Formula Library Step 8 (SI=B / SI=Q1-Q4), Step 15 (pass-through
// SI=J/K/G/H + ASP price audit), Step 12 (retired HCPCS), the "Underpriced vs
// MPFS" flag, and Step 10 (bilateral 1.75x pricing).

import { getReference, refNum, normalizeHcpcs, referenceSource } from "./cms-reference";
import { getProcDevice, classifyDevice, getVaccine, NEW_CODES } from "./device-crosswalk";
import ptData from "./price-transparency-data.json";
import { getBenchmark } from "./pricing-benchmark";
import { isPharmacyLine } from "./pharmacy";
import { isSadException } from "./register-rules";

export interface RuleResult {
  title: string;
  description: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  category: string;
  financial_impact?: number;
  recommendation: string;
  charge_item_id: string;
  rule_id: string;
  /** Structured data the engine reads after the rule run (locality, drug basis,
   *  level distributions). Not shown to anyone and not stored on the finding. */
  payload?: Record<string, any>;
}

// ── MPFS-priced comparisons (locality-aware) ─────────────────
// The markup-band rules (U, MK.high) and the SI=A fee-schedule rule compare a
// CDM price with a Medicare Physician Fee Schedule amount. That amount depends on
// the facility's locality (src/lib/locality.ts). Called directly, the rules use
// the national amount on file (unchanged behaviour). In the scan engine they run
// in candidate mode: each MPFS-comparable line becomes an "MPFS.cand" result
// carrying the inputs, and the engine re-evaluates it at the locality-adjusted
// amount, or blocks it when the locality fee schedule is not available.
export const MPFS_CANDIDATE = "MPFS.cand";

export interface MpfsCandidate {
  kind: "markup" | "sia";
  itemId: string;
  code: string;
  procNum: string;
  desc: string;
  price: number;
  units: number;             // R&U units (0 = none)
  national: number;          // national MPFS amount on file
  setting: "facility" | "nonfacility";
  comp: { work: number; pe: number; mp: number; cf: number } | null;
}

/**
 * The finding for an MPFS-comparable line at a given fee-schedule amount, or
 * null when the line passes. `rateLabel` names the amount ("MC Fee Schedule" for
 * the national amount on file).
 */
export function mpfsResultFor(c: MpfsCandidate, rate: number, rateLabel = "MC Fee Schedule", band: { floor: number; ceiling: number; target?: number | null } = { floor: 1, ceiling: 4.5 }): RuleResult | null {
  const { code, procNum, price } = c;
  if (c.kind === "sia") {
    if (!(price > 0)) return null;
    const belowFs = rate > 0 && price < rate;
    const siaUnits = c.units;
    const fs = rateLabel === "MC Fee Schedule" ? "the fee schedule" : `the ${rateLabel}`;
    // At or above a known schedule amount is the over side of the fee-schedule
    // check (SIA.above); below it, or with no amount on file, stays SIA.
    return {
      rule_id: !belowFs && rate > 0 ? "SIA.above" : "SIA", charge_item_id: c.itemId,
      title: belowFs
        ? `SI=A code priced below non-OPPS rate - ${code} - ${procNum}`
        : `SI=A non-OPPS fee-schedule line - ${code} - ${procNum}`,
      description: belowFs
        ? `"${c.desc}" (${code}, SI=A) is paid under a non-OPPS fee schedule (MPFS/CLFS), and is priced $${price.toFixed(2)} vs ${fs} $${rate.toFixed(2)} — a revenue gap.`
        : `"${c.desc}" (${code}, SI=A) is paid under a non-OPPS fee schedule (MPFS/CLFS/DMEPOS), not OPPS APC.${rate > 0 ? ` Priced $${price.toFixed(2)} vs ${fs} $${rate.toFixed(2)} (at/above schedule — commercial/self-pay pricing).` : " No MPFS/CLFS rate on file; confirm the correct fee-schedule basis."}`,
      severity: belowFs ? "medium" : "info", category: "SI=A Non-OPPS Fee Schedule",
      financial_impact: belowFs && siaUnits > 0 ? (rate - price) * siaUnits : undefined,
      recommendation: belowFs
        ? `Raise the charge to at least the non-OPPS fee-schedule amount ($${rate.toFixed(2)}).`
        : `Confirm SI=A pricing basis; Medicare pays the fee schedule, the CDM price drives commercial/self-pay.`,
    };
  }
  if (!(rate > 0) || !(price > 0)) return null;
  const markup = price / rate;
  const rawUnits = c.units;
  // Optional client markup target (not part of #15): at or above the #15 floor but below the target.
  if (band.target && band.target > band.floor && markup >= band.floor && markup < band.target && rawUnits > 0) {
    const tgt = band.target * rate;
    return {
      rule_id: "MK.target", charge_item_id: c.itemId,
      title: `Below the client markup target — ${code} at ${markup.toFixed(1)}x (target ${band.target}x) - ${procNum}`,
      description: `"${c.desc}" (${code}) is priced $${price.toFixed(2)}, ${markup.toFixed(1)}x the ${rateLabel} of $${rate.toFixed(2)}. It is at or above the fee schedule, so it is not underpriced (#15), but it is below the markup target the client set (${band.target}x, $${tgt.toFixed(2)}). Count only: a pricing-policy choice.`,
      severity: "low",
      category: "Markup Target (Client Setting)",
      recommendation: `Reprice toward the client's ${band.target}x markup target ($${tgt.toFixed(2)}) if the pricing policy calls for it.`,
    };
  }
  if (markup < band.floor && rawUnits > 0) {
    const floor = band.floor * rate;
    const atFs = band.floor === 1;
    return {
      rule_id: "U", charge_item_id: c.itemId,
      title: atFs ? `Underpriced: below the fee schedule — ${code} at ${markup.toFixed(2)}x - ${procNum}` : `Underpriced vs the fee schedule — ${code} at ${markup.toFixed(1)}x (floor ${band.floor}x) - ${procNum}`,
      description: `"${c.desc}" (${code}) is priced $${price.toFixed(2)}, ${markup.toFixed(2)}x the ${rateLabel} of $${rate.toFixed(2)}${atFs ? ", below the fee schedule itself" : `, below the ${band.floor}x floor ($${floor.toFixed(2)})`}. The repricing gap is $${(floor - price).toFixed(2)} per unit on ${rawUnits.toLocaleString()} R&U units. Medicare pays the lesser of the charge and the fee schedule, so a charge below the schedule loses payment.`,
      severity: markup < 1.0 ? "high" : "medium",
      category: "Medicare Markup (Underpriced)",
      // Judgment / pricing-policy finding (per the output contract): no
      // gross-dollar headline. The old (floor-price)*units overstated it as
      // recoverable revenue, which it is not for Medicare/APC/contracted payers.
      financial_impact: undefined,
      recommendation: `Raise the charge to at least ${band.floor === 1 ? "the fee schedule" : `the ${band.floor}x floor`} ($${floor.toFixed(2)}).`,
    };
  }
  if (markup > band.ceiling) {
    // Most lines sit above 3.25x already, so only flag extreme outliers
    // here; ordinary above-market pricing is covered by the peer/CMS
    // benchmark rules.
    return {
      rule_id: "MK.high", charge_item_id: c.itemId,
      title: `Far above MC Fee Schedule markup — ${code} at ${markup.toFixed(1)}x - ${procNum}`,
      description: `"${c.desc}" (${code}) is priced $${price.toFixed(2)}, ${markup.toFixed(1)}x the ${rateLabel} of $${rate.toFixed(2)}, above the ${band.ceiling}x review ceiling. Confirm the charge is defensible for transparency and patient-complaint risk.`,
      severity: "medium",
      category: "Medicare Markup (Above Target)",
      recommendation: `Review whether ${code} should be repriced toward the facility markup band.`,
    };
  }
  return null;
}

function mpfsCandidateResult(c: MpfsCandidate): RuleResult {
  return { rule_id: MPFS_CANDIDATE, charge_item_id: c.itemId, title: "", description: "", severity: "info", category: "", recommendation: "", payload: { mpfs: c } };
}

/** RVU components from a reference row for a setting (null when any is missing). */
function rvuComponents(ref: any, setting: "facility" | "nonfacility"): MpfsCandidate["comp"] {
  const n = (v: any) => { const x = parseFloat(String(v ?? "")); return Number.isFinite(x) ? x : NaN; };
  const work = n(ref?.work_rvu), mp = n(ref?.mp_rvu), cf = n(ref?.conv_factor), pe = n(setting === "facility" ? ref?.pe_rvu_fac : ref?.pe_rvu_nf);
  return [work, pe, mp].every((x) => Number.isFinite(x) && x >= 0) && cf > 0 ? { work, pe, mp, cf } : null;
}

// ── Drug payment basis (340B) ────────────────────────────────
// Lowest share of the ASP file's payment limit (ASP + 6%) that a payment basis
// can be: ASP - 22.5% = 0.775 / 1.06 of the limit. In candidate mode the drug
// pricing rules report every line that could cross their threshold at that
// basis; the engine keeps the ones that cross it at the engagement's basis.
export const MIN_DRUG_BASIS_FACTOR = 0.775 / 1.06;

export interface DrugBasis { factor: number; label: string; note: string | null }

/**
 * Medicare OPPS payment basis for a separately payable drug, as a share of the
 * ASP file's payment limit (ASP + 6%), for a 340B covered entity or not.
 *   CY 2018-2022: 340B-acquired drugs with status indicator K were paid ASP minus
 *     22.5% (pass-through drugs, SI=G, stayed at ASP + 6%).
 *   CY 2023 on: after the 2022 Supreme Court decision (AHA v. Becerra) CMS pays
 *     340B-acquired drugs at ASP + 6% again; the JG/TB modifiers stay as reporting
 *     modifiers. So for current-year references the basis is the same either way.
 * The setup answer is still required, because the year, the status indicator and
 * the modifiers all depend on it. (Facility types exempt from the 2018-2022
 * reduction, e.g. rural sole community hospitals, are not modelled here.)
 */
export function drugPaymentBasis(is340B: boolean, year: number, si?: string | null): DrugBasis {
  if (is340B && year >= 2018 && year <= 2022 && String(si || "").trim().toUpperCase() === "K") {
    return { factor: 0.775 / 1.06, label: "ASP minus 22.5% (340B, CY 2018-2022)", note: `This facility is a 340B covered entity, so for CY ${year} Medicare paid this drug at ASP minus 22.5%, not the ASP plus 6% limit shown.` };
  }
  return { factor: 1, label: is340B ? "ASP plus 6% (340B covered entity; CMS pays ASP plus 6% from CY 2023)" : "ASP plus 6%", note: null };
}

const Q_PACKAGING: Record<string, string> = {
  Q1: "STV-packaged (paid separately only without a separately-payable S/T/V service)",
  Q2: "T-packaged (paid separately only without a separately-payable T service)",
  Q3: "Composite / context-dependent packaging",
  Q4: "Conditionally-packaged drug/biological/device (packaged unless billed alone)",
};

const PASS_THROUGH_SI: Record<string, string> = {
  J1: "Comprehensive APC (C-APC) primary service — most other items packaged",
  J2: "Comprehensive observation service",
  K: "Active transitional pass-through (separately payable — monitor for expiration)",
  K1: "Non-opioid pain mgmt (NOPAIN Act, 1/1/25–12/31/27) — exempt from C-APC packaging",
  G: "Drug/biological pass-through — paid at ASP + margin, outside the procedure APC",
  H: "Device pass-through — separate category payment",
};

/**
 * R&U units billed for a CDM line in the utilization period (treated as the
 * annual volume), or 0 when there is no R&U row / no units. Per-unit price gaps
 * are annualized as gap x these units, the same way the other $ rules (e.g. the
 * vaccine admin gap) compute; with no units the finding is count-only.
 */
function ruUnits(usageByCode: Map<string, any> | undefined, item: any): number {
  if (!usageByCode) return 0;
  const cc = String(item?.procedure_number ?? "").replace(/\.0+$/, "").trim();
  const u = cc ? usageByCode.get(cc) : undefined;
  const n = u ? parseFloat(u.units) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function num(v: any): number {
  const n = parseFloat(v);
  return isNaN(n) ? 0 : n;
}

/**
 * Lab priced below CLFS, valued on Medicare volume only (L3.low). Returns the
 * annual Medicare shortfall (0 when it can't or shouldn't be valued), the
 * Medicare share used, and a client-safe note saying why it isn't valued.
 */
export function labMedicareValue(usageByCode: Map<string, any> | undefined, item: any, price: number, clfsRate: number, si: string):
  { value: number; share: number | null; units: number; packaged: boolean; note: string; text: string } {
  const cc = String(item?.procedure_number ?? "").replace(/\.0+$/, "").trim();
  const u = usageByCode && cc ? usageByCode.get(cc) : undefined;
  const units = u ? num(u.units) : 0;
  const gross = u ? num(u.gross) : 0;
  const mcRaw = u ? u.medicare : null;
  const hasSplit = mcRaw != null && String(mcRaw).trim() !== "" && Number.isFinite(parseFloat(mcRaw));
  const share = hasSplit && gross > 0 ? Math.max(0, Math.min(1, num(mcRaw) / gross)) : null;
  const packaged = si === "N" || si === "Q4";
  const pct = share != null ? `${Math.round(share * 1000) / 10}%` : "";
  if (packaged) {
    const note = "Packaged with other outpatient services, so Medicare does not pay it separately at the lab fee schedule. Counted, not valued.";
    return { value: 0, share, units: 0, packaged, note, text: `Not valued: the code is packaged under OPPS (SI=${si}), so Medicare does not pay it separately at CLFS.${pct ? ` Medicare share of the line's charges is ${pct}.` : ""}` };
  }
  if (!u || units <= 0) {
    const note = "No billed units for this line in the Revenue and Usage file, so there is no annual figure. Counted, not valued.";
    return { value: 0, share, units: 0, packaged, note, text: "Not valued: no billed units in the R&U file." };
  }
  if (share == null) {
    const note = "No Medicare split for this line in the Revenue and Usage file, so the Medicare share of its volume is unknown. Counted, not valued.";
    return { value: 0, share: null, units: 0, packaged, note, text: "Not valued: the R&U file has no Medicare split for this line, so the Medicare share of its volume is unknown." };
  }
  const mcUnits = units * share;
  if (price >= clfsRate) {
    const note = `Priced at or above the Medicare lab fee, so Medicare pays its full fee on this line (Medicare share ${pct}). Raising the price toward the commercial band is a pricing decision, not a Medicare loss. Counted, not valued.`;
    return { value: 0, share, units: mcUnits, packaged, note, text: `Not valued: the price is at or above CLFS, so Medicare (the lesser of charge or fee) pays the full CLFS rate; Medicare share of the line's charges is ${pct}.` };
  }
  const value = (clfsRate - price) * mcUnits;
  return { value, share, units: mcUnits, packaged, note: "",
    text: `Medicare pays the lesser of the charge and CLFS, so ${Math.round(mcUnits).toLocaleString("en-US")} Medicare units (Medicare share ${pct} of ${Math.round(units).toLocaleString("en-US")} units, Medicare $ / gross charges, Medicare Advantage excluded) lose $${(clfsRate - price).toFixed(2)} each: $${value.toFixed(2)} a year.` };
}

// Office/outpatient E/M visit codes that a hospital outpatient department must
// bill as G0463 (OPPS clinic visit) rather than 992xx — the common SI=B remap.
const CLINIC_VISIT_EM = new Set(["99201", "99202", "99203", "99204", "99205", "99211", "99212", "99213", "99214", "99215"]);

// Anesthesia codes (00100–01999) are paid on base units + time units, not a flat
// fee, so comparing their gross charge to a flat MPFS/benchmark amount is
// meaningless. normalizeHcpcs zero-pads, so these land as "00100".."01999".
function isAnesthesiaCode(rawHcpcs: string | null | undefined): boolean {
  const n = parseInt(normalizeHcpcs(rawHcpcs), 10);
  return Number.isFinite(n) && n >= 100 && n <= 1999;
}


/**
 * Register #13 (self-administered drugs on revenue code 0637): match a line to the self-administered
 * list by its formulary drug name / NDC or its description (oral, topical, take-home forms), so no HCPCS
 * is needed. A line that cannot be resolved to the list goes out as a review item.
 */
const SAD_FORM = /\b(tab|tabs|tablet|tablets|cap|caps|capsule|capsules|oral|po|elixir|syrup|chewable|odt|sublingual|take[- ]?home|patch|transdermal|inhaler|inhal(ation)? aerosol|eye ?drops?|ophth(almic)? (soln|solution|drops?|oint)|otic|nasal spray|ointment|cream|lotion|gel|suppositor(y|ies)|supp|enema|lozenge|troche|mouthwash|shampoo)\b/i;
export function sadMatchFor(item: any, formularyRow?: any | null): { match: "list" | "review"; basis: string; drug: string } {
  const name = String(formularyRow?.drug_name || formularyRow?.name || "").trim();
  const desc = String(item?.charge_description || "").trim();
  const ndc = String(formularyRow?.ndc || item?.ndc || (item?.raw_data || {})["NDC"] || "").trim();
  if (name && SAD_FORM.test(name)) return { match: "list", basis: `Formulary drug "${name}"${ndc ? ` (NDC ${ndc})` : ""} is an oral, topical or take-home form`, drug: name };
  if (SAD_FORM.test(desc)) return { match: "list", basis: `Description "${desc}" is an oral, topical or take-home form${ndc ? ` (NDC ${ndc})` : ""}`, drug: name || desc };
  return { match: "review", basis: `Could not resolve "${name || desc}" to the self-administered list from the formulary or the description${ndc ? ` (NDC ${ndc})` : ""}`, drug: name || desc };
}

export function runReferenceRules(items: any[], usageByCode?: Map<string, any>, opts: { mpfsCandidates?: boolean; formularyByCode?: Map<string, any>; labMarkupTarget?: number | null } = {}): RuleResult[] {
  const out: RuleResult[] = [];

  // ── Per-item, reference-driven flags ──────────────────────
  for (const item of items) {
    const procNum = item.procedure_number || item.id;
    const price = num(item.gross_charge);
    const rev = (item.revenue_code || "").replace(/\.0+$/, "").trim();

    // ── Rev Code 637 — Self-Administered Drugs (Item 10) ────
    // CMS generally does not cover "usually self-administered" drugs billed by
    // a hospital outpatient department under Part B. Checked before the HCPCS
    // guard because many Rev 637 lines carry no HCPCS.
    // Payable exceptions (nebulizer inhalation drugs, payment status M) are left
    // to the 637.exception check (register-rules.ts), so only true non-payable
    // lines are flagged here.
    if ((rev === "637" || rev === "0637") && !isSadException(normalizeHcpcs(item.hcpcs_cpt_code || ""))) {
      // Only flag ACTIVE lines (billed in the R&U period) — the report screens
      // the ~700 Rev-637 lines down to the ~392 with 2025 activity. With no R&U
      // loaded (Rapid, or R&U not imported) every Rev 637 line is flagged.
      const u637 = usageByCode?.get(String(item.procedure_number ?? "").trim());
      const billed637 = u637 ? num(u637.units) : 0;
      if (billed637 > 0 || !usageByCode || usageByCode.size === 0) {
        const sad = sadMatchFor(item, opts.formularyByCode?.get(String(item.procedure_number ?? "").trim()) ?? null);
        const mcr = u637 ? (num(u637.mc_ma) || num(u637.medicare) + num(u637.mc_adv)) : 0;
        const payerNote = u637 ? (mcr > 0 ? ` Medicare and Medicare Advantage charges in the usage file: $${Math.round(mcr).toLocaleString("en-US")}.` : " No Medicare or Medicare Advantage charges in the usage file.") : "";
        out.push({
          rule_id: "637", charge_item_id: item.id,
          title: `${sad.match === "list" ? "Self-administered drug" : "Revenue code 0637 drug to review"} (Rev 637) - ${procNum}`,
          description: `"${item.charge_description}" is billed under Revenue Code 0637 (self-administered drugs). ${sad.basis}${sad.match === "list" ? ", so it matches the self-administered list" : ": review item"}.${payerNote} Drugs that are "usually self-administered" are not covered under Part B when billed by a hospital outpatient department, creating compliance exposure.`,
          payload: { sad: { ...sad, medicare_charges: mcr || null } },
          severity: "high", category: "Self-Admin Drugs (Rev 637)",
          financial_impact: (u637 ? num(u637.gross) : price) || undefined,
          recommendation: "Confirm with clinical staff whether this drug is administered in the facility or dispensed for home use. If home use, remove it from Medicare/Medicaid billing. Verify a written self-administered drug policy exists.",
        });
      }
    }

    const code = (item.hcpcs_cpt_code || "").trim();
    if (!code) continue;

    // A valid CPT/HCPCS code is 5 digits (CPT I), 4 digits + F/T/M (CPT II/III,
    // alpha), or a letter A-V + 4 digits (HCPCS Level II).
    const codeNorm = normalizeHcpcs(code);
    const wellFormed = /^\d{5}$/.test(codeNorm) || /^\d{4}[A-Z]$/.test(codeNorm) || /^[A-V]\d{4}$/.test(codeNorm);

    const ref = getReference(code);
    if (!ref) {
      // ── Invalid / nonexistent code (beyond retired) ─────────
      if (!wellFormed) {
        // Malformed: not a valid CPT/HCPCS shape. Always safe to flag.
        out.push({
          rule_id: "CODE.invalid", charge_item_id: item.id,
          title: `Invalid code format "${code}" - ${procNum}`,
          description: `"${item.charge_description}" carries "${code}", which is not a valid CPT/HCPCS format (expected 5 digits, 4 digits + a letter, or a letter + 4 digits). Claims with invalid codes are rejected.`,
          severity: "high", category: "Invalid / Nonexistent Code",
          financial_impact: undefined,
          recommendation: "Correct the code to a valid current CPT/HCPCS value, or deactivate the line.",
        });
      } else if (referenceSource() === "db") {
        // Well-formed but not in the current CMS reference. Only flag when the
        // live reference table is loaded (a comprehensive code set); on the
        // bundled partial set this would false-positive, so we skip it there.
        out.push({
          rule_id: "CODE.unknown", charge_item_id: item.id,
          title: `Code ${code} not in current CPT/HCPCS list - ${procNum}`,
          description: `"${item.charge_description}" uses ${code}, which is well-formed but not present in the current-year CPT/HCPCS reference (nonexistent/not a recognized code). Claims with codes that are not on the current list are denied.`,
          severity: "high", category: "Invalid / Nonexistent Code",
          financial_impact: undefined,
          recommendation: "Verify the code against the current AMA CPT / CMS HCPCS list; replace with the correct current code or deactivate the line.",
        });
      }
      continue;
    }

    const si = (ref.si || "").trim();

    // ── Step 12: Retired HCPCS ──────────────────────────────
    if ((ref.retired || "").toUpperCase() === "YES") {
      out.push({
        rule_id: "12", charge_item_id: item.id,
        title: `Retired HCPCS ${code} still active in CDM - ${procNum}`,
        description: `"${item.charge_description}" uses HCPCS ${code}, which is not present in the current-year CPT/HCPCS list (retired). Claims with deleted codes are denied.`,
        severity: "high", category: "Retired HCPCS",
        // Compliance flag (claims deny), not a recoverable dollar opportunity —
        // the line gross is review scope, so no financial_impact.
        financial_impact: undefined,
        recommendation: "Replace with the current valid code per the CMS transmittal / AMA CPT annual update, or deactivate the line.",
      });
    }

    // ── Non-covered under OPPS (SI=E1/E2) ───────────────────
    // E1 = statutorily excluded / not reasonable & necessary (not covered by
    // Medicare). E2 = items/services with no payable OPPS status on an
    // outpatient claim. Billed to Medicare these deny; they belong in a
    // non-covered / ABN self-pay flow, not Medicare billing.
    if (si === "E1" || si === "E2") {
      out.push({
        rule_id: si === "E1" ? "SI.E1" : "SI.E2", charge_item_id: item.id,
        title: `Non-covered line (SI=${si}) ${code} - ${procNum}`,
        description: si === "E1"
          ? `"${item.charge_description}" (${code}) carries OPPS Status Indicator E1 — not covered by Medicare (statutorily excluded or not reasonable and necessary). Billed to Medicare it denies; an ABN and non-covered/self-pay routing may apply.`
          : `"${item.charge_description}" (${code}) carries OPPS Status Indicator E2 — no payable OPPS status on an outpatient hospital claim, so it is not reimbursed by Medicare as billed.`,
        severity: "medium", category: "Non-Covered (SI=E1/E2)",
        financial_impact: undefined,
        recommendation: si === "E1"
          ? "Confirm coverage/medical necessity; if non-covered, issue an ABN and route to self-pay/non-covered billing rather than Medicare. Check the CDM line's payer routing."
          : "Confirm the correct payable code or bill type for this service; do not expect Medicare payment on this line as billed.",
      });
    }

    // ── Step 8: SI=B Not recognized under OPPS ──────────────
    // SI=B does NOT mean "packaged" (that is SI=N). It means the code is NOT
    // recognized by OPPS on an outpatient hospital Part B claim (12x/13x/14x), so
    // it is not paid under OPPS and an OPPS-recognized alternate code may apply.
    // The most common remap: the 99201–99215 clinic-visit E/M codes, which a
    // hospital outpatient department must bill as G0463 (eff. 1/1/2014).
    if (si === "B") {
      const nCode = normalizeHcpcs(code);
      const isClinicVisit = CLINIC_VISIT_EM.has(nCode);
      out.push({
        rule_id: "8.B", charge_item_id: item.id,
        title: isClinicVisit
          ? `Clinic visit ${code} should bill G0463 (SI=B) - ${procNum}`
          : `Not recognized under OPPS (SI=B) ${code} - ${procNum}`,
        description: isClinicVisit
          ? `"${item.charge_description}" (${code}) carries OPPS Status Indicator B — it is not recognized by OPPS on a hospital outpatient (12x/13x/14x) claim. Medicare replaced the 99201–99215 clinic-visit codes with G0463 for hospital outpatient clinic visits (eff. 1/1/2014), so billing ${code} as-is leaves this visit unpaid under OPPS.`
          : `"${item.charge_description}" (${code}) carries OPPS Status Indicator B — it is not recognized by OPPS when billed on a hospital outpatient (12x/13x/14x) claim, so it is not paid under OPPS. An OPPS-recognized alternate code may be available.`,
        severity: isClinicVisit ? "medium" : "low",
        category: isClinicVisit ? "Clinic Visit → G0463 (SI=B)" : "Not Recognized Under OPPS (SI=B)",
        financial_impact: undefined,
        recommendation: isClinicVisit
          ? `Bill the hospital outpatient clinic visit as G0463 on the facility (UB-04) claim instead of ${code}. The physician still bills the 992xx E/M for the professional service.`
          : `Confirm the OPPS-recognized alternate code (or correct bill type) for ${code}; do not expect OPPS payment on ${code} as billed.`,
      });
    }

    // ── Step 8: SI=Q1-Q4 Conditional Packaging ──────────────
    if (si in Q_PACKAGING) {
      out.push({
        rule_id: "8.Q", charge_item_id: item.id,
        title: `Conditionally packaged (SI=${si}) ${code} - ${procNum}`,
        description: `"${item.charge_description}" (${code}) carries SI=${si}: ${Q_PACKAGING[si]}. Separate payment depends on what else is billed on the same claim/date.`,
        severity: "info", category: "Conditional Packaging (SI=Q1-Q4)",
        // Scope, not opportunity: payment depends on claim-level combinations and
        // cannot be scored as a dollar figure without claim data.
        financial_impact: undefined,
        recommendation: "Validate claim-level billing combinations so this line is paid when eligible and not double-counted when packaged.",
      });
    }

    // ── Step 15: Pass-Through (SI=J1/J2/K/K1/G/H) + ASP audit ─
    // Register #6 tracks pass-through and separately paid status (G, H, K, K1) and its expiry. C-APC
    // primary services (J1, J2) are not pass-through and are left alone (Greg's answer key: clean).
    if (si in PASS_THROUGH_SI && si !== "J1" && si !== "J2") {
      out.push({
        rule_id: "15", charge_item_id: item.id,
        title: `Pass-through / C-APC code (SI=${si}) ${code} - ${procNum}`,
        description: `"${item.charge_description}" (${code}) carries SI=${si}: ${PASS_THROUGH_SI[si]}.`,
        severity: "info", category: "Pass-Through & New Technology",
        // Scope (gross of pass-through lines); the real dollar signal is the ASP
        // markup delta flagged separately below (rule 15.ASP).
        financial_impact: undefined,
        recommendation: si === "K1"
          ? "Confirm NOPAIN Act status and that the line is not bundled into a co-billed C-APC (J1) procedure. Verify dose-to-unit multiplier."
          : "Confirm separately-payable status is current (pass-throughs expire) and that pricing tracks ASP acquisition cost.",
      });

      // Drug pass-through priced far above ASP limit
      const asp = refNum(ref.asp);
      const aspThr = opts.mpfsCandidates ? 2.75 * MIN_DRUG_BASIS_FACTOR : 2.75;
      if (asp > 0 && price > 0 && price / asp > aspThr) {
        out.push({
          payload: { drug: { ratio: price / asp, threshold: 2.75, strict: true, limit: asp, si } },
          rule_id: "15.ASP", charge_item_id: item.id,
          title: `Pass-through drug priced ${(price / asp).toFixed(1)}x ASP - ${procNum}`,
          description: `"${item.charge_description}" (${code}) is priced $${price.toLocaleString()} vs an ASP limit of $${asp.toLocaleString()} (${(price / asp).toFixed(1)}x). Pass-through drugs should price near ASP acquisition cost.`,
          severity: "medium", category: "Pass-Through ASP Markup",
          // Priced ABOVE ASP: a pricing-integrity / transparency risk, not revenue to
          // gain, so no dollar opportunity (like the overpriced bilateral and MK.high).
          financial_impact: undefined,
          recommendation: "Review charge against ASP + markup policy; an extreme markup over ASP is a pricing-integrity and transparency risk.",
        });
      }
    }

    // ── Laboratory (CLFS-first) ─────────────────────────────
    // Per the reference method's "if it has a lab code, use the CLFS" rule, any
    // HCPCS with a published Clinical Lab Fee Schedule rate is priced against
    // CLFS regardless of department/revenue code — and owns its own Lab pricing
    // category so it isn't double-flagged by the generic Medicare-markup band.
    const clfsRate = refNum(ref.clfs);
    const labScope = clfsRate > 0;
    if (labScope) {
      if (price > 0) {
        const markup = price / clfsRate;
        // #15 for laboratory: below the CLFS rate (1x). An optional client lab markup target (off by
        // default) lists lines at or above CLFS but below the target (L3.low, not part of #15).
        const labTarget = opts.labMarkupTarget && opts.labMarkupTarget > 1 ? opts.labMarkupTarget : null;
        if (markup < 1.0 || (labTarget && markup < labTarget)) {
          const floor = markup < 1.0 ? clfsRate : (labTarget as number) * clfsRate;
          // Valued on Medicare volume only (Dec 2026 answers, item 5). Medicare
          // pays the lesser of the charge and the CLFS rate, so the provable loss
          // is (CLFS - price) on the Medicare share of the line's units, and only
          // when the price is below CLFS. Lab packaged under OPPS (Q4 / N) is not
          // paid separately at CLFS, so it is not valued. Medicare share =
          // Medicare $ / gross charges from the R&U file (Medicare Advantage
          // excluded: MA plans pay under their own contracts, not the lesser-of
          // rule). No Medicare split on the line = counted, not valued.
          const lab = labMedicareValue(usageByCode, item, price, clfsRate, si);
          const sharePct = lab.share != null ? `${Math.round(lab.share * 1000) / 10}%` : null;
          out.push({
            // Below the CLFS rate itself is underpriced (register #15 / "Underpriced"); below the band only is a pricing judgment.
            rule_id: markup < 1.0 ? "L3.below" : "L3.low", charge_item_id: item.id,
            title: markup < 1.0 ? `Lab priced below the Clinical Lab Fee Schedule — ${code} at ${markup.toFixed(2)}x CLFS - ${procNum}` : `Lab below the client markup target — ${code} at ${markup.toFixed(1)}x CLFS (target ${labTarget}x) - ${procNum}`,
            description: markup < 1.0
              ? `"${item.charge_description}" (${code}) is priced $${price.toFixed(2)}, ${markup.toFixed(2)}x the Clinical Lab Fee Schedule rate of $${clfsRate.toFixed(2)}, below the fee schedule itself. ${lab.text}`
              : `"${item.charge_description}" (${code}) is priced $${price.toFixed(2)}, ${markup.toFixed(1)}x the Clinical Lab Fee Schedule rate of $${clfsRate.toFixed(2)}. It is at or above CLFS (not #15), but below the laboratory markup target the client set (${labTarget}x, $${floor.toFixed(2)}).`,
            severity: markup < 1.0 ? "high" : "medium",
            category: "Laboratory Pricing (CLFS)",
            financial_impact: lab.value > 0 ? lab.value : undefined,
            recommendation: `${markup < 1.0 ? `Raise the charge to at least the CLFS rate ($${floor.toFixed(2)}).` : `Reprice toward the client's ${labTarget}x CLFS target ($${floor.toFixed(2)}) if the pricing policy calls for it.`}${sharePct ? ` Medicare share of this line's charges: ${sharePct} (Medicare Advantage excluded); ${lab.value > 0 ? "the value counts Medicare volume only." : "not valued."}` : ""}`,
            payload: { medicare_share: lab.share, medicare_units: lab.units, value_note: lab.value > 0 ? null : lab.note, packaged: lab.packaged },
          });
        } else if (markup > 4.5) {
          out.push({
            rule_id: "L3.high", charge_item_id: item.id,
            title: `Lab priced ${markup.toFixed(1)}x CLFS (>4.5x) — ${code} - ${procNum}`,
            description: `"${item.charge_description}" (${code}) is priced $${price.toFixed(2)}, ${markup.toFixed(1)}x the Clinical Lab Fee Schedule rate of $${clfsRate.toFixed(2)} — above the 4.5x lab review threshold. Lab overpricing draws payer and price-transparency scrutiny.`,
            severity: markup > 8 ? "high" : "medium",
            category: "Laboratory Pricing (CLFS)",
            recommendation: `Confirm the charge for ${code} is defensible relative to CLFS.`,
          });
        }
      }
    } else if (si === "A") {
      // SI=A lines are paid under a non-OPPS fee schedule (MPFS/CLFS/DMEPOS), not
      // OPPS. The report inventories every SI=A line: the actionable subset is
      // priced BELOW the fee schedule (a revenue gap); lines at/above are logged
      // for review at $0. This mirrors the report's 203-line SI=A screen.
      // (clfs is 0 here: lab codes take the CLFS branch above, so the rate is MPFS.)
      const rate = Math.max(refNum(ref.mc_fee), refNum(ref.clfs));
      if (price > 0) {
        // Annualized: per-unit gap to the fee schedule times the line's R&U units;
        // count-only when units are unknown (a one-unit gap is not an annual figure).
        const c: MpfsCandidate = { kind: "sia", itemId: item.id, code, procNum: String(procNum), desc: item.charge_description, price, units: ruUnits(usageByCode, item), national: rate, setting: "nonfacility", comp: rvuComponents(ref, "nonfacility") };
        // A line with no fee-schedule amount on file is an inventory line, not a
        // priced comparison, so it does not wait on the locality.
        if (opts.mpfsCandidates && rate > 0) out.push(mpfsCandidateResult(c));
        else { const r = mpfsResultFor(c, rate); if (r) out.push(r); }
      }
    } else if (!CLINIC_VISIT_EM.has(normalizeHcpcs(code))) {
      // ── Markup over the Medicare Fee Schedule vs the 2.75x-3.25x band ──
      // The 2.75x-3.25x self-pay/commercial band is measured over the Medicare fee
      // schedule. For a hospital outpatient (facility) setting the FACILITY rate is
      // the correct basis, so prefer pf_fee (MPFS facility) and fall back to the
      // non-facility rate only when a facility rate isn't on file. Clinic-visit E/M
      // (99201–99215) is excluded entirely — it's paid under OPPS as G0463, not the
      // MPFS, and is handled by the SI=B / G0463 rule above.
      const facilityRate = refNum(ref.pf_fee);
      const rate = facilityRate > 0 ? facilityRate : refNum(ref.mc_fee);
      const setting = facilityRate > 0 ? "facility" : "nonfacility";
      // Professional-component (modifier 26) and technical-component (TC) lines
      // are priced against only a slice of the global fee schedule, so comparing
      // their price to the GLOBAL MC Fee Schedule wrongly reads them as
      // "underpriced." The reference has only the global fee, so exclude 26/TC
      // lines from the markup band (matches the report, which prices these off the
      // component fee and therefore does not flag them).
      const cdmMods = [item.modifier_1, item.modifier_2, item.modifier_3]
        .map((m) => (m || "").toString().trim().toUpperCase());
      const isComponentLine = cdmMods.includes("26") || cdmMods.includes("TC");
      // Anesthesia (00100–01999) is paid on base + time units, not a flat fee, so
      // the flat MPFS markup band doesn't apply.
      if (rate > 0 && price > 0 && !isComponentLine && !isAnesthesiaCode(code)) {
        // Repricing opportunity is volume-weighted (report methodology): a line
        // that was never billed carries $0 opportunity, so only flag below-band
        // lines that actually have R&U units.
        const cc = String(item.procedure_number ?? "").replace(/\.0+$/, "").trim();
        const uRow = usageByCode?.get(cc);
        const rawUnits = uRow ? (parseFloat(uRow.units) || 0) : 0;
        const c: MpfsCandidate = { kind: "markup", itemId: item.id, code, procNum: String(procNum), desc: item.charge_description, price, units: rawUnits, national: rate, setting, comp: rvuComponents(ref, setting) };
        if (opts.mpfsCandidates) out.push(mpfsCandidateResult(c));
        else { const r = mpfsResultFor(c, rate); if (r) out.push(r); }
      }
    }
  }

  // ── Step 10: Bilateral (Mod-50) 1.75x pricing ─────────────
  out.push(...runBilateralRules(items, DEFAULT_BILATERAL_MULTIPLIER, usageByCode));

  return out;
}

/**
 * Device-Procedure Crosswalk (Formula Library Step 2c). Two directions:
 *  Forward  — a device-dependent procedure CPT is in the CDM but the required
 *             device C-code(s) are not, so the 13X claim hard-rejects in I/OCE.
 *  Reverse  — a Rev Code 278 implantable-device line has no HCPCS/C-code mapped
 *             (orphaned device charge), classified by description keyword.
 */
export function runDeviceCrosswalkRules(items: any[]): RuleResult[] {
  const out: RuleResult[] = [];
  const present = new Set<string>();
  for (const it of items) {
    const c = normalizeHcpcs(it.hcpcs_cpt_code);
    if (c) present.add(c);
  }

  for (const item of items) {
    const procNum = item.procedure_number || item.id;
    const codeN = normalizeHcpcs(item.hcpcs_cpt_code);
    const rev = (item.revenue_code || "").replace(/\.0+$/, "").trim();
    const price = num(item.gross_charge);

    // ── Forward: device-dependent CPT missing required C-code(s) ──
    if (codeN) {
      const pd = getProcDevice(codeN);
      if (pd && pd.ccodes.length) {
        const have = pd.ccodes.filter((cc) => present.has(normalizeHcpcs(cc)));
        const satisfied = pd.logic === "OR" ? have.length >= 1 : have.length === pd.ccodes.length;
        if (!satisfied) {
          const missing = pd.ccodes.filter((cc) => !present.has(normalizeHcpcs(cc)));
          const join = pd.logic === "OR" ? " or " : " and ";
          out.push({
            rule_id: "2c.F", charge_item_id: item.id,
            title: `Device procedure ${pd.cpt} missing required C-code (${missing.join(pd.logic === "OR" ? "/" : "+")}) - ${procNum}`,
            description: `"${item.charge_description}" (${pd.cpt}, ${pd.family}) is a device-dependent procedure. CMS I/OCE hard-rejects 13X claims unless the device C-code(s) ${pd.ccodes.join(join)} appear on the claim. ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not present in the CDM.`,
            severity: "critical", category: "Device-Procedure Crosswalk",
            financial_impact: undefined, // claim-rejection risk (scope), not a dollar opportunity
            recommendation: `Add device C-code(s) ${missing.join(", ")} (Rev Code 278) so procedure ${pd.cpt} passes I/OCE editing.`,
          });
        }
      }
    }

    // ── Reverse: Rev 278 implantable-device line with no HCPCS/C-code ──
    if ((rev === "278" || rev === "0278") && !codeN) {
      const cat = classifyDevice(item.charge_description);
      const ctip = cat && cat.ccodes.length ? ` Typical C-code(s) for ${cat.category}: ${cat.ccodes.join(", ")}.` : "";
      out.push({
        rule_id: "2c.R", charge_item_id: item.id,
        title: `Rev 278 device line missing C-code${cat ? ` (${cat.category})` : ""} - ${procNum}`,
        description: `"${item.charge_description}" is an implantable-device charge (Rev Code 278) with no HCPCS/C-code mapped. Unmapped device charges can't tie to the device-dependent procedure and risk I/OCE rejection and lost cost-report (CCR) capture.${ctip}`,
        severity: "high", category: "Device-Procedure Crosswalk",
        financial_impact: undefined, // claim-rejection risk (scope), not a dollar opportunity
        recommendation: `Map the appropriate HCPCS C-code to this device line${cat && cat.cptFamily.length ? `, and confirm a primary procedure CPT (${cat.cptFamily.join(", ")}) is co-billed` : ""}.`,
      });
    }
  }
  return out;
}

// Default bilateral charge ratio: CMS pays bilateral surgery (indicator 1) at the
// lesser of charges or 150% of the fee schedule, so the bilateral CHARGE should
// sit near 150% of the unilateral charge. This is a pricing POLICY the review can
// override, not a hard CMS charge rule.
export const DEFAULT_BILATERAL_MULTIPLIER = 1.5;

/**
 * Bilateral pricing check. CMS pays bilateral surgery with indicator 1 at 150% of
 * the fee schedule (modifier 50, one unit), NOT 2.0x and NOT the 1.75x figure from
 * an earlier methodology. We do not carry the per-code bilateral indicator, so
 * rather than pairing arbitrary same-code lines (which produced false positives on
 * E/M visits, lab panels, etc.) this ONLY evaluates a code that actually has a
 * bilateral line — modifier 50 or a "bilateral" description — AND a unilateral
 * counterpart to compare it against. Codes that cannot be bilateral (anesthesia,
 * path/lab, E/M visits) are excluded outright. The expected bilateral-to-unilateral
 * ratio is a configurable pricing policy (`multiplier`, default 150%).
 */
function runBilateralRules(items: any[], multiplier: number = DEFAULT_BILATERAL_MULTIPLIER, usageByCode?: Map<string, any>): RuleResult[] {
  const out: RuleResult[] = [];
  const byCode = new Map<string, any[]>();

  for (const item of items) {
    const code = (item.hcpcs_cpt_code || "").trim();
    if (!code) continue;
    // Never-bilateral ranges: anesthesia (00100–01999), path/lab (80000–89999),
    // and E/M office/outpatient/other visits (99201–99499).
    const n = parseInt(normalizeHcpcs(code), 10);
    if (Number.isFinite(n) && ((n >= 100 && n <= 1999) || (n >= 80000 && n <= 89999) || (n >= 99201 && n <= 99499))) continue;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code)!.push(item);
  }

  const modsOf = (it: any) =>
    [it.modifier_1, it.modifier_2, it.modifier_3]
      .map((m) => (m || "").trim().toUpperCase())
      .filter(Boolean);
  const isBilat = (it: any) => modsOf(it).includes("50") || /\bBILAT(ERAL)?\b/i.test(it.charge_description || "");
  const isRT = (it: any) => modsOf(it).includes("RT") || /\b(RIGHT|RT)\b/i.test(it.charge_description || "");
  const isLT = (it: any) => modsOf(it).includes("LT") || /\b(LEFT|LT)\b/i.test(it.charge_description || "");
  const pct = Math.round(multiplier * 100);

  for (const [code, group] of byCode) {
    // Core guard: only codes actually billed bilaterally are in scope. A code with
    // no modifier-50/"bilateral" line is NOT a bilateral situation — two same-code
    // lines at different prices are the Pricing Consistency rule's job, not this.
    const bilatLines = group.filter(isBilat);
    if (bilatLines.length === 0) continue;

    // Unilateral base: prefer an RT/LT line; else any non-bilateral priced line.
    const unilateral = group.filter((it) => !isBilat(it) && num(it.gross_charge) > 0);
    const rtlt = unilateral.filter((it) => isRT(it) || isLT(it));
    const basePool = rtlt.length ? rtlt : unilateral;

    // Section B: bilateral line with no unilateral counterpart to validate against.
    if (basePool.length === 0) {
      const b = bilatLines[0];
      out.push({
        rule_id: "10.B", charge_item_id: b.id,
        title: `Bilateral line for ${code} has no unilateral counterpart - ${b.procedure_number || b.id}`,
        description: `Code ${code} has a bilateral (modifier 50 / "bilateral") line but no RT/LT or unilateral line in the CDM, so its price can't be validated against the ${pct}% bilateral rule.`,
        severity: "low", category: "Bilateral Pricing",
        recommendation: "Add the unilateral RT/LT line, or confirm this is a legitimately bilateral-only procedure (e.g., orbits, mastoids).",
      });
      continue;
    }

    let baseItem = basePool[0];
    for (const it of basePool) if (num(it.gross_charge) < num(baseItem.gross_charge)) baseItem = it;
    const basePrice = num(baseItem.gross_charge);
    if (basePrice <= 0) continue;
    const expected = basePrice * multiplier;

    for (const it of bilatLines) {
      const p = num(it.gross_charge);
      if (p <= 0) continue;
      const ratio = p / basePrice;
      const procNum = it.procedure_number || it.id;
      if (ratio > multiplier * 1.15) {
        // Overpriced (e.g. charged at 2x — the "double the unilateral" error).
        // Repricing DOWN is a risk to correct, NOT a positive revenue opportunity,
        // so it carries no financial_impact.
        out.push({
          rule_id: "10", charge_item_id: it.id,
          title: `Bilateral ${code} priced ${ratio.toFixed(2)}x unilateral (expected ${multiplier.toFixed(2)}x) - ${procNum}`,
          description: `Code ${code}: the bilateral line is $${p.toFixed(2)} = ${ratio.toFixed(2)}x the unilateral base $${basePrice.toFixed(2)}. Medicare pays bilateral (indicator 1) at ${pct}% of the fee schedule, so a charge well above ${multiplier.toFixed(2)}x the unilateral rate is an overpricing/consistency risk.`,
          severity: "medium", category: "Bilateral Pricing",
          financial_impact: undefined,
          recommendation: `Confirm the bilateral charge for ${code}; the expected level is ~$${expected.toFixed(2)} (${pct}% of the unilateral rate).`,
        });
      } else if (ratio < multiplier * 0.9) {
        // Annualized: per-unit gap to the expected bilateral price times the
        // bilateral line's R&U units; count-only when units are unknown.
        const bUnits = ruUnits(usageByCode, it);
        out.push({
          rule_id: "10", charge_item_id: it.id,
          title: `Bilateral ${code} priced ${ratio.toFixed(2)}x unilateral (below ${multiplier.toFixed(2)}x) - ${procNum}`,
          description: `Code ${code}: the bilateral line is $${p.toFixed(2)} = ${ratio.toFixed(2)}x the unilateral base $${basePrice.toFixed(2)}, below the ${pct}% bilateral level. Potential underpricing.`,
          severity: "low", category: "Bilateral Pricing",
          financial_impact: expected - p > 0 && bUnits > 0 ? (expected - p) * bUnits : undefined,
          recommendation: `Consider repricing the bilateral line toward ~$${expected.toFixed(2)} (${pct}% of the unilateral rate).`,
        });
      }
    }
  }

  return out;
}

/**
 * Coding-update rules (an expert consultant methodology):
 *  - Vaccine admin G-codes (Step 2b): a qualifying vaccine is in the CDM but its
 *    required admin G-code (G0008/G0009/G0010) is not — silent ~$12.44/admin gap.
 *  - New / recommended codes: 2026 MRI-safety codes (76014-76019) absent from CDM.
 *  - Multi rev code: the same HCPCS billed under more than one revenue code.
 */
export function runCodingUpdateRules(items: any[], usageByCode?: Map<string, any>): RuleResult[] {
  const out: RuleResult[] = [];
  const present = new Set<string>();
  const revsByCode = new Map<string, Set<string>>();
  let hasNeuroStim = false;
  for (const it of items) {
    const c = normalizeHcpcs(it.hcpcs_cpt_code);
    if (!c) continue;
    present.add(c);
    if (["63650", "63685", "64561", "64590"].includes(c)) hasNeuroStim = true;
    const rev3 = (it.revenue_code || "").replace(/\.0+$/, "").trim().substring(0, 3);
    if (rev3) {
      if (!revsByCode.has(c)) revsByCode.set(c, new Set());
      revsByCode.get(c)!.add(rev3);
    }
  }

  // Vaccine admin G-code gaps
  for (const item of items) {
    const code = normalizeHcpcs(item.hcpcs_cpt_code);
    if (!code) continue;
    const v = getVaccine(code);
    if (v && v.requiresG && /^G\d{4}$/.test(v.gcode) && !present.has(normalizeHcpcs(v.gcode))) {
      // Annualize the per-administration gap by actual volume. A line with no
      // billed administrations has no revenue gap, so it carries no dollar impact
      // (prevents a $0 / 0-unit vaccine line from showing a phantom ~$12 impact).
      const uv = usageByCode?.get(String(item.procedure_number ?? "").trim());
      const admins = uv ? num(uv.units) : 0;
      const impact = usageByCode ? (admins > 0 ? v.gap * admins : undefined) : (v.gap || undefined);
      out.push({
        rule_id: "2b", charge_item_id: item.id,
        title: `Vaccine ${code} missing admin G-code ${v.gcode} - ${item.procedure_number || item.id}`,
        description: `"${item.charge_description}" (${code}, ${v.vtype}) requires Medicare admin code ${v.gcode}, but ${v.gcode} is not in the CDM. 90471 pays without denying, so this is a silent ~$${v.gap.toFixed(2)}/administration revenue gap.${usageByCode ? (admins > 0 ? ` Across ${Math.round(admins).toLocaleString()} administrations that is ≈ $${(v.gap * admins).toLocaleString(undefined, { maximumFractionDigits: 0 })}.` : " No administrations billed in the period, so no current dollar impact.") : ""}`,
        severity: "medium", category: "Vaccine Admin Coding",
        financial_impact: impact,
        recommendation: `Add ${v.gcode} to the CDM and bill it (not 90471) for ${v.vtype} vaccine administrations.`,
      });
    }
  }

  // New / recommended codes absent from the CDM (once each)
  for (const nc of NEW_CODES) {
    if (!present.has(normalizeHcpcs(nc.code))) {
      out.push({
        rule_id: "NC", charge_item_id: items[0]?.id || "",
        title: `Recommended code ${nc.code} not in CDM (${nc.family})`,
        description: `${nc.code} (eff ${nc.effective}) — ${nc.desc} — is not in the CDM.${hasNeuroStim ? " Relevant: this facility bills neurostimulator procedures (63650/64561/64590), the population these MRI-safety codes apply to." : ""}`,
        severity: (nc.priority || "").toUpperCase() === "HIGH" ? "medium" : "low",
        category: "New / Recommended Codes",
        recommendation: `Add ${nc.code} to the CDM (priority: ${nc.priority || "review"}).`,
      });
    }
  }

  // Multi rev code: same HCPCS under more than one revenue code
  for (const [code, revs] of revsByCode) {
    if (revs.size > 1) {
      const it = items.find((x) => normalizeHcpcs(x.hcpcs_cpt_code) === code);
      out.push({
        rule_id: "M", charge_item_id: it?.id || "",
        title: `HCPCS ${code} billed under ${revs.size} revenue codes (${[...revs].join(", ")})`,
        description: `Code ${code} appears in the CDM under multiple revenue codes (${[...revs].join(", ")}). Inconsistent revenue-code assignment for one HCPCS can cause edits/denials and inconsistent payment.`,
        severity: "low", category: "Multi Rev Code",
        recommendation: "Confirm the correct revenue code for this HCPCS and consolidate, unless the multiple assignments are intentional (e.g., different departments).",
      });
    }
  }

  // Same service built twice in one department under different revenue codes (same HCPCS, same
  // description): one of the lines is on the wrong revenue code. Every line in the group is flagged.
  const normDesc = (d: any) => String(d ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const sameSvc = new Map<string, any[]>();
  for (const it of items) {
    const code = normalizeHcpcs(it.hcpcs_cpt_code);
    const rev = String(it.revenue_code ?? "").trim();
    if (!code || !rev || it.is_active === false) continue;
    const k = `${String(it.department ?? "").trim().toLowerCase()}|${code}|${normDesc(it.charge_description)}`;
    sameSvc.set(k, [...(sameSvc.get(k) || []), it]);
  }
  for (const group of sameSvc.values()) {
    const revs = [...new Set(group.map((x) => String(x.revenue_code).trim()))];
    if (revs.length < 2) continue;
    for (const it of group) {
      const others = group.filter((x) => x !== it).map((x) => `${x.procedure_number || x.id} (rev ${String(x.revenue_code).trim()})`);
      out.push({
        rule_id: "M.dept", charge_item_id: it.id,
        title: `Same service on ${revs.length} revenue codes in ${it.department || "one department"} - ${it.procedure_number || it.id}`,
        description: `"${it.charge_description}" (${normalizeHcpcs(it.hcpcs_cpt_code)}) is built in ${it.department || "the same department"} on revenue code ${String(it.revenue_code).trim()}, and again as ${others.join(", ")}. The same service in one department should carry one revenue code.`,
        severity: "medium", category: "Multi Rev Code",
        recommendation: "Keep the line on the correct revenue code for the department and inactivate or correct the other.",
      });
    }
  }

  return out;
}

// Known HCPCS billing-unit / multiplier traps (Formula Library Step 7). These
// codes are billed per a sub-unit, so the CDM HCPCS multiplier must be set or the
// line is massively under-billed. A9585 and J1885 are the common offenders.
const MULTIPLIER_CODES: Record<string, { mult: string; note: string }> = {
  A9585: { mult: "10", note: "Gadobutrol/Gadavist is billed per 0.1 mL — multiplier must be 10 (e.g., 1 mL = 10 units). Multiplier of 1 under-bills ~90% per scan." },
  J1885: { mult: "per 15 mg", note: "Ketorolac is billed per 15 mg — a 60 mg dose = 4 units. Multiplier of 1 under-bills 75%." },
};

/** Step 7 — HCPCS billing-unit / multiplier audit (curated known-issue codes). */
export function runMultiplierRules(items: any[]): RuleResult[] {
  const out: RuleResult[] = [];
  for (const item of items) {
    const code = normalizeHcpcs(item.hcpcs_cpt_code);
    if (!code) continue;
    const m = MULTIPLIER_CODES[code];
    if (m) {
      out.push({
        rule_id: "7", charge_item_id: item.id,
        title: `Verify HCPCS multiplier for ${code} (should be ${m.mult}) - ${item.procedure_number || item.id}`,
        description: `"${item.charge_description}" (${code}) is a sub-unit-billed drug. ${m.note}`,
        severity: "high", category: "Billing Unit / Multiplier",
        // Count-only (output contract): the multiplier is unverified, so the line's
        // full gross charge is not a defensible dollar figure. It used to book
        // gross_charge as the opportunity.
        financial_impact: undefined,
        recommendation: `Confirm the CDM HCPCS multiplier/units for ${code} (${m.mult}) so the full dose is billed.`,
      });
    }
  }
  return out;
}

// Codes handled via the separate hardcoded modifier-build list (CDM Review
// Dictionary: 93 Radiology-Modifier + 21 Other-Modifier codes). Excluded from the
// scripted Missing-Modifier flag per the methodology (Step 13).
const MODIFIER_HARDCODE_EXCLUDE = new Set<string>([
  "70030","70120","70130","70328","71100","71101","73000","73010","73020","73030","73040","73060","73070","73080","73085","73090","73092","73100","73110","73115","73120","73130","73140","73200","73201","73202","73206","73218","73219","73220","73221","73222","73223","73225","73501","73502","73503","73525","73551","73552","73560","73562","73564","73580","73590","73592","73600","73610","73615","73620","73630","73650","73660","73700","73701","73702","73706","73718","73719","73720","73721","73722","73723","73725","74470","74485","74742","75716","75741","75746","75756","75801","75805","75820","75831","75840","76510","76511","76512","76529","76641","76642","76881","76882","76883","76885","76886","77046","77048","77053","77054","77061","77065","92020","92230","92311","92313","92315","92317","92325","92326","93882","93926","93931","93971","93979","93990","95860","95866","95867","95870","95885","95886","95905",
]);

/**
 * Missing Modifier (Step 13): the R&U shows a modifier was ACTUALLY BILLED, but
 * the CDM line carries none. Excludes the hardcode-eligible codes above (handled
 * via a separate modifier-build list). Needs R&U with a billed-modifier column.
 */
export function runModifierRules(items: any[], usageByCode: Map<string, any>): RuleResult[] {
  const out: RuleResult[] = [];
  for (const item of items) {
    const cc = String(item.procedure_number ?? "").trim();
    if (!cc) continue;
    const u = usageByCode.get(cc);
    const billedMod = (u?.modifier ?? "").toString().trim().toUpperCase();
    if (!billedMod) continue; // nothing billed to compare against
    const cdmMods = [item.modifier_1, item.modifier_2, item.modifier_3]
      .map((m) => (m || "").toString().trim()).filter(Boolean);
    if (cdmMods.length > 0) continue; // CDM already carries a modifier
    const hcpcsRaw = (item.hcpcs_cpt_code || "").toString().trim().toUpperCase();
    if (MODIFIER_HARDCODE_EXCLUDE.has(hcpcsRaw) || MODIFIER_HARDCODE_EXCLUDE.has(normalizeHcpcs(item.hcpcs_cpt_code))) continue;
    out.push({
      rule_id: "13", charge_item_id: item.id,
      title: `CDM line missing modifier ${billedMod} billed in R&U - ${cc}`,
      description: `"${item.charge_description}" was billed with modifier ${billedMod} in the utilization data, but the CDM line has no modifier. The CDM should carry the modifier so claims build and price correctly.`,
      severity: "high", category: "Missing Modifier",
      // Compliance / build-correctness flag, not a pricing gap. Do NOT assign a
      // dollar impact: a missing modifier does not by itself over- or under-bill,
      // and counting full R&U gross per line massively overstates total exposure.
      financial_impact: undefined,
      recommendation: `Add modifier ${billedMod} to the CDM line, or confirm it is applied downstream in the billing system.`,
    });
  }
  return out;
}

/**
 * Internal pricing consistency: the same CPT/HCPCS code priced differently across
 * CDM lines within the hospital. Broader than rule 3.2 (which is revenue-code
 * scoped and only fires above a 3x spread) — this looks at the code across the
 * whole CDM and flags any material spread. One finding per code.
 */
export function runInternalPricingRules(items: any[]): RuleResult[] {
  const out: RuleResult[] = [];
  const byCode = new Map<string, any[]>();
  for (const item of items) {
    const code = normalizeHcpcs(item.hcpcs_cpt_code);
    if (!code) continue;
    (byCode.get(code) || byCode.set(code, []).get(code)!).push(item);
  }
  for (const [code, group] of byCode) {
    if (group.length < 2) continue;
    // Bilateral (modifier 50) lines are priced off the unilateral rate on purpose; the bilateral rule owns them.
    const priced = group
      .filter((g) => ![g.modifier_1, g.modifier_2, g.modifier_3].some((m) => String(m || "").trim() === "50"))
      .map((g) => ({ item: g, price: num(g.gross_charge) || 0 }))
      .filter((g) => g.price > 0);
    if (priced.length < 2) continue;
    const prices = priced.map((p) => p.price);
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    // Ignore trivial rounding differences; flag a real spread (>5%).
    if (minP <= 0 || maxP / minP - 1 <= 0.08) continue;
    const distinct = new Set(prices.map((p) => p.toFixed(2))).size;
    const top = priced.reduce((a, b) => (b.price > a.price ? b : a));
    out.push({
      rule_id: "3.2b", charge_item_id: top.item.id,
      title: `Same code ${code} priced ${distinct} different ways ($${minP.toFixed(2)}–$${maxP.toFixed(2)})`,
      description: `CPT/HCPCS ${code} appears on ${group.length} CDM lines at ${distinct} distinct prices, from $${minP.toFixed(2)} to $${maxP.toFixed(2)} (${((maxP / minP - 1) * 100).toFixed(0)}% spread). The same code should carry a consistent price across the chargemaster unless the units differ.`,
      severity: "medium", category: "Pricing Consistency",
      // A price SPREAD is a consistency defect to resolve, not a dollar opportunity
      // to bank — leaving it out of financial_impact keeps it from inflating totals.
      financial_impact: undefined,
      recommendation: `Align the price for ${code} across all lines, or confirm the differences reflect legitimate unit/setting variation.`,
    });
  }
  return out;
}

/**
 * RVU / volume analysis: CPT/HCPCS codes with low or no billed volume in the R&U.
 * These are candidates to retire or review — a maintained CDM line that is never
 * (or rarely) billed adds risk without revenue. Threshold is set at intake.
 */
export function runRvuRules(items: any[], usageByCode: Map<string, any>, lowVolumeThreshold: number): RuleResult[] {
  const out: RuleResult[] = [];
  const thr = Number.isFinite(lowVolumeThreshold) && lowVolumeThreshold >= 0 ? lowVolumeThreshold : 10;
  for (const item of items) {
    const code = (item.hcpcs_cpt_code || "").toString().trim();
    if (!code) continue; // volume analysis is code-level
    const cc = String(item.procedure_number ?? "").trim();
    const u = cc ? usageByCode.get(cc) : undefined;
    const units = u ? (num(u.units) ?? 0) : 0;
    if (units > thr) continue; // adequately used
    const noVolume = units <= 0;
    out.push({
      rule_id: noVolume ? "RVU.0" : "RVU.low", charge_item_id: item.id,
      title: `${noVolume ? "No" : "Low"} volume for ${code} (${units} unit${units === 1 ? "" : "s"}) - ${cc || item.id}`,
      description: `"${item.charge_description}" (${code}) was billed ${units} unit${units === 1 ? "" : "s"} in the utilization period${noVolume ? ", so it is carried in the CDM but never billed" : `, below the low-volume threshold of ${thr}`}. Low/no-volume lines are candidates to retire, consolidate, or confirm they are still needed.`,
      severity: noVolume ? "low" : "info", category: "RVU / Low Volume",
      // Volume/cleanup flag, not a pricing gap — no dollar impact so it does not
      // inflate the estimated-opportunity total.
      financial_impact: undefined,
      recommendation: noVolume
        ? `Confirm ${code} is still offered. If not, retire the line to reduce CDM maintenance risk.`
        : `Review whether ${code} should stay active given its low volume (${units} vs threshold ${thr}).`,
    });
  }
  return out;
}

function normalizeNdc(v: any): string { const d = String(v ?? "").replace(/\D/g, ""); if (!d) return ""; return d.length <= 11 ? d.padStart(11, "0") : d; }

// Parse a dosage/unit string ("per 0.25 mg", "10 MG", "1 ea") → amount + unit + dimension.
function unitDim(u: string): string {
  const s = u.toLowerCase();
  if (/\b(mg|g|gram|mcg|microgram)\b/.test(s)) return "mass";
  if (/\b(ml|milliliter|l|liter|cc)\b/.test(s)) return "volume";
  if (/\b(iu|i\.u\.)\b/.test(s)) return "iu";
  if (/\b(ea|each|vial|dose|unit|tablet|capsule|billing unit)\b/.test(s)) return "count";
  return "";
}
function parseDosage(s: any): { amt: number; unit: string; dim: string } {
  const str = String(s ?? "").trim();
  const m = str.match(/([\d.]+)\s*([a-zA-Z.]+)/);
  const amt = m ? parseFloat(m[1]) : 0;
  const unit = m ? m[2] : str.replace(/per|each/gi, "").trim();
  return { amt: isNaN(amt) ? 0 : amt, unit, dim: unitDim(str || unit) };
}

// Within-dimension unit conversion (Formula Library Step 7). Mass factors are
// "mg per 1 unit" (MG=1, G/GM=1000, MCG=0.001); volume factors are "mL per 1
// unit" (ML/CC=1, L=1000). Converting BEFORE computing units-per-vial is the
// step Step 7 flags as most likely to produce wrong answers if skipped.
const MASS_PER_UNIT: Record<string, number> = { mg: 1, milligram: 1, milligrams: 1, g: 1000, gm: 1000, gram: 1000, grams: 1000, mcg: 0.001, microgram: 0.001, micrograms: 0.001, ug: 0.001 };
const VOL_PER_UNIT: Record<string, number> = { ml: 1, milliliter: 1, milliliters: 1, cc: 1, l: 1000, liter: 1000, liters: 1000 };
function unitScale(unitRaw: any): { dim: string; factor: number } | null {
  const u = String(unitRaw ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (!u) return null;
  if (u in MASS_PER_UNIT) return { dim: "mass", factor: MASS_PER_UNIT[u] };
  if (u in VOL_PER_UNIT) return { dim: "volume", factor: VOL_PER_UNIT[u] };
  if (u === "iu") return { dim: "iu", factor: 1 };
  if (/^(ea|each|unit|units|u|vial|vials|dose|doses|tab|tablet|tablets|cap|capsule|capsules)$/.test(u)) return { dim: "count", factor: 1 };
  return null;
}

/**
 * Formulary rules (need an imported formulary + R&U):
 *  - Inactive Formulary: drug is INACTIVE in the formulary but still has billing
 *    activity (R&U units > 0) — formulary/CDM out of sync.
 *  - Pharmacy NDC Mismatch: the CDM's NDC differs from the formulary's NDC.
 */
export function runFormularyRules(items: any[], formularyByCode: Map<string, any>, usageByCode: Map<string, any>, opts: { drugCandidates?: boolean } = {}): RuleResult[] {
  const out: RuleResult[] = [];
  for (const item of items) {
    const code = String(item.procedure_number ?? "").trim();
    if (!code) continue;
    const fm = formularyByCode.get(code);
    if (!fm) continue;
    const u = usageByCode.get(code);
    const billedUnits = u ? num(u.units) : 0;
    const gross = u ? num(u.gross) : num(item.gross_charge);

    if (/INACT/i.test(fm.status || "") && billedUnits > 0) {
      out.push({
        rule_id: "INF", charge_item_id: item.id,
        title: `Inactive formulary drug still billed - ${code}`,
        description: `"${item.charge_description}" (${fm.drug_name || code}) is marked INACTIVE in the formulary but had ${Math.round(billedUnits).toLocaleString()} billed units in the R&U period. The formulary and CDM are out of sync.`,
        severity: "high", category: "Inactive Formulary",
        financial_impact: gross || undefined,
        recommendation: "Inactivate the CDM line, or reactivate the formulary item if the drug is still stocked and dispensed.",
      });
    }
    const cdmN = normalizeNdc(item.ndc_code), fmN = normalizeNdc(fm.ndc);
    if (cdmN && fmN && cdmN !== fmN) {
      out.push({
        rule_id: "NDC", charge_item_id: item.id,
        title: `CDM NDC differs from formulary NDC - ${code}`,
        description: `"${item.charge_description}" has CDM NDC ${item.ndc_code} but the formulary lists NDC ${fm.ndc}${fm.drug_name ? ` (${fm.drug_name})` : ""}. Mismatched NDCs cause claim and pricing errors.`,
        severity: "medium", category: "Pharmacy NDC Mismatch",
        // Count-only data-quality finding (output contract): a mismatched NDC is a
        // claim-error risk, not lost revenue equal to the line's whole R&U gross.
        financial_impact: undefined,
        recommendation: "Reconcile the CDM NDC with the formulary's NDC of record.",
      });
    }

    // ── Billing-unit / UOM (Formula Library Step 7) ──
    // Split the HCPCS billing unit into value+unit, convert the formulary package
    // to the SAME unit before dividing, then flag only where the CDM is priced
    // per vial (units/vial > 1) at >=10x ASP. Overbilling is realized R&U dollars,
    // not gross exposure. Incompatible/blank units route to the UOM Mismatch flag.
    const ref = getReference(item.hcpcs_cpt_code);
    const asp = ref ? refNum(ref.asp) : 0;
    const price = num(item.gross_charge);
    if (asp > 0 && price > 0 && ref?.dosage) {
      const dose = parseDosage(ref.dosage);
      const buScale = unitScale(dose.unit);
      const pkgAmt = num(fm.pkg_amt);
      const pkgScale = unitScale(fm.pkg_unit);
      const ratio = price / asp;
      const billed = u ? num(u.units) : 0;
      const grossRU = u ? num(u.gross) : 0;

      if (!(dose.amt > 0) || !buScale || !(pkgAmt > 0) || !pkgScale) {
        // MISSING DATA (e.g. "Per Dose" viscosupplements, or blank package) — can't
        // validate the billing unit; route to UOM Mismatch (Section B).
        out.push({
          rule_id: "UOM", charge_item_id: item.id,
          title: `Pharmacy billing unit needs pharmacy input - ${code}`,
          description: `"${item.charge_description}" can't be unit-validated: HCPCS billing unit "${ref.dosage}" or the formulary package (${fm.pkg_amt ?? "—"} ${fm.pkg_unit ?? "—"}) is blank or non-numeric. Confirm whether the drug is correctly billed on this basis.`,
          severity: "medium", category: "Pharmacy UOM Mismatch",
          // Needs-pharmacy-input data-quality flag, not a dollar opportunity — the
          // line gross is review scope, not recoverable. (Attaching gross here let a
          // single expensive drug line dominate the whole review's impact total.)
          financial_impact: undefined,
          recommendation: "Have pharmacy confirm the billing unit and package size so the per-unit price can be validated.",
        });
      } else if (buScale.dim !== pkgScale.dim) {
        // INCOMPATIBLE dimensions (mass vs volume, mass vs count, count vs IU) —
        // needs the drug's concentration; route to UOM Mismatch (Section A).
        out.push({
          rule_id: "UOM", charge_item_id: item.id,
          title: `Pharmacy UOM mismatch - ${code} (${dose.unit} vs ${fm.pkg_unit})`,
          description: `"${item.charge_description}" bills per ${ref.dosage} (${buScale.dim}) but the formulary package is in ${fm.pkg_unit} (${pkgScale.dim}). These units are dimensionally incompatible, so per-unit pricing can't be validated without the drug's concentration.`,
          severity: "high", category: "Pharmacy UOM Mismatch",
          // Needs-pharmacy-input data-quality flag, not a dollar opportunity — the
          // line gross is review scope, not recoverable.
          financial_impact: undefined,
          recommendation: "Have pharmacy supply the concentration / units-per-vial so the billing-unit price can be validated.",
        });
      } else {
        // Same dimension: convert both to a common base, then units/vial.
        const converted = buScale.factor !== pkgScale.factor;
        const buBase = dose.amt * buScale.factor;
        const pkgBase = pkgAmt * pkgScale.factor;
        const unitsPerVial = buBase > 0 ? pkgBase / buBase : 0;
        const correctPerUnit = unitsPerVial > 0 ? price / unitsPerVial : 0;
        // Flag every line priced >=8x the ASP limit (our pharmacy pricing-integrity
        // threshold). Real overbilling dollars are booked only when
        // the CDM is priced per vial (units/vial > 1); a units/vial ~= 1 line at
        // high ratio is a per-unit markup question, so it flags at $0 impact.
        if (ratio >= (opts.drugCandidates ? 8 * MIN_DRUG_BASIS_FACTOR : 8)) {
          const perVial = unitsPerVial > 1;
          const estOver = perVial && billed > 0 ? Math.max(grossRU - billed * correctPerUnit, 0) : (perVial ? undefined : 0);
          out.push({
            payload: { drug: { ratio, threshold: 8, strict: false, limit: asp, si: String(ref.si || "").trim() } },
            rule_id: "PBU", charge_item_id: item.id,
            title: `Pharmacy price ${ratio.toFixed(0)}x ASP - ${code}`,
            description: perVial
              ? `"${item.charge_description}" is priced $${price.toFixed(2)} vs an ASP limit of $${asp.toFixed(2)} per ${ref.dosage} (${ratio.toFixed(0)}x). The package is ${pkgAmt} ${fm.pkg_unit}${converted ? ` (unit-converted)` : ""} = ~${Math.round(unitsPerVial)} billing units/vial, so the correct price is ≈ $${correctPerUnit.toFixed(4)}/unit. The CDM looks priced per vial while Medicare reimburses per billing unit.${billed > 0 ? ` R&U ${Math.round(billed).toLocaleString()} units → rough overbilling estimate $${(estOver || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} (unverified; not counted in the dollar totals).` : " Import R&U to quantify overbilling."}`
              : `"${item.charge_description}" is priced $${price.toFixed(2)} = ${ratio.toFixed(0)}x the ASP limit of $${asp.toFixed(2)} per ${ref.dosage}. It bills per single unit (no per-vial error), but the markup over ASP is high — confirm the price is defensible.`,
            severity: ratio > 40 ? "critical" : "high", category: "Pharmacy Billing Unit",
            // Count-only (output contract). The overbilling estimate mixes units
            // (R&U gross vs billed units x a per-billing-unit price derived from a
            // per-vial CDM price) and, as an OVERbilling figure, is not revenue to
            // gain; on the golden data it alone was ~$397k of the net headline.
            // The estimate stays in the description for the analyst.
            financial_impact: undefined,
            recommendation: perVial
              ? `Reprice to the per-billing-unit basis (~$${correctPerUnit.toFixed(4)}/unit).`
              : `Review the price of ${code} against the ASP acquisition cost + markup policy.`,
          });
        }
      }
    }
  }
  return out;
}

interface ShoppableService { n: number; desc: string; codes: string[]; category: string; }

/**
 * Price Transparency — 70 CMS-specified shoppable services (45 CFR §180).
 * CDM-layer check only: is each service present in the CDM and priced?
 *  - present + priced  -> compliant (no flag)
 *  - present + $0       -> "in CDM, not priced" (catches e.g. 93000 ECG)
 *  - absent            -> "not in CDM" (confirm offered, or add). DRG/inpatient
 *    services have no outpatient HCPCS and are noted as inpatient.
 */
export function runPriceTransparencyRules(items: any[]): RuleResult[] {
  const out: RuleResult[] = [];
  const priceByCode = new Map<string, number>();
  for (const it of items) {
    const c = normalizeHcpcs(it.hcpcs_cpt_code);
    if (!c) continue;
    const p = num(it.gross_charge);
    if (p > (priceByCode.get(c) ?? -1)) priceByCode.set(c, p);
  }
  const firstId = items[0]?.id || "";
  for (const s of (ptData.shoppableServices as ShoppableService[])) {
    const codes = s.codes.map((c) => normalizeHcpcs(c)).filter(Boolean);
    if (codes.length === 0) {
      out.push({
        rule_id: "PT.drg", charge_item_id: firstId,
        title: `Shoppable service not in CDM (inpatient/DRG) - ${s.desc}`,
        description: `CMS shoppable service "${s.desc}" is DRG/inpatient-based and won't appear in an outpatient CDM. Confirm coverage via the inpatient DRG table for price-transparency compliance.`,
        severity: "low", category: "Price Transparency (Shoppable Services)",
        recommendation: "Confirm this DRG-based shoppable service is published in the inpatient price-transparency file.",
      });
      continue;
    }
    const presentCodes = codes.filter((c) => priceByCode.has(c));
    if (presentCodes.length === 0) {
      out.push({
        rule_id: "PT.missing", charge_item_id: firstId,
        title: `Shoppable service not in CDM - ${s.codes.join("/")} - ${s.desc}`,
        description: `CMS-required shoppable service "${s.desc}" (${s.codes.join("/")}) is not in the CDM. Either the service isn't offered (document as "not offered") or the HCPCS needs to be added for price-transparency compliance.`,
        severity: "medium", category: "Price Transparency (Shoppable Services)",
        recommendation: `Confirm whether this service is offered; if so, add ${s.codes.join("/")} to the CDM with a price.`,
      });
      continue;
    }
    const maxPrice = Math.max(...presentCodes.map((c) => priceByCode.get(c) || 0));
    if (maxPrice <= 0) {
      const it = items.find((x) => presentCodes.includes(normalizeHcpcs(x.hcpcs_cpt_code)));
      out.push({
        rule_id: "PT.unpriced", charge_item_id: it?.id || firstId,
        title: `Shoppable service in CDM but unpriced - ${s.codes.join("/")} - ${s.desc}`,
        description: `CMS shoppable service "${s.desc}" (${s.codes.join("/")}) is in the CDM with a $0 price. Required shoppable services must carry a price for transparency compliance.`,
        severity: "high", category: "Price Transparency (Shoppable Services)",
        recommendation: `Assign a price to ${s.codes.join("/")} immediately (no client input needed).`,
      });
    }
  }
  return out;
}

// ─── Peer Pricing Benchmark (Tier 0) ─────────────────────────
// Compares each priced CDM line's gross charge to what other OPPS hospitals
// actually charge for the same HCPCS (CMS Geography-and-Service average
// submitted charge). Flags lines priced well below peers (revenue left on the
// table) and lines priced far above peers (price-transparency / PR / payer
// risk). `state` is an optional 2-letter code to benchmark against the client's
// own state instead of the national average.
//
// Thresholds are deliberately conservative so the flag list stays actionable:
//   below  75% of peer avg  → revenue opportunity
//   above 300% of peer avg  → over-market risk
// Both are configurable here.
const BM_LOW = 0.70;   // client charge below this fraction of peer avg = underpriced
const BM_HIGH = 2.5;   // client charge above this multiple of peer avg = over-market

export function runBenchmarkRules(items: any[], state?: string | null, formularyCodes?: Set<string> | null): RuleResult[] {
  const out: RuleResult[] = [];
  for (const item of items) {
    const price = num(item.gross_charge);
    if (price <= 0) continue;
    // Pharmacy lines aren't comparable to peers on gross charge (formularies
    // differ), so keep them out of the CMS peer benchmark.
    if (isPharmacyLine(item, formularyCodes)) continue;
    const code = (item.hcpcs_cpt_code || "").trim();
    if (!code) continue;
    // Anesthesia is base+time priced, not a flat gross comparable to peers.
    if (isAnesthesiaCode(code)) continue;

    const bench = getBenchmark(code, state);
    if (!bench || bench.chg <= 0) continue;
    // CMS suppresses cells with <11 services; skip thin samples if present.
    if (bench.srvcs != null && bench.srvcs < 11) continue;

    const procNum = item.procedure_number || item.id;
    const ratio = price / bench.chg;
    const geoLabel = bench.level === "state" ? `${bench.geo} hospitals` : "hospitals nationally";
    const peer = `$${bench.chg.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
    const pctOfPeer = Math.round(ratio * 100);

    if (ratio < BM_LOW) {
      const gap = bench.chg - price;
      out.push({
        rule_id: "BM.low", charge_item_id: item.id,
        title: `Priced below market — ${code} at ${pctOfPeer}% of peer average - ${procNum}`,
        description: `"${item.charge_description}" (${code}) is priced at $${price.toLocaleString(undefined, { maximumFractionDigits: 0 })}, only ${pctOfPeer}% of the ${peer} average submitted charge for ${geoLabel} (CMS OPPS data) — a per-line gap of $${gap.toLocaleString(undefined, { maximumFractionDigits: 0 })}. This is a pricing-policy judgment, not recoverable Medicare/APC/contracted revenue (those pay a fixed rate regardless of the charge), so it carries a count and a per-line gap rather than a gross-dollar total.`,
        severity: ratio < 0.5 ? "high" : "medium",
        category: "Pricing Benchmark (Peer Comparison)",
        // Judgment / pricing-policy finding (per the output contract): no gross-dollar
        // headline. The submitted-charge peer average is a gross charge, so the gap
        // would wildly overstate recoverable revenue.
        financial_impact: undefined,
        recommendation: `Review whether the charge for ${code} should be raised toward the market rate (peer average ${peer}); real uplift applies only to charge-based (percent-of-charge / self-pay) volume.`,
      });
    } else if (ratio > BM_HIGH) {
      out.push({
        rule_id: "BM.high", charge_item_id: item.id,
        title: `Priced far above market — ${code} at ${pctOfPeer}% of peer average - ${procNum}`,
        description: `"${item.charge_description}" (${code}) is priced at $${price.toLocaleString(undefined, { maximumFractionDigits: 0 })}, ${(ratio).toFixed(1)}× the ${peer} average submitted charge for ${geoLabel} (CMS OPPS data). Outlier gross charges draw patient complaints, media attention, and payer scrutiny under price-transparency rules.`,
        severity: ratio > 5 ? "high" : "medium",
        category: "Pricing Benchmark (Peer Comparison)",
        recommendation: `Confirm the charge for ${code} is intentional and defensible relative to peers (${peer} average). Consider aligning toward market unless there is a documented justification.`,
      });
    }
  }
  return out;
}
