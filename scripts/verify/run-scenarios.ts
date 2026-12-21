/* Golden scenario matrix for the Converge engine.
 *
 * Loads the golden files (Converge/golden-test-data) through the SAME parsers and
 * row mappers the app uses, runs the SAME pure engine the scan route runs
 * (src/lib/scan-engine.ts runEngine), and asserts against expected.json for
 *   tiers {rapid, full, remediation} x facility {4 types} x setup answers {none, all}
 * plus: rapid scope, pro-fee scope, setup gates, client-facing text, net <= gross,
 * opportunity totals, workbook build -> hospital edits -> import round trip
 * (also after a re-run gave the findings new ids), carry-forward across a re-run
 * on the "after fixes" CDM (incl. Done findings that still fire), and one denial
 * finding per CARC however the extract spells it.
 *
 * Compile: node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 * Run:     cd .verify-dist && node -r ./_alias.js scripts/verify/run-scenarios.js
 * Freeze expected counts (after reviewing golden-dump output): FREEZE=1 ... run-scenarios.js
 */
import * as fs from "fs";
import * as path from "path";
import { ExcelJS, readWorkbook } from "@/lib/sheet";
import { runEngine, type EngineFinding } from "@/lib/scan-engine";
import { DEPARTMENTS, isClaimsRule, NOT_TIED, DEFAULT_REALIZATION_RATES, payerClassOf, grossBasisFor, splitGross, netOfSplit, type Tier } from "@/lib/greg-model";
import { aggregateUsage, payerMixLookup } from "@/lib/payer-mix";
import { mapRuRow } from "@/lib/import-mappers";
import {
  isActionableRule, isNotValued, ruleDefaultsFor, ruleMetaFor, normConfidence, normWeights, DEFAULT_CONFIDENCE_WEIGHTS, GREG_RULES, RULE_DEFAULTS,
  refsByDepartment, codingMethodFor, secondaryOwnerFor, isRuleValidated, gregRefFor as refOf, engineRuleRunsInTier,
} from "@/lib/greg-model";
import { labMedicareValue } from "@/lib/cdm-reference-rules";
import { followOnBaselineFrom } from "@/lib/converge-rules";
import { BASELINE_OWNER } from "@/lib/scan-engine";
import { libraryLookups } from "@/lib/scan-jobs";
import { phaseFor } from "@/lib/opportunity";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { RULE_CATALOG, FACILITY_TYPES } from "@/lib/rule-catalog";
import { buildOpportunity, isClientFacing, type OppFinding } from "@/lib/opportunity";
import { indexPrevious, type CarryRow } from "@/lib/finding-carry";
import { buildDepartmentWorkbook, parseReturnedWorkbook, lineStatusFrom, hasClientViolation, resolveWorkbookRows, decodeRowKey, ROW_ID } from "@/lib/workbook-builder";
import { runDenialRules } from "@/lib/converge-rules";
import { runRegisterClaimsRules, runRegisterCdmRules } from "@/lib/register-rules";
import { runReferenceRules, mpfsResultFor } from "@/lib/cdm-reference-rules";
import { rapidStandInItems } from "@/lib/scan-engine";
import { gregRefFor, reportTabFor } from "@/lib/greg-model";
import { GOLDEN, loadInputs, loadCdm, loadGl, fakeDb, cdmMappingFor } from "./golden-load";

/** The hospital edits a returned workbook in Excel: load, change cells, save (exceljs). */
async function editWorkbook(buf: Buffer, fn: (wb: ExcelJS.Workbook) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  fn(wb);
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}
const cellStr = (c: ExcelJS.Cell) => { const v: any = c.value; return v == null ? "" : typeof v === "object" && "result" in v ? String(v.result ?? "") : String(v); };

// engagement-data imports active-org, which imports next/headers (request-scoped). Stub it for Node.
const Module = require("module");
const origLoad = Module._load;
Module._load = function (req: string, ...rest: any[]) { if (req === "next/headers") return { cookies: () => ({ get: () => undefined }) }; return origLoad.call(this, req, ...rest); };
const { departmentContents } = require("@/lib/engagement-data");

let pass = 0, fail = 0;
const failures: string[] = [];
const check = (name: string, cond: boolean, got?: any) => {
  if (cond) { pass++; if (process.env.VERBOSE) console.log(`  PASS  ${name}`); }
  else { fail++; const m = `  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 600) : ""}`; failures.push(m); console.log(m); }
};
const countBy = (fs: EngineFinding[]) => { const m: Record<string, number> = {}; for (const f of fs) m[f.rule_id] = (m[f.rule_id] || 0) + 1; return m; };
const diffCounts = (got: Record<string, number>, exp: Record<string, number>) => {
  const d: string[] = [];
  for (const k of new Set([...Object.keys(got), ...Object.keys(exp)])) if ((got[k] || 0) !== (exp[k] || 0)) d.push(`${k}: got ${got[k] || 0} expected ${exp[k] || 0}`);
  return d;
};
const REVIEW_DATE = new Date("2026-10-01");
const ALL_FACTS = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the golden test"]));
const FACILITIES = FACILITY_TYPES.map((f) => f.value);
const OPPS_ONLY = new Set(RULE_CATALOG.flatMap((g) => g.items).filter((i) => i.facilities && !i.facilities.includes("pro_fee")).flatMap((i) => i.ids));
const routeOf = (id: string) => require("@/lib/greg-model").routeFinding(id, null) as string;
const lineCode = (f: EngineFinding) => f.charge_code || (f.result.charge_item_id || "").replace(/^claims:/, "");
const isLevel = (f: EngineFinding) => /^X[1-4]\./.test(f.rule_id);
const LEVEL_TABS = new Set(["FLAG - ED Level Mix", "FLAG - OP E/M Level Mix", "FLAG - Surgery Level Mix", "FLAG - Endoscopy Level Mix"]);

