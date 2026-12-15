// ─── Converge Rule Catalog ────────────────────────────────
// Single source of truth for every check the scan performs, grouped by area so
// the client can activate or deactivate them on the Intake page. Each catalog
// item maps to one or more engine rule_ids (see scan-route-v2.ts, cdm-reference-
// rules.ts, claims-rules.ts, peer-rules.ts). Toggling an item off adds all of
// its rule_ids to the audit's disabled_rules list, and the scan skips them.
// Everything is ON by default (disabled_rules empty = all rules active).
//
// Facility type: each rule carries the facility types it applies to. Rules with
// no `facilities` list are universal charge-integrity checks that apply to every
// facility type. OPPS-specific rules (status indicators, APC/markup, bilateral,
// device C-code, laterality, shoppable, peer benchmarks) apply only to the
// outpatient settings. The Intake facility-type selector filters the list, and
// the scan only runs the rules for the selected facility type.

// Supported facility types. Hospital outpatient settings (acute, critical access,
// behavioral health PHP/IOP) bill under OPPS/UB-04 and share the hospital rule set;
// professional-fee practices bill on MPFS and only get the universal charge-
// integrity checks. Acute vs critical access run the same rules but differ in the
// expected pricing band (see peer-compare).
export type FacilityType = "short_term_acute" | "critical_access" | "behavioral_php_iop" | "pro_fee";

export const DEFAULT_FACILITY: FacilityType = "short_term_acute";

export const FACILITY_TYPES: { value: FacilityType; label: string; note: string }[] = [
  { value: "short_term_acute", label: "Short-Term Acute Care", note: "Acute hospital outpatient (OPPS) and inpatient (IPPS). Full rule set; commercial pricing band ~50th–90th percentile of peers." },
  { value: "critical_access", label: "Critical Access Hospital", note: "Rural CAH outpatient. Same charge-integrity and coding rules as acute, with a lower expected pricing band (~25th–50th percentile)." },
  { value: "behavioral_php_iop", label: "Behavioral Health (PHP/IOP)", note: "Hospital-based partial hospitalization / intensive outpatient. Hospital outpatient rule set; device and surgical checks rarely apply." },
  { value: "pro_fee", label: "Professional Fee (Physician Practice)", note: "Physician / professional billing on MPFS. Universal charge-integrity checks only; OPPS and UB-04 hospital rules do not apply." },
];

// Hospital outpatient (OPPS / UB-04) facility types. Rules tagged with this list
// run for acute, critical access, and behavioral health, but NOT professional fee.
const OPPS: FacilityType[] = ["short_term_acute", "critical_access", "behavioral_php_iop"];

export interface RuleItem {
  key: string;
  name: string;
  desc: string;
  ids: string[];
  facilities?: FacilityType[]; // omitted = universal (all facility types)
}
export interface RuleGroup { group: string; items: RuleItem[] }

