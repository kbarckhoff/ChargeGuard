// ─── Greg's model: shared logic ──────────────────────────────
// Pure functions and constants for the engagement model in
// docs/CONVERGE-GREG-MODEL.md. Sources:
//   - Greg Brazzel, "Output Tabs: Rules and Reasoning" v1.0 (Nov 2026):
//     Part B/C internal report tabs and Part D client-workbook routing.
//   - The clickable prototype (js1.js TIERS, js4.js client settings).
//
// A finding is identified by an engine rule id (see rule-catalog.ts, e.g. "12",
// "CC2.or_no_anesthesia") and/or its category string (see finding-buckets.ts).
// Both resolve to one of Greg's register refs ("#20", "CC-2", "X1", "HY-2"),
// which carries the internal report tab, the owning rule family and the
// primary category. Everything here is side-effect free so it can be unit tested.

// ── Departments (client workbook tabs, Part D) ──────────────
export const DEPARTMENTS = [
  "Chargemaster / Finance",
  "Pharmacy",
  "Laboratory",
  "Emergency / Outpatient",
  "Surgery / OR / Endoscopy",
  "Radiology / Imaging",
  "PFS / HIM",
  "Compliance",
] as const;
export type Department = (typeof DEPARTMENTS)[number];

export const NOT_TIED = "Not tied to a CDM line";

// ── Rule families (the unit a client can re-route in Client settings) ──
export type RuleFamily = "cdm" | "pharmacy" | "lab" | "ed_op" | "surgery" | "imaging" | "pfs_him" | "compliance";

export const ROUTING_FAMILIES: { key: RuleFamily; label: string; dept: Department }[] = [
  { key: "cdm", label: "Modifier hardcodes, CDM structure, pricing, retired and invalid codes, hygiene, governance", dept: "Chargemaster / Finance" },
  { key: "pharmacy", label: "Drug units, NDC, waste, 340B, self-administered drugs", dept: "Pharmacy" },
  { key: "lab", label: "Lab panels, collection charges, waived tests", dept: "Laboratory" },
  { key: "ed_op", label: "ED and clinic levels, drug administration, observation", dept: "Emergency / Outpatient" },
  { key: "surgery", label: "OR levels, anesthesia, devices, inpatient-only", dept: "Surgery / OR / Endoscopy" },
  { key: "imaging", label: "Contrast, imaging bundling", dept: "Radiology / Imaging" },
  { key: "pfs_him", label: "Judgment modifiers, coding edits, denials, medical necessity, non-covered lines", dept: "PFS / HIM" },
  { key: "compliance", label: "Compliance findings not owned elsewhere (price transparency)", dept: "Compliance" },
];

const FAMILY_DEPT: Record<RuleFamily, Department> = Object.fromEntries(
  ROUTING_FAMILIES.map((f) => [f.key, f.dept]),
) as Record<RuleFamily, Department>;

// ── Greg's register ─────────────────────────────────────────
export type GregCategory = "Charge capture" | "Denials" | "Pricing" | "Compliance" | "Leveling";
export type TierCode = "R" | "F" | "M" | "R/F";

export interface GregRule {
  ref: string;          // "#20", "CC-2", "X1", "HY-2"
  tab: string;          // internal report tab
  family: RuleFamily;   // default routing family (Part D)
  cat: GregCategory;    // primary category
  tier: TierCode;
  dollars: boolean;     // can carry a real dollar figure (false = count and reason only)
}

const R = (ref: string, tab: string, family: RuleFamily, cat: GregCategory, tier: TierCode, dollars = true): GregRule =>
  ({ ref, tab, family, cat, tier, dollars });

