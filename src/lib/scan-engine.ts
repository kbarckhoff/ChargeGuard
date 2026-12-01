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

import { runReferenceRules, runDeviceCrosswalkRules, runCodingUpdateRules, runPriceTransparencyRules, runMultiplierRules, runFormularyRules, runBenchmarkRules, runModifierRules, runInternalPricingRules, runRvuRules, type RuleResult } from "./cdm-reference-rules";
import { runClaimsRules } from "./claims-rules";
import { runChargeCapturePairRules, runChargeCaptureBatch2Rules, runDenialRules, runPricingVsPaidRules, runProcedureFollowOnRules, runAdminFamilyRules, runPayerSpecificRules, runEdDxCompanionRules, isDenialCode, denialRuleCarc } from "./converge-rules";
import { runItemMasterRules } from "./item-master-rules";
import { runPtpUnbundlingRules, runMueRules } from "./ncci-rules";
import type { PtpMap } from "./ncci";
import { runPeerCompetitorRules } from "./peer-rules";
import { normalizeHcpcs } from "./cms-reference";
import { runRules } from "./structural-rules";
import { disabledRuleIdsForFacility, normalizeFacility } from "./rule-catalog";
import {
  engineRuleRunsInTier, routeFinding, reportTabFor, levelFor, condense, netFor, realizationKeyFor, clientSafeText,
  type Tier, type RuleFamily, type RealizationKey,
} from "./greg-model";
import { blockedRulesFor, blockedEngineIds, type BlockedRule, type SetupFacts } from "./setup-questions";
import { carryKey, inheritFields, hadClientWork, reopensDone, type CarryRow } from "./finding-carry";

/** Prefix of the stand-in line ids used when Rapid runs with no CDM. */
export const SYNTH = "claims:";

/**
 * CDM-wide checks: they look at the chargemaster as a whole (a code or panel
 * that is NOT in the CDM), so there is no single line to tie them to. The rule
 * code attaches them to the first CDM line only as a placeholder; the engine
 * stores them with no CDM line ("Not tied to a CDM line").
 */
export const CDM_WIDE_RULES = new Set(["NC", "PT.drg", "PT.missing", "L2"]);

export interface EngineInputs {
  items: any[];                                  // charge_items rows (CDM)
  usageByCode: Map<string, any>;                 // R&U by charge code
  formularyByCode: Map<string, any>;             // formulary by charge code
  claimLines?: any[];                            // 837 claim lines (legacy, usually empty)
  claimsExtract: any[];                          // de-identified claims extract
  itemMaster: any[];
  peerRows: any[];
  ptpMap: PtpMap;                                // NCCI PTP edits for the billed codes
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
  confidence: string;
  cadence: string;
  line_tied: boolean;
  basis: string | null;
  client_issue: string | null;
  client_change: string | null;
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
  run: (inputs: EngineInputs, ccItems: any[], o: { auditState?: string | null; lowVolumeThreshold?: number }) => RuleResult[];
}

const lvtOf = (o: { lowVolumeThreshold?: number }) => (Number.isFinite(o.lowVolumeThreshold as number) ? (o.lowVolumeThreshold as number) : 10);
const formularyCodesOf = (i: EngineInputs) => new Set<string>(i.formularyByCode.keys());

