import { DEFAULT_COMPLIANCE_TIERS, isComplianceTier, type ComplianceTier } from "@/lib/compliance-tiers";
// ─── Rule thresholds (adjustable) ────────────────────────────
// Build guide 3.2: every threshold the register does not fix is a default that
// can be changed per client, never hard-coded in a rule. Rules read them from
// here; a client's overrides live in organizations.settings.rule_thresholds and
// are merged over the defaults by thresholdsFrom().

export interface RuleThresholds {
  /** HY-9: low volume = below this share of the department median volume of similar lines. */
  lowVolumeShare: number;
  /** HY-11: a price older than this many months is stale. */
  stalePriceMonths: number;
  /** HY-12: drug price floor = Medicare ASP payment limit (already ASP + 6%) x this factor. */
  aspFloorFactor: number;
  /** HY-12: optional upper review band, as a multiple of the payment limit (null = none). */
  aspUpperBand: number | null;
  /** HY-13: flag a charge this far above or below the peer average (0.20 = 20%). */
  peerFlagBand: number;
  /** HY-13: watch band (reported as information). */
  peerWatchBand: number;
  /** HY-15: flag codes that terminate within this many days after the extract date. */
  terminatingWindowDays: number;
  /** HY-16 / HY-17: number of leading charge-code digits that identify the department. */
  chargePrefixLength: number;
  /** X1 / X2: minimum visits before a level mix is compared. */
  levelMinVisits: number;
  /** CR-1: flag a line paid more than this share below the contract rate. */
  contractVarianceTolerance: number;
  /** CR-2: department cost-to-charge ratio band, as multiples of the hospital median. */
  ccrHighMultiple: number;
  ccrLowMultiple: number;
  /** TP-1: timed therapy units per patient per day. */
  therapyUnitsPerDay: number;
  /** TP-2: KX threshold by calendar year (PT and SLP combined; OT separate). */
  kxThresholdByYear: Record<string, number>;
  /** BL-1: median days from service to charge entry, with at least this many encounters. */
  chargeLagDays: number;
  chargeLagMinEncounters: number;
  /** BL-2: outpatient service-to-bill median days, inpatient discharge-to-bill days. */
  serviceToBillDays: number;
  dischargeToBillDays: number;
  /** IP-1: days before an inpatient admission inside the payment window. */
  paymentWindowDays: number;
  /** DN-1: denial rate by department and root cause, with a minimum line count. */
  denialRate: number;
  denialMinLines: number;
  /** DN-2: front-end denials per payer and CARC. */
  frontEndDenialClaims: number;
  /** NT-1 Part B: flag a New Technology, pass-through or Category III code paid below this share of the Addendum B rate x units. */
  ntPaidFloor: number;
  /** #15 floor vs the fee schedule (U; CLFS for laboratory): below this multiple is underpriced. 1 = the fee schedule itself. MK.high: far above the ceiling. */
  markupFloor: number;
  markupCeiling: number;
  /** Optional client markup target (not part of #15), off by default (null): a line at or above the #15 floor but below this multiple is listed as below target. */
  markupTarget: number | null;
  /** Optional laboratory markup target over CLFS (not part of #15), off by default (null). */
  labMarkupTarget: number | null;
  /** HY-11: the as-of date a price date is measured against (yyyy-mm-dd). Null = the run date. */
  priceAsOfDate: string | null;
  /** PF-2 / PC-7: minimum office visits for a provider, and the level-5 share gap over peers (0.25 = 25 points). */
  proLevelMinVisits: number;
  proLevelGapPts: number;
  /** PF-1: a professional charge above this multiple of the Medicare amount is reported (below 1x always is). */
  proFeeCeiling: number;
  /** X4: national colonoscopy therapeutic-to-diagnostic ratio, and the share of it below which a facility is flagged. */
  colonTxDxNational: number;
  levelRatioFloor: number;
  /** #35: share of a panel's components billed separately (with no panel code) that is reported. */
  panelComponentShare: number;
  /** JW-1: payer classes checked for JW / JZ (Medicare Part B by default; Medicare Advantage and others are set by payer). */
  jw1Payers: string[];
  /** HY-4 / HY-5: OR misc lines at or above this annual billed charge (R&U) are high priority; lower ones stay listed as lower priority. */
  miscPriorityCharges: number;
  /** CC-10: minimum procedures in a department before the follow-on rate is tested; below the normal volume it is low volume (review). */
  cc10MinProcedures: number;
  cc10NormalProcedures: number;
  /** Client report next step: remediation when at least this share of the dollars sits in pricing and charge capture. */
  nextStepPricingShare: number;
  /** Client report next step: full diagnostic when denials hold at least this share of the dollars found. */
  nextStepDenialDollarShare: number;
  /** ... or at least this share of the client findings (0 = not used). */
  nextStepDenialFindingShare: number;
  /** Client report next step: the materiality line in counted dollars. Remediation needs pricing and charge
   *  capture dollars at or above it; the annual review applies only below it. */
  nextStepMateriality: number;
  /** Client report next step: full diagnostic also when proven denial dollars reach this amount. */
  nextStepProvenDenialDollars: number;
  /** Client report next step: compliance tier by register ID (only rules moved from the default tier). */
  complianceTiers: Record<string, ComplianceTier>;
  /** Client report: review fee credit toward a follow-on engagement (share of the fee) and its window in months. */
  feeCreditShare: number;
  feeCreditMonths: number;
  /** Client report department: off (default) = the Department column on the CDM line; on = the GL file's
   *  department for the charge-code prefix (for clients whose charge numbering carries the department). */
  departmentFromPrefix: boolean;
}