// Part D routing notes:
//   #20 is listed under both Chargemaster / Finance and PFS / HIM; the doc pins it to Chargemaster / Finance.
//   #25 is Surgery by default; imaging items go to Radiology (handled in routeFinding by category).
//   Rules Part D does not list (#29, #40, #44, #46, CC-3, CC-5, CC-8, CC-9) use the nearest owner below.
export const GREG_RULES: Record<string, GregRule> = Object.fromEntries([
  R("#1", "6 Modifier Issues", "cdm", "Denials", "F"),
  // Waived-test (QW) part of #1: Part D routes QW modifiers to Laboratory.
  R("#1 QW", "6 Modifier Issues", "lab", "Denials", "F"),
  R("#2", "6 Modifier Issues", "pfs_him", "Denials", "F", false),
  R("#34", "7 Modifier 25 Same-Day EM", "pfs_him", "Denials", "R"),
  R("#35", "8 NCCI PTP Unbundling", "pfs_him", "Denials", "R/F"),
  R("#27", "9 NCCI MUE Unit Caps", "pfs_him", "Denials", "R/F"),
  R("#19", "10 Add-On Codes", "pfs_him", "Denials", "R"),
  R("#3", "11 Multi Rev Code", "cdm", "Compliance", "F"),
  R("#5", "12 SI Q1–Q4 Packaging", "cdm", "Pricing", "F", false),
  R("#11", "13 Bundled SI=B", "cdm", "Denials", "F"),
  R("#33", "14 Observation SI=N", "ed_op", "Charge capture", "R"),
  R("#25", "15 Inpatient-Only IPO", "surgery", "Compliance", "R/F"),
  R("#6", "16 Pass-Through SI=J,K", "pharmacy", "Charge capture", "F"),
  R("#7", "17 SI=A Non-OPPS", "cdm", "Pricing", "F"),
  R("#8", "17 SI=A Non-OPPS", "cdm", "Charge capture", "F"),
  R("#9", "17 SI=A Non-OPPS", "cdm", "Pricing", "F"),
  R("#4", "18 Price Variance", "cdm", "Pricing", "F"),
  R("#17", "19 Underpriced", "cdm", "Pricing", "F"),
  R("#10", "20 Bilateral Pricing", "cdm", "Pricing", "F"),
  R("#22", "21 Zero Price", "cdm", "Charge capture", "F"),
  R("#13", "22 Duplicate CDM Lines", "cdm", "Compliance", "F"),
  R("#31", "24 Device Credit Recall", "surgery", "Compliance", "F"),
  R("MRI", "25 MRI Bundling Analysis", "imaging", "Pricing", "F"),
  R("#12", "27 Pharmacy UOM Mismatch", "pharmacy", "Charge capture", "F"),
  R("#18", "29 Inactive Formulary", "pharmacy", "Compliance", "F"),
  R("#14", "30 Self-Admin Drugs Rev637", "pharmacy", "Compliance", "R/F"),
  R("#15", "30 Self-Admin Drugs Rev637", "pharmacy", "Compliance", "R/F"),
  R("#16", "30 Self-Admin Drugs Rev637", "pharmacy", "Compliance", "R/F"),
  R("#24", "31 Drug Waste JW-JZ", "pharmacy", "Compliance", "R"),
  R("#26", "32 340B Modifiers JG-TB", "pharmacy", "Compliance", "F"),
  R("#32", "33 NDC Reporting", "pharmacy", "Denials", "R"),
  R("#21", "34 Vaccine Admin Codes", "cdm", "Charge capture", "R/F"),
  R("#20", "35 Retired HCPCS", "cdm", "Denials", "R/F"),
  R("#30", "36 Medical Necessity", "pfs_him", "Denials", "F", false),
  R("#23", "37 Co-Billing Patterns", "pfs_him", "Denials", "F"),
  R("#44", "40 Price Transparency 70 Svc", "compliance", "Compliance", "F"),
  R("#37", "42 Denials & KPI", "pfs_him", "Denials", "R"),
  R("#38", "43 Lab Panel Rebundling", "lab", "Denials", "R/F"),
  R("CLFS", "4 Clinical Laboratory Summary", "lab", "Pricing", "F"),
  R("#39", "44 Drug Admin Hierarchy", "pfs_him", "Denials", "R"),
  R("#40", "45 Routine Supplies", "cdm", "Charge capture", "F"),
  R("#41", "46 Non-Covered SI=E1-E2", "pfs_him", "Denials", "F"),
  R("#42", "47 Soft vs Hard Code", "cdm", "Compliance", "F", false),
  R("#43", "48 Nomenclature & GL Map", "cdm", "Compliance", "F", false),
  R("#28", "Governance Log (proposed)", "cdm", "Compliance", "F", false),
  R("#36", "Governance Log (proposed)", "cdm", "Compliance", "F", false),
  R("#29", "Charge Capture Completeness (proposed)", "cdm", "Charge capture", "R"),
  R("#45", "FLAG – Skin Substitutes (CTP)", "surgery", "Charge capture", "F"),
  R("#46", "FLAG – Blood Products (P9xxx)", "lab", "Charge capture", "F"),
  R("#47", "FLAG – PBD Location Modifiers", "cdm", "Denials", "F"),
  R("HY-2", "FLAG – Missing or Invalid HCPCS", "cdm", "Denials", "F"),
  R("HY-4", "FLAG – Description Quality", "cdm", "Compliance", "F", false),
  R("X1", "FLAG – ED Level Distribution", "ed_op", "Leveling", "R/F"),
  R("X2", "FLAG – OP E/M Level Distribution", "ed_op", "Leveling", "F"),
  R("X3", "FLAG – Surgery Level Distribution", "surgery", "Leveling", "F"),
  R("X4", "FLAG – Endoscopy Level Distribution", "surgery", "Leveling", "F"),
  R("CC-1", "FLAG – ED Companion Charges", "ed_op", "Charge capture", "R"),
  R("CC-2", "FLAG – OR Companion Charges", "surgery", "Charge capture", "R"),
  R("CC-3", "FLAG – Blood Companion Charges", "lab", "Charge capture", "R"),
  R("CC-4", "FLAG – Device Companion Charges", "surgery", "Charge capture", "R"),
  R("CC-5", "FLAG – Vaccine Companion Charges", "ed_op", "Charge capture", "R"),
  R("CC-6", "FLAG – Collection Companion Charges", "lab", "Charge capture", "R"),
  R("CC-7", "FLAG – Imaging Companion Charges", "imaging", "Charge capture", "R"),
  R("CC-8", "FLAG – Infusion Pair Checks", "ed_op", "Charge capture", "R"),
  R("CC-9", "FLAG – Room and Board Units", "pfs_him", "Charge capture", "R"),
  R("CC-10", "FLAG – Procedure Follow-On Charges", "surgery", "Charge capture", "F", false),
  R("CC-11", "FLAG – Administration Family", "pharmacy", "Charge capture", "R"),
  R("CC-12", "FLAG – Payer-Specific Codes", "cdm", "Charge capture", "R"),
  R("CC-13", "FLAG – ED Diagnosis Companions", "ed_op", "Charge capture", "R", false),
  // Engine outputs that have no Greg tab yet: kept on the internal report, routed to the CDM owner.
  R("PEER", "Peer Pricing", "cdm", "Pricing", "F"),
  R("RVU", "RVU / Low Volume", "cdm", "Pricing", "F", false),
  R("IM", "Item Master Reconciliation", "cdm", "Charge capture", "F"),
].map((r) => [r.ref, r]));