export const RULE_CATALOG: RuleGroup[] = [
  {
    group: "Missing data & structure",
    items: [
      { key: "no_rev", name: "No revenue code", desc: "The line has no UB-04 revenue code, so it can't be billed.", ids: ["S.2"], facilities: OPPS },
      { key: "missing_hcpcs", name: "Missing CPT/HCPCS", desc: "The revenue code needs a CPT/HCPCS code but none is set.", ids: ["S.4"], facilities: OPPS },
      { key: "vague_desc", name: "Unclear description", desc: "The description is blank or too generic to tell what the service is.", ids: ["S.3"] },
    ],
  },
  {
    group: "Coding & status indicators",
    items: [
      { key: "retired", name: "Retired code still active", desc: "The code was deleted from the current CPT/HCPCS list and will deny.", ids: ["12"] },
      { key: "invalid_code", name: "Invalid or nonexistent code", desc: "A code that isn't a valid CPT/HCPCS format, or (with the live reference loaded) isn't on the current CPT/HCPCS list — beyond just retired codes.", ids: ["CODE.invalid", "CODE.unknown"] },
      { key: "si_e", name: "Non-covered (SI=E1/E2)", desc: "The code carries OPPS status indicator E1 or E2 — not covered / not payable by Medicare, so it denies and belongs in a non-covered/ABN flow.", ids: ["SI.E1", "SI.E2"], facilities: OPPS },
      { key: "si_b", name: "Not recognized under OPPS (SI=B)", desc: "Status B isn't recognized by OPPS on a 12x/13x/14x claim, so it isn't paid under OPPS and an alternate code may apply (e.g. outpatient clinic visits bill G0463).", ids: ["8.B"], facilities: OPPS },
      { key: "si_q", name: "Conditionally packaged (SI=Q1–Q4)", desc: "Paid separately only in certain claim combinations.", ids: ["8.Q"], facilities: OPPS },
      { key: "passthrough", name: "Pass-through / new technology", desc: "Pass-through drug/device (SI=J/K); checks pricing vs ASP.", ids: ["15", "15.ASP"], facilities: OPPS },
      { key: "unlisted", name: "Unlisted procedure code", desc: "An unlisted code that may have a specific alternative.", ids: ["3.3"], facilities: OPPS },
      { key: "vaccine", name: "Vaccine missing admin code", desc: "A vaccine is present but its admin G-code is not.", ids: ["2b"], facilities: OPPS },
      { key: "recommended", name: "Missing recommended codes", desc: "Common codes in a family that aren't in the CDM but likely should be.", ids: ["NC"], facilities: OPPS },
    ],
  },
  {
    group: "Pricing",
    items: [
      { key: "markup_band", name: "Underpriced vs Medicare (2.75x–3.25x)", desc: "Priced below 2.75x the Medicare fee schedule for the facility's locality, or far above the 3.25x band. Waits for the MAC and locality answer and the locality fee schedule.", ids: ["U", "MK.high"], facilities: OPPS },
      { key: "si_a", name: "SI=A below or above fee schedule", desc: "An SI=A code priced below its fee-schedule rate for the facility's locality (or with no rate on file), and the lines priced at or above it.", ids: ["SIA", "SIA.above"], facilities: OPPS },
      { key: "cms_bench", name: "Below/above CMS peer average", desc: "Charge far below or above what peer hospitals charge (CMS data).", ids: ["BM.low", "BM.high"], facilities: OPPS },
      { key: "peer", name: "Below/above competitor prices", desc: "Charge below or above the competitors' prices for the code.", ids: ["PC.low", "PC.high", "PC.packaged"], facilities: OPPS },
      { key: "peer_multiline", name: "Same code, multiple lines (peer)", desc: "One code on several lines at different prices; confirm coding.", ids: ["PC.multiline"], facilities: OPPS },
    ],
  },
  {
    group: "Pricing integrity (internal)",
    items: [
      { key: "zero_price", name: "Zero or missing price", desc: "An active line priced at $0.", ids: ["6.5"] },
      { key: "price_var", name: "Same code, different prices", desc: "One CPT/HCPCS priced inconsistently across the chargemaster.", ids: ["3.2", "3.2b"] },
      { key: "dupe", name: "Duplicate line", desc: "The same code, revenue code, and price appear on more than one line.", ids: ["1.11"] },
    ],
  },
  {
    group: "Revenue codes",
    items: [
      { key: "rev_cpt", name: "Revenue code / CPT mismatch", desc: "The CPT falls outside the expected range for its revenue code.", ids: ["1.3"], facilities: OPPS },
      { key: "dme_rev", name: "DME revenue code (0274)", desc: "A DME item not using revenue code 0274.", ids: ["1.7"], facilities: OPPS },
      { key: "blood_rev", name: "Blood product revenue code (038X)", desc: "A blood product not using an 038X revenue code.", ids: ["1.8"], facilities: OPPS },
      { key: "implant_rev", name: "Implant revenue code", desc: "An implant not using an implant revenue code.", ids: ["1.9"], facilities: OPPS },
      { key: "multi_rev", name: "Same code, multiple revenue codes", desc: "One HCPCS billed under several revenue codes; the same service built twice in one department on different revenue codes.", ids: ["M", "M.dept"], facilities: OPPS },
    ],
  },
  {
    group: "Devices",
    items: [
      { key: "device_cpt", name: "Device procedure missing C-code", desc: "A device procedure without its required device C-code(s).", ids: ["2c.F"], facilities: OPPS },
      { key: "device_rev278", name: "Rev 278 device missing C-code", desc: "A revenue-code-278 device line with no C-code.", ids: ["2c.R"], facilities: OPPS },
    ],
  },
  {
    group: "Modifiers & laterality",
    items: [
      { key: "modifier_valid", name: "Invalid modifier", desc: "A modifier on the CDM line that isn't a recognized CPT/HCPCS modifier. Claims with invalid modifiers are rejected or denied.", ids: ["MOD.invalid"] },
      { key: "hardcoded_mod", name: "Hard-coded modifiers", desc: "Situational modifiers hard-coded in the CDM.", ids: ["2.4"], facilities: OPPS },
      { key: "bilateral_missing", name: "Bilateral missing RT/LT", desc: "A modifier-50 line with no RT/LT counterpart.", ids: ["10.B"], facilities: OPPS },
      { key: "bilateral_price", name: "Bilateral not priced at 1.75x", desc: "A bilateral line not priced at 1.75x the one-sided rate.", ids: ["10"], facilities: OPPS },
      { key: "rad_missing_lat", name: "Radiology missing laterality", desc: "A radiology code that needs LT/RT has none.", ids: ["R1"], facilities: OPPS },
      { key: "rad_bad_lat", name: "Laterality on non-lateral code", desc: "LT/RT applied to a code that shouldn't have it.", ids: ["R4"], facilities: OPPS },
      { key: "claim_mod_missing", name: "Therapy modifier on claims but not the CDM", desc: "From the claims extract: claims for a code and revenue code consistently carry GP, GO or GN that the CDM line does not.", ids: ["13.claims"], facilities: OPPS },
    ],
  },
  {
    group: "Units & billing multiplier",
    items: [
      { key: "multiplier", name: "Wrong billing-unit multiplier", desc: "The billing-unit multiplier looks wrong for the code.", ids: ["7"] },
    ],
  },
  {
    group: "Pharmacy",
    items: [
      { key: "self_admin", name: "Self-administered drug (Rev 637)", desc: "A drug billed under revenue code 637.", ids: ["637"], facilities: OPPS },
      { key: "inactive_form", name: "Inactive drug still billed", desc: "A drug marked inactive in the formulary is still billed.", ids: ["INF"] },
      { key: "ndc", name: "NDC differs from formulary", desc: "The CDM's NDC doesn't match the formulary NDC.", ids: ["NDC"] },
      { key: "uom", name: "Unit-of-measure mismatch", desc: "The pharmacy unit doesn't match the formulary unit.", ids: ["UOM"] },
      { key: "pbu", name: "Drug price far above ASP", desc: "The billing-unit price is many times the Medicare ASP.", ids: ["PBU"] },
    ],
  },
  {
    group: "Labs",
    items: [
      { key: "panel_comp", name: "Panel + components both present", desc: "A panel and its component tests are both in the CDM (bundling risk).", ids: ["L1"] },
      { key: "panel_missing", name: "Panel missing, components present", desc: "All components are present but the panel isn't built.", ids: ["L2"] },
      { key: "lab_clfs", name: "Lab price vs CLFS", desc: "A lab priced below the 2.5x band or above 5x the CLFS rate.", ids: ["L3.low", "L3.below", "L3.high"] },
    ],
  },
  {
    group: "Add-on codes",
    items: [
      { key: "addon", name: "Add-on without primary", desc: "An add-on code with no primary procedure in the CDM.", ids: ["A1"], facilities: OPPS },
    ],
  },
  {
    group: "RVU / volume",
    items: [
      { key: "low_volume", name: "Low or no volume", desc: "A CPT/HCPCS line billed at or below the low-volume threshold (retire/review candidate).", ids: ["RVU.0", "RVU.low"] },
    ],
  },
  {
    group: "Compliance",
    items: [
      { key: "non_billable", name: "Non-billable / convenience item", desc: "A line that looks like a convenience or non-billable item.", ids: ["2.1"] },
    ],
  },
  {
    group: "Price transparency (shoppable services)",
    items: [
      { key: "shoppable", name: "Shoppable service checks", desc: "Required shoppable services missing, unpriced, or inpatient/DRG gaps.", ids: ["PT.drg", "PT.missing", "PT.unpriced"], facilities: OPPS },
    ],
  },
  {
    group: "Claims & item master (Converge)",
    items: [
      { key: "cc_companion", name: "Charge-capture companions", desc: "From the claims extract: a drug billed with no administration (or vice versa), an add-on infusion with no initial service, or a specimen collection with no lab test.", ids: ["CC.drug_no_admin", "CC.admin_no_drug", "CC.addon_no_initial", "CC.coll_no_lab"] },
      { key: "cc_companion_2", name: "Charge-capture flag items (claims)", desc: "Claims-based companion checks: nuclear medicine without a radiopharmaceutical, inhaled drug without a breathing treatment, hydration billed with a separate IV fluid, a device procedure with no device C-code, and a vaccine product with no administration.", ids: ["CC2.img_nucmed_no_radiopharm", "CC2.inf_inhale_no_treatment", "CC2.inf_hydration_plus_fluid", "CC2.dev_proc_no_ccode", "CC2.imm_product_no_admin"] },
      { key: "cc_or", name: "OR anesthesia and recovery (CC-2)", desc: "An OR procedure with no facility anesthesia (revenue code 037x) or recovery (071x) charge on the claim. Depends on whether the facility charges them separately.", ids: ["CC2.or_no_anesthesia", "CC2.or_no_recovery"], facilities: OPPS },
      { key: "cc_blood", name: "Blood product and transfusion (CC-3)", desc: "A blood product with no transfusion administration charge, or a transfusion with no product.", ids: ["CC2.blood_product_no_admin", "CC2.blood_admin_no_product"], facilities: OPPS },
      { key: "cc_contrast", name: "Imaging contrast (CC-7)", desc: "A with-contrast CT or MRI with no contrast agent charge, or a contrast agent with no with-contrast exam.", ids: ["CC2.img_contrast_no_agent", "CC2.img_agent_no_contrast_exam"], facilities: OPPS },
      { key: "cc_followon", name: "Procedure follow-on charges (CC-10)", desc: "Expected-rate test: fluid procedures with no fluid study, tissue sampling with no pathology, central lines with no ultrasound guidance, fracture care with no cast or splint supply. Reported as a rate to review, not a per-claim error.", ids: ["CC10.fluid", "CC10.path", "CC10.usguide", "CC10.cast"], facilities: OPPS },
      { key: "cc_admin_family", name: "Administration family consistency (CC-11)", desc: "A drug billed with an administration code from the wrong family: chemotherapy vs. non-chemotherapy, or an injection-only drug with an infusion code.", ids: ["CC11.chemo_drug_nonchemo_admin", "CC11.chemo_admin_no_chemo_drug", "CC11.inj_drug_infusion_admin"] },
      { key: "cc_payer_codes", name: "Payer-specific codes (CC-12)", desc: "Medicare-only code substitutions: G0390 with trauma activation and critical care, G0168 for adhesive-only closure, and vaccine administration G-codes.", ids: ["CC12.trauma_no_g0390", "CC12.trauma_dx_no_activation", "CC12.g0390_unsupported", "CC12.g0168_nonmedicare", "CC12.g0168_with_repair", "CC12.vaccine_gcode"], facilities: OPPS },
      { key: "cc_ed_dx", name: "ED diagnosis companions (CC-13)", desc: "Expected-rate test: level 3 to 5 ED visits with a chest pain, respiratory or urinary diagnosis and no ECG, breathing treatment or urinalysis.", ids: ["CC13.chestpain", "CC13.resp", "CC13.urinary"], facilities: OPPS },
      { key: "denials", name: "Denial analysis", desc: "Recurring denial reasons by code, CARC and payer from the claims extract, with denied dollars.", ids: ["DEN"] },
      { key: "pricing_vs_paid", name: "Pricing vs paid", desc: "CDM charge priced below the average payer-allowed amount from the claims extract (reimbursement capped by the charge).", ids: ["PVP.low"] },
      { key: "item_master", name: "Item-master reconciliation", desc: "Device / C-code items not set up as devices in the CDM, and revenue-code mismatches between the item master and the chargemaster.", ids: ["IM.device", "IM.rev"] },
    ],
  },
  {
    group: "Level distribution",
    items: [
      { key: "ed_levels", name: "ED level distribution (X1)", desc: "Share of ED visits at each level 1 to 5 and critical care, against the peer benchmark and the facility's last engagement, in both directions. A review prompt, never an error.", ids: ["X1.over", "X1.under", "X1.dist"], facilities: OPPS },
      { key: "clinic_levels", name: "Clinic E/M level distribution (X2)", desc: "Level mix of clinic E/M visits by clinic revenue code. Valued only for payers that pay by level.", ids: ["X2.over", "X2.under", "X2.dist"], facilities: OPPS },
      { key: "surgery_levels", name: "Surgery level distribution (X3)", desc: "Mix of OR time or case tiers built in the CDM, from R&U volume.", ids: ["X3.over", "X3.under", "X3.dist"], facilities: OPPS },
      { key: "endo_levels", name: "Endoscopy level distribution (X4)", desc: "Diagnostic vs therapeutic endoscopy mix by family, and CDM procedure tiers, from R&U volume.", ids: ["X4.over", "X4.under", "X4.dist"], facilities: OPPS },
    ],
  },
  {
    group: "Claims edits and coverage",
    items: [
      { key: "mod25", name: "Modifier 25 same-day visit", desc: "From the claims extract: a visit billed with a same-day separately paid procedure and no modifier 25, and modifier 25 on a visit with no procedure.", ids: ["M25.missing", "M25.unsupported"] },
      { key: "observation", name: "Observation hours", desc: "Observation under 8 hours, observation billed without hours (G0378), and 8 hours or more with no qualifying visit. Reports eligibility, not payment.", ids: ["OBS.under8", "OBS.no_hours", "OBS.no_visit"], facilities: OPPS },
      { key: "ipo_claims", name: "Inpatient-only procedure on an outpatient claim", desc: "A procedure on the Medicare inpatient-only list billed on an outpatient claim. Quantified as exposure (paid amount), not revenue.", ids: ["IPO.claim"], facilities: OPPS },
      { key: "sad_paid", name: "Payments on self-administered drug lines", desc: "Revenue code 0637 lines paid by Medicare, with payable exceptions (nebulizer drugs, drugs paid outside the outpatient system) left out. Quantified as exposure.", ids: ["637.paid"], facilities: OPPS },
      { key: "drug_waste", name: "Drug waste modifiers (JW, JZ)", desc: "Separately paid single-dose drugs billed to Medicare with neither JW nor JZ. Waits for setup question 5.", ids: ["JWZ.missing"] },
      { key: "drug_admin_order", name: "Drug administration hierarchy", desc: "More than one initial infusion, push or hydration code on the same date of service, or an add-on administration with no initial service that date.", ids: ["DAH.multi_initial", "DAH.addon_no_initial"] },
      { key: "cc_room_board", name: "Room and board units (CC-9)", desc: "Accommodation units compared with the span of service dates on the inpatient claim (the closest proxy for midnights in the extract).", ids: ["CC9.rb_over", "CC9.rb_under"], facilities: OPPS },
      { key: "med_necessity", name: "Medical necessity review list", desc: "Lab tests under a CMS Lab NCD billed to Medicare with no diagnosis on the NCD covered list (when the Lab NCD list is loaded); other high-risk services on an illustrative list. Local MAC LCDs are not loaded yet. A review list with counts only. Waits for setup question 13.", ids: ["MN.review"] },
      { key: "cobilling", name: "Screening vs diagnostic co-billing", desc: "Screening and diagnostic colonoscopy on one claim, a screening colonoscopy that became therapeutic without PT, and same-day screening and diagnostic mammograms without GG.", ids: ["COB.colon_pair", "COB.colon_no_pt", "COB.mammo_no_gg"] },
      { key: "b340", name: "340B drug modifiers (JG, TB)", desc: "Separately paid drugs billed to Medicare without the 340B modifier, for a 340B covered entity only. Waits for setup question 4.", ids: ["B340.missing"], facilities: OPPS },
      { key: "qw", name: "Waived lab tests without QW", desc: "Tests on the CMS CLIA waived-test list that take QW, billed to Medicare without modifier QW (a bundled list of common point-of-care tests when the CMS list is not loaded). Waits for setup question 8.", ids: ["QW.missing"] },
      { key: "billed_not_in_cdm", name: "Billed on claims but not in the CDM", desc: "Codes on the claims extract that no CDM line carries (charge capture completeness).", ids: ["BNC"] },
      { key: "skin_subs", name: "Skin substitutes", desc: "Application codes with no skin substitute product line (CDM or claim), and add-on application lines priced at $0. Waits for setup question 7.", ids: ["SKIN.no_product", "SKIN.addon_zero", "SKIN.claim_no_product"] },
    ],
  },
  {
    group: "Register checks (CDM)",
    items: [
      { key: "ipo_cdm", name: "Inpatient-only procedure in the CDM", desc: "A CDM line for a procedure on the Medicare inpatient-only list that has volume in the usage file.", ids: ["IPO.cdm"], facilities: OPPS },
      { key: "sad_exception", name: "Drug that is not self-administered under revenue code 0637", desc: "A nebulizer inhalation drug (J76xx) or a status indicator M drug (not paid under the outpatient system, billed to the DME MAC) built under the self-administered drug revenue code.", ids: ["637.exception"], facilities: OPPS },
      { key: "soft_hard", name: "Soft vs hard code", desc: "Surgical codes hardcoded in HIM-coded areas (OR, ambulatory surgery, GI lab, cath lab) and visit codes outside the ED hardcoded in the CDM. Count only.", ids: ["SHC.hardcoded"], facilities: OPPS },
      { key: "pbd_mods", name: "Off-campus clinic modifiers (PO, PN)", desc: "Clinic visit lines with no PO or PN modifier, when the facility reports off-campus provider-based departments. Waits for setup question 19.", ids: ["PBD.missing"], facilities: OPPS },
      { key: "blood_complete", name: "Blood product completeness", desc: "A full-service hospital CDM with no blood product, blood revenue code or transfusion line.", ids: ["BLOOD.none"], facilities: OPPS },
      { key: "governance_log", name: "CDM governance log", desc: "One internal record per engagement: CDM size, effective dates and the governance-related setup answers. Never client-facing.", ids: ["GOV.log"] },
    ],
  },
  {
    group: "NCCI edits (Converge)",
    items: [
      { key: "ncci_ptp", name: "NCCI PTP unbundling", desc: "A Column-1/Column-2 code pair billed together without an allowed override modifier (indicator 0 = never payable, 1 = needs a modifier).", ids: ["NCCI.ptp.0", "NCCI.ptp.1"], facilities: OPPS },
      { key: "ncci_mue", name: "MUE unit cap", desc: "A line billed above its per-HCPCS Medically Unlikely Edit unit cap.", ids: ["NCCI.mue"], facilities: OPPS },
    ],
  },
];