export const DEFAULT_THRESHOLDS: RuleThresholds = {
  lowVolumeShare: 0.25,
  stalePriceMonths: 12,
  aspFloorFactor: 1,
  aspUpperBand: null,
  peerFlagBand: 0.2,
  peerWatchBand: 0.1,
  terminatingWindowDays: 90,
  chargePrefixLength: 4,
  levelMinVisits: 100,
  contractVarianceTolerance: 0.15,
  ccrHighMultiple: 1.5,
  ccrLowMultiple: 0.5,
  therapyUnitsPerDay: 8,
  kxThresholdByYear: { "2026": 2480, "2027": 2540 },
  chargeLagDays: 3,
  chargeLagMinEncounters: 10,
  serviceToBillDays: 7,
  dischargeToBillDays: 5,
  paymentWindowDays: 3,
  denialRate: 0.05,
  denialMinLines: 20,
  frontEndDenialClaims: 3,
  ntPaidFloor: 0.5,
  markupFloor: 1,
  markupCeiling: 4.5,
  markupTarget: null,
  labMarkupTarget: null,
  priceAsOfDate: null,
  proLevelMinVisits: 20,
  proLevelGapPts: 0.25,
  proFeeCeiling: 10,
  colonTxDxNational: 6.4,
  levelRatioFloor: 0.5,
  panelComponentShare: 0.6,
  jw1Payers: ["medicare"],
  miscPriorityCharges: 5000,
  cc10MinProcedures: 5,
  cc10NormalProcedures: 10,
  nextStepPricingShare: 0.5,
  nextStepDenialDollarShare: 0.25,
  nextStepDenialFindingShare: 0,
  nextStepMateriality: 100000,
  nextStepProvenDenialDollars: 100000,
  complianceTiers: {},
  feeCreditShare: 0.5,
  feeCreditMonths: 12,
  departmentFromPrefix: false,
};