export const RULE_FAMILIES: RuleFamilyDef[] = [
  { id: "structural", stage: "cdm", evidence: [], run: (i) => runRules(i.items) },
  { id: "reference", stage: "cdm", evidence: ["ru"], run: (i) => runReferenceRules(i.items, i.usageByCode) },
  { id: "device_crosswalk", stage: "cdm", evidence: [], run: (i) => runDeviceCrosswalkRules(i.items) },
  { id: "coding_update", stage: "cdm", evidence: ["ru"], run: (i) => runCodingUpdateRules(i.items, i.usageByCode) },
  { id: "price_transparency", stage: "cdm", evidence: [], run: (i) => runPriceTransparencyRules(i.items) },
  { id: "multiplier", stage: "cdm", evidence: [], run: (i) => runMultiplierRules(i.items) },
  { id: "formulary", stage: "cdm", evidence: ["formulary", "ru"], run: (i) => runFormularyRules(i.items, i.formularyByCode, i.usageByCode) },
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
  { id: "cc_follow_on", stage: "claims", evidence: ["claims"], run: (i, c) => runProcedureFollowOnRules(c, i.claimsExtract) },
  { id: "cc_admin_family", stage: "claims", evidence: ["claims"], run: (i, c) => runAdminFamilyRules(c, i.claimsExtract) },
  { id: "cc_payer", stage: "claims", evidence: ["claims"], run: (i, c) => runPayerSpecificRules(c, i.claimsExtract) },
  { id: "cc_ed_dx", stage: "claims", evidence: ["claims"], run: (i, c) => runEdDxCompanionRules(c, i.claimsExtract) },
  { id: "denials", stage: "claims", evidence: ["claims"], run: (i, c) => runDenialRules(c, i.claimsExtract) },
  { id: "pricing_vs_paid", stage: "claims", evidence: ["claims"], run: (i) => runPricingVsPaidRules(i.items, i.claimsExtract) },
  { id: "item_master", stage: "cdm", evidence: ["item_master"], run: (i) => runItemMasterRules(i.items, i.itemMaster) },
  // Converge batch 2: NCCI PTP unbundling + MUE unit caps.
  { id: "ncci_ptp", stage: "claims", evidence: ["claims"], run: (i, c) => runPtpUnbundlingRules(c, i.claimsExtract, i.ptpMap) },
  { id: "ncci_mue", stage: "claims", evidence: ["claims"], run: (i, c) => runMueRules(c, i.claimsExtract) },
];
export const FAMILY_BY_ID: Record<string, RuleFamilyDef> = Object.fromEntries(RULE_FAMILIES.map((f) => [f.id, f]));

// ── Evidence (findings.source_lines) ────────────────────────
/** Most source references stored on one finding; `total` keeps the full count. */
export const EVIDENCE_MAX_REFS = 25;
export interface SourceRef { src: "cdm" | EvidenceSource; id?: string | null; charge_code?: string | null; hcpcs?: string | null; claim_id?: string | null; line?: string | null; detail?: string | null }
export interface SourceLines { refs: SourceRef[]; total: number; basis: string }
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
  const add = (x: SourceRef) => { total++; if (refs.length < EVIDENCE_MAX_REFS) refs.push(x); };
  const rid = r.charge_item_id || "";
  const cdmWide = CDM_WIDE_RULES.has(r.rule_id);
  const line = !cdmWide && rid && !rid.startsWith(SYNTH) ? ctx.itemById.get(rid) : null;
  const chargeCode = line ? String(line.procedure_number ?? "").trim() || null : null;
  const anchor = rid.startsWith(SYNTH) ? rid.slice(SYNTH.length) : line ? normalizeHcpcs(String(line.hcpcs_cpt_code ?? "")) : "";
  if (line) add({ src: "cdm", id: line.id, charge_code: chargeCode, hcpcs: line.hcpcs_cpt_code ?? null });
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
  return { refs, total, basis };
}

/** Run the given families (in RULE_FAMILIES order) and attach evidence to every result. */
export function runFamilies(familyIds: Iterable<string>, inputs: EngineInputs, ccItems: any[], o: { auditState?: string | null; lowVolumeThreshold?: number }, evidenceCtx?: EvidenceCtx): ScanResult[] {
  const want = new Set(familyIds);
  const fams = RULE_FAMILIES.filter((f) => want.has(f.id));
  const ctx = evidenceCtx || buildEvidenceCtx(inputs, fams);
  const out: ScanResult[] = [];
  for (const f of fams) for (const r of f.run(inputs, ccItems, o)) out.push({ ...r, evidence: evidenceFor(r, f, ctx) });
  return out;
}