/** Coerce any stored value (including legacy ones like "opps_outpatient", or an
 *  empty column) to a supported facility type, defaulting to short-term acute so
 *  an unknown value never silently disables the hospital rule set. */
export function normalizeFacility(ft: string | null | undefined): FacilityType {
  return FACILITY_TYPES.some((f) => f.value === ft) ? (ft as FacilityType) : DEFAULT_FACILITY;
}

/** Does a rule apply to the given facility type? (no list = universal). */
export function ruleAppliesTo(item: RuleItem, ft: FacilityType): boolean {
  return !item.facilities || item.facilities.includes(ft);
}

/** Catalog filtered to the rules that apply to a facility type (empty groups dropped). */
export function catalogForFacility(ft: FacilityType): RuleGroup[] {
  return RULE_CATALOG
    .map((g) => ({ group: g.group, items: g.items.filter((i) => ruleAppliesTo(i, ft)) }))
    .filter((g) => g.items.length > 0);
}

/** All engine rule_ids that apply to a facility type (used to scope the scan). */
export function ruleIdsForFacility(ft: FacilityType): Set<string> {
  const s = new Set<string>();
  for (const g of RULE_CATALOG) for (const i of g.items) if (ruleAppliesTo(i, ft)) i.ids.forEach((id) => s.add(id));
  return s;
}

/** Catalog rule_ids that do NOT apply to a facility type — the scan adds these to
 *  its disabled set so only the applicable rules run (universal/engine-only rules,
 *  which aren't facility-tagged, are never in this list and always run). */
export function disabledRuleIdsForFacility(ft: FacilityType): string[] {
  const out: string[] = [];
  for (const g of RULE_CATALOG) for (const i of g.items) if (!ruleAppliesTo(i, ft)) i.ids.forEach((id) => out.push(id));
  return out;
}
