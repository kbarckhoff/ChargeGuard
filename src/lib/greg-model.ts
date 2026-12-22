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
  { key: "cdm", label: "Modifier hardcodes, CDM structure, pricing, retired and invalid codes (HIM also notified on soft-coded lines), hygiene, governance", dept: "Chargemaster / Finance" },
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
  reg: string;          // the rule's ID in the 115-rule register ("#15", "XF-1"); see REGISTER_KEY
}

const R = (ref: string, tab: string, family: RuleFamily, cat: GregCategory, tier: TierCode, dollars = true): GregRule =>
  ({ ref, tab, family, cat, tier, dollars, reg: ref });

// Part D routing notes:
//   #20 has one primary owner, Chargemaster / Finance (revenue integrity). On soft-coded lines HIM is a
//   secondary owner that is notified (secondaryOwnerFor); #20 is never listed under PFS / HIM.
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
  R("#12", "27 Pharmacy UOM Mismatch", "pharmacy", "Charge capture", "F"),
  R("#18", "29 Inactive Formulary", "pharmacy", "Compliance", "F"),
  R("#14", "30 Self-Admin Drugs Rev637", "pharmacy", "Compliance", "R/F"),
  R("#15", "30 Self-Admin Drugs Rev637", "pharmacy", "Compliance", "R/F"),
  R("#16", "30 Self-Admin Drugs Rev637", "pharmacy", "Compliance", "R/F"),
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
  // Build guide Parts 3D / 3F / 3G (hygiene-rules.ts).
  R("HY-1", "FLAG – Missing Revenue Code", "cdm", "Denials", "F", false),
  R("HY-3", "FLAG – Revenue Code vs CPT", "cdm", "Compliance", "F", false),
  R("HY-5", "FLAG – Unlisted Codes", "cdm", "Denials", "F", false),
  R("HY-6", "FLAG – DME Implant Blood Rev", "cdm", "Compliance", "F", false),
  R("HY-7", "FLAG – Laterality Consistency", "cdm", "Denials", "F", false),
  R("HY-8", "FLAG – Unit Multiplier", "cdm", "Charge capture", "F", false),
  R("HY-9", "FLAG – Dormant Low Volume", "cdm", "Compliance", "F", false),
  R("HY-10", "FLAG – Code Family Gaps", "cdm", "Charge capture", "F", false),
  R("HY-12", "FLAG – Drug Price vs ASP", "pharmacy", "Pricing", "F"),
  R("HY-13", "FLAG – Peer Price Compare", "cdm", "Pricing", "F", false),
  R("HY-14", "FLAG – E/M Price Ladder", "cdm", "Pricing", "F", false),
  R("HY-15", "FLAG – Codes Terminating Soon", "cdm", "Denials", "F", false),
  R("HY-16", "FLAG – No GL Mapping", "cdm", "Compliance", "F", false),
  R("HY-17", "FLAG – Prefix vs Department", "cdm", "Compliance", "F", false),
  R("IM-1", "FLAG – Items Missing from CDM", "cdm", "Charge capture", "F", false),
  R("IM-2", "FLAG – Item Cost vs Price", "cdm", "Pricing", "F"),
  R("CR-3", "FLAG – Drug Price Below Cost", "pharmacy", "Pricing", "F"),
  // Build guide Part 3E (capture-rules.ts): routed to revenue integrity (the CDM owner).
  R("NT-1", "FLAG – New Tech Capture", "cdm", "Charge capture", "F"),
  R("TH-1", "FLAG – Remote Monitoring Codes", "cdm", "Charge capture", "F", false),
  // Build guide inputs (greg-input-rules.ts).
  R("LLC", "FLAG – Late and Lost Charges", "pfs_him", "Charge capture", "F", false),
  R("IP-1", "FLAG – 3-Day Payment Window", "pfs_him", "Compliance", "F"),
  R("IP-2", "FLAG – DRG Severity Mismatch", "pfs_him", "Charge capture", "F", false),
  R("BL-1", "FLAG – Charge Posting Lag", "pfs_him", "Charge capture", "F", false),
  R("BL-2", "FLAG – Bill Lag", "pfs_him", "Charge capture", "F", false),
  R("CR-1", "FLAG – Contract Underpayment", "pfs_him", "Pricing", "F"),
  R("CR-2", "FLAG – Dept Cost-to-Charge", "cdm", "Pricing", "F", false),
  R("TP-1", "FLAG – Therapy Timed Units", "pfs_him", "Compliance", "F", false),
  R("TP-2", "FLAG – Therapy KX Threshold", "pfs_him", "Denials", "F"),
  R("DN-1", "FLAG – Denials by Root Cause", "pfs_him", "Denials", "F"),
  R("DN-2", "FLAG – Front-End Denials", "pfs_him", "Denials", "F"),
  R("BH-1", "FLAG – BH PHP IOP Billing", "pfs_him", "Compliance", "F", false),
  R("BH-2", "FLAG – BH Rev Code and LOC", "pfs_him", "Compliance", "F", false),
  R("BH-3", "FLAG – BH Auth and Denials", "pfs_him", "Denials", "F"),
  R("BH-4", "FLAG – BH Drug Testing", "lab", "Compliance", "F", false),
  R("BH-5", "FLAG – BH LOS and Readmission", "pfs_him", "Compliance", "F", false),
  R("PF-1", "FLAG – Pro Pricing vs Paid", "pfs_him", "Pricing", "F", false),
  R("PF-2", "FLAG – Pro E/M Level Mix", "pfs_him", "Leveling", "F", false),
  R("PF-3", "FLAG – Pro Modifier and NCCI", "pfs_him", "Denials", "F", false),
  R("PF-4", "FLAG – Pro Missed Charges Lag", "pfs_him", "Charge capture", "F", false),
  R("PF-5", "FLAG – Pro Denials", "pfs_him", "Denials", "F"),
  R("PF-6", "FLAG – Pro POS and Telehealth", "pfs_him", "Compliance", "F", false),
  R("PC-1", "FLAG – Pro E/M Modifier 25", "pfs_him", "Denials", "F", false),
  R("PC-2", "FLAG – Pro Injection Infusion", "pfs_him", "Charge capture", "F", false),
  R("PC-3", "FLAG – Pro Specimen Collection", "pfs_him", "Charge capture", "F", false),
  R("PC-4", "FLAG – Pro Vaccine Capture", "pfs_him", "Charge capture", "F", false),
  R("PC-5", "FLAG – Pro Orphan Add-Ons", "pfs_him", "Denials", "F", false),
  R("PC-6", "FLAG – Pro PC-TC Consistency", "pfs_him", "Denials", "F", false),
  R("PC-7", "FLAG – Pro Add-On Capture Use", "pfs_him", "Charge capture", "F", false),
  R("PC-8", "FLAG – Pro Duplicate Lines", "pfs_him", "Denials", "F", false),
  R("PC-9", "FLAG – Pro Device Insertion", "pfs_him", "Charge capture", "F", false),
  R("PC-10", "FLAG – Pro ECG Pairing", "pfs_him", "Charge capture", "F", false),
  // Register rules added December 2026 (build guide Part 3H).
  R("XF-1", "FLAG - Billed Not in CDM", "cdm", "Compliance", "F", false),
  R("JW-1", "FLAG - JW JZ Modifier", "pharmacy", "Compliance", "R/F", false),
  R("HY-11", "FLAG - Stale Pricing", "cdm", "Pricing", "F", false),
  // Markup review (not a register rule, not part of #15, which is underpricing below 1x the fee schedule
  // only): the optional client markup targets (off by default) and the far-above checks (over 4.5x MPFS or
  // CLFS). Kept for the analyst on their own tab, internal only.
  R("MKT", "FLAG - Markup Review", "cdm", "Pricing", "F", false),
].map((r) => [r.ref, r]));