// ── Engine rule id → Greg ref ───────────────────────────────
// Exact ids first, then prefixes (longest match wins).
const ENGINE_EXACT: Record<string, string> = {
  "S.2": "#43", "S.3": "HY-4", "S.4": "HY-2", "12": "#20", "CODE.invalid": "HY-2", "CODE.unknown": "HY-2",
  "SI.E1": "#41", "SI.E2": "#41", "8.B": "#11", "8.Q": "#5", "15": "#6", "15.ASP": "#6", "3.3": "#43",
  "2b": "#21", "NC": "#8", "U": "#17", "MK.high": "#17", "SIA": "#7", "6.5": "#22", "3.2": "#4", "3.2b": "#4",
  "1.11": "#13", "1.3": "#3", "1.7": "#3", "1.8": "#3", "1.9": "#3", "M": "#3", "2c.F": "#31", "2c.R": "#31",
  "MOD.invalid": "#1", "2.4": "#2", "10.B": "#10", "10": "#10", "R1": "#1", "R4": "#1", "7": "#12",
  "637": "#14", "INF": "#18", "NDC": "#32", "UOM": "#12", "PBU": "#12", "L1": "#38", "L2": "#38",
  "L3.low": "CLFS", "L3.high": "CLFS", "A1": "#19", "2.1": "#40", "DEN": "#37", "PVP.low": "#17",
  "IM.device": "CC-4", "IM.rev": "#3", "NCCI.mue": "#27",
  "C59": "#2", "CUNIT": "#27",
  "13": "#1",   // CDM line missing the modifier billed in R&U (modifier hardcoding)
  // Register rules (register-rules.ts) and the legacy 837 claim-line rules.
  "SIA.above": "#9", "637.paid": "#15", "637.exception": "#16", "BNC": "#29", "CNIC": "#29", "C25": "#34",
  "GOV.log": "#28", "BLOOD.none": "#46",
  "CC.drug_no_admin": "CC-1", "CC.admin_no_drug": "CC-1", "CC.addon_no_initial": "CC-1", "CC.coll_no_lab": "CC-6",
  "CC2.img_nucmed_no_radiopharm": "CC-7", "CC2.inf_inhale_no_treatment": "CC-8", "CC2.inf_hydration_plus_fluid": "CC-8",
  "CC2.dev_proc_no_ccode": "CC-4", "CC2.imm_product_no_admin": "CC-5",
  "CC2.or_no_anesthesia": "CC-2", "CC2.or_no_recovery": "CC-2",
  "CC2.blood_product_no_admin": "CC-3", "CC2.blood_admin_no_product": "CC-3",
  "CC2.img_contrast_no_agent": "CC-7", "CC2.img_agent_no_contrast_exam": "CC-7",
};
const ENGINE_PREFIX: [string, string][] = [
  ["CC10.", "CC-10"], ["CC11.", "CC-11"], ["CC12.", "CC-12"], ["CC13.", "CC-13"],
  ["X1.", "X1"], ["X2.", "X2"], ["X3.", "X3"], ["X4.", "X4"],
  ["NCCI.ptp", "#35"], ["DEN.", "#37"], ["PT.", "#44"], ["BM.", "PEER"], ["PC.", "PEER"], ["RVU.", "RVU"], ["MRI", "MRI"],
  ["M25.", "#34"], ["OBS.", "#33"], ["IPO.", "#25"], ["JWZ.", "#24"], ["B340.", "#26"], ["QW.", "#1 QW"],
  ["MN.", "#30"], ["COB.", "#23"], ["DAH.", "#39"], ["SHC.", "#42"], ["SKIN.", "#45"], ["PBD.", "#47"], ["CC9.", "CC-9"],
];