/** Labels for the Client settings page (key, label, unit hint). */
export const THRESHOLD_LABELS: { key: keyof RuleThresholds; rule: string; label: string; unit: "share" | "number" | "days" | "months" }[] = [
  { key: "lowVolumeShare", rule: "HY-9", label: "Low volume: share of the department median", unit: "share" },
  { key: "stalePriceMonths", rule: "HY-11", label: "Stale price after", unit: "months" },
  { key: "aspFloorFactor", rule: "HY-12", label: "Drug price floor: multiple of the ASP payment limit", unit: "number" },
  { key: "peerFlagBand", rule: "HY-13", label: "Peer price band (flag)", unit: "share" },
  { key: "peerWatchBand", rule: "HY-13", label: "Peer price band (watch)", unit: "share" },
  { key: "terminatingWindowDays", rule: "HY-15", label: "Codes terminating within", unit: "days" },
  { key: "chargePrefixLength", rule: "HY-16, HY-17", label: "Charge-code department prefix length", unit: "number" },
  { key: "levelMinVisits", rule: "X1, X2", label: "Minimum visits for a level mix", unit: "number" },
  { key: "contractVarianceTolerance", rule: "CR-1", label: "Contract underpayment tolerance", unit: "share" },
  { key: "ccrHighMultiple", rule: "CR-2", label: "Cost-to-charge: high multiple of the median", unit: "number" },
  { key: "ccrLowMultiple", rule: "CR-2", label: "Cost-to-charge: low multiple of the median", unit: "number" },
  { key: "therapyUnitsPerDay", rule: "TP-1", label: "Timed therapy units per patient per day", unit: "number" },
  { key: "chargeLagDays", rule: "BL-1", label: "Charge posting lag (median)", unit: "days" },
  { key: "serviceToBillDays", rule: "BL-2", label: "Service-to-bill lag (median)", unit: "days" },
  { key: "dischargeToBillDays", rule: "BL-2", label: "Discharge-to-bill lag", unit: "days" },
  { key: "paymentWindowDays", rule: "IP-1", label: "Payment window before admission", unit: "days" },
  { key: "denialRate", rule: "DN-1", label: "Denial rate by department and root cause", unit: "share" },
  { key: "frontEndDenialClaims", rule: "DN-2", label: "Front-end denials per payer and CARC", unit: "number" },
  { key: "markupFloor", rule: "#15", label: "Underpriced below this multiple of the fee schedule (1 = the fee schedule itself; CLFS for laboratory)", unit: "number" },
  { key: "markupCeiling", rule: "Markup band", label: "Far above at this multiple of the Medicare fee schedule", unit: "number" },
  { key: "proLevelMinVisits", rule: "PF-2, PC-7", label: "Minimum office visits per provider", unit: "number" },
  { key: "proLevelGapPts", rule: "PF-2", label: "Level 5 share above peers (points)", unit: "share" },
  { key: "proFeeCeiling", rule: "PF-1", label: "Professional charge above this multiple of Medicare", unit: "number" },
  { key: "colonTxDxNational", rule: "X4", label: "National colonoscopy therapeutic-to-diagnostic ratio", unit: "number" },
  { key: "levelRatioFloor", rule: "X4", label: "Flag below this share of the national ratio", unit: "share" },
  { key: "panelComponentShare", rule: "#35", label: "Share of a lab panel's components billed separately", unit: "share" },
  { key: "ntPaidFloor", rule: "NT-1", label: "New technology paid below this share of the CMS rate", unit: "share" },
  { key: "miscPriorityCharges", rule: "HY-4, HY-5", label: "OR misc lines: high priority at or above this annual billed charge ($)", unit: "number" },
  { key: "cc10MinProcedures", rule: "CC-10", label: "Minimum procedures in a department before testing", unit: "number" },
  { key: "cc10NormalProcedures", rule: "CC-10", label: "Procedures for a normal finding (fewer is low volume, review)", unit: "number" },
  { key: "nextStepPricingShare", rule: "Next step", label: "Client report: propose remediation when this share of the dollars is in pricing and charge capture", unit: "share" },
  { key: "nextStepDenialDollarShare", rule: "Next step", label: "Client report: propose a full diagnostic when denials hold this share of the dollars", unit: "share" },
  { key: "nextStepDenialFindingShare", rule: "Next step", label: "Client report: ... or this share of the findings (0 = not used)", unit: "share" },
  { key: "nextStepMateriality", rule: "Next step", label: "Client report: materiality line in counted dollars ($). Remediation needs pricing and charge capture dollars at or above it; the annual review applies only below it", unit: "number" },
  { key: "nextStepProvenDenialDollars", rule: "Next step", label: "Client report: propose a full diagnostic when proven denial dollars reach this amount ($)", unit: "number" },
  { key: "feeCreditShare", rule: "Fee credit", label: "Client report: review fee credited toward a follow-on engagement", unit: "share" },
  { key: "feeCreditMonths", rule: "Fee credit", label: "Client report: fee credit window", unit: "months" },
];