// ── Register keying (Dec 2026 crosswalk, "Her rules to ours" / "Our 116 to hers") ──
// The engine keeps its own refs (stored on findings and in the Rule library); every
// output shows the register ID and the register's FLAG tab name below. Several
// engine refs can share one register rule (#7, #17 and CLFS are all register #15).
export const REGISTER_KEY: Record<string, [string, string]> = {
  "#1": ["#1", "FLAG - Modifier Issues"], "#1 QW": ["#1", "FLAG - Modifier Issues"], "#2": ["#2", "FLAG - Modifier Issues"],
  "#3": ["#3", "FLAG - Multi Rev Code"], "#4": ["#4", "FLAG - Price Variance"], "#5": ["#5", "FLAG - SI Q1-Q4 Packaging"],
  "#6": ["#6", "FLAG - Pass-Through SI=J,K"], "#7": ["#15", "FLAG - Underpriced"], "#8": ["#7", "FLAG - SI=A Non-OPPS"],
  "#9": ["#8", "FLAG - SI=A Non-OPPS"], "#10": ["#9", "FLAG - Bilateral Pricing"], "#11": ["#10", "FLAG - Bundled SI=B"],
  "#12": ["#11", "FLAG - Pharmacy UOM Mismatch"], "#13": ["#12", "FLAG - Duplicate CDM Lines"], "#14": ["#13", "FLAG - Self-Admin Drugs Rev637"],
  "#15": ["#14", "FLAG - Self-Admin Drugs Rev637"], "#16": ["#14", "FLAG - Self-Admin Drugs Rev637"], "#17": ["#15", "FLAG - Underpriced"],
  "#18": ["#16", "FLAG - Inactive Formulary"], "#19": ["#17", "FLAG - Add-On Codes"], "#20": ["#18", "FLAG - Retired HCPCS"],
  "#21": ["#19", "FLAG - Vaccine Admin Codes"], "#22": ["#20", "FLAG - Zero Price"], "#23": ["#21", "FLAG - Co-Billing Patterns"],
  "#24": ["JW-1", "FLAG - JW JZ Modifier"], "#25": ["#23", "FLAG - Inpatient-Only IPO"], "#26": ["#24", "FLAG - 340B Modifiers JG-TB"],
  "#27": ["#25", "FLAG - NCCI MUE Unit Caps"], "#28": ["#26", "FLAG - CDM Governance Review"], "#29": ["XF-1", "FLAG - Billed Not in CDM"],
  "#30": ["#28", "FLAG - Medical Necessity"], "#31": ["#29", "FLAG - Device Credit Recall"], "#32": ["#30", "FLAG - NDC Reporting"],
  "#33": ["#31", "FLAG - Observation SI=N"], "#34": ["#32", "FLAG - Modifier 25 Same-Day EM"], "#35": ["#33", "FLAG - NCCI PTP Unbundling"],
  "#36": ["#26", "FLAG - CDM Governance Review"], "#37": ["#34", "FLAG - Denials & KPI"], "#38": ["#35", "FLAG - Lab Panel Rebundling"],
  "#39": ["#36", "FLAG - Drug Admin Hierarchy"], "#40": ["#37", "FLAG - Routine Supplies"], "#41": ["#38", "FLAG - Non-Covered SI=E1-E2"],
  "#42": ["#39", "FLAG - Soft vs Hard Code"], "#43": ["#40", "FLAG - Nomenclature & GL Map"], "#44": ["#41", "FLAG - Price Transparency"],
  "#45": ["#42", "FLAG - Skin Substitutes (CTP)"], "#46": ["#43", "FLAG - Blood Products (P9xxx)"], "#47": ["#44", "FLAG - PBD Location Modifiers"],
  CLFS: ["#15", "FLAG - Underpriced"], PEER: ["HY-13", "FLAG - Peer Price Compare"], RVU: ["HY-9", "FLAG - Dormant Low Volume"],
  IM: ["IM-1", "FLAG - Items Missing from CDM"], LLC: ["#27", "FLAG - Late and Lost Charges"],
  X1: ["X1", "FLAG - ED Level Mix"], X2: ["X2", "FLAG - OP E/M Level Mix"], X3: ["X3", "FLAG - Surgery Level Mix"], X4: ["X4", "FLAG - Endoscopy Level Mix"],
  "CC-3": ["CC-3", "FLAG - Blood Companions"], "CC-4": ["CC-4", "FLAG - Device Companions"], "CC-5": ["CC-5", "FLAG - Vaccine Companions"],
  "CC-6": ["CC-6", "FLAG - Collection Companions"], "CC-7": ["CC-7", "FLAG - Imaging Companions"], "CC-10": ["CC-10", "FLAG - Procedure Follow-On"],
};
for (const g of Object.values(GREG_RULES)) {
  const k = REGISTER_KEY[g.ref];
  if (k) { g.reg = k[0]; g.tab = k[1]; }
  g.tab = g.tab.replace(/^FLAG\s*–\s*/, "FLAG - ");
}

/** Engine refs no longer in the register: #24 (drug waste) folded into JW-1, MRI bundling retired (CC-7 covers contrast pairing). */
export const RETIRED_REFS = new Set<string>(["#24", "MRI"]);

