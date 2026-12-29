// ─── Scan engine (pure) ──────────────────────────────────────
// The rule run behind POST /api/scan, without any database I/O. The scan route
// loads the engagement's files, calls runEngine(), then writes the findings; the
// offline harness (scripts/verify/run-scenarios.ts) calls the same function on
// the golden test files, so what the harness proves is what the app runs.
//
// A background scan job (src/lib/scan-jobs.ts) runs the same families in groups
// across several requests, then calls finishEngine() on the gathered outputs.
//
// runEngine does, in order:
//   1. every rule family on the loaded files (Rapid with no CDM gets one
//      stand-in line per billed HCPCS so the claims rules still report)
//   2. scoping: rules the engagement turned off, facility type, tier, setup-fact
//      gates (blocked rules), lines not yet effective on the review date
//   3. Greg's client-facing fields (routing, report tab, level, condense, net)
//   4. carry-forward of client work from the previous run of this engagement
//
// Setup facts that change a rule's arithmetic are applied after the rule run
// (finishEngine), because the background job runs the rules in a request that
// does not have the setup answers:
//   - locality (q1): MPFS-priced comparisons arrive as "MPFS.cand" candidates and
//     are evaluated at the locality-adjusted fee, or held back with a
//     blocked_rules entry "awaiting locality-adjusted fee schedule"
//   - 340B (q4): drug pricing comparisons are re-checked at the drug payment basis
//   - level distribution (q18 to q22): "LVL.X<n>" carriers hold the counts; the
//     X1 to X4 review prompts are built here with the peer benchmark / prior
//     engagement comparison
//   - 42 CFR Part 2 (q17): evidence on substance-use findings is reduced to counts
// The GPCI table and level benchmarks reach finishEngine on a "REF.snapshot"
// carrier produced in the rule stage (where the reference is loaded), unless the
// caller passes them in EngineOptions.

import { inChargeCodeOrder } from "@/lib/claim-anchor";
import { runHygieneRules } from "./hygiene-rules";
import { runNewTechRules, runRemoteMonitoringRules } from "./capture-rules";
import { runInpatientRules, runFacilityClaimRules, runEncounterRules, runPbdRules, runCcrRules, runProRules, runDrugTestPricing, runLevelLineRules, runPanelClaimRules } from "./greg-input-rules";
import { thresholdsFrom, thresholdNoteFor, type RuleThresholds } from "./rule-thresholds";
import { runReferenceRules, runDeviceCrosswalkRules, runCodingUpdateRules, runPriceTransparencyRules, runMultiplierRules, runFormularyRules, runBenchmarkRules, runModifierRules, runInternalPricingRules, runRvuRules, mpfsResultFor, drugPaymentBasis, MPFS_CANDIDATE, type MpfsCandidate, type RuleResult } from "./cdm-reference-rules";
import { measureClaimsLevels, measureCdmLevels, measureApcLevels, isApcLevelDist, levelCarriers, levelFindings, priorLevelsFrom, payerByLevelMatcher, LEVEL_CARRIER, type LevelDist, type LevelBenchmark, type PriorLevels } from "./level-distribution";
import { resolveLocality, localityFee, LOCALITY_BLOCK_TEXT, type GpciRow, type LocalityStatus } from "./locality";
import { runClaimsRules } from "./claims-rules";
import { runChargeCapturePairRules, runChargeCaptureBatch2Rules, runDenialRules, runPricingVsPaidRules, runProcedureFollowOnRules, runAdminFamilyRules, runPayerSpecificRules, runEdDxCompanionRules, isDenialCode, denialRuleCarc, CC10_FAMILIES, type FollowOnBaseline, type FollowOnCount } from "./converge-rules";
import { runItemMasterRules } from "./item-master-rules";
import { runPtpUnbundlingRules, runMueRules } from "./ncci-rules";
import type { PtpMap } from "./ncci";
import { runPeerCompetitorRules } from "./peer-rules";
import { runRegisterCdmRules, runRegisterClaimsRules, governanceText, GOV_ID } from "./register-rules";
import { payerMixLookup } from "./payer-mix";
import { glRouteFor, type GlRow } from "./gl-routing";
import { normalizeHcpcs, gpciRows, levelBenchmarkRows } from "./cms-reference";
import { apcMapRows } from "./reference-wave4-lookup";
import { runRules } from "./structural-rules";
import { disabledRuleIdsForFacility, normalizeFacility } from "./rule-catalog";
import {
  engineRuleRunsInTier, routeFinding, reportTabFor, levelFor, condense, grossBasisFor, splitGross, netOfSplit, clientSafeText,
  isActionableRule, ruleMetaFor, notValuedReason, codingMethodFor, secondaryOwnerFor, registerIdFor,
  type Tier, type RuleFamily, type RealizationKey, type RuleMetaOverride, type PayerMix, type GrossByPayer,
} from "./greg-model";
import { blockedRulesFor, blockedEngineIds, isAnswered, is340B, part2Applies, isSudProgram, apcLevelOnly, factKeep, REFERENCE_DATA_OWNER, type BlockedRule, type SetupFacts } from "./setup-questions";
import { carryKey, inheritFields, hadClientWork, reopensDone, type CarryRow } from "./finding-carry";

/** Owner shown on the CC-10 "baseline needed" block. */
export const BASELINE_OWNER = "Analyst (baseline data)";

/** Prefix of the stand-in line ids used when Rapid runs with no CDM. */
export const SYNTH = "claims:";

/**
 * CDM-wide checks: they look at the chargemaster as a whole (a code or panel
 * that is NOT in the CDM), so there is no single line to tie them to. The rule
 * code attaches them to the first CDM line only as a placeholder; the engine
 * stores them with no CDM line ("Not tied to a CDM line").
 */
export const CDM_WIDE_RULES = new Set(["NC", "PT.drg", "PT.missing", "L2", "BNC", "BLOOD.none", GOV_ID]);

export interface EngineInputs {
  items: any[];                                  // charge_items rows (CDM)
  usageByCode: Map<string, any>;                 // R&U by charge code
  formularyByCode: Map<string, any>;             // formulary by charge code
  claimLines?: any[];                            // 837 claim lines (legacy, usually empty)
  claimsExtract: any[];                          // de-identified claims extract
  itemMaster: any[];
  peerRows: any[];
  ptpMap: PtpMap;                                // NCCI PTP edits for the billed codes
  // Build guide inputs (all optional): professional and inpatient / BH claims, encounter log,
  // provider-based sites, payer contract terms, cost report cost-to-charge ratios.
  proClaims?: any[];
  ipClaims?: any[];
  encounters?: any[];
  pbdSites?: any[];
  contracts?: any[];
  ccr?: any[];
}

export interface PriorExclusion { reason: string | null; note: string | null }