// ── Category string → Greg ref (for findings stored without a rule id) ──
// Order matters: first match wins.
const CATEGORY_RULES: [RegExp, string][] = [
  [/procedure follow-on/, "CC-10"],
  [/administration family/, "CC-11"],
  [/payer-specific/, "CC-12"],
  [/missing ancillary \(dx\)|ed diagnosis/, "CC-13"],
  [/over-charge|infusion pair/, "CC-8"],
  [/charge capture/, "CC-1"],
  [/denial/, "#37"],
  [/modifier 25/, "#34"],
  [/ncci|unbundling/, "#35"],
  [/\bmue\b|claim unit outlier/, "#27"],
  [/pricing vs paid/, "#17"],
  [/billed not in cdm/, "#29"],
  [/radiology - (missing|incorrect) modifier|missing modifier|modifier validity/, "#1"],
  [/modifier/, "#2"],
  [/add-on/, "#19"],
  [/multi rev code|revenue code/, "#3"],
  [/conditional packaging|si=q/, "#5"],
  [/bundled \(si=b\)|si=b/, "#11"],
  [/non-covered|si=e/, "#41"],
  [/pass-through/, "#6"],
  [/si=a|non-opps/, "#7"],
  [/bilateral/, "#10"],
  [/underpriced|medicare markup/, "#17"],
  [/pricing consistency|consistency|outlier/, "#4"],
  [/pricing - missing|pricing — missing|zero price/, "#22"],
  [/duplicate/, "#13"],
  [/device/, "#31"],
  [/mri/, "MRI"],
  [/uom|billing unit|multiplier/, "#12"],
  [/inactive formulary/, "#18"],
  [/self-admin|rev 637/, "#14"],
  [/ndc/, "#32"],
  [/vaccine/, "#21"],
  [/retired/, "#20"],
  [/invalid|nonexistent|missing code/, "HY-2"],
  [/description/, "HY-4"],
  [/lab - panel|panel/, "#38"],
  [/laboratory pricing|clfs|lab - revenue/, "CLFS"],
  [/price transparency|shoppable/, "#44"],
  [/peer|benchmark|competitor/, "PEER"],
  [/rvu|low volume/, "RVU"],
  [/item master/, "IM"],
  [/new \/ recommended|coding opportunity/, "#8"],
  [/compliance/, "#40"],
];

/** Resolve a finding to Greg's register ref, or null when nothing matches. */
export function gregRefFor(ruleId?: string | null, category?: string | null): string | null {
  const id = (ruleId || "").trim();
  if (id) {
    if (GREG_RULES[id]) return id;                 // already a Greg ref ("#20", "CC-2", "X1")
    if (ENGINE_EXACT[id]) return ENGINE_EXACT[id];
    let best: [string, string] | null = null;
    for (const p of ENGINE_PREFIX) if (id.startsWith(p[0]) && (!best || p[0].length > best[0].length)) best = p;
    if (best) return best[1];
  }
  const c = (category || "").toLowerCase();
  if (c) for (const [re, ref] of CATEGORY_RULES) if (re.test(c)) return ref;
  return null;
}

export function gregRuleFor(ruleId?: string | null, category?: string | null): GregRule | null {
  const ref = gregRefFor(ruleId, category);
  return ref ? GREG_RULES[ref] ?? null : null;
}

/** The rule family a finding belongs to (Chargemaster family when unknown). */
export function familyFor(ruleId?: string | null, category?: string | null): RuleFamily {
  const rule = gregRuleFor(ruleId, category);
  if (!rule) return "cdm";
  // #25 imaging items go to Radiology, not Surgery.
  if (rule.ref === "#25" && /imag|radiol|\bct\b|mri/.test((category || "").toLowerCase())) return "imaging";
  return rule.family;
}

/**
 * Owning department per Greg's Part D table. `overrides` is the per-client
 * organizations.settings.routing map (rule family → department).
 */
export function routeFinding(
  ruleId?: string | null,
  category?: string | null,
  overrides?: Partial<Record<RuleFamily, string>> | null,
): Department {
  const fam = familyFor(ruleId, category);
  const o = overrides?.[fam];
  if (o && (DEPARTMENTS as readonly string[]).includes(o)) return o as Department;
  return FAMILY_DEPT[fam];
}