/** Every rule family, exactly as the scan runs them. */
export function runAllRules(inputs: EngineInputs, ccItems: any[], o: { auditState?: string | null; lowVolumeThreshold?: number }): ScanResult[] {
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
  const ccItems = ccItemsFor(inputs);
  const ruleResultsAll = runAllRules(inputs, ccItems, { auditState: opts.auditState, lowVolumeThreshold: opts.lowVolumeThreshold });
  return finishEngine({ items: inputs.items || [], ccItems }, ruleResultsAll, opts);
}

/**
 * Everything after the rule run: scoping (toggles, facility, tier, setup gates,
 * effective dates), Greg's client fields, evidence / authority / reference
 * vintage, and carry-forward. Pure. The background scan job calls this with the
 * rule outputs it gathered across several requests.
 */
export function finishEngine(inputs: { items: any[]; ccItems: any[] }, ruleResultsAll: ScanResult[], opts: EngineOptions): EngineOutput {
  const tier = opts.tier;
  const allItems = inputs.items || [];
  const ccItems = inputs.ccItems;

  // Rules the engagement turned off, plus every catalog rule that does not apply
  // to this facility type (universal / engine-only rules are never in that list).
  const disabledRules = new Set<string>([...(opts.disabledRules || [])].map(String));
  for (const id of disabledRuleIdsForFacility(normalizeFacility(opts.facilityType))) disabledRules.add(id);

  // Effective-date awareness: skip findings on lines not yet effective by the review date.
  const reviewDate = opts.reviewDate || new Date();
  const notYetEffective = new Set<string>();
  for (const it of allItems) {
    const d = effectiveDateOf(it);
    if (d && d.getTime() > reviewDate.getTime()) notYetEffective.add(it.id);
  }

  // Setup-fact gates: a rule whose required answer is missing produces no finding.
  const isActiveRule = (id: string) => engineRuleRunsInTier(id, tier) && !disabledRules.has(id);
  const blockedRules = blockedRulesFor(opts.setupFacts || {}, tier, isActiveRule);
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
    const excl = lineTied && opts.priorExclusionFor ? opts.priorExclusionFor(r, itemById.get(realId!)) : null;
    const gross = level === "$" && amount > 0 ? amount : null;
    const synthCode = r.charge_item_id?.startsWith(SYNTH) ? r.charge_item_id.slice(SYNTH.length) : "";
    return {
      rule_id: r.rule_id,
      report_tab: reportTabFor(r.rule_id, r.category, lineTied),
      owner_dept: routeFinding(r.rule_id, r.category, opts.routing as any),
      level,
      client_status: excl ? "excluded" : condense({ level, validated }),
      exclude_reason: excl ? (excl.reason || "Excluded on a prior engagement") : null,
      exclude_note: excl ? (excl.note || "Carried from a prior engagement. The line is unchanged.") : null,
      gross_scope: gross,
      net_realizable: gross != null ? Math.round(netFor(gross, realizationKeyFor(r.rule_id, r.category), opts.rates as any) * 100) / 100 : null,
      confidence: "Expected",
      cadence: "recurring",
      line_tied: lineTied,
      basis: lineTied ? null
        : synthCode ? `From the claims extract, code ${synthCode}. No CDM loaded for this engagement.`
        : CDM_WIDE_RULES.has(r.rule_id) ? "A check across the whole CDM. Not tied to a single CDM line."
        : "From the claims extract. Not tied to a single CDM line.",
      client_issue: clientSafeText(r.title) || null,
      client_change: clientSafeText(r.recommendation) || null,
    };
  };

  let keptWork = 0;
  let reopenedDone = 0;
  const tally = { included: 0, internal_only: 0, excluded: 0 };
  const findings: EngineFinding[] = ruleResults.map((r) => {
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
      source_lines: (r as ScanResult).evidence ?? null,
      authority: (opts.authorityFor ? opts.authorityFor(r.rule_id) : null) ?? defaultAuthority(r.rule_id),
      ref_vintage: opts.refVintage ?? null,
    };
    if (f.client_status === "excluded") tally.excluded++;
    else if (f.client_status === "internal_only") tally.internal_only++;
    else tally.included++;
    return f;
  });

  return { ccItems, ruleResultsAll, ruleResults, disabledRules, blockedRules, findings, tally, keptWork, reopenedDone };
}