export interface EngineOptions {
  tier: Tier;
  setupFacts?: SetupFacts | null;
  disabledRules?: Iterable<string>;              // audits.disabled_rules (catalog toggles)
  facilityType?: string | null;                  // audits.facility_type
  auditState?: string | null;
  reviewDate?: Date;
  lowVolumeThreshold?: number;
  routing?: Partial<Record<RuleFamily, string>> | null;
  rates?: Partial<Record<RealizationKey, number>> | null;
  /** Gross charges by payer class for a charge code (realization by payer class). Built from the inputs when not given. */
  payerMixFor?: ((chargeCode: string | null | undefined) => PayerMix | null) | null;
  /** Rule-to-Source validation; null/undefined = validation not applied. */
  validatedFor?: ((ruleId: string) => boolean) | null;
  /** Exclusion carried from a prior engagement for this line + rule, if any. */
  priorExclusionFor?: ((r: RuleResult, item: any) => PriorExclusion | null) | null;
  /** The previous run's findings of this engagement, indexed by finding-carry's carryKey. */
  prevByKey?: Map<string, CarryRow> | null;
  /** Source the Rule library records for a rule (rule_sources.source); falls back to defaultAuthority. */
  authorityFor?: ((ruleId: string) => string | null) | null;
  /** Reference vintages pinned before the run; stored on every finding. */
  refVintage?: Record<string, any> | null;
  /** CMS GPCI rows; default: the snapshot taken with the reference in the rule stage. */
  gpci?: GpciRow[] | null;
  /** Whether the CMS HCPCS to APC map was loaded for X3 by APC level; default: the rule-stage snapshot. */
  apcMapLoaded?: boolean;
  /** Level-distribution peer benchmarks (level_benchmarks); default: the rule-stage snapshot. */
  levelBenchmarks?: LevelBenchmark[] | null;
  /** Level counts from the facility's prior engagement (EngineOutput.levels of that run). */
  priorLevels?: PriorLevels | null;
  /** Level-distribution flag band in percentage points (default 5) and minimum volume (default 30). */
  levelBandPp?: number;
  levelMinVisits?: number;
  /** Adjustable rule thresholds (build guide 3.2): defaults merged with the client's overrides. */
  thresholds?: RuleThresholds;
  /** The engagement's GL / department list (gl_departments). Used for cost-center routing of dual-assigned items when q10 is answered. */
  glDepartments?: GlRow[] | null;
  /** Rule library override of confidence / cadence (rule_sources.confidence, .cadence); the default map applies otherwise. */
  ruleMeta?: ((ruleId: string) => RuleMetaOverride | null) | null;
  /** CC-10 baseline follow-on rates (facility history across several periods, or loaded peer data). None = CC-10 blocked, "baseline needed". */
  followOnBaseline?: FollowOnBaseline | null;
}

export interface GregFields {
  rule_id: string;
  report_tab: string;
  owner_dept: string;
  level: string;
  client_status: string;
  exclude_reason: string | null;
  exclude_note: string | null;
  gross_scope: number | null;
  net_realizable: number | null;
  /** gross_scope split by payer class (charges) or `payment` (payment dollars, counted at 100%). */
  gross_by_payer: GrossByPayer | null;
  confidence: string;
  cadence: string;
  line_tied: boolean;
  basis: string | null;
  client_issue: string | null;
  client_change: string | null;
  value_note: string | null;          // why a count-only finding is not valued (client-safe)
  secondary_dept: string | null;      // also notified (HIM on soft-coded retired-code lines)
  register_id: string | null;         // the rule's ID in the 116-rule register
  threshold_used: string | null;      // the threshold the rule applied, in words (null = no adjustable threshold)
  dollar_basis: "proven" | "estimated" | "count only";
}

export interface EngineFinding extends GregFields {
  result: RuleResult;                 // the rule output as produced
  charge_item_id: string | null;      // real CDM line id, or null when not tied to a line
  charge_code: string | null;         // the line's charge code (procedure number)
  question?: string | null;
  question_level?: string | null;
  suggested_answerer?: string | null;
  answer?: string | null;
  hospital_note?: string | null;
  keptWork: boolean;                  // the previous run's work was carried onto this finding
  reopenedDone: boolean;              // marked Done by the hospital, but this run still finds it
  carry_key: string | null;           // finding-carry match key (used for the re-run comparison)
  source_lines: SourceLines | null;   // evidence: the rows the finding rests on (capped, with the full count)
  part2_redacted: boolean;            // 42 CFR Part 2: claim-level evidence withheld (source_lines carries counts only)
  authority: string | null;           // the CMS / NCCI / CPT source the rule relies on
  ref_vintage: Record<string, any> | null; // reference versions pinned for this run
}

export interface EngineOutput {
  ccItems: any[];                     // lines the claims rules attached to (stand-ins in Rapid with no CDM)
  ruleResultsAll: ScanResult[];       // every rule output before scoping
  ruleResults: ScanResult[];          // after scoping
  disabledRules: Set<string>;         // toggles + facility scoping
  blockedRules: BlockedRule[];
  findings: EngineFinding[];
  tally: { included: number; internal_only: number; excluded: number };
  keptWork: number;
  reopenedDone: number;               // findings marked Done that this run still produces
  /** Level counts per distribution (store on the engagement so the next one can compare). */
  levels: PriorLevels;
  /** 42 CFR Part 2: applies to this engagement (q17), and how many findings were reduced to counts. */
  part2: { applies: boolean; redacted: number };
  /** Locality pricing status (q1 + GPCI table). */
  locality: LocalityStatus;
  /** CC-10 follow-on counts by family (store on the engagement: later periods build the baseline from them). */
  followOn: Record<string, { n: number; hit: number }>;
}

/** Stand-in CDM lines for Rapid with no CDM: one per billed HCPCS. */
export function rapidStandInItems(claimsExtract: any[]): any[] {
  const seen = new Map<string, any>();
  for (const r of claimsExtract) {
    const h = normalizeHcpcs(String(r.hcpcs ?? ""));
    if (h && !seen.has(h)) seen.set(h, { id: SYNTH + h, procedure_number: null, charge_description: null, hcpcs_cpt_code: h, revenue_code: r.rev_code || null, gross_charge: null });
  }
  return [...seen.values()];
}

// ── Rule families ───────────────────────────────────────────
// The scan runs these in this exact order. A background scan job runs them in
// groups across several requests (src/lib/scan-jobs.ts); because each family is
// a pure function of the loaded inputs, running them in groups and concatenating
// the results in family order gives exactly what a single pass gives.

/** Inputs a family reads: "cdm" families need the CDM side files; "claims" families the claims extract. */
export type FamilyStage = "cdm" | "claims";
/** Evidence a family's findings point back to (besides the CDM line itself). */
export type EvidenceSource = "ru" | "formulary" | "claims" | "claim_lines" | "item_master" | "peer";

export interface RuleFamilyDef {
  id: string;
  stage: FamilyStage;
  evidence: EvidenceSource[];
  run: (inputs: EngineInputs, ccItems: any[], o: RuleRunOpts) => RuleResult[];
}

const lvtOf = (o: { lowVolumeThreshold?: number }) => (Number.isFinite(o.lowVolumeThreshold as number) ? (o.lowVolumeThreshold as number) : 10);
const formularyCodesOf = (i: EngineInputs) => new Set<string>(i.formularyByCode.keys());
/** Formulary package (vial size) by HCPCS, through the CDM line that carries the formulary charge code. */
const formularyByHcpcsOf = (i: EngineInputs) => {
  const m = new Map<string, any>();
  if (!i.formularyByCode?.size) return m;
  for (const it of i.items || []) {
    const f = i.formularyByCode.get(String(it.procedure_number ?? "").trim());
    const h = normalizeHcpcs(String(it.hcpcs_cpt_code ?? ""));
    if (f && h && !m.has(h)) m.set(h, f);
  }
  return m;
};

/** Options every rule family receives. */
export interface RuleRunOpts {
  auditState?: string | null;
  lowVolumeThreshold?: number;
  /** The engagement's GL / cost-center file (HY-16, HY-17). */
  glDepartments?: any[] | null;
  /** Adjustable thresholds (build guide 3.2). */
  thresholds?: RuleThresholds;
  /** The date the file set was pulled (HY-15 measures forward from it; HY-9 exempts lines added since a year before it). */
  extractDate?: Date;
}