/** Payer classes JW-1 can check (Client settings checkboxes). */
export const JW1_PAYER_OPTIONS: { key: string; label: string }[] = [
  { key: "medicare", label: "Medicare Part B" },
  { key: "medicare_advantage", label: "Medicare Advantage" },
  { key: "medicaid", label: "Medicaid" },
  { key: "commercial", label: "Commercial" },
];

/** The thresholds for a client: defaults with the client's overrides (organizations.settings.rule_thresholds). */
export function thresholdsFrom(overrides: unknown): RuleThresholds {
  const out: RuleThresholds = { ...DEFAULT_THRESHOLDS, kxThresholdByYear: { ...DEFAULT_THRESHOLDS.kxThresholdByYear }, jw1Payers: [...DEFAULT_THRESHOLDS.jw1Payers], complianceTiers: {} };
  if (!overrides || typeof overrides !== "object") return out;
  for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
    if (!(k in out)) continue;
    if (k === "kxThresholdByYear" && v && typeof v === "object") {
      for (const [y, n] of Object.entries(v as Record<string, unknown>)) if (Number.isFinite(Number(n)) && Number(n) > 0) out.kxThresholdByYear[y] = Number(n);
      continue;
    }
    if ((k === "aspUpperBand" || k === "markupTarget" || k === "labMarkupTarget") && (v === null || v === "")) { (out as any)[k] = null; continue; }
    if (k === "complianceTiers") {
      if (v && typeof v === "object") for (const [r, t] of Object.entries(v as Record<string, unknown>)) if (isComplianceTier(t) && t !== (DEFAULT_COMPLIANCE_TIERS[r] || "none")) out.complianceTiers[r] = t;
      continue;
    }
    if (k === "departmentFromPrefix") { out.departmentFromPrefix = v === true || v === "true" || v === 1; continue; }
    if (k === "priceAsOfDate") { const d = String(v ?? "").trim(); out.priceAsOfDate = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null; continue; }
    if (k === "jw1Payers") {
      if (Array.isArray(v)) { const ok = JW1_PAYER_OPTIONS.map((o) => o.key); out.jw1Payers = v.map(String).filter((x) => ok.includes(x)); }
      continue;
    }
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) (out as any)[k] = n;
  }
  // Settings saved before Dec 2026 stored the old #15 default (2.75x) for every client. #15 is now 1x the
  // fee schedule, and 2.75x is the separate markup target (off by default), so a stored 2.75 with no
  // markupTarget key is the old default, not a client choice.
  const o = overrides as Record<string, unknown>;
  if (Number(o.markupFloor) === 2.75 && !("markupTarget" in o)) out.markupFloor = DEFAULT_THRESHOLDS.markupFloor;
  return out;
}


/**
 * The threshold a finding used, in words (build guide standard: every finding shows the rule ID, the
 * threshold, the source and the lines). Keyed by register ID, with a few engine checks by id. Null when
 * the rule has no adjustable threshold (a code-set or reference test).
 */