(async () => {
  const EXP_PATH = path.join(GOLDEN, "expected.json");
  const full = await loadInputs({ cdm: "01_charge_master.csv" });
  // Rapid: the CDM and the claims extract (every tier needs the CDM); no R&U or side files.
  const rapid = await loadInputs({ cdm: "rapid_bundle/01_charge_master.csv", claims: "rapid_bundle/04_claims_extract.csv", withOptional: false, ru: false });
  // The GL / department list is a Full side file (cost-center routing of dual-assigned items, q10).
  const GL = loadGl();
  const run = (tier: Tier, fac: string, answered: boolean, inputs = tier === "rapid" ? rapid : full, extra: any = {}) =>
    runEngine(inputs, { tier, facilityType: fac, setupFacts: answered ? ALL_FACTS : {}, reviewDate: REVIEW_DATE, glDepartments: tier === "rapid" ? null : GL, ...extra });

  // ── Freeze (writes counts + per-rule metadata from the reviewed baseline runs) ──
  if (process.env.FREEZE) {
    const exp = JSON.parse(fs.readFileSync(EXP_PATH, "utf8"));
    const meta = (fsx: EngineFinding[]) => {
      const out: Record<string, any> = {};
      for (const f of fsx) {
        const m = out[f.rule_id] || (out[f.rule_id] = { count: 0, owner_dept: f.owner_dept, report_tab: f.report_tab, levels: [] as string[], statuses: [] as string[], line_tied: f.line_tied, codes: [] as string[] });
        m.count++; m.codes.push(lineCode(f));
        if (!m.levels.includes(f.level)) m.levels.push(f.level);
        if (!m.statuses.includes(f.client_status)) m.statuses.push(f.client_status);
      }
      for (const k of Object.keys(out)) out[k].codes.sort();
      return out;
    };
    exp.full_baseline = meta(run("full", "short_term_acute", true).findings);
    exp.rapid_baseline = meta(run("rapid", "short_term_acute", true).findings);
    const afterIn = await loadInputs({ cdm: "01b_charge_master_after_fixes.csv" });
    exp.after_fixes.counts = countBy(runEngine(afterIn, { tier: "full", facilityType: "short_term_acute", setupFacts: ALL_FACTS, reviewDate: REVIEW_DATE, glDepartments: GL }).findings);
    const bf = run("full", "short_term_acute", true).findings;
    exp.opportunity = { net_recurring: Math.round(buildOpportunity(bf.map((f, i) => ({ id: "F" + i, rule_id: f.rule_id, category: f.result.category, title: f.result.title, client_issue: f.client_issue, client_change: f.client_change, owner_dept: f.owner_dept, level: f.level, net_realizable: f.net_realizable, gross_scope: f.gross_scope, financial_impact: f.result.financial_impact ?? null, confidence: f.confidence, cadence: f.cadence, client_status: f.client_status, line_tied: f.line_tied, charge_item_id: f.charge_item_id }))).netRecurring * 100) / 100 };
    fs.writeFileSync(EXP_PATH, JSON.stringify(exp, null, 1));
    console.log("expected.json frozen:", Object.keys(exp.full_baseline).length, "full rule ids,", Object.keys(exp.rapid_baseline).length, "rapid rule ids");
    return;
  }
  const EXP = JSON.parse(fs.readFileSync(EXP_PATH, "utf8"));
  const baseCounts = (b: Record<string, any>) => Object.fromEntries(Object.entries(b).map(([k, v]: any) => [k, v.count]));

  // ── (0) Import layer: every golden file parses the way the app reads it ──
  console.log("\n(0) Import layer");
  {
    const csv = await loadCdm("01_charge_master.csv"), xlsx = await loadCdm("01_charge_master.xlsx");
    check("CDM CSV rows", csv.length === EXP.files.cdm_lines, csv.length);
    check("CDM .xlsx reads the same rows as the CSV", JSON.stringify(xlsx.map((r) => [r.procedure_number, r.hcpcs_cpt_code, r.revenue_code, r.gross_charge, r.modifier_1, r.modifier_3])) === JSON.stringify(csv.map((r) => [r.procedure_number, r.hcpcs_cpt_code, r.revenue_code, r.gross_charge, r.modifier_1, r.modifier_3])));
    const mapping = cdmMappingFor("01_charge_master.csv");
    check("CDM auto-mapping finds every spec column (incl. Modifier 3, NDC)", ["procedure_number", "charge_description", "hcpcs_cpt_code", "revenue_code", "gross_charge", "modifier_1", "modifier_2", "modifier_3", "ndc_code", "department"].every((k) => mapping[k]), mapping);
    check("leading-zero revenue codes kept as text (0450)", csv.find((r) => r.procedure_number === "45000281")?.revenue_code === "0450");
    check("dropped leading zero kept as given (450)", csv.find((r) => r.procedure_number === "45000282")?.revenue_code === "450");
    check("Effective Date kept in raw_data", csv.find((r) => r.procedure_number === "63600132")?.raw_data?.["Effective Date"] === "2027-01-01");
    check("R&U rows", full.usageByCode.size === EXP.files.cdm_lines, full.usageByCode.size);
    check("formulary rows", full.formularyByCode.size === EXP.files.formulary_rows, full.formularyByCode.size);
    check("formulary 'Active' column read as status (N -> Inactive)", full.formularyByCode.get("63602250")?.status === "Inactive", full.formularyByCode.get("63602250"));
    check("claims extract lines", full.claimsExtract.length === EXP.files.claims_lines, full.claimsExtract.length);
    check("claims extract: >= 1,500 lines, 6 payers", full.claimsExtract.length >= 1500 && new Set(full.claimsExtract.map((r) => r.payer)).size === 6);
    check("claims extract: CARC + RARC + CAS group parsed", full.claimsExtract.some((r) => r.denial_code === "97" && r.rarc_code === "M15" && r.cas_group === "CO"));
    check("claims extract: no identifier values transformed (already de-identified)", full.claimsExtract.every((r) => !String(r.claim_id).startsWith("REF-")));
    check("item master rows (inactive kept, ignored by the rule)", full.itemMaster.length === 6, full.itemMaster.length);
    check("GL rows (incl. the wound care clinic used for cost-center routing)", loadGl().length === 13);
    check("peer rows from two competitor MRFs", new Set(full.peerRows.map((r) => r.competitor)).size === 2 && full.peerRows.length === 18, full.peerRows.length);
    check("NCCI PTP fixture loaded (real indicators; deleted edit skipped)", full.ptpMap.get("80053|82947") === "1" && full.ptpMap.get("29881|29877") === "0" && !full.ptpMap.has("93306|93880"));
  }

  // ── (1) Scenario matrix ──
  console.log("\n(1) Scenario matrix: tiers x facility x setup answers");
  const gates: { rule: string; engine_ids: string[]; rapid_asked: boolean }[] = EXP.gates;
  const table: string[] = [];
  for (const tier of ["rapid", "full", "remediation"] as Tier[]) {
    for (const fac of FACILITIES) {
      for (const answered of [false, true]) {
        const before = fail;
        const label = `${tier}/${fac}/${answered ? "answered" : "unanswered"}`;
        const out = run(tier, fac, answered);
        const got = countBy(out.findings);
        // expected: the reviewed baseline for the tier, minus facility-excluded rules, minus gated rules when unanswered
        const base = baseCounts(tier === "rapid" ? EXP.rapid_baseline : EXP.full_baseline);
        const exp: Record<string, number> = {};
        const gatedNow = new Set<string>();
        if (!answered) for (const g of gates) if (tier !== "rapid" || g.rapid_asked) g.engine_ids.forEach((id) => gatedNow.add(id));
        for (const [id, n] of Object.entries(base)) {
          if (fac === "pro_fee" && OPPS_ONLY.has(id)) continue;
          if (gatedNow.has(id)) continue;
          exp[id] = n as number;
        }
        const d = diffCounts(got, exp);
        check(`${label}: rule counts match expected.json`, d.length === 0, d);
        const expBlocked = EXP.blocked[`${tier === "rapid" ? "rapid" : "cdm"}|${fac === "pro_fee" ? "pro_fee" : "hospital"}|${answered ? "answered" : "unanswered"}`];
        check(`${label}: blocked rules`, JSON.stringify(out.blockedRules.map((b) => b.rule).sort()) === JSON.stringify([...expBlocked].sort()), out.blockedRules.map((b) => b.rule));
        if (!answered) check(`${label}: gated rules produce no findings`, out.findings.every((f) => !out.blockedRules.some((b) => b.engine_ids.includes(f.rule_id))));
        if (tier === "rapid") {
          check(`${label}: rapid runs only the rules marked Rapid or Rapid and Full in the register`, out.findings.every((f) => engineRuleRunsInTier(f.rule_id, "rapid")), out.findings.filter((f) => !engineRuleRunsInTier(f.rule_id, "rapid")).map((f) => f.rule_id));
          check(`${label}: rapid ED level distribution says why there is no peer comparison`, out.findings.filter((f) => f.rule_id === "X1.dist").every((f) => /Full Diagnostic/.test(f.result.description)));
        }
        check(`${label}: every tier ties each finding to a real CDM line or marks it not tied`, out.findings.every((f) => f.line_tied ? !!f.charge_item_id && !!f.charge_code : f.charge_item_id === null && (isLevel(f) ? LEVEL_TABS.has(f.report_tab) : f.rule_id === "BNC" ? f.report_tab === "FLAG - Billed Not in CDM" : f.report_tab === NOT_TIED)), out.findings.filter((f) => !(f.line_tied ? !!f.charge_item_id && !!f.charge_code : f.charge_item_id === null && (isLevel(f) ? LEVEL_TABS.has(f.report_tab) : f.rule_id === "BNC" ? f.report_tab === "FLAG - Billed Not in CDM" : f.report_tab === NOT_TIED))).map((f) => [f.rule_id, f.report_tab, f.line_tied]).slice(0, 5));
        if (fac === "pro_fee") check(`${label}: pro-fee drops every OPPS/UB-04 rule`, out.findings.every((f) => !OPPS_ONLY.has(f.rule_id)), out.findings.filter((f) => OPPS_ONLY.has(f.rule_id)).map((f) => f.rule_id));
        // client-facing contract
        const cf = out.findings.filter((f) => isClientFacing(f));
        check(`${label}: client findings owned by one of the 8 departments`, cf.every((f) => (DEPARTMENTS as readonly string[]).includes(f.owner_dept)));
        check(`${label}: every finding has a report tab and a level`, out.findings.every((f) => !!f.report_tab && ["$", "gate", "compliance", "none"].includes(f.level)));
        const badText = cf.filter((f) => !f.client_issue || !f.client_change || hasClientViolation(f.client_issue) || hasClientViolation(f.client_change));
        check(`${label}: client issue/change are plain language (no rule numbers, status indicators, APC)`, badText.length === 0, badText.slice(0, 3).map((f) => [f.rule_id, f.client_issue, f.client_change]));
        // Count-only ("Not valued") findings from actionable rules are client-facing; internal-only rules never are.
        check(`${label}: internal-only rules (governance log, inventories, informational) never client-facing`, cf.every((f) => isActionableRule(f.rule_id, f.result.category)), cf.filter((f) => !isActionableRule(f.rule_id, f.result.category)).map((f) => f.rule_id));
        check(`${label}: count-only findings from actionable rules are client-facing (Not valued)`, out.findings.filter((f) => f.level === "none" && isActionableRule(f.rule_id, f.result.category)).every((f) => f.client_status === "included"));
        check(`${label}: every count-only finding carries a client-safe reason`, out.findings.filter((f) => isNotValued(f) && f.client_status === "included").every((f) => !!f.value_note && !hasClientViolation(f.value_note)), out.findings.filter((f) => isNotValued(f) && f.client_status === "included" && (!f.value_note || hasClientViolation(f.value_note))).slice(0, 3).map((f) => [f.rule_id, f.value_note]));
        check(`${label}: net <= gross on every finding; net only on '$'`, out.findings.every((f) => (f.net_realizable == null || (f.gross_scope != null && f.net_realizable <= f.gross_scope + 1e-9 && f.net_realizable >= 0)) && (f.level === "$" || f.net_realizable == null)));
        table.push(`${label.padEnd(44)} ${String(out.findings.length).padStart(4)} findings  ${String(out.tally.included).padStart(3)} client  ${String(out.blockedRules.length)} blocked  ${fail === before ? "PASS" : "FAIL"}`);
      }
    }
  }
  // Wave 2: fee-schedule pricing waits for the locality fee schedule; no national fallback
  {
    const a = run("full", "short_term_acute", true);
    const loc = a.blockedRules.find((b) => b.rule === "Locality");
    check("answered q1 + no GPCI loaded: Locality blocked with 'awaiting locality-adjusted fee schedule', no question, reference-data owner", !!loc && /awaiting locality-adjusted fee schedule/.test(loc.what) && loc.question_id === "" && /reference data/i.test(loc.owner) && ["U", "MK.high", "SIA"].every((id) => loc.engine_ids.includes(id)), loc);
    check("no U / MK.high / SIA finding at the national amount", !a.findings.some((f) => ["U", "MK.high", "SIA"].includes(f.rule_id)));
    check("OPPS / CLFS comparisons are not held (lab CLFS still fires)", a.findings.some((f) => f.rule_id === "L3.below"));
    const u = run("full", "short_term_acute", false);
    check("unanswered q1: Locality blocked on question 1", u.blockedRules.find((b) => b.rule === "Locality")?.question_id === "q1");
    check("engine reports the locality status", a.locality.ok === false && (a.locality as any).reason !== "unanswered");
    check("level counts are returned for the next engagement (ED from claims, endoscopy from R&U)", !!a.levels.ED && Object.keys(a.levels).some((k) => k.startsWith("ENDO_")), Object.keys(a.levels));
    check("golden answers say 42 CFR Part 2 applies; nothing in the golden data is a substance-use line", a.part2.applies === true && a.part2.redacted === 0, a.part2);
  }
  // remediation runs the same set as full (no chart-review rules yet)
  {
    const a = countBy(run("full", "short_term_acute", true).findings), b = countBy(run("remediation", "short_term_acute", true).findings);
    check("remediation == full until chart-review rules exist", diffCounts(a, b).length === 0, diffCounts(a, b));
  }
  // Rapid and Full find the same issues on the same lines for the claims rules (no R&U needed)
  {
    const key = (f: EngineFinding) => `${f.rule_id}|${f.charge_code || full.items.find((i) => i.id === f.result.charge_item_id)?.hcpcs_cpt_code || ""}`;
    const r = run("rapid", "short_term_acute", true).findings.filter((f) => isClaimsRule(f.rule_id)).map(key).sort();
    const fz = run("full", "short_term_acute", true).findings.filter((f) => isClaimsRule(f.rule_id)).map(key).sort();
    check("rapid and full agree on every claims-rule finding (rule + line)", JSON.stringify(r) === JSON.stringify(fz), { rapidOnly: r.filter((x) => !fz.includes(x)), fullOnly: fz.filter((x) => !r.includes(x)) });
    const rf = run("rapid", "short_term_acute", true).findings;
    check("rapid runs the quick CDM checks on the CDM (retired codes, Rev 637)", rf.some((f) => !isClaimsRule(f.rule_id) && f.line_tied), [...new Set(rf.map((f) => f.rule_id))]);
    check("rapid never runs Full-only rules (pricing, duplicates, zero price, peer)", !rf.some((f) => /^(MK\.|U$|PVP\.|PEER|13$|ZP|BM\.)/.test(f.rule_id) && !engineRuleRunsInTier(f.rule_id, "rapid")));
  }

  // ── (2) Seeded defects fire where planted; clean lines stay clean ──
  console.log("\n(2) Seeded defects and clean lines");
  const base = run("full", "short_term_acute", true);
  {
    const at = new Map<string, Set<string>>();
    for (const f of base.findings) { const c = lineCode(f); (at.get(c) || at.set(c, new Set()).get(c)!).add(f.rule_id); }
    for (const s of EXP.seeded as { code: string; rules: string[]; what: string }[]) {
      const have = at.get(s.code) || new Set();
      check(`seeded ${s.what} fires on ${s.code} (${s.rules.join(", ")})`, s.rules.every((r) => have.has(r)), [...have]);
    }
    const judg = new Set((EXP.judgment_firings as { code: string; rule: string }[]).map((j) => `${j.code}|${j.rule}`));
    for (const c of EXP.clean_lines as string[]) {
      // CDM-line rules only: claims / cross-file findings anchor on a clean CDM line by design (the defect is in the claims).
      const cf = base.findings.filter((f) => f.charge_code === c && isClientFacing(f) && !judg.has(`${c}|${f.rule_id}`) && !isClaimsRule(f.rule_id) && !/^(PVP|IM|PC)\./.test(f.rule_id)
        // Review prompts about the code family or the line's volume/market (missing sibling lines HY-7/HY-10,
        // dormancy HY-9, peer price HY-13), and department-level denial rates (DN-1, DN-2, anchored on the most-denied
        // code), not a defect on the line itself.
        && !/^HY-(7|9|10|13)$/.test(f.rule_id) && !/^DN-[12]$/.test(f.rule_id));
      check(`clean line ${c} has no client-facing finding`, cf.length === 0, cf.map((f) => f.rule_id));
    }
    check("not-yet-effective line (2027 build) is suppressed", !base.findings.some((f) => f.charge_code === "63600132"));
    check("contractual (45 / CO-45) and deductible/coinsurance (PR 1/2) are not denials", !base.findings.some((f) => /^DEN\.(CO-?)?(45|1|2)$/.test(f.rule_id)));
    check("CDM-wide checks (NC, PT.missing, PT.drg, L2) are not tied to a line", base.findings.filter((f) => ["NC", "PT.missing", "PT.drg", "L2"].includes(f.rule_id)).every((f) => !f.line_tied && f.charge_item_id === null));
    for (const [id, m] of Object.entries(EXP.full_baseline) as [string, any][]) {
      const fsx = base.findings.filter((f) => f.rule_id === id);
      check(`${id}: owner/tab/level/status/line_tied as expected`, fsx.length > 0 && fsx.every((f) => f.owner_dept === m.owner_dept && f.report_tab === m.report_tab && m.levels.includes(f.level) && m.statuses.includes(f.client_status) && f.line_tied === m.line_tied),
        fsx.slice(0, 1).map((f) => [f.owner_dept, f.report_tab, f.level, f.client_status, f.line_tied]));
    }
    // rule-to-source validation: an unvalidated rule stays internal only
    const v = run("full", "short_term_acute", true, full, { validatedFor: (id: string) => id !== "12" });
    check("unvalidated rule (retired code) is internal only", v.findings.filter((f) => f.rule_id === "12").every((f) => f.client_status === "internal_only"));
    // client routing override
    const ro = run("full", "short_term_acute", true, full, { routing: { pfs_him: "Compliance" } });
    check("client routing override moves the PFS / HIM family", ro.findings.filter((f) => f.rule_id.startsWith("DEN.")).every((f) => f.owner_dept === "Compliance"));
    // catalog toggle: DEN off drops every DEN.<carc>
    const off = run("full", "short_term_acute", true, full, { disabledRules: ["DEN", "12"] });
    check("rule toggles: DEN and 12 turned off", !off.findings.some((f) => f.rule_id.startsWith("DEN.") || f.rule_id === "12"));
  }

  // ── (3) Opportunity math ──
  console.log("\n(3) Opportunity totals");
  const toOpp = (f: EngineFinding, i: number): OppFinding & Record<string, any> => ({
    id: `F${i}`, rule_id: f.rule_id, category: f.result.category, title: f.result.title, client_issue: f.client_issue, client_change: f.client_change,
    owner_dept: f.owner_dept, level: f.level, net_realizable: f.net_realizable, gross_scope: f.gross_scope, financial_impact: f.result.financial_impact ?? null,
    confidence: f.confidence, cadence: f.cadence, client_status: f.client_status, line_tied: f.line_tied, charge_item_id: f.charge_item_id,
    question: null, question_level: null, suggested_answerer: null, answer: null, hospital_note: null,
    charge_code: f.charge_code, basis: f.basis, value_note: f.value_note, secondary_dept: f.secondary_dept, gross_by_payer: f.gross_by_payer,
  });
  const rows = base.findings.map(toOpp);
  {
    // add a one-time recovery, an excluded $ finding and an internal-only $ finding to prove the separation rules
    const dollar = rows.find((r) => r.level === "$")!;
    rows.push({ ...dollar, id: "ONE", cadence: "one_time", net_realizable: 1000, gross_scope: 2500, rule_id: dollar.rule_id });
    const oNoHidden = buildOpportunity(rows);
    rows.push({ ...dollar, id: "EXCL", client_status: "excluded", net_realizable: 77777, gross_scope: 99999 });
    rows.push({ ...dollar, id: "INT", client_status: "internal_only", net_realizable: 55555, gross_scope: 66666 });
    const o = buildOpportunity(rows);
    const cf = rows.filter((r) => isClientFacing(r));
    const sumNet = (xs: any[]) => xs.reduce((s, r) => s + (r.level === "$" ? Math.max(0, Number(r.net_realizable) || 0) : 0), 0);
    const rec = sumNet(cf.filter((r) => r.cadence !== "one_time" && r.level !== "compliance")), one = sumNet(cf.filter((r) => r.cadence === "one_time"));
    check("net recurring = sum of client-facing recurring $ nets", Math.abs(o.netRecurring - rec) < 0.01, [o.netRecurring, rec]);
    check("net one-time = the one-time finding only (never mixed into recurring)", Math.abs(o.netOneTime - 1000) < 0.01 && Math.abs(o.netOneTime - one) < 0.01, o.netOneTime);
    check("recurring and one-time never share an action", o.actions.every((a) => a.cadence === "one_time" ? a.key.endsWith("|one_time") : !a.key.endsWith("|one_time")));
    check("excluded and internal-only never counted", o.netRecurring === oNoHidden.netRecurring && o.netOneTime === oNoHidden.netOneTime && o.grossScope === oNoHidden.grossScope && o.counted === oNoHidden.counted);
    check("count-only (non-$) findings never summed", o.actions.filter((a) => a.dollarFindings === 0).every((a) => a.net === 0) && o.judgment === cf.filter((r) => r.level !== "compliance" && !(r.level === "$" && Number(r.net_realizable) > 0)).length, o.judgment);
    const dRec = o.byDept.reduce((s, d) => s + d.recurring, 0), dOne = o.byDept.reduce((s, d) => s + d.oneTime, 0), dEx = o.byDept.reduce((s, d) => s + d.exposure, 0);
    check("by-department recurring reconciles to the headline", Math.abs(dRec - o.netRecurring) < 0.01, [dRec, o.netRecurring]);
    check("by-department one-time reconciles to the headline", Math.abs(dOne - o.netOneTime) < 0.01, [dOne, o.netOneTime]);
    check("by-department exposure reconciles to compliance exposure", Math.abs(dEx - o.exposureTotal) < 0.01);
    check("phase nets reconcile to net recurring", Math.abs(o.phases.reduce((s, p) => s + p.net, 0) - o.netRecurring) < 0.01);
    check("low <= net <= high (recurring)", o.lowRecurring <= o.netRecurring + 1e-9 && o.netRecurring <= o.highRecurring + 1e-9);
    check("by-department rows are the 8 departments only", o.byDept.every((d) => (DEPARTMENTS as readonly string[]).includes(d.dept)));
    check("net recurring headline matches expected.json", Math.abs(o.netRecurring - EXP.opportunity.net_recurring) < 0.01, o.netRecurring);
    if (process.env.SHOW_ACTIONS) for (const a of o.actions.filter((x) => x.net > 0)) console.log("   ", a.key, a.net.toFixed(2), JSON.stringify(a.grossByPayer));
    rows.splice(rows.length - 3, 3);
  }

  // ── (4) Workbook: build -> hospital edits -> import ──
  console.log("\n(4) Workbook round trip");
  {
    // the analyst asks two questions; one blocked setup question is asked in Pharmacy
    const q1 = rows.find((r) => r.owner_dept === "Pharmacy" && isClientFacing(r))!; q1.question = "Is the cefazolin NDC on the formulary the one you stock?"; q1.suggested_answerer = "Pharmacy buyer";
    const items = base.findings.length ? full.items : [];
    const usage = [...full.usageByCode.values()].map((u) => ({ ...u, audit_id: "A1" }));
    const admin = fakeDb({ charge_items: items, charge_usage: usage });
    const ctx = { userId: "u", orgId: "o", isOwner: true, locked: false, settings: {}, audit: { id: "A1", metadata: { setup_facts: {}, blocked_rules: [{ rule: "CC-4", what: "Device companions", question_id: "q29", owner: "Supply chain / RI" }], open_item_asks: { q29: "Pharmacy" } } } };
    const opp = buildOpportunity(rows);
    let roundTrips = 0;
    for (const dept of DEPARTMENTS) {
      const c = await departmentContents(admin, ctx, rows, dept);
      if (!c.findings.length) continue;
      const { buffer, violations } = await buildDepartmentWorkbook({ clientName: "Golden Valley Medical Center", department: dept, version: 1, marker: `A1|${dept}`, actions: opp.actions, questions: c.questions, lines: c.lines, openItems: c.openItems, extras: c.extras });
      check(`${dept}: client-output check passes`, violations.length === 0, violations.slice(0, 3));
      check(`${dept}: no internal-only or excluded finding in the workbook`, [...c.questions, ...c.lines].every((x: any) => isClientFacing(rows.find((r) => r.id === x.id)!)));
      // the hospital edits the file: answers every question, marks lines Done / Won't change, answers the open item
      const book = await readWorkbook(buffer);
      const all: string[] = [];
      for (const n of book.sheetNames) for (const r of book.sheets[n].text) all.push(...r);
      check(`${dept}: no engine rule ids in any cell`, !all.some((v) => /\b(CC\d*\.[a-z_]+|NCCI\.(ptp|mue)|DEN\.\d+|PT\.(missing|drg|unpriced))\b/.test(v) || /(^|\s)#\d+\b/.test(v)), all.filter((v) => /#\d+|CC\d*\./.test(v)).slice(0, 3));
      // Item 1: a "Not valued" block on the tab: one row per issue with its count and reason, no dollars.
      {
        const sheet = book.sheets[book.sheetNames[1]].text as string[][];
        const at = sheet.findIndex((r) => r[0] === "Not valued" && r.filter((x) => x).length === 1);
        const nvExpected = c.findings.filter((f: any) => isNotValued(f)).length;
        if (nvExpected) {
          const hdr = at + 2;
          const body: string[][] = [];
          for (let i = hdr + 1; i < sheet.length && sheet[i].some((x) => x); i++) body.push(sheet[i]);
          const counted = body.reduce((s2, r) => s2 + (Number(r[0]) || 0), 0);
          check(`${dept}: Not valued section counts every count-only finding (${nvExpected})`, at > 0 && sheet[hdr]?.[3] === "Why it is not valued" && counted === nvExpected && body.every((r) => r[1] === "Not valued" && !!r[3]), { at, counted, nvExpected });
          check(`${dept}: Not valued section carries no dollar values (count, label, issue and reason only)`, body.every((r) => /^\d+$/.test(r[0]) && !r.some((x) => /^\$[\d,.]+$/.test(x.trim()))), body.slice(0, 2));
        } else check(`${dept}: no Not valued section when every finding is valued`, at < 0);
      }
      const edits: Record<string, string> = {};
      const edited = await editWorkbook(buffer, (wb) => {
        let mode = "";
        wb.worksheets[1].eachRow((row) => {
          const vals = (row.values as any[]).map((v) => (v == null ? "" : String(typeof v === "object" && "result" in v ? v.result : v)));
          if (vals.includes("YOUR ANSWER") && vals.includes("Priority")) { mode = "q"; return; }
          if (vals.includes("What to change")) { mode = "l"; return; }
          const id = cellStr(row.getCell(9));
          if (!id) return;
          if (mode === "q") { row.getCell(7).value = `Answer from ${dept}`; edits[id] = "answer"; }
          if (mode === "l") { const k = Object.keys(edits).length % 3; const st = k === 0 ? "Done" : k === 1 ? "Won't change: contract carve-out" : ""; row.getCell(8).value = st; edits[id] = st; }
        });
        wb.getWorksheet("Open Items")!.eachRow((row) => { if (/^q\d+$/.test(cellStr(row.getCell(4)))) row.getCell(3).value = "Reported with the device credit modifier"; });
      });
      const back = await parseReturnedWorkbook(edited);
      check(`${dept}: marker round-trips`, back.marker === `A1|${dept}`);
      check(`${dept}: every question row round-trips with its answer`, back.questions.length === c.questions.length && back.questions.every((q) => edits[q.id] === "answer" && q.answer === `Answer from ${dept}`));
      check(`${dept}: every line row round-trips with its status`, back.lines.length === c.lines.length && back.lines.every((l) => edits[l.id] !== undefined && l.status === edits[l.id]), [back.lines.length, c.lines.length]);
      check(`${dept}: line statuses interpreted`, back.lines.every((l) => { const s = lineStatusFrom(l.status); return l.status === "Done" ? s.status === "done" : l.status.startsWith("Won't") ? s.status === "wont_change" && s.note === "contract carve-out" : s.status === null; }));
      check(`${dept}: CDM code column round-trips for line findings`, back.lines.every((l) => { const r = rows.find((x) => x.id === l.id)!; return r.line_tied ? l.cdmCode === full.items.find((i) => i.id === r.charge_item_id)?.procedure_number : l.cdmCode === ""; }));
      if (dept === "Pharmacy") check("Pharmacy: open item answer round-trips", back.openItems.length === 1 && back.openItems[0].qid === "q29" && back.openItems[0].answer.startsWith("Reported"), back.openItems);
      roundTrips += back.questions.length + back.lines.length;
    }
    check("workbooks carried every client-facing finding exactly once", roundTrips === rows.filter((r) => isClientFacing(r)).length, [roundTrips, rows.filter((r) => isClientFacing(r)).length]);
  }

  // ── (4b) Returned workbook after a re-run: the findings have new ids ──
  console.log("\n(4b) Workbook import after a re-run (new finding ids, matched by Row Key)");
  {
    const items = full.items;
    const usage = [...full.usageByCode.values()].map((u) => ({ ...u, audit_id: "A1" }));
    const admin = fakeDb({ charge_items: items, charge_usage: usage });
    const ctx = { userId: "u", orgId: "o", isOwner: true, locked: false, settings: {}, audit: { id: "A1", metadata: { setup_facts: {} } } };
    const opp = buildOpportunity(rows);
    // re-run: the scan deletes and re-inserts, so every finding gets a new id
    const rerun: (OppFinding & Record<string, any>)[] = run("full", "short_term_acute", true).findings.map((f, i) => ({ ...toOpp(f, i), id: `R${i}` }));
    for (const q of rows.filter((r) => r.question)) {            // the analyst's question carries over by key
      const r2 = rerun.find((x) => x.rule_id === q.rule_id && x.charge_code === q.charge_code && x.basis === q.basis && x.title === q.title);
      if (r2) r2.question = q.question;
    }
    let total = 0, landed = 0, viaKey = 0, sameFinding = true;
    for (const dept of DEPARTMENTS) {
      const c = await departmentContents(admin, ctx, rows, dept);
      if (!c.findings.length) continue;
      const { buffer } = await buildDepartmentWorkbook({ clientName: "Golden Valley Medical Center", department: dept, version: 1, marker: `A1|${dept}`, actions: opp.actions, questions: c.questions, lines: c.lines, openItems: [], extras: c.extras });
      const edited = await editWorkbook(buffer, (wb) => {
        let mode = "";
        wb.worksheets[1].eachRow((row) => {
          const vals = (row.values as any[]).map((v) => (v == null ? "" : String(v)));
          if (vals.includes("YOUR ANSWER") && vals.includes("Priority")) { mode = "q"; return; }
          if (vals.includes("What to change")) { mode = "l"; return; }
          if (!cellStr(row.getCell(9))) return;
          if (mode === "q") row.getCell(7).value = `Answer from ${dept}`;
          if (mode === "l") row.getCell(8).value = "Done";
        });
      });
      const back = await parseReturnedWorkbook(edited);
      const all = [...back.questions, ...back.lines];
      check(`${dept}: every returned row carries a decodable Row Key`, all.every((x) => !!x.key), all.filter((x) => !x.key).length);
      // before a re-run the Row ID still matches (id first)
      const same = resolveWorkbookRows(all, rows, dept);
      check(`${dept}: before a re-run rows match by Row ID`, same.unknown.length === 0 && same.byKey === 0, [same.unknown.length, same.byKey]);
      // after the re-run, the Row IDs are gone; the importer matches by key
      const res = resolveWorkbookRows(all, rerun, dept);
      check(`${dept}: after a re-run every row resolves by its key`, res.unknown.length === 0 && res.byKey === all.length, [res.unknown.length, res.byKey, all.length]);
      for (const x of all) {
        const old = rows.find((r) => r.id === x.id)!, now = res.byRowId.get(x.id);
        if (!now || now.rule_id !== old.rule_id || now.charge_code !== old.charge_code || now.title !== old.title) sameFinding = false;
      }
      // apply the way /api/workbooks/import does: answers -> answered, Done -> done
      for (const q of back.questions) { const f = res.byRowId.get(q.id); if (f && q.answer) { f.answer = q.answer; f.client_status = "answered"; } }
      for (const l of back.lines) { const f = res.byRowId.get(l.id); if (f && lineStatusFrom(l.status).status === "done") f.client_status = "done"; }
      total += all.length; viaKey += res.byKey;
      landed += back.questions.filter((q) => res.byRowId.get(q.id)?.answer === `Answer from ${dept}`).length + back.lines.filter((l) => res.byRowId.get(l.id)?.client_status === "done").length;
    }
    check("re-run: every returned row matched the same finding (rule + code) under its new id", sameFinding);
    check("re-run: answers and Done statuses land on the new findings", total > 0 && landed === total && viaKey === total, [landed, viaKey, total]);
    check("Row Key holds the carry key, not the rule id in plain text", decodeRowKey("k1." + Buffer.from("C|NDC|63600690").toString("base64url")) === "C|NDC|63600690" && decodeRowKey("F12") === null);
  }

  // ── (5) Re-run carry-forward on the "after fixes" CDM ──
  console.log("\n(5) Carry-forward across a re-run (after-fixes CDM)");
  {
    // client work on run 1 (stored rows carry rule_id + charge_code like the findings table)
    const prev: CarryRow[] = base.findings.map((f) => ({ rule_id: f.rule_id, charge_item_id: f.charge_item_id, charge_code: f.charge_code, basis: f.basis, title: f.result.title, recommendation: f.result.recommendation, client_status: f.client_status, exclude_reason: null, exclude_note: null, question: null, question_level: null, suggested_answerer: null, answer: null, hospital_note: null, client_issue: f.client_issue, client_change: f.client_change }));
    const find = (rule: string, code: string | null) => prev.find((p) => p.rule_id === rule && (code === null ? !p.charge_code : p.charge_code === code))!;
    const work: [string, string | null, Partial<CarryRow>][] = [
      ["DEN.97", "26096375", { client_status: "answered", question: "Why is the add-on push denied?", answer: "Payer bundles it; appeal in progress" }],
      ["NDC", "63600690", { client_status: "excluded", exclude_reason: "Contract carve-out", exclude_note: "Confirmed with pharmacy" }],
      ["637", "63700200", { client_status: "wont_change", hospital_note: "Policy keeps this line" }],
      ["12", "36011100", { client_status: "done" }],          // fixed in the after-fixes CDM
      ["S.2", "36000000", { client_status: "question_sent", question: "Which revenue code?" }], // fixed
      ["INF", "63602250", { client_status: "done", hospital_note: "Fixed in the EHR build" }], // NOT fixed: still fires
      ["PT.missing", null, { client_status: "excluded", exclude_reason: "Not offered" }],
    ];
    for (const [rule, code, w] of work) Object.assign(find(rule, code), w);
    const ptExcludedTitle = find("PT.missing", null).title;
    const after = await loadInputs({ cdm: "01b_charge_master_after_fixes.csv" });
    // re-import replaces charge_items rows: new ids, same charge codes
    after.items = after.items.map((i: any) => ({ ...i, id: "re_" + i.id }));
    const r2 = runEngine(after, { tier: "full", facilityType: "short_term_acute", setupFacts: ALL_FACTS, reviewDate: REVIEW_DATE, prevByKey: indexPrevious(prev), glDepartments: GL });
    const get = (rule: string, code: string) => r2.findings.find((f) => f.rule_id === rule && f.charge_code === code);
    check("answered question + answer carried", get("DEN.97", "26096375")?.client_status === "answered" && get("DEN.97", "26096375")?.answer === "Payer bundles it; appeal in progress");
    check("exclusion + reason carried", get("NDC", "63600690")?.client_status === "excluded" && get("NDC", "63600690")?.exclude_reason === "Contract carve-out");
    check("Won't change + hospital note carried", get("637", "63700200")?.client_status === "wont_change" && get("637", "63700200")?.hospital_note === "Policy keeps this line");
    const inf = get("INF", "63602250");
    check("Done finding still produced by the re-run comes back as included", inf?.client_status === "included", inf?.client_status);
    check("reopened Done finding keeps the hospital note", inf?.hospital_note === "Fixed in the EHR build", inf?.hospital_note);
    check("reopened Done finding is flagged for the activity note", !!inf?.reopenedDone && r2.reopenedDone === r2.findings.filter((f) => f.reopenedDone).length && r2.findings.filter((f) => f.reopenedDone).every((f) => f.rule_id === "INF"), r2.reopenedDone);
    check("non-line exclusion carried by rule + title", r2.findings.find((f) => f.rule_id === "PT.missing" && f.result.title === ptExcludedTitle)?.client_status === "excluded");
    for (const fx of EXP.after_fixes.fixed as { code: string; rule: string }[]) check(`fixed line ${fx.code}: ${fx.rule} no longer fires`, !r2.findings.some((f) => f.rule_id === fx.rule && f.charge_code === fx.code));
    for (const d of EXP.after_fixes.dropped as string[]) check(`retired line ${d} has no findings`, !r2.findings.some((f) => f.charge_code === d));
    const d = diffCounts(countBy(r2.findings), EXP.after_fixes.counts);
    check("after-fixes rule counts match expected.json", d.length === 0, d);
    check("kept-work count", r2.keptWork === EXP.after_fixes.kept_work, r2.findings.filter((f) => f.keptWork).map((f) => `${f.rule_id}@${f.charge_code}:${f.client_status}`));
    check("carry survives the re-import (new row ids, same charge codes)", r2.findings.filter((f) => f.line_tied).every((f) => f.charge_item_id!.startsWith("re_")));
  }

  // ── (6) Denial rule id: one finding per CARC however the extract spells it ──
  console.log("\n(6) Denial CARC normalization");
  {
    const cdm = [{ id: "L1", procedure_number: "26096375", hcpcs_cpt_code: "96375", charge_description: "IV push add-on", revenue_code: "0260", gross_charge: 100 }];
    const claim = (code: string, i: number) => ({ claim_id: `C${i}`, hcpcs: "96375", rev_code: "0260", units: 1, denial_code: code, billed_amount: 100, paid_amount: 0, allowed_amount: 0, payer: `P${i}` });
    const den = runDenialRules(cdm as any, ["CO-97", "97", "CO97", "co 97", "097"].map(claim) as any);
    check("CO-97, 97, CO97, co 97 and 097 are one finding DEN.97", den.length === 1 && den[0].rule_id === "DEN.97" && /5 claim/.test(den[0].description), den.map((d) => d.rule_id));
    check("golden run: no denial rule id keeps a group prefix (DEN.CO-97)", base.findings.every((f) => !/^DEN\.(CO|PR|OA|PI|CR)/i.test(f.rule_id)), base.findings.filter((f) => /^DEN\.\D/.test(f.rule_id)).map((f) => f.rule_id));
  }

  // ── (7) Register rules: the remaining register refs ──
  console.log("\n(7) Register rules");
  {
    let n = 0;
    const cl = (claim: string, h: string, o: any = {}) => ({ id: `t${n++}`, claim_id: claim, line_control: `${claim}-${n}`, service_date: o.date ?? "2026-03-01", hcpcs: h || null, mod1: o.m1 ?? null, mod2: o.m2 ?? null, mod3: null, mod4: null, rev_code: o.rev ?? null, units: o.units ?? 1, dx_code: o.dx ?? "R69", place_of_service: o.pos ?? "22", billed_amount: o.billed ?? 100, allowed_amount: 50, paid_amount: o.paid ?? 40, denial_code: null, payer: o.payer ?? "Medicare" });
    const fired = (claims: any[], items: any[] = []) => runRegisterClaimsRules(items, rapidStandInItems(claims), claims);
    const ids = (rs: any[]) => rs.map((r) => `${r.rule_id}@${String(r.charge_item_id).replace(/^claims:/, "")}`).sort();
    const has = (rs: any[], id: string, anchor?: string) => rs.some((r) => r.rule_id === id && (!anchor || String(r.charge_item_id).replace(/^claims:/, "") === anchor));
    const none = (rs: any[], prefix: string) => !rs.some((r) => r.rule_id.startsWith(prefix));

    // #34 modifier 25 (both directions)
    {
      const m25c = [cl("A", "G0463", { rev: "0510" }), cl("A", "11042", { rev: "0761" })];
      const withPtp = runRegisterClaimsRules([], rapidStandInItems(m25c), m25c, { ptpMap: new Map([["11042|G0463", "1"]]) });
      check("M25.missing fires: clinic visit + debridement, no 25, NCCI pair with modifier indicator 1", has(withPtp, "M25.missing", "G0463"));
      const noEdit = runRegisterClaimsRules([], rapidStandInItems(m25c), m25c, { ptpMap: new Map([["99999|G0463", "1"]]) });
      check("M25.missing does not fire when the NCCI table has no edit for the pair", !has(noEdit, "M25.missing"));
      check("M25 is blocked with the reason when the NCCI table is not loaded", fired(m25c).some((r) => r.rule_id === "BLOCK.M25") && !has(fired(m25c), "M25.missing"));
    }
    check("M25 clean: visit with 25 + procedure", none(fired([cl("A", "G0463", { rev: "0510", m1: "25" }), cl("A", "11042", { rev: "0761" })]), "M25."));
    check("M25.unsupported fires: 25 on a visit with no procedure", has(fired([cl("A", "G0463", { m1: "25" }), cl("A", "71046")]), "M25.unsupported", "G0463"));
    check("M25 clean: visit + x-ray (packaged), no 25", none(fired([cl("A", "G0463"), cl("A", "71046")]), "M25."));
    check("M25 clean: critical care with trauma activation G0390", none(fired([cl("A", "99291"), cl("A", "G0390")]), "M25."));
    // #33 observation
    check("OBS.under8 fires on 5 hours", has(fired([cl("A", "G0463"), cl("A", "G0378", { units: 5 })]), "OBS.under8", "G0378"));
    check("OBS clean: 10 hours with a qualifying visit", none(fired([cl("A", "G0463"), cl("A", "G0378", { units: 10 })]), "OBS."));
    check("OBS.no_visit fires: 10 hours, no visit", has(fired([cl("A", "G0378", { units: 10 })]), "OBS.no_visit", "G0378"));
    check("OBS.no_hours fires: direct referral with no hours", has(fired([cl("A", "G0379")]), "OBS.no_hours", "G0379"));
    const obsRev = fired([cl("A", "", { rev: "0762" })]).find((r) => r.rule_id === "OBS.no_hours");
    check("OBS.no_hours on a revenue-code-only line is not tied (REV0762)", obsRev?.charge_item_id === "claims:REV0762" && /code REV0762\./.test(String(obsRev?.payload?.basis)), obsRev);
    // #25 inpatient-only
    const ipo = fired([cl("A", "44140", { paid: 2500 })]).find((r) => r.rule_id === "IPO.claim");
    check("IPO.claim fires on an outpatient claim, exposure = paid", ipo?.financial_impact === 2500, ipo);
    check("IPO.claim clean: inpatient claim (POS 21)", none(fired([cl("A", "44140", { pos: "21" })]), "IPO."));
    check("IPO.claim clean: modifier CA", none(fired([cl("A", "44140", { m1: "CA" })]), "IPO."));
    check("IPO.claim clean: a procedure not on the inpatient-only list", none(fired([cl("A", "47562")]), "IPO."));
    // #15 / #16 self-administered drugs
    check("637.paid fires: Medicare paid a 0637 line", has(fired([cl("A", "", { rev: "0637", paid: 5 })]), "637.paid", "REV0637"));
    check("637.paid clean: nebulizer exception, commercial payer, nothing paid", none(fired([cl("A", "J7613", { rev: "0637", paid: 5 }), cl("B", "", { rev: "0637", paid: 5, payer: "BCBS" }), cl("C", "", { rev: "0637", paid: 0 })]), "637."));
    // #24 / #26 drug waste and 340B
    const jw = fired([cl("A", "J9312", { paid: 3000 }), cl("A", "96413")]);
    check("JWZ.missing and B340.missing fire on Medicare J9312 with no modifiers", has(jw, "JWZ.missing", "J9312") && has(jw, "B340.missing", "J9312"), ids(jw));
    check("JW/JZ + 340B clean: JZ and TB present", none(fired([cl("A", "J9312", { m1: "JZ", m2: "TB" })]), "JWZ.") && none(fired([cl("A", "J9312", { m1: "JZ", m2: "TB" })]), "B340."));
    check("JW/JZ clean: administered line plus a JW waste line on the claim", none(fired([cl("A", "J9312", { m1: "TB" }), cl("A", "J9312", { m1: "JW", m2: "TB" })]), "JWZ."));
    check("JW/JZ clean: packaged drug (ondansetron) and commercial payer", none(fired([cl("A", "J2405"), cl("B", "J9312", { payer: "Aetna" })]), "JWZ."));
    // #1 QW
    check("QW.missing fires: Medicare strep test without QW", has(fired([cl("A", "87880")]), "QW.missing", "87880"));
    check("QW clean: with QW, or a test not on the waived list", none(fired([cl("A", "87880", { m1: "QW" }), cl("B", "85025")]), "QW."));
    // #30 medical necessity
    check("MN.review fires: TSH on a routine exam diagnosis", has(fired([cl("A", "84443", { dx: "Z00.00" })]), "MN.review", "84443"));
    check("MN clean: TSH on hypothyroidism", none(fired([cl("A", "84443", { dx: "E03.9" })]), "MN."));
    // #23 co-billing
    check("COB.colon_pair fires on the screening line: G0121 + 45380", has(fired([cl("A", "G0121"), cl("A", "45380")]), "COB.colon_pair", "G0121"));
    check("COB.colon_no_pt fires: 45385 on a screening diagnosis without PT", has(fired([cl("A", "45385", { dx: "Z12.11" })]), "COB.colon_no_pt", "45385"));
    check("COB clean: 45385-PT on a screening diagnosis; 45385 on a diagnostic diagnosis", none(fired([cl("A", "45385", { dx: "Z12.11", m1: "PT" }), cl("B", "45385", { dx: "K63.5" })]), "COB."));
    check("COB.mammo_no_gg fires on the screening line: same-day 77067 + 77066 without GG", has(fired([cl("A", "77067"), cl("A", "77066")]), "COB.mammo_no_gg", "77067"));
    check("COB clean: with GG, or diagnostic mammogram alone", none(fired([cl("A", "77067"), cl("A", "77066", { m1: "GG" }), cl("B", "77066")]), "COB."));
    // #39 drug administration hierarchy
    check("DAH.multi_initial fires on the lower-ranked initial (96374)", has(fired([cl("A", "96365"), cl("A", "96374")]), "DAH.multi_initial", "96374"));
    check("DAH clean: XU separate site; different dates", none(fired([cl("A", "96365"), cl("A", "96374", { m1: "XU" }), cl("B", "96365"), cl("B", "96374", { date: "2026-03-02" })]), "DAH."));
    // CC-9 room and board
    const rb = (u: number, off: string) => [cl("A", "", { rev: "0120", units: u, pos: "21" }), cl("A", "85025", { pos: "21" }), cl("A", "80048", { pos: "21", date: off })];
    check("CC9.rb_over fires: 5 units on a 2-day span", has(fired(rb(5, "2026-03-03")), "CC9.rb_over", "REV0120"));
    check("CC9.rb_under fires: 1 unit on a 3-day span", has(fired(rb(1, "2026-03-04")), "CC9.rb_under", "REV0120"));
    check("CC9 clean: 3 units on a 3-day span; single-date claim not judged", none(fired(rb(3, "2026-03-04")), "CC9.") && none(fired([cl("A", "", { rev: "0120", units: 4, pos: "21" })]), "CC9."));
    // #45 skin substitutes (claims) and #29 billed not in CDM
    check("SKIN.claim_no_product fires: application with no product", has(fired([cl("A", "15271"), cl("A", "15272")]), "SKIN.claim_no_product", "15271"));
    check("SKIN clean: application with a product", none(fired([cl("A", "15271"), cl("A", "Q4101")]), "SKIN."));
    const cdm1 = [{ id: "L1", procedure_number: "1", hcpcs_cpt_code: "99213", revenue_code: "0510", gross_charge: 100 }];
    const bnc = runRegisterClaimsRules(cdm1 as any, cdm1 as any, [cl("A", "88305", { rev: "0310" }), cl("A", "99213", { rev: "0510" }), cl("B", "99213", { rev: "0450" }), cl("C", "88305", { rev: "0310" })]);
    const bncT = bnc.filter((r) => r.rule_id === "BNC").map((r) => r.title).sort();
    check("XF-1 (BNC) matches HCPCS plus revenue code: one finding per unmatched pair (88305/0310 twice = one; 99213/0450), not the matched 99213/0510", bncT.length === 2 && /88305 on revenue code 0310/.test(bncT.join()) && /99213 on revenue code 0450/.test(bncT.join()), bncT);
    check("BNC does not run without a real CDM (Rapid stand-ins)", none(fired([cl("A", "88305")]), "BNC"));

    // CDM rules
    const L = (id: string, h: string, rev: string, o: any = {}) => ({ id, procedure_number: id, charge_description: o.desc ?? `line ${h}`, hcpcs_cpt_code: h || null, revenue_code: rev, gross_charge: o.price ?? 100, modifier_1: o.m1 ?? null, modifier_2: null, modifier_3: null });
    const ru = (codes: string[]) => new Map(codes.map((c) => [c, { units: 10 }]));
    const cdmRun = (items: any[], u = ru(items.map((i) => i.procedure_number))) => runRegisterCdmRules(items as any, u);
    const one = (rs: any[], id: string, line?: string) => rs.filter((r) => r.rule_id === id && (!line || r.charge_item_id === line)).length === 1;
    check("IPO.cdm fires on 44140 with volume; not on 47562 (not inpatient-only) or 44140 with no volume", one(cdmRun([L("a", "44140", "0360"), L("b", "47562", "0360")]), "IPO.cdm", "a") && !runRegisterCdmRules([L("a", "44140", "0360")] as any, new Map([["a", { units: 0 }], ["zz", { units: 1 }]])).some((r) => r.rule_id === "IPO.cdm"));
    check("637.exception fires: nebulizer drug under 0637; not a no-HCPCS 0637 line", one(cdmRun([L("a", "J7620", "0637"), L("b", "", "0637")]), "637.exception", "a"));
    const ref637 = runReferenceRules([L("a", "J7620", "0637"), L("b", "", "0637")], ru(["a", "b"]));
    check("637 (self-administered) skips the payable exception and keeps the true one", ref637.filter((r) => r.rule_id === "637").map((r) => r.charge_item_id).join() === "b");
    const shc = cdmRun([L("a", "29881", "0360"), L("b", "29881", "0761"), L("c", "99213", "0510"), L("d", "99284", "0450"), L("e", "36415", "0300")]);
    check("SHC.hardcoded fires: surgical code under OR, visit code outside the ED; not treatment room, ED visit or venipuncture", shc.filter((r) => r.rule_id === "SHC.hardcoded").map((r) => r.charge_item_id).sort().join() === "a,c");
    check("SKIN.no_product fires with no product line; not when a product is built", one(cdmRun([L("a", "15271", "0360")]), "SKIN.no_product", "a") && !cdmRun([L("a", "15271", "0360"), L("p", "Q4101", "0636")]).some((r) => r.rule_id === "SKIN.no_product"));
    check("SKIN.addon_zero fires at $0, not when priced", one(cdmRun([L("a", "15272", "0360", { price: 0 })]), "SKIN.addon_zero", "a") && !cdmRun([L("a", "15272", "0360")]).some((r) => r.rule_id === "SKIN.addon_zero"));
    check("PBD.missing fires on a clinic line with no PO/PN; not with PO", one(cdmRun([L("a", "G0463", "0510"), L("b", "G0463", "0510", { m1: "PO" })]), "PBD.missing", "a"));
    check("BLOOD.none fires once on a CDM with no blood lines; not with P9016", cdmRun([L("a", "99213", "0510")]).filter((r) => r.rule_id === "BLOOD.none").length === 1 && !cdmRun([L("a", "99213", "0510"), L("b", "P9016", "0381")]).some((r) => r.rule_id === "BLOOD.none"));
    check("GOV.log: exactly one per CDM", cdmRun([L("a", "99213", "0510"), L("b", "P9016", "0381")]).filter((r) => r.rule_id === "GOV.log").length === 1);
    // #9: the at-or-above side of the SI=A fee-schedule check
    const c9 = (price: number) => ({ kind: "sia" as const, itemId: "x", code: "97110", procNum: "1", desc: "PT", price, units: 10, national: 30, setting: "facility" as const, comp: null });
    check("SI=A: below the schedule stays SIA; at or above is SIA.above; no rate on file stays SIA", mpfsResultFor(c9(20), 30)?.rule_id === "SIA" && mpfsResultFor(c9(90), 30)?.rule_id === "SIA.above" && mpfsResultFor(c9(90), 0)?.rule_id === "SIA");

    // Register mapping (ref, tab, owner)
    const MAP: [string, string, string][] = [
      ["M25.missing", "#34", "FLAG - Modifier 25 Same-Day EM"], ["OBS.under8", "#33", "FLAG - Observation SI=N"], ["IPO.claim", "#25", "FLAG - Inpatient-Only IPO"], ["IPO.cdm", "#25", "FLAG - Inpatient-Only IPO"],
      ["SIA.above", "#9", "FLAG - SI=A Non-OPPS"], ["637.paid", "#15", "FLAG - Self-Admin Drugs Rev637"], ["637.exception", "#16", "FLAG - Self-Admin Drugs Rev637"], ["JWZ.missing", "JW-1", "FLAG - JW JZ Modifier"],
      ["B340.missing", "#26", "FLAG - 340B Modifiers JG-TB"], ["QW.missing", "#1 QW", "FLAG - Modifier Issues"], ["MN.review", "#30", "FLAG - Medical Necessity"], ["COB.mammo_no_gg", "#23", "FLAG - Co-Billing Patterns"],
      ["DAH.multi_initial", "#39", "FLAG - Drug Admin Hierarchy"], ["SHC.hardcoded", "#42", "FLAG - Soft vs Hard Code"], ["GOV.log", "#28", "FLAG - CDM Governance Review"], ["BNC", "XF-1", "FLAG - Billed Not in CDM"],
      ["CNIC", "XF-1", "FLAG - Billed Not in CDM"], ["C25", "#34", "FLAG - Modifier 25 Same-Day EM"], ["SKIN.no_product", "#45", "FLAG - Skin Substitutes (CTP)"], ["BLOOD.none", "#46", "FLAG - Blood Products (P9xxx)"],
      ["PBD.missing", "#47", "FLAG - PBD Location Modifiers"], ["CC9.rb_over", "CC-9", "FLAG - Room and Board Units"],
    ];
    const badMap = MAP.filter(([id, ref, tab]) => gregRefFor(id, null) !== ref || reportTabFor(id, null, true) !== tab);
    check("every register engine id maps to its register ref and report tab", badMap.length === 0, badMap);
    check("QW routes to Laboratory; #47 to Chargemaster / Finance; #33 to Emergency / Outpatient", routeOf("QW.missing") === "Laboratory" && routeOf("PBD.missing") === "Chargemaster / Finance" && routeOf("OBS.under8") === "Emergency / Outpatient");

    // Golden baseline: not-tied findings, exposure, governance log
    const b = base.findings;
    const paid637 = b.filter((f) => f.rule_id === "637.paid");
    check("637.paid (golden): one not-tied finding on revenue code 0637 lines, exposure only", paid637.length === 1 && !paid637[0].line_tied && /REV0637/.test(paid637[0].basis || "") && paid637[0].level === "compliance" && Number(paid637[0].result.financial_impact) > 0 && paid637[0].net_realizable == null);
    const expo = b.filter((f) => ["IPO.claim", "637.paid", "B340.missing"].includes(f.rule_id));
    check("JW-1 is count only (no exposure dollars)", b.filter((f) => f.rule_id.startsWith("JWZ.")).every((f) => !f.result.financial_impact && f.level === "compliance"));
    check("exposure rules (inpatient-only, 0637 paid, 340B) carry paid amounts as compliance exposure, never net", expo.length === 3 && expo.every((f) => f.level === "compliance" && f.client_status === "included" && Number(f.result.financial_impact) > 0 && f.gross_scope == null && f.net_realizable == null), expo.map((f) => [f.rule_id, f.level, f.result.financial_impact]));
    const NEW_IDS = /^(M25\.|OBS\.|IPO\.|SIA\.above|637\.(paid|exception)|JWZ\.|B340\.|QW\.|MN\.|COB\.|DAH\.|SHC\.|GOV\.|BNC$|SKIN\.|BLOOD\.|PBD\.|CC9\.)/;
    check("no register rule adds dollars to the net recurring headline (no '$' level)", b.filter((f) => NEW_IDS.test(f.rule_id)).every((f) => f.level !== "$" && f.net_realizable == null));
    check("CC9 room and board (golden): over and under, not tied (revenue code 0120)", ["CC9.rb_over", "CC9.rb_under"].every((id) => b.some((f) => f.rule_id === id && !f.line_tied && /REV0120/.test(f.basis || ""))));
    const bncG = b.filter((f) => f.rule_id === "BNC");
    check("XF-1 (golden): 88305, A9585 and G0121 among the billed pairs not on the CDM, not tied, on its own tab, client-facing count only", ["88305", "A9585", "G0121"].every((h) => bncG.some((f) => f.result.title.includes(`: ${h} on revenue code`))) && bncG.every((f) => !f.line_tied && f.report_tab === "FLAG - Billed Not in CDM" && f.client_status === "included" && f.level === "compliance"), bncG.map((f) => f.result.title));
    const gov = b.filter((f) => f.rule_id === "GOV.log");
    check("governance log: one per engagement, internal only, built from the setup answers", gov.length === 1 && gov[0].client_status === "internal_only" && gov[0].level === "none" && !gov[0].line_tied && /Setup answers on file: Reporting period/.test(gov[0].result.description), gov.map((f) => f.result.description));
    const gov0 = run("full", "short_term_acute", false).findings.find((f) => f.rule_id === "GOV.log");
    check("governance log with no answers says so", !!gov0 && /No governance-related setup answers on file/.test(gov0.result.description));
    // Rapid scoping (R vs F)
    const rIds = new Set(run("rapid", "short_term_acute", true).findings.map((f) => f.rule_id));
    check("Rapid runs the claims-only register rules (modifier 25, observation, inpatient-only, 0637 paid, JW/JZ, drug admin, room and board)", ["M25.missing", "M25.unsupported", "OBS.under8", "OBS.no_visit", "OBS.no_hours", "IPO.claim", "637.paid", "JWZ.missing", "DAH.multi_initial", "CC9.rb_over", "CC9.rb_under"].every((id) => rIds.has(id)), [...rIds]);
    check("Rapid does not run the Full register rules (340B, QW, medical necessity, co-billing, skin substitutes, pricing)", ![...rIds].some((id) => /^(B340|QW|MN|COB|SKIN|SHC|GOV|BLOOD|PBD|SIA|MK\.|PVP\.|U$)/.test(id)), [...rIds]);
    check("Rapid runs the register's Rapid and Rapid-and-Full CDM checks (retired #20, panels #38, add-on #19, inpatient-only #25, Rev 637 #16)", ["12", "L1", "A1", "IPO.cdm", "637.exception"].every((id) => rIds.has(id)), [...rIds]);
    check("XF-1 (billed not on the CDM) runs in Full only", !rIds.has("BNC"));
    // Gates: an unanswered question blocks (no guess)
    const minus = (q: string) => { const f: Record<string, any> = { ...ALL_FACTS }; delete f[q]; return f; };
    for (const [q, rule, gid, tier] of [["q4", "#26", "B340.missing", "full"], ["q5", "JW-1", "JWZ.missing", "full"], ["q5", "JW-1", "JWZ.missing", "rapid"], ["q7", "#45", "SKIN.no_product", "full"], ["q8", "#1 QW", "QW.missing", "full"], ["q13", "#30", "MN.review", "full"], ["q16", "#46", "BLOOD.none", "full"], ["q19", "#47", "PBD.missing", "full"]] as [string, string, string, Tier][]) {
      const o = run(tier, "short_term_acute", true, undefined, { setupFacts: minus(q) });
      const bl = o.blockedRules.find((x) => x.rule === rule);
      check(`${tier}: unanswered ${q} blocks ${rule} (${gid}) with its question, no findings`, !!bl && bl.question_id === q && bl.engine_ids.includes(gid) && !o.findings.some((f) => bl.engine_ids.includes(f.rule_id)), bl);
    }
    // Answers that rule a finding out, or in
    const withF = (facts: Record<string, any>, inputs = full) => run("full", "short_term_acute", true, inputs, { setupFacts: { ...ALL_FACTS, ...facts } });
    const not340 = withF({ q4: "Not a 340B covered entity" });
    check("q4 not a 340B covered entity: no 340B modifier finding and no block", !not340.findings.some((f) => f.rule_id === "B340.missing") && !not340.blockedRules.some((x) => x.engine_ids.includes("B340.missing")));
    const unclear340 = withF({ q4: "We think so" });
    check("q4 unclear: 340B modifiers blocked on q4 (Drug basis), not guessed", !unclear340.findings.some((f) => f.rule_id === "B340.missing") && unclear340.blockedRules.some((x) => x.rule === "Drug basis" && x.question_id === "q4" && x.engine_ids.includes("B340.missing")));
    check("generic q19 answer (no off-campus departments named): PBD rule silent", !base.findings.some((f) => f.rule_id === "PBD.missing"));
    const pbd = withF({ q19: "Clinics under 0510 include an off-campus provider-based department (excepted)" });
    check("q19 names off-campus provider-based departments: PBD fires on the clinic lines without PO/PN", JSON.stringify(pbd.findings.filter((f) => f.rule_id === "PBD.missing").map((f) => f.charge_code).sort()) === JSON.stringify(["51000463", "51099213"]), pbd.findings.filter((f) => f.rule_id === "PBD.missing").map((f) => f.charge_code));
    check("q19 says no off-campus departments: PBD silent", !withF({ q19: "All clinics are on-campus; no off-campus departments" }).findings.some((f) => f.rule_id === "PBD.missing"));
    check("q8 certificate of compliance only: no QW finding", !withF({ q8: "Certificate of compliance, core lab only" }).findings.some((f) => f.rule_id === "QW.missing"));
    check("q5 all multi-dose: no JW/JZ finding", !withF({ q5: "All multi-dose vials" }).findings.some((f) => f.rule_id === "JWZ.missing"));
    const noBlood = { ...full, items: full.items.filter((i: any) => !/^P9\d{3}$/.test(String(i.hcpcs_cpt_code || "")) && !/^0?38\d$/.test(String(i.revenue_code || "")) && String(i.hcpcs_cpt_code || "") !== "36430") };
    const bl1 = withF({}, noBlood).findings.filter((f) => f.rule_id === "BLOOD.none");
    check("blood-less CDM, acute profile: one blood completeness finding, not tied", bl1.length === 1 && !bl1[0].line_tied && bl1[0].owner_dept === "Laboratory");
    check("golden CDM has blood lines: no blood completeness finding", !base.findings.some((f) => f.rule_id === "BLOOD.none"));
    check("blood-less CDM, psychiatric profile: no blood finding", !withF({ q16: "Psychiatric hospital" }, noBlood).findings.some((f) => f.rule_id === "BLOOD.none"));
    // Cost-center routing (q10): dual-assigned skin substitute lines route by the GL list
    const skinOwners = (o: any) => [...new Set(o.findings.filter((f: EngineFinding) => f.rule_id.startsWith("SKIN.")).map((f: EngineFinding) => f.owner_dept))];
    check("q10 answered + GL: skin substitute findings route to the wound care clinic's department", JSON.stringify(skinOwners(base)) === JSON.stringify(["Emergency / Outpatient"]), skinOwners(base));
    check("q10 unanswered: default routing (Surgery / OR / Endoscopy), not blocked", JSON.stringify(skinOwners(run("full", "short_term_acute", true, full, { setupFacts: minus("q10") }))) === JSON.stringify(["Surgery / OR / Endoscopy"]));
    check("no GL list loaded: default routing", JSON.stringify(skinOwners(run("full", "short_term_acute", true, full, { glDepartments: null }))) === JSON.stringify(["Surgery / OR / Endoscopy"]));
    check("client routing override wins over the GL list", JSON.stringify(skinOwners(run("full", "short_term_acute", true, full, { routing: { surgery: "Compliance" } }))) === JSON.stringify(["Compliance"]));
    check("items that are not dual-assigned keep the default owner (inpatient-only colectomy: Surgery)", base.findings.filter((f) => f.rule_id === "IPO.cdm").every((f) => f.owner_dept === "Surgery / OR / Endoscopy"));
  }

  // ── (8) Subject-matter expert answers (Dec 2026) ──
  console.log("\n(8) Expert answers: not valued, confidence and cadence, phases, realization, lab vs CLFS, CC-10, retired codes, validation");
  {
    const b = base.findings;
    const byId = (id: string) => b.filter((f) => f.rule_id === id);
    // Item 1: count-only findings go to the owning department as Not valued; internal records stay internal.
    for (const id of ["6.5", "NCCI.ptp.0", "NCCI.mue", "CC2.or_no_anesthesia", "M25.missing", "CC.admin_no_drug"]) {
      const fs2 = byId(id);
      check(`1: ${id} is count-only and client-facing (Not valued), never valued`, fs2.length > 0 && fs2.every((f) => f.level === "none" && f.client_status === "included" && f.net_realizable == null && !!f.value_note), fs2.map((f) => [f.level, f.client_status, f.net_realizable]));
    }
    check("1: coding edits (NCCI, modifier 25) route to PFS / HIM", ["NCCI.ptp.0", "NCCI.mue", "M25.missing"].every((id) => byId(id).every((f) => f.owner_dept === "PFS / HIM")));
    check("1: XF-1 (BNC) is a client-facing count-only compliance finding", byId("BNC").length > 0 && byId("BNC").every((f) => f.client_status === "included" && f.net_realizable == null));
    for (const id of ["GOV.log", "15", "8.Q", "RVU.low", "X1.dist", "NC", "PC.packaged", "PC.multiline"]) {
      const fs2 = byId(id);
      check(`1: ${id} stays internal only (not an action for the hospital)`, fs2.length > 0 && fs2.every((f) => f.client_status === "internal_only"), fs2.map((f) => f.client_status));
    }
    const unval = run("full", "short_term_acute", true, full, { validatedFor: (id: string) => id !== "6.5" && id !== "NCCI.mue" });
    check("1: an unvalidated count-only rule stays internal only", unval.findings.filter((f) => f.rule_id === "6.5" || f.rule_id === "NCCI.mue").every((f) => f.client_status === "internal_only"));
    const o1 = buildOpportunity(rows), o0 = buildOpportunity(rows.filter((r) => !(isClientFacing(r) && isNotValued(r))));
    check("1: Not valued findings never change any dollar total (recurring, one-time, exposure, gross scope)", o1.netRecurring === o0.netRecurring && o1.netOneTime === o0.netOneTime && o1.exposureTotal === o0.exposureTotal && o1.grossScope === o0.grossScope, [o1.netRecurring, o0.netRecurring]);
    check("1: Not valued rows: one per department and issue, counts add up to the count-only findings", o1.notValued.reduce((s2, n) => s2 + n.findings, 0) === o1.judgment && o1.notValued.every((n) => !!n.reason && (DEPARTMENTS as readonly string[]).includes(n.owner)), [o1.notValued.length, o1.judgment]);
    check("1: by-department Not valued counts add up", o1.byDept.reduce((s2, d) => s2 + d.notValued, 0) === o1.judgment);

    // Item 2: confidence and cadence per rule, override > default.
    const missingDefaults = Object.keys(GREG_RULES).filter((ref) => !RULE_DEFAULTS[ref]);
    check("2: every register rule has a default confidence, cadence and phase", missingDefaults.length === 0, missingDefaults);
    const catIds = RULE_CATALOG.flatMap((g) => g.items.flatMap((i) => i.ids));
    const unmapped = [...new Set([...catIds, ...b.map((f) => f.rule_id)])].filter((id) => !refOf(id, null) && !/^CHART\./.test(id));
    check("2: every engine rule id maps to a register rule (and so to a default)", unmapped.length === 0, unmapped);
    const meta = (id: string) => { const f = byId(id)[0]; return f ? `${f.confidence}/${f.cadence}` : "missing"; };
    const want: [string, string][] = [["6.5", "High/one_time"], ["12", "High/one_time"], ["CODE.invalid", "High/one_time"], ["S.4", "High/one_time"], ["L3.below", "Medium/recurring"],
      ["CC.drug_no_admin", "Medium/recurring"], ["CC2.or_no_anesthesia", "Medium/recurring"], ["15.ASP", "Medium/recurring"], ["PC.low", "Low/recurring"], ["RVU.low", "Low/one_time"], ["3.2", "Low/recurring"], ["PVP.low", "Medium/recurring"], ["DEN.97", "Medium/recurring"]];
    const badMeta = want.filter(([id, m]) => meta(id) !== m).map(([id, m]) => `${id}: ${meta(id)} (want ${m})`);
    check("2: golden findings carry their rule's confidence and cadence (method: High proven by the file, Medium needs an assumption, Low benchmark or judgment)", badMeta.length === 0, badMeta);
    check("2: no finding carries the old Expected label", b.every((f) => ["High", "Medium", "Low"].includes(f.confidence) && ["recurring", "one_time"].includes(f.cadence)));
    const ov = run("full", "short_term_acute", true, full, { ruleMeta: (id: string) => (refOf(id, null) === "CC-1" ? { confidence: "High", cadence: "one_time" } : null) });
    const ccOv = ov.findings.filter((f) => f.rule_id === "CC.drug_no_admin");
    check("2: a Rule library override wins over the default (CC-1 set to High, one-time)", ccOv.length > 0 && ccOv.every((f) => f.confidence === "High" && f.cadence === "one_time"), ccOv.map((f) => [f.confidence, f.cadence]));
    check("2: the override leaves other rules on their defaults", ov.findings.filter((f) => f.rule_id === "DEN.97").every((f) => f.confidence === "Medium"));
    const lib = libraryLookups({ rule_validation: [{ rule_id: "CC-1", status: "validated", source: "x", version_checked: null, confidence: "Low", cadence: null }, { rule_id: "CC.drug_no_admin", status: "validated", source: "x", version_checked: null, confidence: null, cadence: "one_time" }] } as any);
    check("2: Rule library rows become overrides (engine id first, then its register ref)", JSON.stringify(lib.ruleMeta!("CC.drug_no_admin")) === JSON.stringify({ confidence: "Low", cadence: "one_time" }) && lib.ruleMeta!("DEN.97") === null);
    check("2: ruleMetaFor: blank override keeps the default", ruleMetaFor("6.5", null, { confidence: "", cadence: null }).confidence === "High");
    check("2: Expected reads as Medium; weights High 1, Medium 0.75, Low 0.5", normConfidence("Expected") === "Medium" && JSON.stringify(DEFAULT_CONFIDENCE_WEIGHTS) === JSON.stringify({ High: 1, Medium: 0.75, Low: 0.5 }) && normWeights({ High: 1, Expected: 0.6, Low: 0.4 })!.Medium === 0.6);
    {
      const dollar = rows.filter((r) => r.level === "$" && isClientFacing(r));
      const a0 = buildOpportunity(dollar), a1 = buildOpportunity(dollar, { weights: { Medium: 0.1 } });
      const med = a0.actions.find((x) => x.confidence === "Medium")!;
      check("2: per-client weights still override (Medium 0.1 lowers a Medium action's rank weight)", !!med && Math.abs(a1.actions.find((x) => x.key === med.key)!.weighted - med.net * 0.1) < 0.01 && a1.netRecurring === a0.netRecurring);
    }

    // Item 3: phases by test, overridable per rule family per engagement.
    const ph = (ref: string) => ruleDefaultsFor(ref, null).phase;
    const phaseWant: [string, number][] = [["#20", 1], ["#22", 1], ["HY-2", 1], ["#13", 1], ["CC-1", 2], ["CC-2", 2], ["#35", 2], ["#37", 2], ["CLFS", 3], ["#6", 3], ["#17", 3], ["PEER", 3], ["#4", 3], ["#44", 4], ["X1", 4], ["#14", 4], ["#25", 4]];
    const badPh = phaseWant.filter(([ref, p2]) => ph(ref) !== p2).map(([ref, p2]) => `${ref}: ${ph(ref)} (want ${p2})`);
    check("3: default phase map by test (1 CDM correction, 2 department workflow, 3 price change, 4 structural / monitoring)", badPh.length === 0, badPh);
    check("3: engine id refinements (drug price vs ASP is a price change)", phaseFor("15.ASP", null) === 3 && phaseFor("6.5", null) === 1 && phaseFor("NCCI.ptp.0", null) === 2);
    {
      const o = buildOpportunity(rows, { phaseOverrides: { "#37": 4 } });
      const den = o.actions.filter((x) => x.ref === "#37");
      check("3: an engagement phase override moves the whole rule family", den.length > 0 && den.every((x) => x.phase === 4) && buildOpportunity(rows).actions.filter((x) => x.ref === "#37").every((x) => x.phase === 2));
      check("3: phase nets still reconcile to net recurring after an override", Math.abs(o.phases.reduce((s2, p2) => s2 + p2.net, 0) - o.netRecurring) < 0.01);
    }

    // Item 5: lab priced below CLFS counts Medicare volume only; packaged lab (N, Q4) is not valued.
    const l3 = byId("L3.below");
    check("5: golden L3.below (85025, SI=Q4 packaged) is not valued, says why, and shows the Medicare share (42%)", l3.length === 1 && l3[0].level === "none" && l3[0].net_realizable == null && /Packaged/.test(l3[0].value_note || "") && /Medicare share of this line's charges: 42%/.test(l3[0].client_change || ""), l3.map((f) => [f.level, f.value_note, f.client_change]));
    const u = (m: Record<string, any>) => new Map([["L", { units: 100, gross: 200, ...m }]]);
    const it = { procedure_number: "L" };
    const v1 = labMedicareValue(u({ medicare: 80, mc_adv: 60 }), it, 2, 3.93, "A");
    check("5: below CLFS: (CLFS - price) x Medicare units, Medicare share = Medicare $ / gross, Medicare Advantage excluded", Math.abs(v1.value - (3.93 - 2) * 40) < 1e-9 && v1.share === 0.4 && /Medicare share 40%/.test(v1.text), v1);
    check("5: no Medicare split on the line: not valued, with the reason", labMedicareValue(u({ medicare: null }), it, 2, 3.93, "A").value === 0 && /No Medicare split/.test(labMedicareValue(u({ medicare: null }), it, 2, 3.93, "A").note));
    check("5: packaged under OPPS (N or Q4): not valued", labMedicareValue(u({ medicare: 80 }), it, 2, 3.93, "Q4").value === 0 && labMedicareValue(u({ medicare: 80 }), it, 2, 3.93, "N").value === 0);
    check("5: priced at or above CLFS: Medicare pays its fee, not valued", labMedicareValue(u({ medicare: 80 }), it, 5, 3.93, "A").value === 0);
    {
      // 82947 (glucose, SI=A) priced below CLFS through the real rule.
      const items = [{ id: "g1", procedure_number: "G1", charge_description: "Glucose", hcpcs_cpt_code: "82947", revenue_code: "0301", gross_charge: 2 }];
      const r = runReferenceRules(items, new Map([["G1", { units: 100, gross: 200, medicare: 80 }]])).find((x) => x.rule_id === "L3.below");
      check("5: the lab-below-CLFS rule (L3.below) values a below-CLFS SI=A lab line on Medicare volume only", !!r && Math.abs(Number(r.financial_impact) - (3.93 - 2) * 40) < 0.01 && /Medicare share of this line's charges: 40%/.test(r.recommendation), r && [r.financial_impact, r.recommendation]);
    }

    // Item 6: CC-10 runs in Full only, and with no baseline it is blocked, never guessed.
    check("6: CC-10 is not a Rapid rule", !engineRuleRunsInTier("CC10.fluid", "rapid") && !isClaimsRule("CC10.fluid") && engineRuleRunsInTier("CC10.fluid", "full"));
    const rap = run("rapid", "short_term_acute", true);
    check("6: Rapid: no CC-10 finding and no CC-10 block", !rap.findings.some((f) => f.rule_id.startsWith("CC10.")) && !rap.blockedRules.some((x) => x.rule === "CC-10"));
    const blk = base.blockedRules.find((x) => x.rule === "CC-10");
    check("6: Full with no baseline: CC-10 blocked as baseline needed, no finding", !!blk && /baseline needed/.test(blk.what) && blk.question_id === "" && blk.owner === BASELINE_OWNER && blk.engine_ids.length === 4 && !b.some((f) => f.rule_id.startsWith("CC10.")), blk);
    check("6: the run still records the follow-on counts (the next periods build the baseline from them)", base.followOn.fluid?.n > 0, base.followOn);
    check("6: one earlier period is not a baseline (needs two or more)", followOnBaselineFrom([{ fluid: { n: 10, hit: 9 } }]) === null);
    const bl = followOnBaselineFrom([{ fluid: { n: 10, hit: 9 } }, { fluid: { n: 10, hit: 8 } }]);
    const withBase = run("full", "short_term_acute", true, full, { followOnBaseline: bl });
    const cc10 = withBase.findings.filter((f) => f.rule_id === "CC10.fluid");
    check("6: with a baseline (two earlier periods, 85%): the joint procedure without a fluid study fires on 36020610 as a rate gap", cc10.length === 1 && cc10[0].charge_code === "36020610" && /Expected rate 85%/.test(cc10[0].result.description) && /rate gap to review, not a per-claim error/.test(cc10[0].result.description) && cc10[0].level === "none" && cc10[0].net_realizable == null, cc10.map((f) => f.result.description));
    check("6: with a partial baseline the families without one stay blocked", (withBase.blockedRules.find((x) => x.rule === "CC-10")?.engine_ids || []).every((id) => id !== "CC10.fluid") && withBase.blockedRules.some((x) => x.rule === "CC-10"));
    const lowBase = run("full", "short_term_acute", true, full, { followOnBaseline: followOnBaselineFrom([{ fluid: { n: 10, hit: 0 } }, { fluid: { n: 10, hit: 0 } }]) });
    check("6: a rate at or above the baseline is not a finding", !lowBase.findings.some((f) => f.rule_id === "CC10.fluid"));

    // Item 7: retired codes: one primary owner, HIM secondary on soft-coded lines.
    const byDept = refsByDepartment();
    const where20 = Object.entries(byDept).filter(([, refs]) => refs.includes("#20")).map(([d]) => d);
    check("7: #20 is listed under one department only (Chargemaster / Finance)", JSON.stringify(where20) === JSON.stringify(["Chargemaster / Finance"]), where20);
    const r12 = byId("12");
    check("7: retired code on a surgical-range line (11100): primary Chargemaster / Finance, HIM secondary (soft-coded by default)", r12.length === 1 && r12[0].owner_dept === "Chargemaster / Finance" && r12[0].secondary_dept === "PFS / HIM", r12.map((f) => [f.owner_dept, f.secondary_dept]));
    const hard = run("full", "short_term_acute", true, { ...full, items: full.items.map((i: any) => (i.procedure_number === "36011100" ? { ...i, coding_method: "Hard-coded" } : i)) });
    check("7: the hospital's Hard-coded answer removes the HIM secondary", hard.findings.filter((f) => f.rule_id === "12").every((f) => f.secondary_dept === null));
    check("7: coding method: answer > setup question 31 > surgical range default", codingMethodFor({ hcpcs_cpt_code: "11100" }) === "Soft-coded" && codingMethodFor({ hcpcs_cpt_code: "71046" }) === null
      && codingMethodFor({ hcpcs_cpt_code: "11100", coding_method: "Hard-coded" }) === "Hard-coded" && codingMethodFor({ hcpcs_cpt_code: "11100" }, "All lines are hard-coded") === "Hard-coded"
      && secondaryOwnerFor("12", "Soft-coded") === "PFS / HIM" && secondaryOwnerFor("6.5", "Soft-coded") === null);
    check("7: setup question 31 asks which areas are soft-coded vs hard-coded", !!SETUP_QUESTIONS.find((q) => q.id === "q31" && /soft-coded/i.test(q.question)));
    {
      const items = full.items;
      const usage = [...full.usageByCode.values()].map((x: any) => ({ ...x, audit_id: "A1" }));
      const admin = fakeDb({ charge_items: items, charge_usage: usage });
      const ctx = { userId: "u", orgId: "o", isOwner: true, locked: false, settings: {}, audit: { id: "A1", metadata: { setup_facts: {} } } };
      const cm = await departmentContents(admin, ctx, rows, "Chargemaster / Finance");
      const line12 = cm.lines.find((l: any) => rows.find((r) => r.id === l.id)?.rule_id === "12");
      check("7: Chargemaster tab: the retired-code line shows Soft-coded and Also notify PFS / HIM", !!line12 && line12.codingMethod === "Soft-coded" && /^PFS \/ HIM/.test(line12.alsoNotify || ""), line12);
      const him = await departmentContents(admin, ctx, rows, "PFS / HIM");
      check("7: PFS / HIM tab: the line is shared with HIM (read only), not a second owned row", him.shared.length === 1 && him.shared[0].cdmCode === "36011100" && !him.lines.some((l: any) => l.id === line12?.id));
      const opp2 = buildOpportunity(rows);
      const { buffer } = await buildDepartmentWorkbook({ clientName: "Golden Valley Medical Center", department: "Chargemaster / Finance", version: 1, marker: "A1|Chargemaster / Finance", actions: opp2.actions, questions: cm.questions, lines: cm.lines, openItems: [], extras: cm.extras });
      const edited = await editWorkbook(buffer, (wb) => {
        let mode = "";
        wb.worksheets[1].eachRow((row) => {
          const vals = (row.values as any[]).map((v) => (v == null ? "" : String(v)));
          if (vals.includes("What to change")) { mode = "l"; check("7: line table has Coding method and Also notify columns after the hidden ids", vals[11] === "Coding method" && vals[12] === "Also notify", vals.slice(8)); return; }
          if (mode === "l" && cellStr(row.getCell(9)) === line12?.id) row.getCell(11).value = "Hard-coded";
        });
      });
      const back = await parseReturnedWorkbook(edited);
      const bl12 = back.lines.find((l) => l.id === line12?.id);
      check("7: the Coding method answer is read back on import", bl12?.codingMethod === "Hard-coded", bl12);
      const ws1 = new ExcelJS.Workbook(); await ws1.xlsx.load(buffer as any);
      let cmUnlocked = true, cmDropdown = true;
      let lm = false, seen = 0;
      ws1.worksheets[1].eachRow((row) => {
        const vals = (row.values as any[]).map((v) => (v == null ? "" : String(v)));
        if (vals.includes("What to change")) { lm = true; return; }
        if (vals.includes("YOUR ANSWER")) { lm = false; return; }
        if (!lm || !cellStr(row.getCell(9))) return;
        seen++;
        if (row.getCell(11).protection?.locked !== false) cmUnlocked = false;
        const dv: any = row.getCell(11).dataValidation;
        if (!dv || dv.type !== "list" || dv.formulae?.[0] !== '"Soft-coded,Hard-coded"') cmDropdown = false;
      });
      if (!seen) cmUnlocked = false;
      check("7: Coding method cells are editable dropdowns (Soft-coded / Hard-coded)", cmUnlocked && cmDropdown);
    }

    // Item 8: findings whose rule isn't validated, for the internal "Not yet validated" view.
    const st = new Map([["#20", "validated"], ["CC.drug_no_admin", "validated"], ["CC-2", "not_validated"]]);
    check("8: validation check: engine id or its register ref validated", isRuleValidated("12", st) && isRuleValidated("CC.drug_no_admin", st) && !isRuleValidated("CC2.or_no_anesthesia", st) && !isRuleValidated("6.5", st) && isRuleValidated("12", { "#20": { status: "validated" } } as any));
    const lv = libraryLookups({ rule_validation: [{ rule_id: "#20", status: "validated", source: "CMS HCPCS", version_checked: null }] } as any);
    check("8: the scan's validation uses the same rule (validated #20 covers engine rule 12)", lv.validatedFor!("12") === true && lv.validatedFor!("6.5") === false);
  }

  // ── (9) Realization by payer class (Dec 3 answers) ──
  console.log("\n(9) Realization by payer class");
  {
    const o9 = buildOpportunity(rows);
    check("9: planning assumptions: Medicare 22%, MA 20%, commercial 35%, Medicaid 15%, self pay 5%",
      DEFAULT_REALIZATION_RATES.medicare === 0.22 && DEFAULT_REALIZATION_RATES.medicare_advantage === 0.2 && DEFAULT_REALIZATION_RATES.commercial === 0.35 && DEFAULT_REALIZATION_RATES.medicaid === 0.15 && DEFAULT_REALIZATION_RATES.self_pay === 0.05);
    check("9: payer names and financial classes map to the five classes",
      payerClassOf("Medicare Advantage") === "medicare_advantage" && payerClassOf("Humana Medicare HMO") === "medicare_advantage" && payerClassOf("MEDICARE PART B") === "medicare"
      && payerClassOf("BCBS PPO") === "commercial" && payerClassOf("Medicaid") === "medicaid" && payerClassOf("Self Pay") === "self_pay" && payerClassOf("") === null);
    check("9: payment-dollar findings count in full; charge findings use the payer mix",
      grossBasisFor("L3.low") === "payment" && grossBasisFor("PVP.low") === "payment" && grossBasisFor("15.ASP") === "payment" && grossBasisFor("SIA") === "payment"
      && grossBasisFor("2b") === "charges" && grossBasisFor("DEN.97") === "charges" && grossBasisFor("CC.drug_no_admin") === "charges");
    const mix = { medicare: 600, medicare_advantage: 200, commercial: 150, medicaid: 50 };
    const sp = splitGross(1000, "charges", mix);
    check("9: a $1,000 charge finding splits by the line's payer mix", sp.medicare === 600 && sp.medicare_advantage === 200 && sp.commercial === 150 && sp.medicaid === 50);
    check("9: net = 600x22% + 200x20% + 150x35% + 50x15% = $232", Math.abs(netOfSplit(sp) - 232) < 0.001, netOfSplit(sp));
    check("9: a client rate changes the net (Medicare 30%: $280)", Math.abs(netOfSplit(sp, { medicare: 0.3 }) - 280) < 0.001);
    check("9: payment dollars are not discounted", netOfSplit(splitGross(1000, "payment", mix)) === 1000);
    // R&U one row per code (Medicare $ / MC Adv $ columns) vs one row per code per payer: same Medicare dollars, known classes.
    const cols = aggregateUsage([{ id: "a", charge_code: "C1", units: 10, gross: 1000, medicare: 600, mc_adv: 200, mc_ma: 800 }]).get("C1")!;
    const byRow = aggregateUsage([
      { id: "b1", charge_code: "C1", units: 6, gross: 600, financial_class: "Medicare" },
      { id: "b2", charge_code: "C1", units: 2, gross: 200, financial_class: "Medicare Advantage" },
      { id: "b3", charge_code: "C1", units: 1.5, gross: 150, payer_name: "Aetna" },
      { id: "b4", charge_code: "C1", units: 0.5, gross: 50, financial_class: "Medicaid" },
    ]).get("C1")!;
    check("9: R&U by payer row folds to one row per code (units, gross, Medicare $, MC Adv $ summed)",
      byRow.units === 10 && byRow.gross === 1000 && byRow.medicare === 600 && byRow.mc_adv === 200 && byRow.mc_ma === 800, byRow);
    check("9: the Medicare share for lab below CLFS is the same from either layout", cols.medicare === byRow.medicare && cols.mc_adv === byRow.mc_adv);
    check("9: by payer row, every class is known (no 'other')", byRow.by_payer_row && !byRow.payer_mix.other && byRow.payer_mix.commercial === 150 && byRow.payer_mix.medicaid === 50);
    const look = payerMixLookup(new Map([["C1", cols]]), [{ payer: "Medicaid", billed_amount: 300 }, { payer: "BCBS", billed_amount: 700 }, { payer: "Medicare", billed_amount: 5000 }]);
    const m1 = look("C1")!;
    check("9: by-code columns layout: the rest of the line is split by the claims extract's non-Medicare mix",
      m1.medicare === 600 && m1.medicare_advantage === 200 && Math.abs((m1.commercial || 0) - 140) < 1e-9 && Math.abs((m1.medicaid || 0) - 60) < 1e-9, m1);
    check("9: a code with no R&U row uses the client-wide mix", JSON.stringify(look("NOPE")) === JSON.stringify(m1));
    check("9: R&U import reads Payer and Financial Class only when the file has them",
      !("financial_class" in mapRuRow({ "Charge Code": "1", Gross: "5" })) && mapRuRow({ "Charge Code": "1", "Financial Class": "Medicaid", "Payer Name": "Molina" }).financial_class === "Medicaid"
      && mapRuRow({ "Charge Code": "1", "Financial Class": "Medicaid", "Payer Name": "Molina" }).payer_name === "Molina");
    check("9: golden run: every valued action's net equals its split at the planning rates",
      o9.actions.filter((a) => a.net > 0 && a.key !== "10|one_time").every((a) => Math.abs(netOfSplit(a.grossByPayer) - a.net) < 0.05));
  }

  console.log("\nScenario matrix:");
  for (const t of table) console.log("  " + t);
  console.log("\n--------------------------------------------------------");
  console.log(`PASS ${pass}   FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