/** Greg's internal report tab. Findings with no CDM line land on NOT_TIED. */
export function reportTabFor(ruleId?: string | null, category?: string | null, lineTied = true): string {
  // Level distributions (X1 to X4) are never tied to one CDM line; they keep their own tab.
  if (!lineTied) { const r = gregRuleFor(ruleId, category); return r?.cat === "Leveling" ? r.tab : NOT_TIED; }
  return gregRuleFor(ruleId, category)?.tab ?? "49 Hospital CDM + All Flags";
}

// ── Level and condensing ────────────────────────────────────
export type Level = "$" | "gate" | "compliance" | "none";

/**
 * Level of a finding:
 *   gate        the rule is blocked on a setup fact, or the line cannot bill at all
 *   compliance  compliance-category finding (quantified as exposure)
 *   $           a dollar-bearing rule with a real amount
 *   none        everything else (count and reason only)
 */
export function levelFor(args: { ruleId?: string | null; category?: string | null; amount?: number | null; blocked?: boolean }): Level {
  if (args.blocked) return "gate";
  const rule = gregRuleFor(args.ruleId, args.category);
  // Level distribution: a review prompt in both directions. The distribution
  // itself is reference only; a skew is compliance-relevant exposure, and an
  // under-leveling skew valued at the facility's own paid amounts carries $.
  if (rule?.cat === "Leveling") {
    const id = String(args.ruleId || "");
    if (/\.dist$/.test(id)) return "none";
    if (/\.under$/.test(id) && Number(args.amount) > 0) return "$";
    return "compliance";
  }
  // Governance log (#28 / #36): a record for the analyst, not a client finding.
  if (rule?.ref === "#28" || rule?.ref === "#36") return "none";
  if (rule?.cat === "Compliance") return "compliance";
  if (rule?.ref === "#20" || rule?.ref === "HY-2") return "gate"; // auto-deny: blocks billing
  if ((rule ? rule.dollars : true) && Number(args.amount) > 0) return "$";
  return "none";
}

export type ClientStatus = "included" | "question_sent" | "answered" | "done" | "wont_change" | "excluded" | "internal_only";

/**
 * Initial client status for a finding: included only when it is actionable by a
 * department AND carries dollars, blocks billing, or is compliance-relevant.
 * A finding from a rule that is not validated stays internal only.
 */
export function condense(f: { level: Level; actionable?: boolean; validated?: boolean }): "included" | "internal_only" {
  if (f.validated === false) return "internal_only";
  if (f.actionable === false) return "internal_only";
  return f.level === "none" ? "internal_only" : "included";
}

// ── Net realizable ──────────────────────────────────────────
export type RealizationKey =
  | "auto_deny" | "modifier_hardcode" | "billing_unit" | "missing_charge"
  | "below_fee_schedule" | "denial_root_cause" | "price_variance" | "underpayment_recovery";

export const REALIZATION_LABELS: Record<RealizationKey, string> = {
  auto_deny: "Auto-deny fixes (retired codes, invalid codes)",
  modifier_hardcode: "Modifier hardcodes",
  billing_unit: "Billing unit corrections",
  missing_charge: "Missing charges (companion rules)",
  below_fee_schedule: "Below fee-schedule pricing",
  denial_root_cause: "Denial root-cause fixes",
  price_variance: "Price variance (pending contracts)",
  underpayment_recovery: "Underpayment recovery (one-time)",
};

export const DEFAULT_REALIZATION_RATES: Record<RealizationKey, number> = {
  auto_deny: 0.9,
  modifier_hardcode: 0.85,
  billing_unit: 0.75,
  missing_charge: 0.6,
  below_fee_schedule: 0.5,
  denial_root_cause: 0.7,
  price_variance: 0.35,
  underpayment_recovery: 0.4,
};

export type Confidence = "High" | "Expected" | "Low";
export const DEFAULT_CONFIDENCE_WEIGHTS: Record<Confidence, number> = { High: 1, Expected: 0.75, Low: 0.5 };

/** Which realization rate applies to a finding. */
export function realizationKeyFor(ruleId?: string | null, category?: string | null): RealizationKey {
  const rule = gregRuleFor(ruleId, category);
  if (!rule) return "price_variance";
  if (rule.ref === "#20" || rule.ref === "HY-2") return "auto_deny";
  if (rule.ref === "#1" || rule.ref === "#1 QW" || rule.ref === "#47") return "modifier_hardcode";
  if (rule.ref === "#12") return "billing_unit";
  if (rule.ref === "#37") return "denial_root_cause";
  if (rule.ref === "#7" || rule.ref === "#9" || rule.ref === "#17" || rule.ref === "CLFS") return "below_fee_schedule";
  if (rule.cat === "Charge capture") return "missing_charge";
  if (rule.cat === "Denials") return "denial_root_cause";
  return "price_variance";
}