export const RULE_FAMILIES: RuleFamilyDef[] = [
  { id: "structural", stage: "cdm", evidence: [], run: (i) => runRules(i.items) },
  { id: "reference", stage: "cdm", evidence: ["ru"], run: (i, _c, o) => runReferenceRules(i.items, i.usageByCode, { mpfsCandidates: true, formularyByCode: i.formularyByCode, labMarkupTarget: o.thresholds?.labMarkupTarget ?? null }) },
  { id: "device_crosswalk", stage: "cdm", evidence: [], run: (i) => runDeviceCrosswalkRules(i.items) },
  { id: "coding_update", stage: "cdm", evidence: ["ru"], run: (i) => runCodingUpdateRules(i.items, i.usageByCode) },
  { id: "price_transparency", stage: "cdm", evidence: [], run: (i) => runPriceTransparencyRules(i.items) },
  { id: "multiplier", stage: "cdm", evidence: [], run: (i) => runMultiplierRules(i.items) },
  { id: "formulary", stage: "cdm", evidence: ["formulary", "ru"], run: (i) => runFormularyRules(i.items, i.formularyByCode, i.usageByCode, { drugCandidates: true }) },
  { id: "modifier", stage: "cdm", evidence: ["ru"], run: (i) => runModifierRules(i.items, i.usageByCode) },
  { id: "internal_pricing", stage: "cdm", evidence: [], run: (i) => runInternalPricingRules(i.items) },
  { id: "rvu", stage: "cdm", evidence: ["ru"], run: (i, _c, o) => runRvuRules(i.items, i.usageByCode, lvtOf(o)) },
  { id: "benchmark", stage: "cdm", evidence: [], run: (i, _c, o) => runBenchmarkRules(i.items, o.auditState ?? null, formularyCodesOf(i)) },
  { id: "claim_lines_837", stage: "claims", evidence: ["claim_lines"], run: (i) => runClaimsRules(i.items, i.claimLines || []) },
  { id: "peer", stage: "cdm", evidence: ["peer"], run: (i) => runPeerCompetitorRules(i.items, i.peerRows, formularyCodesOf(i)) },
  // Converge batch 1: rules that use the de-identified claims extract.
  { id: "cc_pairs", stage: "claims", evidence: ["claims"], run: (i, c) => runChargeCapturePairRules(c, i.claimsExtract) },
  { id: "cc_batch2", stage: "claims", evidence: ["claims"], run: (i, c) => runChargeCaptureBatch2Rules(c, i.claimsExtract) },
  // Charge-capture batch 3: Greg CC-10..CC-13.
  // CC-10 reports every family's counts (payload.cc10); finishEngine compares them with the baseline.
  { id: "cc_follow_on", stage: "claims", evidence: ["claims"], run: (i, c, o) => runProcedureFollowOnRules(c, i.claimsExtract, { all: true, minProcedures: o.thresholds?.cc10MinProcedures, normalProcedures: o.thresholds?.cc10NormalProcedures }) },
  { id: "cc_admin_family", stage: "claims", evidence: ["claims"], run: (i, c) => runAdminFamilyRules(c, i.claimsExtract) },
  { id: "cc_payer", stage: "claims", evidence: ["claims"], run: (i, c) => runPayerSpecificRules(c, i.claimsExtract) },
  { id: "cc_ed_dx", stage: "claims", evidence: ["claims"], run: (i, c) => runEdDxCompanionRules(c, i.claimsExtract) },
  { id: "denials", stage: "claims", evidence: ["claims"], run: (i, c) => runDenialRules(c, i.claimsExtract) },
  { id: "pricing_vs_paid", stage: "claims", evidence: ["claims"], run: (i) => runPricingVsPaidRules(i.items, i.claimsExtract) },
  { id: "item_master", stage: "cdm", evidence: ["item_master"], run: (i) => runItemMasterRules(i.items, i.itemMaster) },
  // Greg's Parts 3D/3F/3G: CDM hygiene, item master, E/M price ladder, prefix mapping, drug cost (hygiene-rules.ts).
  { id: "hygiene", stage: "cdm", evidence: ["ru", "formulary", "item_master"], run: (i, _c, o) => runHygieneRules(
    { items: i.items, usageByCode: i.usageByCode, formularyByCode: i.formularyByCode, itemMaster: i.itemMaster, glDepartments: o.glDepartments, peerRows: i.peerRows },
    { thresholds: o.thresholds, extractDate: o.extractDate }) },
  // Part 3E: remote monitoring / telehealth codes missing from the CDM (TH-1), and new technology,
  // pass-through and Category III capture and payment (NT-1; Part B reads R&U and claims).
  { id: "telehealth", stage: "cdm", evidence: ["ru"], run: (i) => runRemoteMonitoringRules({ items: i.items, usageByCode: i.usageByCode }) },
  { id: "new_tech", stage: "claims", evidence: ["ru", "claims"], run: (i, _c, o) => runNewTechRules(
    { items: i.items, usageByCode: i.usageByCode, claimsExtract: i.claimsExtract }, { thresholds: o.thresholds, extractDate: o.extractDate }) },
  // Build guide inputs (greg-input-rules.ts): inpatient / BH claims, facility claims with a patient key,
  // encounter log, provider-based sites, cost report ratios, professional claims.
  { id: "inpatient", stage: "claims", evidence: [], run: (i, _c, o) => runInpatientRules({ items: i.items, ipClaims: i.ipClaims, claimsExtract: i.claimsExtract }, { thresholds: o.thresholds, extractDate: o.extractDate }) },
  { id: "facility_claims", stage: "claims", evidence: ["claims"], run: (i, _c, o) => runFacilityClaimRules({ items: i.items, claimsExtract: i.claimsExtract, contracts: i.contracts }, { thresholds: o.thresholds }) },
  { id: "encounters", stage: "claims", evidence: [], run: (i, _c, o) => runEncounterRules({ items: i.items, encounters: i.encounters }, { thresholds: o.thresholds }) },
  { id: "pbd_sites", stage: "claims", evidence: [], run: (i) => runPbdRules({ items: i.items, pbdSites: i.pbdSites }) },
  { id: "cost_report", stage: "claims", evidence: [], run: (i, _c, o) => runCcrRules({ items: i.items, ccr: i.ccr }, { thresholds: o.thresholds }) },
  { id: "pro_claims", stage: "claims", evidence: [], run: (i, _c, o) => runProRules({ items: i.items, proClaims: i.proClaims }, { thresholds: o.thresholds }) },
  { id: "level_lines", stage: "claims", evidence: ["claims"], run: (i, _c, o) => runLevelLineRules({ items: i.items, claimsExtract: i.claimsExtract }, { thresholds: o.thresholds }) },
  { id: "panel_claims", stage: "claims", evidence: ["claims"], run: (i, _c, o) => runPanelClaimRules({ items: i.items, claimsExtract: i.claimsExtract }, { thresholds: o.thresholds }) },
  { id: "drug_test_price", stage: "cdm", evidence: [], run: (i) => runDrugTestPricing(i.items) },
  // Converge batch 2: NCCI PTP unbundling + MUE unit caps.
  { id: "ncci_ptp", stage: "claims", evidence: ["claims"], run: (i, c) => runPtpUnbundlingRules(c, i.claimsExtract, i.ptpMap) },
  { id: "ncci_mue", stage: "claims", evidence: ["claims"], run: (i, c) => runMueRules(c, i.claimsExtract) },
  // Remaining register rules (register-rules.ts): CDM-side and claims-side.
  { id: "register_cdm", stage: "cdm", evidence: ["ru"], run: (i) => runRegisterCdmRules(i.items, i.usageByCode) },
  { id: "register_claims", stage: "claims", evidence: ["claims"], run: (i, c, o) => runRegisterClaimsRules(i.items, c, i.claimsExtract, { jwPayers: o.thresholds?.jw1Payers, ipClaims: i.ipClaims, ptpMap: i.ptpMap, formularyByHcpcs: formularyByHcpcsOf(i) }) },
  // Level distribution (X1 to X4): counts only here; the findings are built in finishEngine.
  // X3 also by surgical APC level family when the CMS HCPCS to APC map is loaded (reference-wave4-lookup.ts).
  { id: "levels_cdm", stage: "cdm", evidence: [], run: (i) => levelCarriers([...measureCdmLevels(i.items, i.usageByCode), ...measureApcLevels(i.items, i.usageByCode, apcMapRows())]) },
  { id: "levels_claims", stage: "claims", evidence: [], run: (i) => levelCarriers(measureClaimsLevels(i.claimsExtract)) },
  // The GPCI table and level benchmarks loaded with the reference, for finishEngine.
  { id: "reference_snapshot", stage: "claims", evidence: [], run: () => [referenceSnapshot()] },
];

