/* Greg Brazzel's Meditech test sample (Converge/greg-meditech-test), scored
 * against his answer key (Converge_test_sample_-_Brazzel_expected_results.xlsx).
 *
 * Loads his files through the same parsers/mappers the app uses and runs the
 * same engine (Full Diagnostic, short-term acute, every setup question answered),
 * then compares every planted problem (charge code + register rule) and every
 * clean line with what Converge flagged. Writes a gap report (xlsx + json) next
 * to the sample.
 *
 * Reference: the bundled CMS seed, overlaid with Greg's Reference Check tab
 * (Addendum B Oct 2026 SI, HCPCS term dates, CLFS 2026 Q4, MUE, PFS) for every
 * authored line, so planted lines are checked against the values he verified.
 *
 * Compile: node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 * Run:     cd .verify-dist && GOLDEN_DIR=/sessions/.../Converge/greg-meditech-test node -r ./_alias.js scripts/verify/run-greg-meditech.js
 */
import * as fs from "fs";
import * as path from "path";
import { ExcelJS } from "@/lib/sheet";
import { runEngine, type EngineFinding } from "@/lib/scan-engine";
import { gregRefFor, gregRuleFor, GREG_RULES, reportTabFor } from "@/lib/greg-model";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { loadReferenceFromDb, resetReferenceCache } from "@/lib/cms-reference";
import { thresholdsFrom } from "@/lib/rule-thresholds";
import { loadRelevantPtp } from "@/lib/ncci";
import { loadCdm, loadRu, loadFormulary, loadClaims, loadItemMaster, loadGl, loadPeers, loadInput, fakeDb } from "./golden-load";
import { encounterLogMapper, pbdSitesMapper, contractTermsMapper, costReportCcrMapper } from "@/lib/converge-inputs-parser";