/** Net = gross × realization rate (client override wins). Never negative. */
export function netFor(gross: number | null | undefined, rateKey: RealizationKey, rates?: Partial<Record<RealizationKey, number>> | null): number {
  const g = Number(gross) || 0;
  const r = rates?.[rateKey] ?? DEFAULT_REALIZATION_RATES[rateKey];
  return Math.max(0, g * (Number.isFinite(r) ? r : 0));
}

/** Confidence-weighted net, used to rank the action list. */
export function weightedNet(net: number, confidence: Confidence, weights?: Partial<Record<Confidence, number>> | null): number {
  const w = weights?.[confidence] ?? DEFAULT_CONFIDENCE_WEIGHTS[confidence];
  return net * w;
}

// ── Engagement tiers ────────────────────────────────────────
export type Tier = "rapid" | "full" | "remediation";
export const TIER_KEYS: Tier[] = ["rapid", "full", "remediation"];

export interface TierInfo {
  name: string;
  short: string;
  files: string;
  setup: string;
  runs: string;
  out: string;
  time: string;
  ruleTiers: TierCode[];        // register tiers that run
  requiredFiles: string[];      // intake file keys that must be loaded
  optionalFiles: string[];
  questions: "subset" | "all";
}

export const TIERS: Record<Tier, TierInfo> = {
  rapid: {
    name: "Rapid Assessment", short: "Rapid",
    files: "Claims extract only",
    setup: "10 setup questions",
    runs: "Claims rules: companion charges, denials, NCCI, add-on codes, modifier 25, observation, drug waste and administration, inpatient-only, ED levels",
    out: "Opportunity summary and the claims-side action list",
    time: "About 1 week",
    ruleTiers: ["R", "R/F"], requiredFiles: ["claims_extract"], optionalFiles: [], questions: "subset",
  },
  full: {
    name: "Full Diagnostic", short: "Full",
    files: "CDM, Revenue & Usage, claims extract (formulary, item master, GL list optional)",
    setup: "All 30 setup questions",
    runs: "Every core rule, CDM hygiene, pricing, dormancy and the cross-file joins",
    out: "Full opportunity model, department workbooks, narrative and deck",
    time: "2 to 3 weeks",
    ruleTiers: ["R", "R/F", "F"], requiredFiles: ["cdm", "ru", "claims_extract"], optionalFiles: ["formulary", "item_master", "gl"], questions: "all",
  },
  remediation: {
    name: "Remediation", short: "Remediation",
    files: "Full Diagnostic files plus chart samples, MAR or OR logs for flagged items",
    setup: "All 30 plus remediation facts",
    runs: "Chart-review protocol on flagged items: infusion times, documentation, time-based levels",
    out: "Confirmed findings with evidence, ready for correction",
    time: "Scoped per phase",
    ruleTiers: ["R", "R/F", "F", "M"], requiredFiles: ["cdm", "ru", "claims_extract"], optionalFiles: ["formulary", "item_master", "gl"], questions: "all",
  },
};

export function normalizeTier(t: string | null | undefined): Tier {
  if (t === "rem") return "remediation";
  return (TIER_KEYS as string[]).includes(t || "") ? (t as Tier) : "full";
}

/** Does a register rule run in this tier? */
export function ruleRunsInTier(ruleRef: string, tier: Tier): boolean {
  const r = GREG_RULES[ruleRef];
  return !!r && TIERS[tier].ruleTiers.includes(r.tier);
}

/** Engagement switcher label, e.g. "Phase 0 · Full Diagnostic". */
export function engagementTitle(label: string | null | undefined, tier: string | null | undefined): string {
  return `${(label || "Phase 0").trim()} · ${TIERS[normalizeTier(tier)].name}`;
}

// ── Engagement progress (Portfolio) ─────────────────────────
export const STAGES = ["Setup", "Analysis", "Decisions", "Workbooks", "Complete"] as const;

/** Map an audit to a 1..5 progress stage plus a short label. */
export function stageFor(a: { status?: string | null; hasData?: boolean; findings?: number; workbooksOut?: number }): { stage: number; label: string } {
  if (a.status === "completed" || a.status === "archived") return { stage: 5, label: "Complete" };
  if (!a.hasData) return { stage: 1, label: "Setup: data not loaded yet" };
  if (a.workbooksOut && a.workbooksOut > 0) return { stage: 4, label: "Workbooks out with the hospital" };
  if ((a.findings || 0) > 0) return { stage: 3, label: "Results ready to review" };
  return { stage: 2, label: "Analysis: ready to run" };
}

/** Format a data period as "Oct 2025 to Sep 2026". */
export function periodLabel(start?: string | null, end?: string | null): string {
  const f = (d?: string | null) => {
    if (!d) return "";
    const dt = new Date(d.length === 10 ? `${d}T00:00:00Z` : d);
    if (Number.isNaN(dt.getTime())) return "";
    return dt.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  };
  const s = f(start), e = f(end);
  if (s && e) return `${s} to ${e}`;
  return s || e || "Not set";
}