/** Rule id of the reference snapshot carrier. */
export const SNAPSHOT_ID = "REF.snapshot";
/** Carrier a rule emits when its input file cannot support it: payload.block becomes a blocked rule with the reason. */
export const BLOCK_CARRIER = "BLOCK.";
function referenceSnapshot(): RuleResult {
  return { rule_id: SNAPSHOT_ID, charge_item_id: "", title: "", description: "", severity: "info", category: "", recommendation: "", payload: { snapshot: { gpci: gpciRows(), levelBenchmarks: levelBenchmarkRows(), apcMapRows: apcMapRows().length } } };
}
export const FAMILY_BY_ID: Record<string, RuleFamilyDef> = Object.fromEntries(RULE_FAMILIES.map((f) => [f.id, f]));

// ── Evidence (findings.source_lines) ────────────────────────
/** Most source references stored on one finding; `total` keeps the full count. */
export const EVIDENCE_MAX_REFS = 25;
/** Claim-line keys kept per finding for counting dollars once (compact strings, not full evidence rows). */
export const CLAIM_KEYS_MAX = 5000;
export interface SourceRef { src: "cdm" | EvidenceSource; id?: string | null; charge_code?: string | null; hcpcs?: string | null; claim_id?: string | null; line?: string | null; detail?: string | null }
export interface SourceLines {
  refs: SourceRef[];
  total: number;
  basis: string;
  /** A substance-use line or claim is among the sources (42 CFR Part 2 screening). */
  sud?: boolean;
  /** Claims rules that report the failed claim lines: `total` counts claims and `lines` the claim lines. */
  unit?: "claims";
  lines?: number;
  /** Every claim line the finding counted ("claim_id|line"), beyond the refs shown, so the client report can count
   *  each claim line's dollars once across finding groups. Left out above CLAIM_KEYS_MAX lines and under Part 2. */
  keys?: string[];
  /** Set when 42 CFR Part 2 applies: claim references removed, counts kept. */
  redacted?: { rule: "42 CFR Part 2"; claim_refs: number; by_source: Record<string, number> } | null;
}

// ── 42 CFR Part 2: substance-use markers ────────────────────
// Lines that identify substance use disorder diagnosis or treatment. When the
// facility answers q17 "Yes", findings resting on such lines keep counts only.
const SUD_HCPCS = new Set<string>([
  "H0001", "H0003", "H0005", "H0006", "H0007", "H0008", "H0009", "H0010", "H0011", "H0012", "H0013", "H0014", "H0015", "H0016",
  "H0020", "H0022", "H0026", "H0027", "H0028", "H0029", "H0047", "H0050",
  "G0396", "G0397", "G0442", "G0443", "99408", "99409",
  "G2067", "G2068", "G2069", "G2070", "G2071", "G2072", "G2073", "G2074", "G2075", "G2076", "G2077", "G2078", "G2079", "G2080", "G2086", "G2087", "G2088",
  "J0570", "J0571", "J0572", "J0573", "J0574", "J0575", "Q9991", "Q9992",
]);
// Detox room and board, chemical dependency IOP, drug / alcohol rehab, chemical dependency services, residential chemical dependency.
const SUD_REVS = new Set<string>(["0116", "0126", "0136", "0146", "0156", "0906", "0944", "0945", "0953", "1002"]);
export const isSudCode = (h: any) => SUD_HCPCS.has(normalizeHcpcs(String(h ?? "")));
export const isSudRev = (r: any) => { const d = String(r ?? "").replace(/\D/g, ""); return !!d && SUD_REVS.has(d.length >= 4 ? d.slice(0, 4) : d.padStart(4, "0")); };
/** ICD-10-CM F10-F19 except F17 (tobacco is not a Part 2 substance), alcohol / drug use in pregnancy, alcohol / drug counseling. */
export const isSudDx = (dx: any) => String(dx ?? "").toUpperCase().replace(/[^A-Z0-9,; ]/g, "").split(/[,; ]+/).some((d) => /^F1[0-689]/.test(d) || /^O993[12]/.test(d) || /^Z71[45]1/.test(d));
const isSudClaim = (c: any) => isSudCode(c?.hcpcs) || isSudRev(c?.rev_code) || isSudDx(c?.dx_code);
/** A rule output with the evidence the engine attached to it. */
export type ScanResult = RuleResult & { evidence?: SourceLines | null };

export interface EvidenceCtx {
  itemById: Map<string, any>;
  usageByCode: Map<string, any>;
  formularyByCode: Map<string, any>;
  claimsByHcpcs: Map<string, any[]> | null;
  claimLinesByHcpcs: Map<string, any[]> | null;
  itemMasterBy: Map<string, any[]> | null;
  peerByHcpcs: Map<string, any[]> | null;
}

const groupBy = (rows: any[], key: (r: any) => string | null): Map<string, any[]> => {
  const m = new Map<string, any[]>();
  for (const r of rows) { const k = key(r); if (!k) continue; (m.get(k) || m.set(k, []).get(k)!).push(r); }
  return m;
};

/** Index the inputs once for evidence lookups. Only the sources the given families use are indexed. */
export function buildEvidenceCtx(inputs: EngineInputs, families: RuleFamilyDef[]): EvidenceCtx {
  const need = new Set<EvidenceSource>(families.flatMap((f) => f.evidence));
  const code = (v: any) => String(v ?? "").trim().toUpperCase() || null;
  return {
    itemById: new Map<string, any>((inputs.items || []).map((it) => [it.id, it])),
    usageByCode: inputs.usageByCode,
    formularyByCode: inputs.formularyByCode,
    claimsByHcpcs: need.has("claims") ? groupBy(inputs.claimsExtract || [], (r) => normalizeHcpcs(String(r.hcpcs ?? "")) || null) : null,
    claimLinesByHcpcs: need.has("claim_lines") ? groupBy(inputs.claimLines || [], (r) => normalizeHcpcs(String(r.hcpcs ?? "")) || null) : null,
    itemMasterBy: need.has("item_master") ? (() => {
      const m = new Map<string, any[]>();
      for (const r of inputs.itemMaster || []) for (const k of new Set([r.charge_code ? `C|${code(r.charge_code)}` : null, r.hcpcs ? `H|${code(r.hcpcs)}` : null])) if (k) (m.get(k) || m.set(k, []).get(k)!).push(r);
      return m;
    })() : null,
    peerByHcpcs: need.has("peer") ? groupBy(inputs.peerRows || [], (r) => normalizeHcpcs(String(r.hcpcs ?? "")) || null) : null,
  };
}


