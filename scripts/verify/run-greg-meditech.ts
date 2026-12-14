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
import { gregRefFor, GREG_RULES, reportTabFor } from "@/lib/greg-model";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { loadReferenceFromDb, resetReferenceCache } from "@/lib/cms-reference";
import { loadRelevantPtp } from "@/lib/ncci";
import { loadCdm, loadRu, loadFormulary, loadClaims, loadItemMaster, loadGl, loadPeers, fakeDb } from "./golden-load";

const DIR = process.env.GOLDEN_DIR || "/sessions/hopeful-wonderful-mayer/mnt/Converge/greg-meditech-test";
const KEY = path.join(DIR, "Converge_test_sample_-_Brazzel_expected_results.xlsx");
const REVIEW_DATE = new Date("2026-12-10");
const ALL_FACTS = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the test"]));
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
    const o = overlay[h] || (overlay[h] = {});
    if (norm(r[6])) o.si = norm(r[6]);
    if (norm(r[7])) o.term_date = norm(r[7]);
    if (norm(r[8])) o.clfs = norm(r[8]);
    if (norm(r[9])) o.mue = Number(r[9]);
    if (norm(r[10])) o.mc_fee = norm(r[10]);
  }
  const refRows = Object.keys(seed).map((h) => ({ hcpcs: h, ...seed[h], ...(overlay[h] || {}) }));
  for (const h of Object.keys(overlay)) if (!seed[h]) refRows.push({ hcpcs: h, ...overlay[h] });
  resetReferenceCache();
  await loadReferenceFromDb(fakeDb({ cms_reference: refRows }));

  // ── Inputs (same loaders as the golden harness) ──
  const claimsExtract = loadClaims("04_claims_extract.csv");
  const ptpMap = await loadRelevantPtp(fakeDb({ ncci_ptp: [] }), new Set(claimsExtract.map((c: any) => String(c.hcpcs || ""))));
  const inputs: any = {
    items: await loadCdm("01_charge_master.csv"), usageByCode: loadRu("02_revenue_usage.csv"), formularyByCode: loadFormulary("03_formulary.csv"),
    claimLines: [], claimsExtract, itemMaster: loadItemMaster("05_item_master.csv"), peerRows: loadPeers(), ptpMap,
  };
  const t0 = Date.now();
  const res = runEngine(inputs, { tier: "full", facilityType: "short_term_acute", setupFacts: ALL_FACTS, reviewDate: REVIEW_DATE, glDepartments: loadGl("06_gl_departments.csv") });
  const findings: EngineFinding[] = res.findings;
  console.log(`engine: ${inputs.items.length} CDM lines, ${claimsExtract.length} claim lines -> ${findings.length} findings in ${Math.round((Date.now() - t0) / 1000)}s`);

  if (process.env.RULECOUNTS) {
    const m: Record<string, number> = {}; for (const f of findings) m[f.rule_id] = (m[f.rule_id] || 0) + 1;
    console.log(Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join("  "));
  }
  if (process.env.DUMP) {
    for (const f of findings.filter((f) => new RegExp(process.env.DUMP!).test(f.rule_id)).slice(0, 12))
      console.log(f.rule_id, "|", f.charge_code, "|", f.result.charge_item_id, "|", (f.result.title || "").slice(0, 90), "|", f.report_tab);
  }
  // ── Index what Converge flagged ──
  // Greg's register was renumbered after Converge's copy (his #9 is Bilateral, Converge's #9 is SI=A), so
  // plants are matched on the report tab name (numbers stripped) and on the line (charge code) or, for
  // claims-built plants, the HCPCS: Converge ties a claims finding to the CDM line it resolves for the code.
  const itemById = new Map<string, any>(inputs.items.map((i: any) => [String(i.id), i]));
  const tabOfF = (f: EngineFinding) => tabWords((GREG_RULES[gregRefFor(f.rule_id, f.result.category) || ""]?.tab) || f.report_tab || "");
  const codeOf = (f: EngineFinding) => norm(f.charge_code || itemById.get(String(f.result.charge_item_id))?.procedure_number || "");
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
  type Score = { code: string; rule: string; tab: string; basis: string; what: string; result: string; got: string };
  const scored: Score[] = [];
  for (const p of plants) {
    const code = p["Charge code"], rule = p["Register rule"], tab = p["Report tab"], t = tabWords(tab), hc = norm(p["CPT/HCPCS"]).toUpperCase();
    const claimsBased = /claim|r&u|encounter|levels/i.test(p["Basis"]);
    const onTab = findOnTab(rule, t);
    let result = "", got = "";
    const onLine = onTab.filter((f) => code && codeOf(f) === code);
    const onCode = onTab.filter((f) => hc && hcpcsOf(f) === hc);
    if (onLine.length) { result = "Caught"; got = [...new Set(onLine.map((f) => f.rule_id))].join(", "); }
    else if (claimsBased && onCode.length) { result = "Caught (same HCPCS, another CDM line)"; got = [...new Set(onCode.map((f) => `${f.rule_id}@${codeOf(f)}`))].slice(0, 4).join(", "); }
    else if (!code && !hc && onTab.length) { result = "Rule fired (no line key)"; got = `${onTab.length} findings`; }
    else if (!haveRule(t, rule)) { result = "Missed: rule not built"; }
    else if (code && byCode.get(code)?.length) { result = "Missed: line flagged by other rules"; got = [...new Set(byCode.get(code)!.map((f) => `${f.rule_id}→${tabOfF(f)}`))].slice(0, 5).join("; "); }
    else { result = "Missed: rule built, did not fire here"; got = onTab.length ? `${onTab.length} findings elsewhere` : "rule fired nowhere"; }
    scored.push({ code, rule, tab, basis: p["Basis"], what: p["What should be flagged"], result, got });
  }
  const cleanHits = clean.map((c) => ({ ...c, flagged: (byCode.get(c.code) || []).map((f) => f.rule_id) })).filter((c) => c.flagged.length);

  // ── Summary ──
  const tally = (s: Score[]) => s.reduce((m: Record<string, number>, x) => ((m[x.result] = (m[x.result] || 0) + 1), m), {});
  const perRule = new Map<string, { n: number; caught: number; built: boolean; tab: string }>();
  for (const s of scored) {
    const e = perRule.get(s.rule) || { n: 0, caught: 0, built: haveRule(tabWords(s.tab), s.rule), tab: s.tab };
    e.n++; if (/^Caught|^Rule fired/.test(s.result)) e.caught++;
    perRule.set(s.rule, e);
  }
  const caught = scored.filter((s) => /^Caught|^Rule fired/.test(s.result)).length;
  console.log("\nPlanted problems:", scored.length, "caught:", caught, tally(scored));
  console.log("Clean lines flagged (false positives):", cleanHits.length, "of", clean.length);
  console.log("Rules in the key:", perRule.size, " built in Converge:", [...perRule.values()].filter((e) => e.built).length);
  const rulesNotBuilt = [...perRule.entries()].filter(([, e]) => !e.built).map(([r, e]) => `${r} (${e.n})`);
  console.log("Not built:", rulesNotBuilt.join(", "));
  const builtMissing = [...perRule.entries()].filter(([, e]) => e.built && e.caught < e.n).map(([r, e]) => `${r} ${e.caught}/${e.n}`);
  console.log("Built, missing plants:", builtMissing.join(", "));

  // ── Write the gap report ──
  const outDir = DIR;
  fs.writeFileSync(path.join(outDir, "converge_score.json"), JSON.stringify({ scored, cleanHits, perRule: Object.fromEntries(perRule), totalFindings: findings.length }, null, 2));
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
  console.log("\nWrote Converge_vs_answer_key.xlsx and converge_score.json");
})();