// ── Tier scoping for the engine (scan) ──────────────────────
// Rapid runs on the claims extract alone, so only claims-based engine rules run:
// charge-capture companions (CC, CC2, CC9 and CC10 to CC13), denials, NCCI PTP / MUE,
// ED level distribution (X1), the 837 claim-line checks, and the claims-only
// register rules: modifier 25 (M25), observation (OBS), inpatient-only on
// outpatient claims (IPO.claim), payments on self-administered drug lines
// (637.paid), drug waste (JWZ) and drug administration hierarchy (DAH). Claims
// rules that need the CDM or a Full-only setup fact (billed not in the CDM,
// 340B, QW, medical necessity, co-billing, skin substitutes) run in Full. Full runs everything except remediation-only
// rules; Remediation runs everything. The engine has no remediation-only
// (chart-review) rules yet, so Full and Remediation currently run the same set.
const CLAIMS_RULE_RE = /^(CC\.|CC\d+\.|DEN(\.|$)|NCCI\.|X1\.|C25$|C59$|CNIC$|CUNIT$|M25\.|OBS\.|IPO\.claim$|637\.paid$|JWZ\.|DAH\.)/;
const REMEDIATION_ONLY_RE = /^CHART\./; // reserved for the chart-review protocol

/** Is this engine rule id built from the claims extract (runs in Rapid)? */
export function isClaimsRule(ruleId: string): boolean {
  return CLAIMS_RULE_RE.test(ruleId || "");
}

/** Does an engine rule id run in this tier? */
export function engineRuleRunsInTier(ruleId: string, tier: Tier): boolean {
  if (tier === "rapid") return isClaimsRule(ruleId);
  if (tier === "full") return !REMEDIATION_ONLY_RE.test(ruleId || "");
  return true;
}

/** The engine rule ids (from a known list, e.g. the rule catalog) that a tier turns off. */
export function disabledRuleIdsForTier(tier: Tier, ids: Iterable<string>): string[] {
  const out: string[] = [];
  for (const id of ids) if (!engineRuleRunsInTier(id, tier)) out.push(id);
  return out;
}

// ── Setup rule groups (prototype RULEGROUPS) ────────────────
// Greg's rule groups as shown on Setup > Engagement and Run Analysis. `items`
// are rule-catalog keys (src/lib/rule-catalog.ts), so counts and toggles are the
// engine's real checks. Groups with no items are on Greg's register but not
// built in the engine yet.
export interface SetupRuleGroup {
  key: string;
  name: string;
  tier: "R" | "F" | "M";
  needs: string;
  items: string[];
}

export const SETUP_RULE_GROUPS: SetupRuleGroup[] = [
  { key: "companions", name: "Companion charges (CC-1 to CC-13)", tier: "R", needs: "Claims extract",
    items: ["cc_companion", "cc_companion_2", "cc_or", "cc_blood", "cc_contrast", "cc_followon", "cc_admin_family", "cc_payer_codes", "cc_ed_dx", "cc_room_board"] },
  { key: "claims_edits", name: "Denials, NCCI, add-on, drug waste, NDC", tier: "R", needs: "Claims extract",
    items: ["denials", "ncci_ptp", "ncci_mue", "mod25", "observation", "ipo_claims", "sad_paid", "drug_waste", "drug_admin_order"] },
  { key: "claims_full", name: "Coverage, co-billing, 340B, waived tests, completeness", tier: "F", needs: "Claims extract, CDM",
    items: ["med_necessity", "cobilling", "b340", "qw", "billed_not_in_cdm", "skin_subs"] },
  { key: "ed_levels", name: "ED level distribution (X1)", tier: "R", needs: "Claims extract", items: ["ed_levels"] },
  { key: "modifiers", name: "Modifiers and coding edits", tier: "F", needs: "CDM",
    items: ["modifier_valid", "hardcoded_mod", "bilateral_missing", "rad_missing_lat", "rad_bad_lat", "retired", "invalid_code", "unlisted", "addon", "vaccine", "recommended", "panel_comp", "panel_missing"] },
  { key: "status", name: "Status indicators and packaging", tier: "F", needs: "CDM",
    items: ["si_e", "si_b", "si_q", "passthrough", "ipo_cdm"] },
  { key: "pricing", name: "Pricing and fee schedules", tier: "F", needs: "CDM, R&U",
    items: ["markup_band", "si_a", "cms_bench", "peer", "peer_multiline", "bilateral_price", "lab_clfs", "shoppable"] },
  { key: "pharmacy", name: "Pharmacy", tier: "F", needs: "CDM, formulary",
    items: ["self_admin", "sad_exception", "inactive_form", "ndc", "uom", "pbu", "multiplier"] },
  { key: "hygiene", name: "CDM hygiene (HY-1 to HY-5)", tier: "F", needs: "CDM",
    items: ["no_rev", "missing_hcpcs", "vague_desc", "zero_price", "price_var", "dupe", "rev_cpt", "dme_rev", "blood_rev", "implant_rev", "multi_rev", "non_billable", "device_cpt", "device_rev278", "item_master", "soft_hard", "pbd_mods", "blood_complete", "governance_log"] },
  { key: "dormancy", name: "Dormancy, charge capture completeness", tier: "F", needs: "CDM, R&U, claims",
    items: ["low_volume", "pricing_vs_paid"] },
  { key: "levels", name: "Level distribution (X2 to X4)", tier: "F", needs: "Claims extract, CDM, R&U", items: ["clinic_levels", "surgery_levels", "endo_levels"] },
  { key: "chart", name: "Chart-review protocol", tier: "M", needs: "Chart samples", items: [] },
];