/**
 * The source rows a finding rests on. The rule functions report an aggregate
 * (a count and a reason) attached to a CDM line, not the rows they read, so the
 * evidence is rebuilt from the anchor: the CDM line itself, the R&U / formulary
 * row for its charge code, and the claim lines billing its HCPCS (for a denial,
 * only the lines with that CARC; for pricing vs paid, only the paid lines). The
 * claim lines are those that bill the anchor code, which can be more than the
 * subset a companion rule actually counted.
 */
export function evidenceFor(r: RuleResult, fam: RuleFamilyDef, ctx: EvidenceCtx): SourceLines {
  const refs: SourceRef[] = [];
  let total = 0;
  let sud = false;
  const add = (x: SourceRef) => { total++; if (refs.length < EVIDENCE_MAX_REFS) refs.push(x); };
  const rid = r.charge_item_id || "";
  const cdmWide = CDM_WIDE_RULES.has(r.rule_id);
  const line = !cdmWide && rid && !rid.startsWith(SYNTH) ? ctx.itemById.get(rid) : null;
  const chargeCode = line ? String(line.procedure_number ?? "").trim() || null : null;
  const anchor = rid.startsWith(SYNTH) ? rid.slice(SYNTH.length) : line ? normalizeHcpcs(String(line.hcpcs_cpt_code ?? "")) : "";
  // A rule that reports the claim lines that failed: the evidence is those lines only.
  const failed = Array.isArray((r.payload as any)?.failed_lines) ? ((r.payload as any).failed_lines as { claim_id: string; line: string | null; detail?: string | null }[]) : null;
  if (failed?.length) {
    const pool = ctx.claimsByHcpcs?.get(anchor) || [];
    for (const fl of failed) {
      const c = pool.find((x) => String(x.claim_id ?? "") === fl.claim_id && (fl.line == null || String(x.line_control ?? "") === fl.line));
      if (c && isSudClaim(c)) sud = true;
      add({ src: "claims", id: c?.id ?? null, claim_id: fl.claim_id, line: fl.line, hcpcs: anchor || null, detail: fl.detail ?? null });
    }
    // Counted by claim (the register's count: one finding per claim that failed), with the lines listed.
    const claimsN = new Set(failed.map((f) => f.claim_id)).size;
    const basis = "The claim lines that failed the check.";
    const keys = [...new Set(failed.map((f) => `${String(f.claim_id ?? "").trim()}|${String(f.line ?? "").trim()}`))];
    const out: SourceLines = { refs, total: claimsN, basis, unit: "claims", lines: failed.length, ...(keys.length <= CLAIM_KEYS_MAX ? { keys } : {}) };
    return sud ? { ...out, sud } : out;
  }
  if (line) { add({ src: "cdm", id: line.id, charge_code: chargeCode, hcpcs: line.hcpcs_cpt_code ?? null }); if (isSudCode(line.hcpcs_cpt_code) || isSudRev(line.revenue_code)) sud = true; }
  if (anchor && isSudCode(anchor)) sud = true;
  for (const ev of fam.evidence) {
    if (ev === "ru" && chargeCode) { const u = ctx.usageByCode.get(chargeCode); if (u) add({ src: "ru", id: u.id ?? null, charge_code: chargeCode, detail: `units ${u.units ?? ""}, gross ${u.gross ?? ""}`.trim() }); }
    if (ev === "formulary" && chargeCode) { const f = ctx.formularyByCode.get(chargeCode); if (f) add({ src: "formulary", id: f.id ?? null, charge_code: chargeCode, detail: f.ndc ? `NDC ${f.ndc}` : null }); }
    if ((ev === "claims" || ev === "claim_lines") && anchor && !cdmWide) {
      const pool = (ev === "claims" ? ctx.claimsByHcpcs : ctx.claimLinesByHcpcs)?.get(anchor) || [];
      const carc = r.rule_id.startsWith("DEN.") ? r.rule_id.slice(4) : null;
      for (const c of pool) {
        // Same selection as the rule: a denial finding uses only its CARC's denied lines; pricing vs paid only paid lines.
        if (carc != null && (!isDenialCode(c.denial_code) || denialRuleCarc(c.denial_code) !== carc)) continue;
        if (r.rule_id === "PVP.low" && (isDenialCode(c.denial_code) || !(Number(c.allowed_amount) > 0))) continue;
        if (isSudClaim(c)) sud = true;
        add({ src: ev === "claims" ? "claims" : "claim_lines", id: c.id ?? null, claim_id: c.claim_id ?? null, line: c.line_control ?? null, hcpcs: anchor });
      }
    }
    if (ev === "item_master" && line) {
      const seen = new Set<any>();
      for (const k of [chargeCode ? `C|${chargeCode.toUpperCase()}` : null, line.hcpcs_cpt_code ? `H|${String(line.hcpcs_cpt_code).trim().toUpperCase()}` : null]) {
        for (const m of (k && ctx.itemMasterBy?.get(k)) || []) { if (seen.has(m)) continue; seen.add(m); add({ src: "item_master", id: m.id ?? null, charge_code: m.charge_code ?? null, hcpcs: m.hcpcs ?? null, detail: m.item_number ? `item ${m.item_number}` : null }); }
      }
    }
    if (ev === "peer" && anchor) for (const p of ctx.peerByHcpcs?.get(anchor) || []) add({ src: "peer", id: p.id ?? null, hcpcs: anchor, detail: p.competitor ?? null });
  }
  const basis = cdmWide ? "Checked across the whole CDM; no single source line."
    : fam.evidence.some((e) => e === "claims" || e === "claim_lines") ? "The CDM line and the claim lines that bill its code."
    : "The CDM line and the side files for its charge code.";
  return sud ? { refs, total, basis, sud } : { refs, total, basis };
}

/** 42 CFR Part 2: claim references removed (counts kept by source); CDM / side-file references stay. */
export function redactPart2(sl: SourceLines | null, total: number): SourceLines {
  const by: Record<string, number> = {};
  const keep: SourceRef[] = [];
  let claimRefs = 0;
  for (const x of sl?.refs || []) {
    by[x.src] = (by[x.src] || 0) + 1;
    if (x.src === "claims" || x.src === "claim_lines") { claimRefs++; continue; }
    keep.push(x);
  }
  return {
    refs: keep, total: sl?.total ?? total,
    basis: `${sl?.basis ? sl.basis + " " : ""}Patient and claim detail withheld under 42 CFR Part 2; counts only.`,
    redacted: { rule: "42 CFR Part 2", claim_refs: claimRefs, by_source: by },
  };
}

/** Run the given families (in RULE_FAMILIES order) and attach evidence to every result. */
export function runFamilies(familyIds: Iterable<string>, inputs: EngineInputs, ccItems: any[], o: RuleRunOpts, evidenceCtx?: EvidenceCtx): ScanResult[] {
  const want = new Set(familyIds);
  const fams = RULE_FAMILIES.filter((f) => want.has(f.id));
  const ctx = evidenceCtx || buildEvidenceCtx(inputs, fams);
  const out: ScanResult[] = [];
  for (const f of fams) for (const r of f.run(inputs, ccItems, o)) out.push({ ...r, evidence: evidenceFor(r, f, ctx) });
  return out;
}

