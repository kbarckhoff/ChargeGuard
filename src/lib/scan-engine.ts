// ─── Scan engine (pure) ──────────────────────────────────────
// The rule run behind POST /api/scan, without any database I/O. The scan route
// loads the engagement's files, calls runEngine(), then writes the findings; the
// offline harness (scripts/verify/run-scenarios.ts) calls the same function on
// the golden test files, so what the harness proves is what the app runs.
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
import { runChargeCapturePairRules, runChargeCaptureBatch2Rules, runDenialRules, runPricingVsPaidRules, runProcedureFollowOnRules, runAdminFamilyRules, runPayerSpecificRules, runEdDxCompanionRules } from "./converge-rules";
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
}

export interface EngineOutput {
  ccItems: any[];                     // lines the claims rules attached to (stand-ins in Rapid with no CDM)
  ruleResultsAll: RuleResult[];       // every rule output before scoping
  ruleResults: RuleResult[];          // after scoping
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

/** Every rule family, exactly as the scan runs them. */
export function runAllRules(inputs: EngineInputs, ccItems: any[], o: { auditState?: string | null; lowVolumeThreshold?: number }): RuleResult[] {
  const { items: allItems, usageByCode, formularyByCode, claimsExtract, itemMaster, peerRows, ptpMap } = inputs;
  const claimLines = inputs.claimLines || [];
  const formularyCodes = new Set<string>(formularyByCode.keys());
  const lvt = Number.isFinite(o.lowVolumeThreshold as number) ? (o.lowVolumeThreshold as number) : 10;
  return [
    ...runRules(allItems),
    ...runReferenceRules(allItems, usageByCode),
    ...runDeviceCrosswalkRules(allItems),
    ...runCodingUpdateRules(allItems, usageByCode),
    ...runPriceTransparencyRules(allItems),
    ...runMultiplierRules(allItems),
    ...runFormularyRules(allItems, formularyByCode, usageByCode),
    ...runModifierRules(allItems, usageByCode),
    ...runInternalPricingRules(allItems),
    ...runRvuRules(allItems, usageByCode, lvt),
    ...runBenchmarkRules(allItems, o.auditState ?? null, formularyCodes),
    ...runClaimsRules(allItems, claimLines),
    ...runPeerCompetitorRules(allItems, peerRows, formularyCodes),
    // Converge batch 1: rules that use the de-identified claims extract.
    ...runChargeCapturePairRules(ccItems, claimsExtract),
    ...runChargeCaptureBatch2Rules(ccItems, claimsExtract),
    // Charge-capture batch 3: Greg CC-10..CC-13.
    ...runProcedureFollowOnRules(ccItems, claimsExtract),
    ...runAdminFamilyRules(ccItems, claimsExtract),
    ...runPayerSpecificRules(ccItems, claimsExtract),
    ...runEdDxCompanionRules(ccItems, claimsExtract),
    ...runDenialRules(ccItems, claimsExtract),
    ...runPricingVsPaidRules(allItems, claimsExtract),
    ...runItemMasterRules(allItems, itemMaster),
    // Converge batch 2: NCCI PTP unbundling + MUE unit caps.
    ...runPtpUnbundlingRules(ccItems, claimsExtract, ptpMap),
    ...runMueRules(ccItems, claimsExtract),
  ];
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

export function runEngine(inputs: EngineInputs, opts: EngineOptions): EngineOutput {
  const tier = opts.tier;
  const allItems = inputs.items || [];
  const ccItems = allItems.length ? allItems : rapidStandInItems(inputs.claimsExtract || []);

  // Rules the engagement turned off, plus every catalog rule that does not apply
  // to this facility type (universal / engine-only rules are never in that list).
  const disabledRules = new Set<string>([...(opts.disabledRules || [])].map(String));
  for (const id of disabledRuleIdsForFacility(normalizeFacility(opts.facilityType))) disabledRules.add(id);

  const ruleResultsAll = runAllRules(inputs, ccItems, { auditState: opts.auditState, lowVolumeThreshold: opts.lowVolumeThreshold });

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
    const f: EngineFinding = { ...g, ...(inheritFields(g as CarryRow, prev) as any), result: r, charge_item_id: realId, charge_code: lineCode, keptWork: kept, reopenedDone: reopened };
    if (f.client_status === "excluded") tally.excluded++;
    else if (f.client_status === "internal_only") tally.internal_only++;
    else tally.included++;
    return f;
  });

  return { ccItems, ruleResultsAll, ruleResults, disabledRules, blockedRules, findings, tally, keptWork, reopenedDone };
}