/** Does a setup rule group run in this tier? (prototype tierHas) */
export function groupRunsInTier(groupTier: "R" | "F" | "M", tier: Tier): boolean {
  if (tier === "remediation") return true;
  if (tier === "full") return groupTier !== "M";
  return groupTier === "R";
}

export const TIER_GROUP_LABEL: Record<"R" | "F" | "M", string> = { R: "Rapid", F: "Full", M: "Remediation" };

// ── Client-facing text ──────────────────────────────────────
/**
 * Plain-language client text from an engine title or recommendation: rule
 * numbers and register refs are stripped ("(CC-2)", "#20", "Rule 12:"), em
 * dashes become commas, whitespace is tidied. Used as the default
 * client_issue / client_change until the analyst edits them.
 */
export function clientText(s: string | null | undefined): string {
  let t = String(s || "");
  t = t.replace(/\s*\[[^\]]*\]/g, "");                                        // bracketed notes
  t = t.replace(/\s*\((?:#\s?\d+[A-Za-z]?|CC-\d+|HY-\d+|X\d|F-[A-Z]+-\d+|BH-\d+)(?:\s*[,/]\s*(?:#\s?\d+|CC-\d+|HY-\d+|X\d))*\)/g, "");
  t = t.replace(/\b(?:Rule|Step)\s+#?\d+(?:\.\d+)?[a-z]?\s*[:.-]?\s*/gi, "");
  t = t.replace(/(^|\s)#\d+[A-Za-z]?\s*[:.-]?(?=\s|$)/g, "$1");
  t = t.replace(/\b(?:CC|HY)-\d+\s*[:.-]?\s*/g, "");
  t = t.replace(/\s*[—–]\s*/g, ", ");                                // em / en dash
  t = t.replace(/\s{2,}/g, " ").replace(/\s+([,.;:])/g, "$1").replace(/^[,;:\s]+/, "").trim();
  return t;
}

/**
 * Client-safe text: clientText plus status indicators and APCs removed. This is
 * what the scan stores as the default client_issue / client_change, and what
 * every client file writes (workbook-builder clientSafe).
 */
export function clientSafeText(s: string | null | undefined): string {
  let t = clientText(s);
  t = t.replace(/\s*\(\s*SI\s*=\s*[A-Z0-9]+(?:\s*[,/]\s*[A-Z0-9]+)*\s*\)/gi, "");
  t = t.replace(/\bSI\s*=\s*[A-Z0-9]+(?:\s*[,/-]\s*[A-Z0-9]+)*/gi, "");
  t = t.replace(/\bstatus indicators?\b/gi, "payment status");
  t = t.replace(/\b(?:C-)?APCs?\b\s*\d*/g, "");
  t = t.replace(/(^|[^A-Za-z0-9&])#\s?\d+[A-Za-z]?\b/g, "$1");
  t = t.replace(/\(\s*\)/g, "").replace(/\s{2,}/g, " ").replace(/\s+([,.;:])/g, "$1").replace(/^[,;:\s-]+/, "").trim();
  return t;
}

/** Postgres / PostgREST error for a column that doesn't exist (migration not run). */
export function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42703" || err.code === "PGRST204" || /column .* does not exist|could not find the .* column/i.test(err.message || "");
}

// ── Rule validation off (empty Rule library) ────────────────
// While rule_sources is empty the scan does not apply validation, so every
// rule's findings are client-facing. That state must be visible, and client
// downloads need a one-time acknowledgement per engagement
// (audits.metadata.validation_ack).
export const VALIDATION_OFF_TEXT = "Rule validation is off: no rules have been validated in the Rule library, so every rule's findings are client-facing.";
export const VALIDATION_ACK_LABEL = "I understand, export anyway";
export interface ValidationAck { user_id: string; user_email: string | null; at: string }
export function validationAckOf(audit: any): ValidationAck | null {
  const a = audit?.metadata?.validation_ack;
  return a && typeof a === "object" && a.at ? (a as ValidationAck) : null;
}