/** Every rule family, exactly as the scan runs them. */
export function runAllRules(inputs: EngineInputs, ccItems: any[], o: RuleRunOpts): ScanResult[] {
  return runFamilies(RULE_FAMILIES.map((f) => f.id), inputs, ccItems, o);
}

// ── Authority (findings.authority) ──────────────────────────
// Used when the Rule library (rule_sources) records no source for a rule. Only
// rules whose authority is unambiguous from the rule itself are listed.
const DEFAULT_AUTHORITY: [RegExp, string][] = [
  [/^NCCI\.ptp/, "CMS NCCI Procedure-to-Procedure edits (hospital outpatient)"],
  [/^NCCI\.mue/, "CMS NCCI Medically Unlikely Edits (hospital outpatient)"],
  [/^DEN\./, "Client remittance (835) claim adjustment reason codes (X12 CARC list)"],
  [/^PVP\./, "Client remittance (835) allowed amounts compared with the CDM price"],
  [/^PT\./, "45 CFR Part 180, Hospital Price Transparency"],
  [/^12$/, "CMS HCPCS quarterly update (deleted codes)"],
  [/^QW\.missing$/, "CMS Tests granted waived status under CLIA (bundled fallback list when the CMS list is not loaded)"],
  [/^MN\.review$/, "CMS Lab NCD ICD-10-CM code lists for lab services; illustrative review list for other services. MAC LCDs not loaded yet"],
];
export function defaultAuthority(ruleId: string): string | null {
  for (const [re, a] of DEFAULT_AUTHORITY) if (re.test(ruleId)) return a;
  return null;
}

/** Effective date carried in the CDM row (raw_data), if any. */
export function effectiveDateOf(item: any): Date | null {
  const rd = (item?.raw_data || {}) as Record<string, any>;
  for (const k of Object.keys(rd)) {
    if (/eff|effective|start/i.test(k)) {
      const v = String(rd[k] ?? "").trim();
      if (!v) continue;
      const d = new Date(v);
      if (!isNaN(d.getTime())) return d;
    }
  }
  return null;
}

/** The lines the claims rules attach to: the CDM, or one stand-in line per billed code in Rapid with no CDM. */
export function ccItemsFor(inputs: { items: any[]; claimsExtract?: any[] }): any[] {
  return (inputs.items || []).length ? inputs.items : rapidStandInItems(inputs.claimsExtract || []);
}

/** Single pass: every rule family, then scoping, client fields and carry-forward. */
export function runEngine(inputs: EngineInputs, opts: EngineOptions): EngineOutput {
  inputs = { ...inputs, items: inChargeCodeOrder(inputs.items || []) };   // same line order offline and live (see claim-anchor)
  const ccItems = ccItemsFor(inputs);
  const ruleResultsAll = runAllRules(inputs, ccItems, { auditState: opts.auditState, lowVolumeThreshold: opts.lowVolumeThreshold, glDepartments: opts.glDepartments, thresholds: opts.thresholds || thresholdsFrom(null), extractDate: opts.reviewDate });
  return finishEngine({ items: inputs.items || [], ccItems }, ruleResultsAll,
    { ...opts, payerMixFor: opts.payerMixFor ?? payerMixLookup(inputs.usageByCode, inputs.claimsExtract) });
}

/**
 * Everything after the rule run: scoping (toggles, facility, tier, setup gates,
 * effective dates), Greg's client fields, evidence / authority / reference
 * vintage, and carry-forward. Pure. The background scan job calls this with the
 * rule outputs it gathered across several requests.
 */