export function thresholdNoteFor(reg: string | null, ruleId: string, th: RuleThresholds): string | null {
  const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
  const id = ruleId || "";
  if (id === "U") return `Underpriced below ${th.markupFloor === 1 ? "the fee schedule" : `${th.markupFloor}x the fee schedule`}`;
  if (id === "PVP.low") return "CDM price below what the claims paid";
  if (id === "L3.below") return "Laboratory priced below the Clinical Lab Fee Schedule";
  if (id === "MK.target") return `Below the client markup target of ${th.markupTarget}x the fee schedule (client setting, not part of #15)`;
  if (id === "L3.low") return `Below the client laboratory markup target of ${th.labMarkupTarget}x CLFS (client setting, not part of #15)`;
  if (id === "MK.high") return `Far above at ${th.markupCeiling}x the Medicare fee schedule or more (markup band)`;
  if (id === "HY4.generic" || id === "HY-5") return `OR misc lines: high priority at $${th.miscPriorityCharges.toLocaleString("en-US")} or more in annual billed charges`;
  switch (reg) {
    case "HY-9": return `Below ${pct(th.lowVolumeShare)} of the department median volume of similar lines`;
    case "HY-11": return `Last price change more than ${th.stalePriceMonths} months before ${th.priceAsOfDate || "the run date"}, or no price date`;
    case "HY-12": return `Below ${th.aspFloorFactor}x the Medicare ASP payment limit${th.aspUpperBand ? `; above ${th.aspUpperBand}x for review` : "; no upper band"}`;
    case "HY-13": return `More than ${pct(th.peerFlagBand)} above or below the peer average (watch ${pct(th.peerWatchBand)} to ${pct(th.peerFlagBand)})`;
    case "HY-15": return `Code terminates within ${th.terminatingWindowDays} days of the extract date`;
    case "HY-16": case "HY-17": return `First ${th.chargePrefixLength} digits of the charge code identify the department`;
    case "X1": case "X2": return `At least ${th.levelMinVisits} visits before a level mix is compared`;
    case "X4": return `Below ${pct(th.levelRatioFloor)} of the national therapeutic-to-diagnostic ratio (${th.colonTxDxNational})`;
    case "CR-1": return `Allowed more than ${pct(th.contractVarianceTolerance)} below the contract rate`;
    case "CR-2": return `Department ratio above ${th.ccrHighMultiple}x or below ${th.ccrLowMultiple}x the hospital median`;
    case "TP-1": return `More than ${th.therapyUnitsPerDay} timed units per patient per day`;
    case "TP-2": return `KX threshold ${Object.entries(th.kxThresholdByYear).map(([y, n]) => `$${n.toLocaleString("en-US")} (${y})`).join(", ")}`;
    case "BL-1": return `Median charge lag over ${th.chargeLagDays} days with at least ${th.chargeLagMinEncounters} encounters`;
    case "BL-2": return `Median service-to-bill over ${th.serviceToBillDays} days; discharge-to-bill over ${th.dischargeToBillDays} days`;
    case "IP-1": return `${th.paymentWindowDays} days before admission`;
    case "DN-1": return `Denial rate over ${pct(th.denialRate)} with at least ${th.denialMinLines} lines`;
    case "DN-2": return `${th.frontEndDenialClaims} or more denied claims per payer and CARC`;
    case "NT-1": return `Paid below ${pct(th.ntPaidFloor)} of the CMS rate times units`;
    case "PF-1": return `Below 1x or above ${th.proFeeCeiling}x the Medicare amount`;
    case "PF-2": case "PC-7": return `At least ${th.proLevelMinVisits} visits; level 5 share ${pct(th.proLevelGapPts)} above peers`;
    case "#35": return `${pct(th.panelComponentShare)} of a panel's components billed separately`;
    case "CC-10": return `At least ${th.cc10MinProcedures} procedures; ${th.cc10NormalProcedures} or more for a normal finding`;
    case "JW-1": return `Payers checked: ${(th.jw1Payers || []).map((k) => JW1_PAYER_OPTIONS.find((o) => o.key === k)?.label || k).join(", ")}`;
    case "#15": return `Underpriced below ${th.markupFloor === 1 ? "the fee schedule" : `${th.markupFloor}x the fee schedule`} (CLFS for laboratory), or below what the claims paid`;
    default: return null;
  }
}