const DIR = process.env.GOLDEN_DIR || "/sessions/hopeful-wonderful-mayer/mnt/Converge/greg-meditech-test";
const KEY = path.join(DIR, "Converge_test_sample_-_Brazzel_expected_results.xlsx");
const REVIEW_DATE = new Date("2026-12-10");
const ALL_FACTS: Record<string, string> = { ...Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the test"])), q1: "MAC 10212 locality 01 (Atlanta)" };
const TEST_GPCI = [{ year: 2026, mac: "10212", locality_code: "01", locality_name: "Atlanta (test stand-in)", state: "GA", pw_gpci: 1, pe_gpci: 1, mp_gpci: 1 }];
const norm = (s: any) => String(s ?? "").trim();
const tabWords = (s: string) => norm(s).toLowerCase().replace(/^flag\s*[–-]\s*/, "").replace(/^\d+[a-z]?\s+/, "").replace(/[^a-z0-9]+/g, " ").trim();

async function sheetRows(wbPath: string, name: string): Promise<any[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(wbPath);
  const ws: any = wb.getWorksheet(name);
  if (!ws) return [];
  const out: any[][] = [];
  ws.eachRow({ includeEmpty: false }, (row: any) => {
    const vals = (row.values as any[]).slice(1).map((v) => (v && typeof v === "object" ? (v.text ?? v.result ?? v.richText?.map((t: any) => t.text).join("") ?? "") : v));
    out.push(vals);
  });
  return out;
}

(async () => {
  // ── Answer key ──
  const planted = await sheetRows(KEY, "Planted problems");
  const ph = planted[0].map(norm);
  const plants = planted.slice(1).map((r) => Object.fromEntries(ph.map((h, i) => [h, norm(r[i])]))).filter((r) => r["Register rule"]);
  const cleanRows = await sheetRows(KEY, "Clean lines");
  const clean = cleanRows.slice(1).map((r) => ({ code: norm(r[0]), desc: norm(r[1]), hcpcs: norm(r[2]) })).filter((r) => r.code);

  // ── Reference: bundled seed + Greg's verified values for the authored lines ──
  const refCheck = await sheetRows(KEY, "Reference Check");
  const seed = require("../../src/lib/cms-reference-data.json");
  const overlay: Record<string, any> = {};
  let inA = false;
  for (const r of refCheck) {
    const a = norm(r[0]);
    if (/^A\./.test(a)) { inA = true; continue; }
    if (/^[B-Z]\./.test(a)) { inA = false; continue; }
    if (!inA || a === "Charge code") continue;
    const h = norm(r[3]).toUpperCase();
    if (!h) continue;
    // "ABSENT" / "n/a" mean the code is not in the file: leave it out so it stays unknown.
    if (/absent|not in|n\/a/i.test(norm(r[6]))) continue;
    const o = overlay[h] || (overlay[h] = {});
    if (/^[A-Z]\d?$/.test(norm(r[6]))) o.si = norm(r[6]);
    if (norm(r[7])) o.term_date = norm(r[7]);
    if (norm(r[8])) o.clfs = norm(r[8]);
    if (norm(r[9])) o.mue = Number(r[9]);
    if (norm(r[10])) o.mc_fee = norm(r[10]);
  }
  // Addendum B rows for NT-1 (his NT / pass-through / Category III lists carry SI, APC and the rate).
  for (const [sheet, cols] of [["NT Expected Flags", { si: "SI", apc: "APC", rate: "Payment rate (Oct 2026)" }], ["Pass-Through Expected Flags", { si: "SI", apc: "APC", rate: "Payment rate (Oct 2026)" }], ["Category III Expected Flags", { si: "SI", apc: "APC", rate: "Payment rate (Oct 2026)" }]] as const) {
    const rows = await sheetRows(KEY, sheet);
    if (!rows.length) continue;
    const hh = rows[0].map(norm);
    for (const r of rows.slice(1)) {
      const h = norm(r[0]).toUpperCase();
      if (!/^[A-Z0-9]{5}$/.test(h)) continue;
      const o = overlay[h] || (overlay[h] = {});
      const v = (c: string) => norm(r[hh.indexOf(c)]);
      if (v(cols.si)) o.si = v(cols.si);
      if (v(cols.apc)) o.apc = v(cols.apc);
      if (v(cols.rate)) o.apc_payment = v(cols.rate);
      if (r[1] && !o.short_desc) o.short_desc = norm(r[1]);
    }
  }
  const refRows = Object.keys(seed).map((h) => ({ hcpcs: h, ...seed[h], ...(overlay[h] || {}) }));
  for (const h of Object.keys(overlay)) if (!seed[h]) refRows.push({ hcpcs: h, ...overlay[h] });
  // Locality: Greg priced the fee schedule at Atlanta (PFS non-facility). Stand in a locality whose
  // GPCIs are 1 and RVU components that reproduce the amount on file, so the locality step prices
  // every line at that amount (the live app uses the CMS GPCI and RVU files).
  for (const r of refRows as any[]) {
    const fee = Number(r.mc_fee);
    if (fee > 0) Object.assign(r, { work_rvu: "0", pe_rvu_nf: String(fee), pe_rvu_fac: String(fee), mp_rvu: "0", conv_factor: "1" });
  }
  resetReferenceCache();
  await loadReferenceFromDb(fakeDb({ cms_reference: refRows }));

  // ── Inputs (same loaders as the golden harness) ──
  // The level files (08 ED/OR/endoscopy, 08b clinic) are facility claims in the same layout: loaded as more claims.
  const SALT = "greg-meditech-test";   // the engagement id in the app
  const claimsExtract = [...loadClaims("04_claims_extract.csv", SALT), ...loadClaims("08_claims_levels.csv", SALT), ...loadClaims("08b_claims_levels_clinic.csv", SALT)];
  // NCCI PTP: the edits Greg verified in the claims (Reference Check section C, Q1 2027 files); the app loads the full CMS tables.
  const ptpRows: any[] = [];
  { let inC = false; for (const r of refCheck) { const a = norm(r[0]); if (/^C\./.test(a)) { inC = true; continue; } if (/^[D-Z]\./.test(a)) { inC = false; continue; }
    if (inC && /^\d{5}|^[A-Z]\d{4}/.test(norm(r[2])) && /^[A-Z0-9]{5}$/.test(norm(r[3]))) ptpRows.push({ col1: norm(r[2]), col2: norm(r[3]), modifier_indicator: norm(r[4]), deletion: null }); } }
  const ptpMap = await loadRelevantPtp(fakeDb({ ncci_ptp: ptpRows }), new Set(claimsExtract.map((c: any) => String(c.hcpcs || ""))));
  const inputs: any = {
    items: await loadCdm("01_charge_master.csv"), usageByCode: loadRu("02_revenue_usage.csv"), formularyByCode: loadFormulary("03_formulary.csv"),
    claimLines: [], claimsExtract, itemMaster: loadItemMaster("05_item_master.csv"), peerRows: loadPeers(), ptpMap,
    proClaims: loadClaims("04b_claims_professional.csv", SALT), ipClaims: loadClaims("04c_claims_inpatient_bh.csv", SALT),
    encounters: loadInput("09_encounter_charge_log.csv", (h) => encounterLogMapper(h, { salt: SALT })), pbdSites: loadInput("10_pbd_site_inventory.csv", pbdSitesMapper),
    contracts: loadInput("11_payer_contract_terms.csv", contractTermsMapper), ccr: loadInput("12_cost_report_ccr.csv", costReportCcrMapper),
  };
  console.log(`inputs: pro ${inputs.proClaims.length}, ip ${inputs.ipClaims.length}, encounters ${inputs.encounters.length}, sites ${inputs.pbdSites.length}, contracts ${inputs.contracts.length}, ccr ${inputs.ccr.length}; facility claims with a patient key ${claimsExtract.filter((c: any) => c.patient_key).length}`);
  const t0 = Date.now();
  // HY-11 as-of date 2026-12-31 (Greg: run the sample with the as-of date set, otherwise the file goes stale in 2027).
  const res = runEngine(inputs, { tier: "full", facilityType: "short_term_acute", setupFacts: ALL_FACTS, reviewDate: REVIEW_DATE, gpci: TEST_GPCI as any, glDepartments: loadGl("06_gl_departments.csv"), thresholds: thresholdsFrom({ priceAsOfDate: "2026-12-31" }) });
  const findings: EngineFinding[] = res.findings;
  if (process.env.TRACE) {
    const it = inputs.items.find((i: any) => i.procedure_number === process.env.TRACE);
    console.log("TRACE item", it?.id, it?.hcpcs_cpt_code);
    const { runReferenceRules } = require("@/lib/cdm-reference-rules");
    const { getReference } = require("@/lib/cms-reference");
    console.log(" ref:", JSON.stringify(getReference(it?.hcpcs_cpt_code)), " alone:", runReferenceRules([it]).map((r: any) => r.rule_id).join(", "));
    console.log(" raw results:", (res.ruleResultsAll as any[]).filter((r) => r.charge_item_id === it?.id).map((r) => r.rule_id).join(", "));
    console.log(" findings:", findings.filter((f) => f.result.charge_item_id === it?.id).map((f) => f.rule_id).join(", "));
  }
  console.log(`engine: ${inputs.items.length} CDM lines, ${claimsExtract.length} claim lines -> ${findings.length} findings in ${Math.round((Date.now() - t0) / 1000)}s`);

  if (process.env.RULECOUNTS) {
    const m: Record<string, number> = {}; for (const f of findings) m[f.rule_id] = (m[f.rule_id] || 0) + 1;
    console.log(Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join("  "));
  }
  if (process.env.DUMP) {
    for (const f of findings.filter((f) => new RegExp(process.env.DUMP!).test(f.rule_id)).slice(0, Number(process.env.DUMPN || 12)))
      console.log(f.rule_id, "|", f.charge_code, "|", f.result.charge_item_id, "|", (f.result.title || "").slice(0, 90), "|", f.report_tab);
  }
  // ── Index what Converge flagged ──
  // Greg's register was renumbered after Converge's copy (his #9 is Bilateral, Converge's #9 is SI=A), so
  // plants are matched on the report tab name (numbers stripped) and on the line (charge code) or, for
  // claims-built plants, the HCPCS: Converge ties a claims finding to the CDM line it resolves for the code.
  const itemById = new Map<string, any>(inputs.items.map((i: any) => [String(i.id), i]));
  const tabOfF = (f: EngineFinding) => tabWords((GREG_RULES[gregRefFor(f.rule_id, f.result.category) || ""]?.tab) || f.report_tab || "");
  const codeOf = (f: EngineFinding) => norm(f.charge_code || itemById.get(String(f.result.charge_item_id))?.procedure_number || (f.result as any).payload?.charge_code || "");
  const hcpcsOf = (f: EngineFinding) => norm(itemById.get(String(f.result.charge_item_id))?.hcpcs_cpt_code || (f.result as any).hcpcs || "").toUpperCase();
  const byCode = new Map<string, EngineFinding[]>();
  const byTab = new Map<string, EngineFinding[]>();
  for (const f of findings) {
    const code = codeOf(f);
    if (code) byCode.set(code, [...(byCode.get(code) || []), f]);
    const t = tabOfF(f);
    byTab.set(t, [...(byTab.get(t) || []), f]);
  }
  // Tab names drift between register versions ("Blood Companions" vs "Blood Companion Charges",
  // "ED Level Mix" vs "ED Level Distribution"): a tab matches when most of Greg's words appear in ours.
  const STEM = (w: string) => w.replace(/(ies)$/, "y").replace(/(es|s)$/, "").replace(/^distribution$/, "mix").replace(/^charge$/, "");
  const toks = (t: string) => new Set(t.split(" ").map(STEM).filter((w) => w && w.length > 1));
  const tabMatch = (his: string, ours: string) => { const a = toks(his), b = toks(ours); if (!a.size) return false; let n = 0; for (const w of a) if (b.has(w)) n++; return n / a.size >= 0.75; };
  const ourTabs = [...byTab.keys()];
  const findOnTab = (rule: string, t: string) => {
    if (!rule.startsWith("#")) { const byRef = findings.filter((f) => (gregRefFor(f.rule_id, f.result.category) || "") === rule); if (byRef.length) return byRef; }
    return ourTabs.filter((o) => tabMatch(t, o)).flatMap((o) => byTab.get(o) || []);
  };
  const haveRule = (tab: string, rule = "") => (!rule.startsWith("#") && !!GREG_RULES[rule]) || Object.values(GREG_RULES).some((g: any) => tabMatch(tab, tabWords(g.tab)));

  // ── Score the planted problems ──
  type Score = { code: string; rule: string; tab: string; basis: string; what: string; result: string; got: string; where?: string; hits?: EngineFinding[] };
  const scored: Score[] = [];
  for (const p of plants) {
    const code = p["Charge code"], rule = p["Register rule"], tab = p["Report tab"], t = tabWords(tab), hc = norm(p["CPT/HCPCS"]).toUpperCase();
    const claimsBased = /claim|r&u|encounter|levels/i.test(p["Basis"]);
    const onTab = findOnTab(rule, t);
    let result = "", got = "";
    let noKeyHits: EngineFinding[] | undefined;
    const onLine = onTab.filter((f) => code && codeOf(f) === code);
    const onCode = onTab.filter((f) => hc && hcpcsOf(f) === hc);
    // Not-tied findings name their codes in the payload (TH-1 missing codes, NT-1 code).
    const hcs = hc.split(/[,\s]+/).filter(Boolean);
    const onPayload = !code && hcs.length ? onTab.filter((f) => { const p: any = (f.result as any).payload || {}; const named = [...(p.missing || []), p.hcpcs].filter(Boolean).map((x: any) => String(x).toUpperCase()); return hcs.every((h) => named.includes(h)); }) : [];
    // List plants ("(list on the NT Expected Flags tab)"): compare the codes Converge flagged with his expected list.
    const listTab = /^\(list on the (.+) tab\)$/i.exec(norm(p["CPT/HCPCS"]))?.[1];
    if (listTab) {
      const rows = await sheetRows(KEY, listTab);
      const hh = rows[0]?.map(norm) || [];
      const want = new Set(rows.slice(1).filter((r) => /^Yes/.test(norm(r[hh.indexOf("Expected flag")]))).map((r) => norm(r[0]).toUpperCase()));
      const flagged = new Set(onTab.map((f) => String(((f.result as any).payload || {}).hcpcs || "").toUpperCase()).filter(Boolean));
      const hit = [...want].filter((h) => flagged.has(h));
      const missedCodes = [...want].filter((h) => !flagged.has(h));
      result = hit.length >= want.size * 0.95 ? "Caught" : "Missed: rule built, did not fire here";
      got = `${hit.length} of ${want.size} listed codes flagged${missedCodes.length ? `; not flagged: ${missedCodes.slice(0, 12).join(", ")}` : ""}`;
    }
    else if (onPayload.length) { result = "Caught"; got = [...new Set(onPayload.map((f) => f.rule_id))].join(", "); }
    else if (onLine.length) { result = "Caught"; got = [...new Set(onLine.map((f) => f.rule_id))].join(", "); }
    else if (claimsBased && onCode.length) { result = "Caught (same HCPCS, another CDM line)"; got = [...new Set(onCode.map((f) => `${f.rule_id}@${codeOf(f)}`))].slice(0, 4).join(", "); }
    else if (!code && (!hc || /^[A-Z0-9]{5}\s*-\s*[A-Z0-9]{5}$/.test(hc)) && onTab.length) { result = "Rule fired (no line key)"; got = `${onTab.length} findings`; noKeyHits = onTab; }
    else if (!haveRule(t, rule)) { result = "Missed: rule not built"; }
    else if (code && byCode.get(code)?.length) { result = "Missed: line flagged by other rules"; got = [...new Set(byCode.get(code)!.map((f) => `${f.rule_id}→${tabOfF(f)}`))].slice(0, 5).join("; "); }
    else { result = "Missed: rule built, did not fire here"; got = onTab.length ? `${onTab.length} findings elsewhere` : "rule fired nowhere"; }
    // A plant the sample cannot support (no price date, no follow-on baseline) shows as blocked with the reason.
    if (/^Missed/.test(result)) {
      const blk = (res.blockedRules || []).find((x: any) => x.rule === rule || (x.engine_ids || []).some((id: string) => (gregRuleFor(id, null)?.reg || gregRefFor(id, null)) === rule));
      if (blk) { result = "Blocked with reason (expected)"; got = blk.what; }
    }
    scored.push({ code, rule, tab, basis: p["Basis"], what: p["What should be flagged"], result, got, where: p["Where to find it"], hits: noKeyHits });
  }
  const cleanHits = clean.map((c) => ({ ...c, flagged: (byCode.get(c.code) || []).map((f) => f.rule_id) })).filter((c) => c.flagged.length);

  // ── Summary ──
  const tally = (s: Score[]) => s.reduce((m: Record<string, number>, x) => ((m[x.result] = (m[x.result] || 0) + 1), m), {});
  const perRule = new Map<string, { n: number; caught: number; built: boolean; tab: string }>();
  for (const s of scored) {
    const e = perRule.get(s.rule) || { n: 0, caught: 0, built: haveRule(tabWords(s.tab), s.rule), tab: s.tab };
    e.n++; if (/^Caught|^Rule fired|^Blocked/.test(s.result)) e.caught++;
    perRule.set(s.rule, e);
  }
  const caught = scored.filter((s) => /^Caught|^Rule fired/.test(s.result)).length;
  const blockedN = scored.filter((s) => /^Blocked/.test(s.result)).length;
  console.log("\nPlanted problems:", scored.length, "caught:", caught, "blocked with reason:", blockedN, tally(scored));
  console.log("Clean lines flagged (false positives):", cleanHits.length, "of", clean.length);
  console.log("Rules in the key:", perRule.size, " built in Converge:", [...perRule.values()].filter((e) => e.built).length);
  const rulesNotBuilt = [...perRule.entries()].filter(([, e]) => !e.built).map(([r, e]) => `${r} (${e.n})`);
  console.log("Not built:", rulesNotBuilt.join(", "));
  const builtMissing = [...perRule.entries()].filter(([, e]) => e.built && e.caught < e.n).map(([r, e]) => `${r} ${e.caught}/${e.n}`);
  console.log("Built, missing plants:", builtMissing.join(", "));

  // ── Write the gap report ──
  const outDir = DIR;
  fs.writeFileSync(path.join(outDir, "converge_score.json"), JSON.stringify({ scored: scored.map(({ hits, ...x }) => x), cleanHits, perRule: Object.fromEntries(perRule), totalFindings: findings.length }, null, 2));
  const wb = new ExcelJS.Workbook();
  const head = (ws: any, cols: [string, number][]) => { ws.columns = cols.map(([h, w]) => ({ header: h, width: w })); ws.getRow(1).font = { bold: true }; };
  const s1 = wb.addWorksheet("By rule");
  head(s1, [["Register rule", 14], ["Report tab", 40], ["Built in Converge", 16], ["Planted", 10], ["Caught", 10]]);
  for (const [r, e] of [...perRule.entries()].sort((a, b) => Number(a[1].built) - Number(b[1].built) || a[0].localeCompare(b[0]))) s1.addRow([r, e.tab, e.built ? "Yes" : "No", e.n, e.caught]);
  const s2 = wb.addWorksheet("Planted problems");
  head(s2, [["Charge code", 14], ["Register rule", 12], ["Report tab", 34], ["Basis", 22], ["What should be flagged", 50], ["Result", 30], ["Converge flagged", 50]]);
  for (const s of scored) s2.addRow([s.code, s.rule, s.tab, s.basis, s.what, s.result, s.got]);
  const s3 = wb.addWorksheet("Clean lines flagged");
  head(s3, [["Charge code", 14], ["Description", 40], ["HCPCS", 10], ["Converge rules", 50]]);
  for (const c of cleanHits) s3.addRow([c.code, c.desc, c.hcpcs, c.flagged.join(", ")]);
  await wb.xlsx.writeFile(path.join(outDir, "Converge_vs_answer_key.xlsx"));

  // ── Findings list for the register owner (every finding, register-keyed, with its evidence) ──
  const fl = new ExcelJS.Workbook();
  const f1 = fl.addWorksheet("Findings");
  head(f1, [["Register rule", 12], ["Report tab", 34], ["Charge code", 14], ["HCPCS", 10], ["Engine check", 18], ["Finding", 70], ["Why it was flagged", 90], ["Threshold used", 50], ["Dollars", 12], ["Amount", 12], ["Source", 40], ["Lines that triggered it", 14], ["Lines (claim / line, waste amount)", 70], ["Client status", 14]]);
  // The lines a finding rests on, as the drawer shows them: claim / line, with the JW-1 waste amount where the
  // formulary gives the vial size; CDM and side-file references by charge code.
  const linesText = (f: EngineFinding): string => {
    const sl: any = f.source_lines;
    if (!sl?.refs?.length) return "";
    const refs = (sl.refs as any[]).map((r) => r.claim_id ? `${r.claim_id}${r.line && r.line !== r.claim_id ? ` / ${r.line}` : ""}${r.detail ? ` (${r.detail})` : ""}` : r.charge_code ? `${r.src === "cdm" ? "CDM" : String(r.src).replace(/_/g, " ")} ${r.charge_code}${r.detail ? ` (${r.detail})` : ""}` : r.detail || "").filter(Boolean);
    return refs.slice(0, 12).join("; ") + (sl.total > refs.length ? `; ... (${sl.total} in all)` : "");
  };
  const countText = (f: EngineFinding) => { const sl: any = f.source_lines; if (!sl?.total) return ""; return sl.unit === "claims" ? `${sl.total} claim${sl.total === 1 ? "" : "s"}${sl.lines && sl.lines !== sl.total ? ` (${sl.lines} lines)` : ""}` : sl.total; };
  const fsorted = [...findings].sort((a, b) => String(a.register_id || "").localeCompare(String(b.register_id || "")) || String(a.charge_code || "").localeCompare(String(b.charge_code || "")));
  for (const f of fsorted) f1.addRow([f.register_id || "", f.report_tab, f.charge_code || "", hcpcsOf(f), f.rule_id, f.result.title, f.result.description || "", f.threshold_used || "", f.dollar_basis, f.gross_scope ?? "", f.authority || "", countText(f), linesText(f), f.client_status]);
  f1.autoFilter = { from: "A1", to: "N1" }; f1.views = [{ state: "frozen", ySplit: 1 }];
  const f2 = fl.addWorksheet("Plants not flagged");
  head(f2, [["Charge code", 14], ["Register rule", 12], ["Report tab", 34], ["What should be flagged", 50], ["Result", 30], ["Converge flagged instead", 60]]);
  for (const s of scored.filter((x) => !/^Caught|^Rule fired/.test(x.result))) f2.addRow([s.code, s.rule, s.tab, s.what, s.result, s.got]);
  const f3 = fl.addWorksheet("Blocked rules");
  head(f3, [["Register rule", 12], ["Why it is blocked", 100], ["Owner", 26]]);
  for (const b of res.blockedRules || []) f3.addRow([b.rule, b.what, b.owner]);
  // The IDs behind the rules that fired with no line key (professional and level rules): provider,
  // claim, patient or department keys named in the finding and its evidence.
  const idsOf = (f: EngineFinding): string => {
    const ids = new Set<string>();
    const pl: any = (f.result as any).payload || {};
    const walk = (o: any, depth = 0) => {
      if (!o || depth > 3) return;
      if (Array.isArray(o)) { for (const x of o.slice(0, 40)) walk(x, depth + 1); return; }
      if (typeof o !== "object") return;
      for (const [k, v] of Object.entries(o)) {
        if (v == null || v === "") continue;
        if (/^(provider|provider_id|rendering|rendering_provider|npi|claim_id|claim|claims|patient|patient_id|patient_key|department|dept|site)$/i.test(k) && (typeof v === "string" || typeof v === "number")) ids.add(`${k}: ${v}`);
        else if (/claim_ids|claims|providers|patients/i.test(k) && Array.isArray(v)) for (const x of v.slice(0, 200)) if (typeof x === "string" || typeof x === "number") ids.add(String(x));
        else if (typeof v === "object") walk(v, depth + 1);
      }
    };
    walk(pl);
    for (const r of ((f.source_lines as any)?.refs || []) as any[]) if (r.claim_id) ids.add(String(r.claim_id));
    const txt = `${f.result.title} ${f.result.description}`;
    for (const m of txt.match(/\b(?:FP|FC|PC|IP|BH|PR|PV|NPI)[A-Z]?\d{4,}\b/g) || []) ids.add(m);
    return [...ids].slice(0, 200).join(", ");
  };
  const f4 = fl.addWorksheet("No line key IDs");
  head(f4, [["Register rule", 12], ["Converge finding", 70], ["Engine check", 20], ["IDs flagged (provider, claim or department)", 90], ["Planted on this rule (answer key: what, where)", 90]]);
  const seenF = new Set<EngineFinding>();
  const nk = scored.filter((x) => x.result === "Rule fired (no line key)");
  for (const s of nk) for (const f of s.hits || []) {
    if (seenF.has(f)) continue; seenF.add(f);
    const plantsHere = nk.filter((x) => (x.hits || []).includes(f)).map((x) => `${x.what} (${x.where || "see key"})`);
    f4.addRow([s.rule, f.result.title, f.rule_id, idsOf(f), [...new Set(plantsHere)].join(" | ")]);
  }
  f4.views = [{ state: "frozen", ySplit: 1 }];
  await fl.xlsx.writeFile(path.join(outDir, "Converge_findings_list_324_sample.xlsx"));
  // Counts the register owner asked for.
  const reg15 = findings.filter((f) => f.register_id === "#15");
  console.log(`#15 findings: ${reg15.length} (${new Set(reg15.map((f) => f.charge_code || f.result.charge_item_id)).size} lines); by check: ${Object.entries(reg15.reduce((m: Record<string, number>, f) => ((m[f.rule_id] = (m[f.rule_id] || 0) + 1), m), {})).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  for (const f of findings.filter((f) => f.register_id === "JW-1")) console.log(`JW-1 ${f.rule_id} ${hcpcsOf(f)}: lines that triggered it ${(f.source_lines as any)?.total} [${((f.source_lines as any)?.refs || []).map((r: any) => `${r.claim_id}/${r.line}${r.detail ? ` (${r.detail})` : ""}`).join("; ")}]`);
  const hy11 = findings.filter((f) => f.rule_id === "HY-11");
  console.log(`HY-11 findings: ${hy11.length} [${hy11.map((f) => `${f.charge_code}: ${f.result.title}`).join("; ")}]`);
  console.log("J3010 (fentanyl control) findings:", findings.filter((f) => hcpcsOf(f) === "J3010").map((f) => `${f.rule_id}@${f.charge_code}`).join(", ") || "none");
  for (const c of ["FC700810", "FC700811", "FC700812", "FC700813"]) { const n = findings.filter((f) => f.register_id === "JW-1" && ((f.source_lines as any)?.refs || []).some((r: any) => r.claim_id === c)).length; if (n) console.log(`JW-1 flags control claim ${c}`); }
  const noKey = scored.filter((x) => x.result === "Rule fired (no line key)");
  console.log(`No line key: ${noKey.length} plants, ${noKey.reduce((n, x) => n + (x.hits?.length || 0), 0)} findings listed in "No line key IDs"`);
  // ── Client report + correction list (the client deliverable, from the same run) ──
  {
    const { buildClientReport, buildCorrectionListXlsx } = require("@/lib/client-report");
    const { buildClientReportDocx } = require("@/lib/client-report-docx");
    const rf = findings.map((f) => ({ rule_id: f.rule_id, category: f.result.category, register_id: f.register_id ?? null, title: f.result.title, description: f.result.description, recommendation: f.result.recommendation,
      charge_item_id: f.charge_item_id || null, charge_code: f.charge_code ?? null, severity: f.result.severity, level: f.level, client_status: f.client_status, dollar_basis: f.dollar_basis ?? null, gross_scope: f.gross_scope ?? null, financial_impact: f.result.financial_impact ?? null, source_lines: f.source_lines as any }));
    const claimBilled = new Map<string, number>((inputs.claimsExtract as any[]).map((c) => [`${String(c.claim_id).trim()}|${String(c.line_control ?? "").trim()}`, Number(c.billed_amount) || 0]));
    const rep = buildClientReport({ findings: rf, items: inputs.items, glRows: loadGl("06_gl_departments.csv"), claimBilled, blockedForClaims: (res.blockedRules || []).map((b: any) => ({ rule: b.rule, what: b.what })), thresholds: thresholdsFrom({ priceAsOfDate: "2026-12-31" }), clientName: "Converge Test Hospital (synthetic sample)", date: "2026-12-28" });
    const repDir = process.env.REPORT_DIR || outDir;
    fs.mkdirSync(repDir, { recursive: true });
    fs.writeFileSync(path.join(repDir, "Chargemaster_Review_Report.docx"), Buffer.from(await buildClientReportDocx(rep)));
    fs.writeFileSync(path.join(repDir, "Correction_List.xlsx"), Buffer.from(await buildCorrectionListXlsx(rep)));
    console.log(`Client report: ${rep.clientFindings} client findings on ${rep.clientCodes} codes (internal ${rep.internalFindings}, excluded ${rep.excludedFindings}); proven $${Math.round(rep.proven)}, estimated $${Math.round(rep.estimated)}; ${rep.groups.length} groups; claims findings ${rep.claimsFindings}; departments ${rep.departmentCount}`);
    for (const c of rep.categories) console.log(`  ${c.category}: ${c.findings} findings, ${c.codes} codes, proven ${Math.round(c.proven)}, est ${Math.round(c.estimated)}`);
    for (const g of rep.top) console.log(`  P${g.priority} ${g.name} [${g.key}] ${g.findings} ${g.dollars ? `$${Math.round(g.dollars)} ${g.dollarType}` : "count only"} risk ${g.risk} | ${g.action}`);
    if (process.env.RISK) for (const g of rep.groups.filter((g: any) => !g.dollars).slice(0, 25)) console.log(`   r ${g.priority} ${g.key} ${g.name} n=${g.findings} risk=${g.risk} levels=${[...new Set(rf.filter((f) => (f.register_id || "") === g.key && f.client_status !== "internal_only").map((f) => `${f.level}/${f.severity}`))].join(",")}`);
    console.log(`  overlap kept out of totals: $${Math.round(rep.overlapDollars)}`);
    console.log(`  next: ${rep.nextSteps.map((x: any) => `${x.key}${x.proposed ? "*" : x.applies ? "+" : ""} (${x.because})`).join("; ")}`);
  }
  console.log("\nWrote Converge_vs_answer_key.xlsx and converge_score.json");
})();