export function finishEngine(inputs: { items: any[]; ccItems: any[] }, ruleOutputs: ScanResult[], opts: EngineOptions): EngineOutput {
  const tier = opts.tier;
  const allItems = inputs.items || [];
  const ccItems = inputs.ccItems;
  const facts: SetupFacts = opts.setupFacts || {};
  const reviewDate = opts.reviewDate || new Date();
  const year = reviewDate.getUTCFullYear();

  // Rules the engagement turned off, plus every catalog rule that does not apply
  // to this facility type (universal / engine-only rules are never in that list).
  const disabledRules = new Set<string>([...(opts.disabledRules || [])].map(String));
  for (const id of disabledRuleIdsForFacility(normalizeFacility(opts.facilityType))) disabledRules.add(id);
  const isActiveRule = (id: string) => engineRuleRunsInTier(id, tier) && !disabledRules.has(id);

  // ── Carriers: reference snapshot and level counts ──
  let snapshot: { gpci?: GpciRow[]; levelBenchmarks?: LevelBenchmark[]; apcMapRows?: number } | null = null;
  const levelDists: LevelDist[] = [];
  const carriedBlocks: BlockedRule[] = [];
  const rest: ScanResult[] = [];
  for (const r of ruleOutputs) {
    if (r.rule_id === SNAPSHOT_ID) { snapshot = r.payload?.snapshot || snapshot; continue; }
    if (r.rule_id.startsWith(LEVEL_CARRIER)) { if (r.payload?.level) levelDists.push(r.payload.level as LevelDist); continue; }
    if (r.rule_id.startsWith(BLOCK_CARRIER)) { if (r.payload?.block) carriedBlocks.push(r.payload.block as BlockedRule); continue; }
    rest.push(r);
  }
  const gpci = opts.gpci !== undefined ? opts.gpci : snapshot?.gpci ?? null;
  const benchmarks = opts.levelBenchmarks !== undefined ? opts.levelBenchmarks : snapshot?.levelBenchmarks ?? null;
  const refBlocks: BlockedRule[] = [];
  // Blocks the rules reported themselves (file cannot support the rule), limited to the active checks.
  for (const b of carriedBlocks) { const ids = b.engine_ids.filter(isActiveRule); if (ids.length) refBlocks.push({ ...b, engine_ids: ids }); }

  // ── Locality (q1) and drug payment basis (q4) ──
  const locality = resolveLocality(facts.q1, gpci, year);
  const answered340B = is340B(facts);
  const ruleResultsAll: ScanResult[] = [];
  let heldLocality = 0, heldNoComponents = 0, evaluated = 0, unclear340B = 0, unclearB340 = 0;
  const cc10: ScanResult[] = [];
  for (const r0 of rest) {
    let r = r0;
    // Setup answers that rule a finding out (not a 340B covered entity, no
    // off-campus clinics, ...). Unanswered questions are handled by the gates.
    if (!factKeep(r.rule_id, facts)) {
      if (r.rule_id.startsWith("B340.") && answered340B === null && isAnswered(facts.q4)) unclearB340++;
      continue;
    }
    if (r.rule_id === GOV_ID) r = { ...r, description: governanceText(r.payload?.gov, facts) };
    if (r.payload?.cc10) { cc10.push(r); continue; }
    if (r.rule_id === MPFS_CANDIDATE) {
      const c = r.payload?.mpfs as MpfsCandidate;
      if (!c) continue;
      if (!locality.ok) { heldLocality++; continue; }
      if (!c.comp) { heldNoComponents++; continue; }
      evaluated++;
      const fee = localityFee(c.comp, locality.gpci);
      const th = opts.thresholds || thresholdsFrom(null);
      const res = mpfsResultFor(c, fee, `Medicare fee schedule for ${locality.label}`, { floor: th.markupFloor, ceiling: th.markupCeiling, target: th.markupTarget });
      if (res) ruleResultsAll.push({ ...res, evidence: r.evidence, payload: { locality: { mac: locality.gpci.mac, locality: locality.gpci.locality_code, year: locality.gpci.year, fee, national: c.national, setting: c.setting } } });
      continue;
    }
    const drug = r.payload?.drug;
    if (drug) {
      if (answered340B === null && isAnswered(facts.q4)) unclear340B++;   // held by a "Drug basis" block below; when unanswered the q4 gate holds it
      const basis = drugPaymentBasis(answered340B === true, year, drug.si);
      const eff = Number(drug.ratio) / basis.factor;
      if (drug.strict ? !(eff > drug.threshold) : !(eff >= drug.threshold)) continue;
      ruleResultsAll.push(basis.note ? { ...r, description: `${r.description} ${basis.note} At that basis the price is ${eff.toFixed(1)}x the Medicare payment.` } : r);
      continue;
    }
    ruleResultsAll.push(r);
  }
  const LOC_IDS = ["U", "MK.high", "SIA", "SIA.above"];
  const locActive = LOC_IDS.filter(isActiveRule);
  if (locActive.length && isAnswered(facts.q1) && (heldLocality || heldNoComponents)) {
    refBlocks.push({
      rule: "Locality",
      what: !locality.ok
        ? `Fee-schedule pricing (markup band, SI=A): ${"text" in locality ? locality.text : LOCALITY_BLOCK_TEXT}`
        : `Fee-schedule pricing (markup band, SI=A): ${LOCALITY_BLOCK_TEXT}: the MPFS RVU components (work, practice expense and malpractice RVUs, conversion factor) are not loaded for ${heldNoComponents.toLocaleString("en-US")} line${heldNoComponents === 1 ? "" : "s"}`,
      question_id: "", owner: REFERENCE_DATA_OWNER,
      // Fully held: every fee-schedule line waits (SI=A lines with no amount on file too).
      engine_ids: !locality.ok || evaluated === 0 ? locActive : [],
    });
  }
  // ── CC-10 procedure follow-on rates: compared with a baseline, never a guessed rate ──
  const followOn: Record<string, { n: number; hit: number }> = {};
  for (const r of cc10) { const c = r.payload!.cc10 as FollowOnCount; followOn[c.fam] = { n: c.n, hit: c.hit }; }
  const cc10Active = CC10_FAMILIES.map((f) => `CC10.${f.id}`).filter(isActiveRule);
  const base = opts.followOnBaseline && Object.keys(opts.followOnBaseline.rates || {}).length ? opts.followOnBaseline : null;
  if (cc10Active.length) {
    const th = opts.thresholds || thresholdsFrom(null);
    const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
    for (const r of cc10) {
      const c = r.payload!.cc10 as FollowOnCount;
      const b = base?.rates[c.fam];
      if (!b || !(b.n > 0)) continue;
      const bRate = b.hit / b.n;
      if (!(c.rate < bRate)) continue;
      const fam = CC10_FAMILIES.find((f) => f.id === c.fam)!;
      // Missing count = the gap to the expected (baseline) rate, valued at the facility's average paid amount
      // per follow-on line. Always estimated; a low-volume family (fewer than the normal count) is a review item.
      const missing = Math.max(1, Math.round((bRate - c.rate) * c.n));
      const value = c.avgPaid ? Math.round(missing * c.avgPaid * 100) / 100 : null;
      const low = c.volume === "low";
      ruleResultsAll.push({
        ...r,
        title: `${r.title}${low ? " (low volume, review)" : ""}`,
        severity: low ? "low" : r.severity,
        description: `Expected rate ${Math.round(bRate * 100)}% (${b.hit} of ${b.n} claims, ${base!.source}, ${base!.periods} periods); actual rate ${Math.round(c.rate * 100)}% (${c.hit} of ${c.n} claims with a ${fam.label} also carried ${fam.expectedLabel}). Missing: about ${missing} claim(s)${value ? `, valued at ${money(value)} at the facility's average paid amount of ${money(c.avgPaid!)} per follow-on line (estimated)` : ""}.${low ? ` Low volume (${c.n} procedures, under ${th.cc10NormalProcedures}): review, dollars estimated.` : ""} This is a rate gap to review, not a per-claim error.`,
        ...(value ? { financial_impact: value } : {}),
        payload: { cc10: c, baseline: { rate: bRate, n: b.n, hit: b.hit, source: base!.source, periods: base!.periods }, missing, dollar_basis: "estimated", value_note: "Estimated: missing count times the facility's average paid amount per follow-on line." },
      });
    }
    if (!base) {
      refBlocks.push({ rule: "CC-10", what: "Procedure follow-on charges: baseline needed. The follow-on rate is compared with the facility's own history across several periods or loaded peer data; with neither, no rate is guessed.", question_id: "", owner: BASELINE_OWNER, engine_ids: cc10Active });
    } else {
      const missing = CC10_FAMILIES.filter((f) => cc10Active.includes(`CC10.${f.id}`) && !(base.rates[f.id]?.n > 0)).map((f) => `CC10.${f.id}`);
      if (missing.length) refBlocks.push({ rule: "CC-10", what: `Procedure follow-on charges: baseline needed for ${missing.length} of ${cc10Active.length} procedure families (no earlier-period counts for them).`, question_id: "", owner: BASELINE_OWNER, engine_ids: missing });
    }
  }

  if (unclear340B || unclearB340) {
    refBlocks.push({ rule: "Drug basis", what: "Drug prices vs the Medicare drug payment basis: the 340B answer does not say whether the facility is a covered entity", question_id: "q4", owner: "Pharmacy", engine_ids: [...(unclear340B ? ["15.ASP", "PBU"] : []), ...(unclearB340 ? ["B340.missing"] : [])].filter(isActiveRule) });
  }

  // ── Level distribution (q18 to q22) ──
  const peerAllowed = tier !== "rapid" && isAnswered(facts.q22);
  const peerNote = tier === "rapid" ? "The peer comparison is part of the Full Diagnostic." : "The peer group is not set (setup question 22), so there is no peer comparison.";
  const payerByLevel = payerByLevelMatcher(facts.q19);
  const x3Active = ["X3.over", "X3.under", "X3.dist"].filter(isActiveRule);
  // X3 by APC level needs the CMS HCPCS to APC map (level_benchmarks source, References page).
  const apcLoaded = opts.apcMapLoaded !== undefined ? opts.apcMapLoaded : (snapshot?.apcMapRows ?? 0) > 0 || levelDists.some(isApcLevelDist);
  const x3ApcOnly = isAnswered(facts.q20) && apcLevelOnly(facts.q20);
  if (x3Active.length && x3ApcOnly && !apcLoaded) {
    refBlocks.push({ rule: "X3", what: "Surgery level distribution by APC level: awaiting an APC assignment reference (not loaded)", question_id: "", owner: REFERENCE_DATA_OWNER, engine_ids: x3Active });
  }
  for (const d of levelDists) {
    // When the facility levels surgery by APC only, its CDM tiers are not the level source.
    if (x3ApcOnly && d.ref === "X3" && !isApcLevelDist(d)) continue;
    for (const x of levelFindings(d, { peer: peerAllowed ? (benchmarks || []) : null, peerNote, prior: opts.priorLevels ?? null, bandPp: opts.levelBandPp ?? 5, minVisits: opts.levelMinVisits ?? 30, payerByLevel })) {
      // Counts of visits by level; no single source row (the counts are in the description and payload).
      ruleResultsAll.push({ ...x, evidence: { refs: [], total: 0, basis: String(x.payload?.basis || "Level distribution.") } });
    }
  }

  // Effective-date awareness: skip findings on lines not yet effective by the review date.
  const notYetEffective = new Set<string>();
  for (const it of allItems) {
    const d = effectiveDateOf(it);
    if (d && d.getTime() > reviewDate.getTime()) notYetEffective.add(it.id);
  }

  // Setup-fact gates: a rule whose required answer is missing produces no finding.
  const blockedRules = [...blockedRulesFor(facts, tier, isActiveRule), ...refBlocks.filter((b) => b.engine_ids.length || b.rule === "Locality")];
  const blockedIds = blockedEngineIds(blockedRules);

  const ruleResults = ruleResultsAll.filter(
    (r) => !disabledRules.has(r.rule_id)
      && engineRuleRunsInTier(r.rule_id, tier)
      && !blockedIds.has(r.rule_id)
      // Denial findings carry the CARC in the id (DEN.<carc>); the catalog toggle is the bare "DEN".
      && !(r.rule_id.startsWith("DEN.") && disabledRules.has("DEN"))
      && !(r.charge_item_id && notYetEffective.has(r.charge_item_id)),
  );

  const itemById = new Map<string, any>(allItems.map((it) => [it.id, it]));
  const payerMixFor = opts.payerMixFor || (() => null);
  const realLineOf = (r: RuleResult): string | null => {
    const id = r.charge_item_id || "";
    if (!id || id.startsWith(SYNTH) || CDM_WIDE_RULES.has(r.rule_id)) return null;
    return itemById.has(id) ? id : null;
  };

  const gregFields = (r: RuleResult): GregFields => {
    const realId = realLineOf(r);
    const lineTied = !!realId;
    const amount = Number(r.financial_impact) || 0;
    const level = levelFor({ ruleId: r.rule_id, category: r.category, amount });
    const validated = opts.validatedFor ? opts.validatedFor(r.rule_id) : true;
    const meta = ruleMetaFor(r.rule_id, r.category, opts.ruleMeta ? opts.ruleMeta(r.rule_id) : null);
    const lineItem = realId ? itemById.get(realId) : null;
    const secondary = lineItem ? secondaryOwnerFor(r.rule_id, codingMethodFor(lineItem, facts.q31)) : null;
    const valued = level === "$" && amount > 0;
    const excl = lineTied && opts.priorExclusionFor ? opts.priorExclusionFor(r, itemById.get(realId!)) : null;
    const gross = level === "$" && amount > 0 ? amount : null;
    // Realization by payer class: charge dollars split by the line's payer mix; payment dollars count at 100%.
    const lineCodeOf = lineItem ? String(lineItem.procedure_number ?? "").trim() || null : null;
    const split = gross != null ? splitGross(gross, grossBasisFor(r.rule_id, r.category), payerMixFor(lineCodeOf)) : null;
    const synthCode = r.charge_item_id?.startsWith(SYNTH) ? r.charge_item_id.slice(SYNTH.length) : "";
    return {
      rule_id: r.rule_id,
      report_tab: reportTabFor(r.rule_id, r.category, lineTied),
      owner_dept: glRouteFor({ ruleId: r.rule_id, category: r.category, item: realId ? itemById.get(realId) : null, facts, gl: opts.glDepartments, routing: opts.routing as any })
        ?? routeFinding(r.rule_id, r.category, opts.routing as any),
      level,
      client_status: excl ? "excluded" : condense({ level, validated, actionable: isActionableRule(r.rule_id, r.category) }),
      exclude_reason: excl ? (excl.reason || "Excluded on a prior engagement") : null,
      exclude_note: excl ? (excl.note || "Carried from a prior engagement. The line is unchanged.") : null,
      gross_scope: gross,
      gross_by_payer: split,
      net_realizable: split ? Math.round(netOfSplit(split, opts.rates as any) * 100) / 100 : null,
      confidence: meta.confidence,
      cadence: meta.cadence,
      line_tied: lineTied,
      basis: lineTied ? null
        : r.payload?.basis ? String(r.payload.basis)
        : synthCode ? `From the claims extract, code ${synthCode}. No CDM loaded for this engagement.`
        : CDM_WIDE_RULES.has(r.rule_id) ? "A check across the whole CDM. Not tied to a single CDM line."
        : "From the claims extract. Not tied to a single CDM line.",
      client_issue: clientSafeText(r.title) || null,
      client_change: clientSafeText(r.recommendation) || null,
      value_note: valued || level === "compliance" ? null : (clientSafeText(r.payload?.value_note) || notValuedReason(r.rule_id, r.category, level)),
      secondary_dept: secondary,
      register_id: registerIdFor(r.rule_id, r.category),
      threshold_used: thresholdNoteFor(registerIdFor(r.rule_id, r.category), r.rule_id, opts.thresholds || thresholdsFrom(null)),
      // Proven when the files alone prove the amount (High confidence), estimated when it rests on an assumption.
      dollar_basis: !valued ? "count only" : r.payload?.dollar_basis === "estimated" || meta.confidence !== "High" ? "estimated" : "proven",
    };
  };

  // 42 CFR Part 2 (q17 = yes): findings resting on substance-use lines keep counts
  // only. A substance use treatment program (q16) has every finding reduced.
  const p2 = part2Applies(facts);
  const p2All = p2 && isSudProgram(facts);
  let redacted = 0;
  const scrubClaimIds = (t: string) => t.replace(/\b([Cc])laim (?!\(s\))(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+/g, "$1laim (withheld)");

  let keptWork = 0;
  let reopenedDone = 0;
  const tally = { included: 0, internal_only: 0, excluded: 0 };
  const findings: EngineFinding[] = ruleResults.map((r0) => {
    const ev0 = (r0 as ScanResult).evidence ?? null;
    const doRedact = p2 && (p2All || !!ev0?.sud);
    const r: ScanResult = doRedact ? { ...r0, title: scrubClaimIds(r0.title), description: scrubClaimIds(r0.description), recommendation: scrubClaimIds(r0.recommendation || "") } : r0;
    if (doRedact) redacted++;
    const g = gregFields(r);
    const realId = realLineOf(r);
    const lineCode = realId ? String(itemById.get(realId)?.procedure_number ?? "").trim() || null : null;
    const keyBase = { rule_id: r.rule_id, charge_item_id: realId, basis: g.basis, title: r.title };
    // Try the charge-code key first; fall back to the row-id key for findings saved before charge_code existed.
    const prevByKey = opts.prevByKey;
    const prev = prevByKey ? (prevByKey.get(carryKey({ ...keyBase, charge_code: lineCode }) || "") || prevByKey.get(carryKey(keyBase) || "")) : undefined;
    const kept = hadClientWork(prev, g as CarryRow);
    if (kept) keptWork++;
    const reopened = reopensDone(prev);
    if (reopened) reopenedDone++;
    const f: EngineFinding = {
      ...g, ...(inheritFields(g as CarryRow, prev) as any), result: r, charge_item_id: realId, charge_code: lineCode, keptWork: kept, reopenedDone: reopened,
      carry_key: carryKey({ ...keyBase, charge_code: lineCode }),
      source_lines: doRedact ? redactPart2(ev0, 0) : ev0,
      part2_redacted: doRedact,
      authority: (opts.authorityFor ? opts.authorityFor(r.rule_id) : null) ?? defaultAuthority(r.rule_id),
      ref_vintage: opts.refVintage ?? null,
    };
    if (f.client_status === "excluded") tally.excluded++;
    else if (f.client_status === "internal_only") tally.internal_only++;
    else tally.included++;
    return f;
  });

  return {
    ccItems, ruleResultsAll, ruleResults, disabledRules, blockedRules, findings, tally, keptWork, reopenedDone,
    levels: priorLevelsFrom(levelDists),
    part2: { applies: p2, redacted },
    locality,
    followOn,
  };
}