/** Rewrite engine refs in a label ("#1 / #19", "CLFS") as register IDs ("#1 / #17", "#15"). */
export function toRegisterRefs(label: string): string {
  return String(label || "").replace(/#\d+( QW)?|\b(CLFS|PEER|RVU|IM|LLC|MRI)\b/g, (m) => REGISTER_KEY[m]?.[0] ?? GREG_RULES[m]?.reg ?? m);
}

/** Register ID ("#15", "XF-1", "CC-2") of a finding, or null when it maps to no register rule. */
export function registerIdFor(ruleId?: string | null, category?: string | null): string | null {
  return gregRuleFor(ruleId, category)?.reg ?? null;
}

// ── Engine rule id → Greg ref ───────────────────────────────
// Exact ids first, then prefixes (longest match wins).
const ENGINE_EXACT: Record<string, string> = {
  "S.2": "#43", "S.3": "HY-4", "S.4": "HY-2", "12": "#20", "CODE.invalid": "HY-2", "CODE.unknown": "HY-2",
  "SI.E1": "#41", "SI.E2": "#41", "8.B": "#11", "8.Q": "#5", "15": "#6", "15.ASP": "#6", "3.3": "#43",
  "2b": "#21", "NC": "#8", "U": "#17", "MK.high": "MKT", "SIA": "#17", "6.5": "#22", "3.2": "#4", "3.2b": "#4",
  "1.11": "#13", "1.3": "#3", "1.7": "#3", "1.8": "#3", "1.9": "#3", "M": "#3", "M.dept": "#3", "2c.F": "#31", "2c.R": "#31",
  "MOD.invalid": "#1", "2.4": "#2", "10.B": "#10", "10": "#10", "R1": "#1", "R4": "#1", "7": "#12",
  "637": "#14", "INF": "#18", "NDC": "#32", "UOM": "#12", "UOM.pkg": "#12", "PBU": "#12", "L1": "#38", "L1.claims": "#38", "L2": "#38",
  "L3.low": "MKT", "MK.target": "MKT", "L3.below": "#17", "L3.high": "MKT", "A1": "#19", "2.1": "#40", "DEN": "#37", "PVP.low": "#17",
  "IM.device": "CC-4", "IM.device_missing": "CC-4", "IM.rev": "#3", "NCCI.mue": "#27",
  "C59": "#2", "CUNIT": "#27",
  "13": "#1", "13.claims": "#1",   // CDM line missing the modifier billed in R&U (modifier hardcoding)
  // Register rules (register-rules.ts) and the legacy 837 claim-line rules.
  "SIA.above": "#9", "637.paid": "#15", "637.exception": "#16", "BNC": "XF-1", "CNIC": "XF-1", "C25": "#34",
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
  ["NCCI.ptp", "#35"], ["DEN.", "#37"], ["PT.", "#44"], ["BM.", "PEER"], ["PC.", "PEER"], ["RVU.", "RVU"],
  ["M25.", "#34"], ["OBS.", "#33"], ["IPO.", "#25"], ["JWZ.", "JW-1"], ["B340.", "#26"], ["QW.", "#1 QW"],
  ["MN.", "#30"], ["COB.", "#23"], ["DAH.", "#39"], ["SHC.", "#42"], ["SKIN.", "#45"], ["PBD.", "#47"], ["CC9.", "CC-9"],
  ["HY4.", "HY-4"], ["LLC.", "LLC"], ["IP2.", "IP-2"], ["BL2.", "BL-2"], ["CR2.", "CR-2"],
  ["BH1.", "BH-1"], ["BH2.", "BH-2"], ["BH3.", "BH-3"], ["BH4.", "BH-4"], ["BH5.", "BH-5"],
  ["PF1.", "PF-1"], ["PF2.", "PF-2"], ["PF3.", "PF-3"], ["PF4.", "PF-4"], ["PF5.", "PF-5"], ["PF6.", "PF-6"],
  ["PC10.", "PC-10"], ["PC1.", "PC-1"], ["PC2.", "PC-2"], ["PC3.", "PC-3"], ["PC4.", "PC-4"], ["PC5.", "PC-5"], ["PC6.", "PC-6"], ["PC7.", "PC-7"], ["PC8.", "PC-8"], ["PC9.", "PC-9"],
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
  [/billed not in cdm/, "XF-1"],
  [/jw jz modifier|drug waste/, "JW-1"],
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
  // XF-1 (billed, not on the CDM) has no CDM line by definition and keeps its own tab too.
  if (!lineTied) { const r = gregRuleFor(ruleId, category); return r?.cat === "Leveling" || r?.ref === "XF-1" ? r.tab : NOT_TIED; }
  return gregRuleFor(ruleId, category)?.tab ?? "Hospital CDM + All Flags";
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

// ── Internal-only rules (never an action for the hospital) ──
// Count-only ("Not valued") findings from actionable rules are client-facing
// (Dec 2026 answers, item 1). These are the exceptions: records and inventory
// lists for the analyst, not a change the hospital is asked to make.
//   GOV.log (#28 / #36)  governance log built from the setup answers
//   15                   pass-through status inventory (the ASP check 15.ASP is the action)
//   8.Q                  conditional packaging inventory (payment depends on the claim)
//   RVU.*                RVU / low-volume, informational
//   X1..X4 .dist         level distribution counts, reference only (the over / under prompts are the action)
//   637.exception        payable exceptions on 0637 (J7620 and the like): excluded from the self-administered flag
//   NC                   new or recommended codes absent from the CDM: a suggestion list, not a correction
//   SIA.above            SI=A lines at or above the fee schedule: inventory, logged at $0
//   PC.packaged          peer comparison on a packaged code: context only
//   PC.multiline         same code on several lines (peer view): context only
export const INTERNAL_ONLY_RULES: { match: RegExp; why: string }[] = [
  { match: /^GOV\./, why: "Governance log for the analyst" },
  { match: /^15$/, why: "Pass-through status inventory" },
  { match: /^8\.Q$/, why: "Conditional packaging inventory" },
  { match: /^RVU\./, why: "Informational RVU and low-volume view" },
  { match: /^X[1-4]\.dist$/, why: "Level distribution counts, reference only" },
  { match: /^(MK\.high|L3\.high)$/, why: "Markup review: priced far above the fee schedule (not a register rule; #15 tests underpricing only)" },
  { match: /^637\.exception$/, why: "Payable exception on revenue code 0637 (for example J7620): informational, not a self-administered drug flag" },
  { match: /^NC$/, why: "New or recommended code suggestions" },
  { match: /^SIA\.above$/, why: "Fee-schedule inventory at or above the schedule" },
  { match: /^PC\.(packaged|multiline)$/, why: "Peer comparison context" },
];

/** Is this engine rule an action for the hospital? (false = internal record or inventory) */
export function isActionableRule(ruleId?: string | null, category?: string | null): boolean {
  const id = String(ruleId || "");
  if (INTERNAL_ONLY_RULES.some((r) => r.match.test(id))) return false;
  const ref = gregRefFor(ruleId, category);
  if (ref === "#28" || ref === "#36") return false;
  return true;
}

/**
 * Initial client status for a finding. Every finding from an actionable rule is
 * client-facing, including count-only ("Not valued") findings: they go to the
 * owning department as a count and a reason, never into a dollar total. A
 * finding from a rule that is not validated, or from an internal-only rule
 * (INTERNAL_ONLY_RULES), stays internal only.
 */
export function condense(f: { level: Level; actionable?: boolean; validated?: boolean }): "included" | "internal_only" {
  if (f.validated === false) return "internal_only";
  if (f.actionable === false) return "internal_only";
  return "included";
}

/** Count-only: a client-facing finding with no dollar figure (never summed). */
export function isNotValued(f: { level?: string | null; net_realizable?: number | null }): boolean {
  if (f.level === "compliance") return false;   // compliance carries exposure, shown separately
  return !(f.level === "$" && Number(f.net_realizable) > 0);
}
export const NOT_VALUED = "Not valued";

/**
 * Why a count-only finding carries no dollar figure (client-safe). A rule can
 * give a line-specific reason on its payload (value_note); this is the default.
 */
export function notValuedReason(ruleId?: string | null, category?: string | null, level?: string | null): string {
  const id = String(ruleId || "");
  const ref = gregRefFor(ruleId, category);
  if (level === "gate" || ref === "#20" || ref === "HY-2") return "The code is retired, missing or invalid, so the claim line is rejected or denied. The fix is a CDM correction; the value depends on what is billed after the fix.";
  if (ref === "#22") return "The line has no price, so there is nothing to measure it against. The value depends on the price the hospital sets.";
  if (/^NCCI\.|^CUNIT$/.test(id) || ref === "#35" || ref === "#27") return "A coding edit: the payer denies or reduces the line. The value depends on how each payer applies the edit, so it is counted, not valued.";
  if (ref === "#34" || ref === "#2" || ref === "#19" || ref === "#39" || ref === "#23" || ref === "#30") return "A coding or documentation question. The value depends on what the chart supports, so it is counted, not valued.";
  if (ref === "CC-10") return "A follow-on rate gap for review against the baseline, not a case-level error.";
  if (ref && ref.startsWith("CC-")) return "A companion charge appears to be missing. The value depends on the charge rate for the missing service, so it is counted, not valued.";
  if (ref === "#1" || ref === "#1 QW" || ref === "#47") return "A modifier fix. The value depends on payer behavior, so it is counted, not valued.";
  if (ref === "#4" || ref === "PEER" || ref === "#10" || ref === "#17") return "A pricing review. The value depends on a pricing decision the hospital has not made yet.";
  if (ref === "X1" || ref === "X2" || ref === "X3" || ref === "X4") return "A level distribution review prompt. The value depends on chart review.";
  return "No dollar figure can be proven from the files alone, so it is counted, not valued.";
}

// ── Net realizable (Dec 2026: realization by payer class) ───
// Realization = the share of gross CHARGES a payer class collects. Planning
// assumptions from general experience, not client actuals; each client can
// replace them (organizations.settings.realization_rates). They apply only to
// findings measured in charge dollars (missing charges, price changes, billing
// units, denials). Findings already measured in payment dollars (lab below
// CLFS, fee-schedule and payer-allowed gaps, drug below ASP) count at 100%.
export type PayerClass = "medicare" | "medicare_advantage" | "commercial" | "medicaid" | "self_pay";
export type RealizationKey = PayerClass;
export const PAYER_CLASSES: PayerClass[] = ["medicare", "medicare_advantage", "commercial", "medicaid", "self_pay"];

export const REALIZATION_LABELS: Record<RealizationKey, string> = {
  medicare: "Medicare",
  medicare_advantage: "Medicare Advantage",
  commercial: "Commercial",
  medicaid: "Medicaid",
  self_pay: "Self pay",
};

export const DEFAULT_REALIZATION_RATES: Record<RealizationKey, number> = {
  medicare: 0.22,
  medicare_advantage: 0.2,
  commercial: 0.35,
  medicaid: 0.15,
  self_pay: 0.05,
};

export const REALIZATION_NOTE =
  "Share of gross charges collected, by payer class. Planning assumptions from general experience, not client actuals. Replace them with the client's own figures once they are known.";

/** A client's rates: their overrides (payer-class keys only) over the defaults. */
export function realizationRatesFrom(raw: unknown): Record<RealizationKey, number> {
  const out = { ...DEFAULT_REALIZATION_RATES };
  if (raw && typeof raw === "object") {
    for (const k of PAYER_CLASSES) {
      const n = Number((raw as any)[k]);
      if ((raw as any)[k] != null && Number.isFinite(n) && n >= 0 && n <= 1) out[k] = n;
    }
  }
  return out;
}
/** Only the payer-class overrides (older finding-type keys are dropped). */
export function realizationOverridesFrom(raw: unknown): Partial<Record<RealizationKey, number>> {
  const out: Partial<Record<RealizationKey, number>> = {};
  if (raw && typeof raw === "object") for (const k of PAYER_CLASSES) {
    const v = (raw as any)[k]; const n = Number(v);
    if (v != null && v !== "" && Number.isFinite(n) && n >= 0 && n <= 1) out[k] = n;
  }
  return out;
}

/** Payer class of a payer name or financial class ("Medicare Advantage", "BCBS", "Self Pay", "MCD"...). Null = unknown. */
export function payerClassOf(v: unknown): PayerClass | null {
  const s = String(v ?? "").toLowerCase().replace(/[^a-z0-9+ ]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (/medicare (advantage|adv|replacement|hmo|ppo)|\bmc ?adv|\bmapd?\b|\bpart c\b|advantage/.test(s)) return "medicare_advantage";
  if (/medicaid|\bmcd\b|\bmcaid\b|chip\b|state plan/.test(s)) return "medicaid";
  if (/medicare|\bmcr\b|\bmc\b/.test(s)) return "medicare";
  if (/self ?pay|uninsured|private pay|\bsp\b|charity/.test(s)) return "self_pay";
  if (/commercial|blue|bcbs|aetna|cigna|united|\buhc\b|humana|managed|hmo|ppo|tricare|champva|work(er)?s? ?comp|auto|liability|other|insurance/.test(s)) return "commercial";
  return null;
}

/** Gross charge dollars by payer class (weights; need not sum to 1). */
export type PayerMix = Partial<Record<PayerClass, number>>;
/** A finding's gross split: charge dollars by payer class, plus payment-basis dollars (counted at 100%). */
export type GrossByPayer = Partial<Record<PayerClass | "payment", number>>;

/** Is a finding's dollar figure in charges (payer-class realization applies) or already in payment dollars? */
export function grossBasisFor(ruleId?: string | null, category?: string | null): "charges" | "payment" {
  const id = String(ruleId || "");
  if (id === "15.ASP" || id === "L3.low" || id === "L3.below" || id === "PVP.low" || id === "SIA" || id === "U") return "payment";
  const rule = gregRuleFor(ruleId, category);
  // #7 / #9 / #17 / CLFS: priced below a fee schedule or below what payers allowed.
  // X1 to X4: level shifts valued at what the named payers paid per level (q19).
  if (rule && ["#7", "#9", "#17", "CLFS", "X1", "X2", "X3", "X4"].includes(rule.ref)) return "payment";
  return "charges";
}

/** Normalize a mix to shares (sum 1). Null when it carries no dollars. */
export function mixShares(mix: PayerMix | null | undefined): PayerMix | null {
  if (!mix) return null;
  const tot = PAYER_CLASSES.reduce((s, k) => s + Math.max(0, Number(mix[k]) || 0), 0);
  if (!(tot > 0)) return null;
  const out: PayerMix = {};
  for (const k of PAYER_CLASSES) { const v = Math.max(0, Number(mix[k]) || 0); if (v > 0) out[k] = v / tot; }
  return out;
}

/** Split a finding's gross into payer classes (charges) or the payment bucket. */
export function splitGross(gross: number, basis: "charges" | "payment", mix: PayerMix | null | undefined): GrossByPayer {
  const g = Math.max(0, Number(gross) || 0);
  if (basis === "payment") return { payment: g };
  const sh = mixShares(mix) || { commercial: 1 };
  const out: GrossByPayer = {};
  for (const k of PAYER_CLASSES) if (sh[k]) out[k] = Math.round(g * (sh[k] as number) * 100) / 100;
  return out;
}

/** Net = Σ charge dollars × payer-class rate + payment dollars. Never negative. */
export function netOfSplit(split: GrossByPayer | null | undefined, rates?: Partial<Record<RealizationKey, number>> | null): number {
  if (!split) return 0;
  let n = Math.max(0, Number(split.payment) || 0);
  for (const k of PAYER_CLASSES) {
    const r = rates?.[k] ?? DEFAULT_REALIZATION_RATES[k];
    n += Math.max(0, Number(split[k]) || 0) * (Number.isFinite(r) ? r : 0);
  }
  return Math.max(0, n);
}

/** Effective realization of a split (net / gross), for display. */
export function blendedRateOf(split: GrossByPayer | null | undefined, rates?: Partial<Record<RealizationKey, number>> | null): number | null {
  if (!split) return null;
  const g = (Object.values(split) as number[]).reduce((s, v) => s + (Number(v) || 0), 0);
  return g > 0 ? netOfSplit(split, rates) / g : null;
}

/** Add one split into another (action totals). */
export function addSplit(into: GrossByPayer, s: GrossByPayer | null | undefined): GrossByPayer {
  if (!s) return into;
  for (const k of [...PAYER_CLASSES, "payment"] as (PayerClass | "payment")[]) {
    const v = Number(s[k]) || 0; if (v) into[k] = (into[k] || 0) + v;
  }
  return into;
}

// ── Confidence and cadence (Dec 2026 answers, item 2) ──────
// Confidence: High = the file data alone proves it (zero price, missing or
// malformed codes, retired codes, CDM price below CLFS for Medicare volume);
// Medium = needs an assumption such as payer mix or a rate (companion-charge
// rules, drug price vs ASP); Low = depends on a benchmark or judgment (peer
// comparison, dormant-line cleanup value). The old "Expected" reads as Medium.
// Cadence: recurring = the cause keeps producing the loss (charge capture gaps,
// underpriced lines, missing companion charges); one_time = a single CDM
// correction fixes it (zero price, retired codes, malformed fields, hygiene).
export type Confidence = "High" | "Medium" | "Low";
export const CONFIDENCES: Confidence[] = ["High", "Medium", "Low"];
export const DEFAULT_CONFIDENCE_WEIGHTS: Record<Confidence, number> = { High: 1, Medium: 0.75, Low: 0.5 };
export type Cadence = "recurring" | "one_time";

/** Confidence label from any stored value ("Expected" and unknown values are Medium). */
export function normConfidence(c?: string | null): Confidence {
  const s = String(c || "").trim().toLowerCase();
  if (s === "high") return "High";
  if (s === "low") return "Low";
  return "Medium";
}
export function normCadence(c?: string | null): Cadence {
  return /^one[_ -]?time$/i.test(String(c || "").trim()) ? "one_time" : "recurring";
}
/** Per-client confidence weights with the old "Expected" key read as Medium. */
export function normWeights(w: Record<string, any> | null | undefined): Partial<Record<Confidence, number>> | null {
  if (!w || typeof w !== "object") return null;
  const out: Partial<Record<Confidence, number>> = {};
  const n = (v: any) => (v == null || v === "" ? NaN : Number(v));
  for (const k of CONFIDENCES) if (Number.isFinite(n(w[k]))) out[k] = n(w[k]);
  if (out.Medium == null && Number.isFinite(n(w.Expected))) out.Medium = n(w.Expected);
  return Object.keys(out).length ? out : null;
}

// ── Rule defaults: confidence, cadence, phase ───────────────
// Phases by test, not by rule number (item 3):
//   1  CDM correction, high confidence, little approval
//   2  a department must confirm or change a workflow (charge capture, companions, coding edits)
//   3  a price change through the pricing and approval cycle (CLFS, ASP, peer, underpriced)
//   4  structural or ongoing monitoring (compliance, leveling, price transparency)
// Every register ref has a row (the harness checks it); engine ids reach a row
// through gregRefFor. ENGINE_DEFAULTS refines a ref for single engine ids.
export type Phase = 1 | 2 | 3 | 4;
export interface RuleDefaults { confidence: Confidence; cadence: Cadence; phase: Phase }
const RD = (confidence: Confidence, cadence: Cadence, phase: Phase): RuleDefaults => ({ confidence, cadence, phase });
const H = "High", M = "Medium", L = "Low", REC = "recurring", ONE = "one_time";
export const RULE_DEFAULTS: Record<string, RuleDefaults> = {
  "#1": RD(H, ONE, 1), "#1 QW": RD(M, ONE, 2), "#2": RD(L, REC, 2), "#34": RD(M, REC, 2), "#35": RD(H, REC, 2), "#27": RD(H, REC, 2),
  "#19": RD(H, REC, 2), "#3": RD(H, ONE, 1), "#5": RD(M, ONE, 1), "#11": RD(H, ONE, 1), "#33": RD(H, REC, 2), "#25": RD(H, REC, 4),
  "#6": RD(M, REC, 3), "#7": RD(M, REC, 3), "#8": RD(L, ONE, 2), "#9": RD(M, REC, 3), "#4": RD(L, REC, 3), "#17": RD(M, REC, 3),
  "#10": RD(M, REC, 3), "#22": RD(H, ONE, 1), "#13": RD(H, ONE, 1), "#31": RD(M, REC, 2), "MKT": RD(L, REC, 3), "#12": RD(H, REC, 2),
  "#18": RD(H, ONE, 1), "#14": RD(H, REC, 4), "#15": RD(H, REC, 4), "#16": RD(H, REC, 4), "#24": RD(M, REC, 2), "#26": RD(M, REC, 2),
  "#32": RD(H, ONE, 2), "#21": RD(H, REC, 1), "#20": RD(H, ONE, 1), "#30": RD(L, REC, 4), "#23": RD(M, REC, 2), "#44": RD(H, ONE, 4),
  "#37": RD(M, REC, 2), "#38": RD(H, REC, 2), "CLFS": RD(H, REC, 3), "#39": RD(M, REC, 2), "#40": RD(M, REC, 2), "#41": RD(H, REC, 2),
  "#42": RD(M, ONE, 4), "#43": RD(H, ONE, 1), "#28": RD(L, ONE, 4), "#36": RD(L, ONE, 4), "#29": RD(M, REC, 2), "#45": RD(M, REC, 2),
  "#46": RD(M, REC, 2), "#47": RD(M, ONE, 1), "HY-2": RD(H, ONE, 1), "HY-4": RD(H, ONE, 1),
  "X1": RD(L, REC, 4), "X2": RD(L, REC, 4), "X3": RD(L, REC, 4), "X4": RD(L, REC, 4),
  "CC-1": RD(M, REC, 2), "CC-2": RD(M, REC, 2), "CC-3": RD(M, REC, 2), "CC-4": RD(M, REC, 2), "CC-5": RD(M, REC, 2), "CC-6": RD(M, REC, 2),
  "CC-7": RD(M, REC, 2), "CC-8": RD(M, REC, 2), "CC-9": RD(M, REC, 2), "CC-10": RD(L, REC, 2), "CC-11": RD(M, REC, 2), "CC-12": RD(M, REC, 2),
  "CC-13": RD(M, REC, 2), "PEER": RD(L, REC, 3), "RVU": RD(L, ONE, 4), "IM": RD(M, ONE, 2),
  // Build guide Parts 3D / 3F / 3G (hygiene-rules.ts).
  "HY-1": RD(H, ONE, 1), "HY-3": RD(M, ONE, 1), "HY-5": RD(L, ONE, 1), "HY-6": RD(M, ONE, 1), "HY-7": RD(M, ONE, 1), "HY-8": RD(M, REC, 1),
  "HY-9": RD(L, ONE, 2), "HY-10": RD(L, REC, 2), "HY-12": RD(M, REC, 3), "HY-13": RD(L, REC, 3), "HY-14": RD(M, ONE, 3), "HY-15": RD(H, ONE, 1),
  "HY-16": RD(M, ONE, 4), "HY-17": RD(M, ONE, 4), "IM-1": RD(M, REC, 2), "IM-2": RD(H, REC, 3), "CR-3": RD(H, REC, 3),
  "NT-1": RD(M, REC, 2), "TH-1": RD(L, ONE, 2),
  "XF-1": RD(H, REC, 1), "JW-1": RD(H, REC, 2), "HY-11": RD(L, REC, 3),
  "LLC": RD(M, REC, 2), "IP-1": RD(H, REC, 2), "IP-2": RD(M, REC, 3), "BL-1": RD(M, REC, 2), "BL-2": RD(M, REC, 2), "CR-1": RD(H, REC, 2), "CR-2": RD(M, ONE, 3),
  "TP-1": RD(H, REC, 2), "TP-2": RD(H, REC, 2), "DN-1": RD(H, REC, 2), "DN-2": RD(H, REC, 2),
  "BH-1": RD(H, REC, 2), "BH-2": RD(M, REC, 2), "BH-3": RD(H, REC, 2), "BH-4": RD(M, REC, 2), "BH-5": RD(L, REC, 4),
  "PF-1": RD(M, ONE, 3), "PF-2": RD(L, REC, 4), "PF-3": RD(M, REC, 2), "PF-4": RD(M, REC, 2), "PF-5": RD(H, REC, 2), "PF-6": RD(M, REC, 2),
  "PC-1": RD(H, REC, 2), "PC-2": RD(H, REC, 2), "PC-3": RD(M, REC, 2), "PC-4": RD(M, REC, 2), "PC-5": RD(H, REC, 2), "PC-6": RD(H, REC, 2),
  "PC-7": RD(M, REC, 2), "PC-8": RD(H, REC, 2), "PC-9": RD(M, REC, 2), "PC-10": RD(M, REC, 2),
};
/** Single engine ids that differ from their register ref's defaults. */
const ENGINE_DEFAULTS: Record<string, Partial<RuleDefaults>> = {
  "15.ASP": { confidence: M, cadence: REC, phase: 3 },     // drug price vs ASP: a price change
  "L3.high": { confidence: M },                             // above the lab band: a pricing judgment
  "SIA.above": { confidence: L },
  "DEN.": { confidence: M },
};
const DEFAULT_RD: RuleDefaults = RD(M, REC, 2);

/** Default confidence, cadence and phase for an engine rule id (or register ref). */
export function ruleDefaultsFor(ruleId?: string | null, category?: string | null): RuleDefaults & { ref: string | null } {
  const ref = gregRefFor(ruleId, category);
  const base = (ref && RULE_DEFAULTS[ref]) || DEFAULT_RD;
  const id = String(ruleId || "");
  const eng = ENGINE_DEFAULTS[id] || Object.entries(ENGINE_DEFAULTS).find(([k]) => k.endsWith(".") && id.startsWith(k))?.[1] || {};
  return { ...base, ...eng, ref };
}

/** Rule library override (rule_sources.confidence / cadence) wins over the default. */
export interface RuleMetaOverride { confidence?: string | null; cadence?: string | null }
export function ruleMetaFor(ruleId: string | null | undefined, category: string | null | undefined, override?: RuleMetaOverride | null): { confidence: Confidence; cadence: Cadence } {
  const d = ruleDefaultsFor(ruleId, category);
  const oc = String(override?.confidence || "").trim();
  const od = String(override?.cadence || "").trim();
  return { confidence: oc ? normConfidence(oc) : d.confidence, cadence: od ? normCadence(od) : d.cadence };
}

/** Phase for a finding: per-engagement override (by register ref) wins over the default map. */
export function phaseForRule(ruleId?: string | null, category?: string | null, overrides?: Record<string, number> | null): Phase {
  const d = ruleDefaultsFor(ruleId, category);
  const o = d.ref ? Number(overrides?.[d.ref]) : NaN;
  return o === 1 || o === 2 || o === 3 || o === 4 ? (o as Phase) : d.phase;
}

/** Rule-to-Source validation: is this engine rule (or its register ref) validated in the Rule library? */
export function isRuleValidated(ruleId: string | null | undefined, statusByRule: Map<string, string> | Record<string, { status?: string } | string>): boolean {
  const get = (k: string): string | undefined => {
    if (statusByRule instanceof Map) return statusByRule.get(k);
    const v = (statusByRule as any)[k];
    return typeof v === "string" ? v : v?.status;
  };
  const id = String(ruleId || "");
  if (get(id) === "validated") return true;
  const ref = gregRefFor(id, null);
  return !!ref && get(ref) === "validated";
}

// ── Coding method (soft-coded vs hard-coded), item 7 ───────
// Soft-coded: HIM coders assign the CPT on the claim (the CDM line carries no
// fixed code); hard-coded: the CDM line carries the code. A retired code on a
// soft-coded line also needs HIM (the encoder), so HIM is the secondary owner.
export type CodingMethod = "Soft-coded" | "Hard-coded";
export const CODING_METHODS: CodingMethod[] = ["Soft-coded", "Hard-coded"];
export const SECONDARY_HIM = "PFS / HIM";
export function normCodingMethod(v: unknown): CodingMethod | null {
  const s = String(v ?? "").trim().toLowerCase();
  if (/^soft/.test(s)) return "Soft-coded";
  if (/^hard/.test(s)) return "Hard-coded";
  return null;
}
/** Surgical CPT range 10000-69999: soft-coded by default when the hospital has not said. */
export function isSurgicalCpt(code: unknown): boolean {
  const s = String(code ?? "").trim();
  if (!/^\d{5}$/.test(s)) return false;
  const n = Number(s);
  return n >= 10000 && n <= 69999;
}
/**
 * Coding method of a CDM line: the hospital's answer (workbook import) wins,
 * then a whole-CDM answer to setup question 31 ("all hard-coded" / "all
 * soft-coded"), then the surgical range default. Null = not known (treated as hard-coded).
 */
export function codingMethodFor(line: { coding_method?: string | null; hcpcs_cpt_code?: string | null } | null | undefined, q31?: unknown): CodingMethod | null {
  const own = normCodingMethod(line?.coding_method);
  if (own) return own;
  const a = String(q31 ?? "");
  if (/\b(all|everything|every line)\b[^.]*\bhard[- ]?coded\b|\bno(thing)?\b[^.]*\bsoft[- ]?coded\b/i.test(a)) return "Hard-coded";
  if (/\b(all|everything|every line)\b[^.]*\bsoft[- ]?coded\b|\bno(thing)?\b[^.]*\bhard[- ]?coded\b/i.test(a)) return "Soft-coded";
  return isSurgicalCpt(line?.hcpcs_cpt_code) ? "Soft-coded" : null;
}
/** Secondary owner of a finding: HIM on retired-code (#20) findings on soft-coded lines. */
export function secondaryOwnerFor(ruleId: string | null | undefined, method: CodingMethod | null): string | null {
  return gregRefFor(ruleId, null) === "#20" && method === "Soft-coded" ? SECONDARY_HIM : null;
}

// ── Part D routing table (one primary department per register ref) ──
// #20 is listed under Chargemaster / Finance only (primary owner, revenue
// integrity); HIM is a secondary owner on soft-coded lines, not a second row.
export function refsByDepartment(): Record<Department, string[]> {
  const out = Object.fromEntries(DEPARTMENTS.map((d) => [d, [] as string[]])) as Record<Department, string[]>;
  for (const g of Object.values(GREG_RULES)) out[FAMILY_DEPT[g.family]].push(g.ref);
  return out;
}

/** Confidence-weighted net, used to rank the action list. */
export function weightedNet(net: number, confidence: Confidence, weights?: Partial<Record<Confidence, number>> | null): number {
  const w = weights?.[confidence] ?? DEFAULT_CONFIDENCE_WEIGHTS[confidence];
  return net * w;
}

// ── Engagement tiers ────────────────────────────────────────
export type Tier = "cdm_review" | "rapid" | "full" | "remediation";
export const TIER_KEYS: Tier[] = ["cdm_review", "rapid", "full", "remediation"];

// ── CDM Review fit (register column K, "Proposed for CDM Review") ──
// Yes: runs in a CDM Review. Partial: the chargemaster side runs; the claims side stays in the
// Full Diagnostic. No: needs claims, an encounter log or other files, so it does not run.
export const CDM_REVIEW_FIT: Record<string, "Yes" | "Partial" | "No"> = { "#3": "Yes", "#12": "Yes", "#20": "Yes", "HY-1": "Yes", "HY-2": "Yes", "HY-3": "Yes", "HY-4": "Yes", "HY-5": "Yes", "HY-9": "Yes", "#18": "Yes", "#40": "Yes", "#16": "Yes", "HY-6": "Yes", "IM-1": "Yes", "HY-15": "Yes", "HY-16": "Yes", "HY-17": "Yes", "#4": "Yes", "#8": "Yes", "#9": "Yes", "#15": "Partial", "HY-11": "Yes", "HY-12": "Yes", "HY-13": "Yes", "IM-2": "Yes", "PF-1": "No", "#41": "Yes", "HY-14": "Yes", "CR-1": "No", "CR-2": "Yes", "CR-3": "Yes", "#5": "Yes", "#6": "Yes", "#10": "Yes", "#23": "Partial", "#31": "Partial", "#38": "Yes", "NT-1": "Partial", "#1": "Partial", "#2": "Yes", "#21": "No", "#25": "No", "#32": "No", "#33": "No", "#17": "Yes", "HY-7": "Yes", "HY-10": "Yes", "#44": "Yes", "PF-3": "No", "PC-1": "No", "PC-5": "No", "PC-8": "No", "PC-6": "No", "#35": "Partial", "#11": "Yes", "#13": "Yes", "#14": "Partial", "#19": "Yes", "#22": "No", "#24": "No", "#30": "Partial", "#36": "No", "HY-8": "Yes", "JW-1": "No", "#7": "Yes", "#27": "No", "#28": "No", "#29": "Yes", "#37": "Yes", "#42": "Yes", "#43": "Yes", "TH-1": "Yes", "PF-4": "No", "PC-9": "No", "PC-10": "No", "BL-1": "No", "BL-2": "No", "XF-1": "No", "CC-1": "No", "CC-2": "No", "CC-3": "No", "CC-4": "Partial", "CC-5": "No", "CC-6": "No", "CC-7": "No", "CC-8": "No", "CC-9": "No", "CC-10": "No", "CC-11": "No", "CC-12": "No", "CC-13": "No", "PC-2": "No", "PC-3": "No", "PC-4": "No", "PC-7": "No", "X1": "No", "X2": "No", "X3": "No", "X4": "No", "PF-2": "No", "BH-1": "No", "BH-2": "No", "BH-3": "No", "BH-4": "No", "BH-5": "No", "#26": "Yes", "#34": "No", "#39": "Yes", "PF-5": "No", "PF-6": "No", "TP-1": "No", "TP-2": "No", "IP-1": "No", "IP-2": "No", "DN-1": "No", "DN-2": "No" };
/** CDM Review fit of an engine ref (via its register ID). */
export function cdmReviewFit(ref: string): "Yes" | "Partial" | "No" {
  const reg = GREG_RULES[ref]?.reg ?? ref;
  return CDM_REVIEW_FIT[reg] ?? "No";
}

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
  cdm_review: {
    name: "CDM Review", short: "CDM Review",
    files: "CDM and Revenue & Usage (pharmacy formulary, item master and GL list optional). No claims data",
    setup: "Setup Questionnaire",
    runs: "The rules marked CDM Review in the Rule library: chargemaster hygiene, pricing, status indicators, drug units and the chargemaster side of the partial rules. Claims rules do not run",
    out: "CDM findings by department and the chargemaster change list",
    time: "About 1 to 2 weeks",
    ruleTiers: [], requiredFiles: ["cdm", "ru"], optionalFiles: ["formulary", "item_master", "gl"], questions: "all",
  },
  rapid: {
    name: "Rapid Assessment", short: "Rapid",
    files: "CDM and claims extract (Revenue & Usage, formulary, item master and GL list optional)",
    setup: "10 setup questions",
    runs: "The rules marked Rapid in the Rule library: claims checks (companion charges, denials, NCCI, modifier 25, observation, drug waste and administration, ED levels) plus the quick CDM checks (retired codes, Rev 637, add-ons, vaccine admin, inpatient-only, panels, NDC)",
    out: "Opportunity summary and the action list for the Rapid rules",
    time: "About 1 week",
    ruleTiers: ["R", "R/F"], requiredFiles: ["cdm", "claims_extract"], optionalFiles: ["ru", "formulary", "item_master", "gl"], questions: "subset",
  },
  full: {
    name: "Full Diagnostic", short: "Full",
    files: "CDM, Revenue & Usage, claims extract (formulary, item master, GL list optional)",
    setup: "All 31 setup questions",
    runs: "Every core rule, CDM hygiene, pricing, dormancy and the cross-file joins",
    out: "Full opportunity model, department workbooks, narrative and deck",
    time: "2 to 3 weeks",
    ruleTiers: ["R", "R/F", "F"], requiredFiles: ["cdm", "ru", "claims_extract"], optionalFiles: ["formulary", "item_master", "gl"], questions: "all",
  },
  remediation: {
    name: "Remediation", short: "Remediation",
    files: "Full Diagnostic files plus chart samples, MAR or OR logs for flagged items",
    setup: "All 31 plus remediation facts",
    runs: "Chart-review protocol on flagged items: infusion times, documentation, time-based levels",
    out: "Confirmed findings with evidence, ready for correction",
    time: "Scoped per phase",
    ruleTiers: ["R", "R/F", "F", "M"], requiredFiles: ["cdm", "ru", "claims_extract"], optionalFiles: ["formulary", "item_master", "gl"], questions: "all",
  },
};

export function normalizeTier(t: string | null | undefined): Tier {
  if (t === "rem") return "remediation";
  if (t === "cdm" || t === "cdm-review") return "cdm_review";
  return (TIER_KEYS as string[]).includes(t || "") ? (t as Tier) : "full";
}

/** Does a register rule run in this tier? */
export function ruleRunsInTier(ruleRef: string, tier: Tier): boolean {
  const r = GREG_RULES[ruleRef];
  if (tier === "cdm_review") return !!r && cdmReviewFit(r.ref) !== "No";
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
// charge-capture companions (CC, CC2, CC9 and CC11 to CC13), denials, NCCI PTP / MUE,
// ED level distribution (X1), the 837 claim-line checks, and the claims-only
// register rules: modifier 25 (M25), observation (OBS), inpatient-only on
// outpatient claims (IPO.claim), payments on self-administered drug lines
// (637.paid), drug waste (JWZ) and drug administration hierarchy (DAH). Claims
// rules that need the CDM or a Full-only setup fact (billed not in the CDM,
// 340B, QW, medical necessity, co-billing, skin substitutes) run in Full. Full runs everything except remediation-only
// rules; Remediation runs everything. The engine has no remediation-only
// (chart-review) rules yet, so Full and Remediation currently run the same set.
// CC-10 (procedure follow-on rates) needs R&U volume and a baseline rate, so it
// runs in Full only (its register tier is F).
const CLAIMS_RULE_RE = /^(CC\.|CC(?!10\.)\d+\.|DEN(\.|$)|NCCI\.|X1\.|C25$|C59$|CNIC$|CUNIT$|M25\.|OBS\.|IPO\.claim$|637\.paid$|JWZ\.|DAH\.)/;
const REMEDIATION_ONLY_RE = /^CHART\./; // reserved for the chart-review protocol

/** Is this engine rule id built from the claims extract (runs in Rapid)? */
export function isClaimsRule(ruleId: string): boolean {
  return CLAIMS_RULE_RE.test(ruleId || "");
}

/** Does an engine rule id run in this tier? */
export function engineRuleRunsInTier(ruleId: string, tier: Tier): boolean {
  if (tier === "cdm_review") {
    // No claims data: claims checks never run; a check mapped to a register rule runs when the
    // register marks it Yes or Partial for CDM Review; other CDM checks run.
    if (isClaimsRule(ruleId) || /\.claims?$|^(BNC|CNIC|COB\.|QW\.|MN\.|B340\.|SKIN\.claim|IPO\.claim|637\.paid|DEN|NCCI\.|X[1-4]\.)/.test(ruleId || "")) return false;
    const ref = gregRefFor(ruleId, null);
    return ref ? cdmReviewFit(ref) !== "No" : true;
  }
  if (tier === "rapid") {
    // Every tier has the CDM. A check that maps to a register rule runs in Rapid when the
    // register says Rapid ("R") or Rapid and Full ("R/F"); checks with no register rule run
    // in Rapid when they are claims checks.
    const ref = gregRefFor(ruleId, null);
    const reg = ref ? GREG_RULES[ref] : null;
    if (reg) return reg.tier === "R" || reg.tier === "R/F";
    return isClaimsRule(ruleId);
  }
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
  { key: "companions", name: "Companion charges (CC-1 to CC-9, CC-11 to CC-13)", tier: "R", needs: "Claims extract",
    items: ["cc_companion", "cc_companion_2", "cc_or", "cc_blood", "cc_contrast", "cc_admin_family", "cc_payer_codes", "cc_ed_dx", "cc_room_board"] },
  { key: "claims_edits", name: "Denials, NCCI, add-on, drug waste, NDC", tier: "R", needs: "Claims extract",
    items: ["denials", "ncci_ptp", "ncci_mue", "mod25", "observation", "ipo_claims", "sad_paid", "drug_waste", "drug_admin_order"] },
  { key: "claims_full", name: "Coverage, co-billing, 340B, waived tests, completeness, procedure follow-on rates", tier: "F", needs: "Claims extract, CDM, R&U",
    items: ["cc_followon", "med_necessity", "cobilling", "b340", "qw", "billed_not_in_cdm", "skin_subs"] },
  { key: "ed_levels", name: "ED level distribution (X1)", tier: "R", needs: "Claims extract", items: ["ed_levels"] },
  { key: "modifiers", name: "Modifiers and coding edits", tier: "F", needs: "CDM",
    items: ["modifier_valid", "hardcoded_mod", "claim_mod_missing", "bilateral_missing", "rad_missing_lat", "rad_bad_lat", "retired", "invalid_code", "unlisted", "addon", "vaccine", "recommended", "panel_comp", "panel_missing"] },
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
  { key: "inpatient", name: "Inpatient and behavioral health (CC-9, IP-1, IP-2, BL-2, BH-1 to BH-5)", tier: "F", needs: "Inpatient / BH claims",
    items: ["ip_room_board", "ip_window", "ip_drg", "ip_bill_lag", "bh_php", "bh_per_diem", "bh_denials", "bh_drug_tests", "bh_los"] },
  { key: "facility_plus", name: "Therapy, denial root cause, contracts, cost report, encounters, sites, new technology", tier: "F", needs: "Claims extract, encounter log, contracts, cost report, site inventory",
    items: ["therapy_units", "therapy_kx", "denial_root", "front_end_denials", "contract_under", "ccr_outlier", "late_lost", "charge_lag", "op_bill_lag", "pbd_offcampus", "new_tech", "telehealth_codes"] },
  { key: "pro_fee", name: "Professional fee (PF-1 to PF-6, PC-1 to PC-10)", tier: "F", needs: "Professional claims, encounter log",
    items: ["pro_pricing", "pro_em_mix", "pro_mod59", "pro_lag", "pro_denials", "pro_pos", "pro_mod25", "pro_inj", "pro_collect", "pro_vax", "pro_addon", "pro_pctc", "pro_addon_use", "pro_dupes", "pro_device", "pro_ecg"] },
  { key: "chart", name: "Chart-review protocol", tier: "M", needs: "Chart samples", items: [] },
];

/** Does a setup rule group run in this tier? (prototype tierHas) */
export function groupRunsInTier(groupTier: "R" | "F" | "M", tier: Tier): boolean {
  if (tier === "remediation") return true;
  if (tier === "cdm_review") return false;   // decided per check (engineRuleRunsInTier)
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
