/* Outputs harness: builds every deliverable from the golden data and checks it.
 *
 *   Client workbook (Start Here + department tabs + Open Items): sheet set,
 *     protection, unlocked + shaded YOUR ANSWER / Status cells, Status dropdown,
 *     hidden Row ID / Row Key columns, frozen headers, owner links, title block,
 *     client-output check, round trip (edit in Excel -> parse -> resolve), and
 *     the per-department workbook still parsing to the same rows.
 *   Internal report: Executive Summary ties to buildOpportunity, the report-tab
 *     reconciliation (formula results read back from the file) equals the
 *     headline, every finding sits on exactly one tab, master tab last.
 *   Decide: narrative (docx) and deck (pptx) generate, contain the headline
 *     numbers, the action list and the placeholder note, carry a native chart
 *     (deck), and never contain rule numbers or internal-only fields.
 *
 * Compile: node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 * Run:     cd .verify-dist && node -r ./_alias.js scripts/verify/run-outputs.js
 * Sample files are written to .verify-dist/outputs-sample/ for a manual look.
 */
import * as fs from "fs";
import * as path from "path";
import { runEngine, type EngineFinding } from "@/lib/scan-engine";
import { DEPARTMENTS } from "@/lib/greg-model";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { buildOpportunity, isClientFacing, type OppFinding } from "@/lib/opportunity";
import {
  ALL_DEPTS, STATUS_CHOICES, buildClientWorkbook, buildDepartmentWorkbook, deptForSheet, hasClientViolation,
  lineStatusFrom, parseReturnedWorkbook, resolveWorkbookRows, sheetName, type WbOpenItem,
} from "@/lib/workbook-builder";
import { ExcelJS, readWorkbook } from "@/lib/sheet";
import { buildInternalReport, MASTER_TAB, tabOf } from "@/lib/decide/internal-report";
import { buildStartHereWorkbook } from "@/lib/workbook-builder";
import { buildDecideModel, modelTexts, usd } from "@/lib/decide/model";
import { buildNarrativeDocx } from "@/lib/decide/narrative";
import { buildDeckPptx } from "@/lib/decide/deck";
import { loadInputs, fakeDb } from "./golden-load";

// engagement-data pulls next/headers through active-org; stub it for Node.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require("module");
const origLoad = Module._load;
Module._load = function (req: string, ...rest: any[]) { if (req === "next/headers") return { cookies: () => ({ get: () => undefined }) }; return origLoad.call(this, req, ...rest); };
const { departmentContents } = require("@/lib/engagement-data");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const AdmZip = require("adm-zip");

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => {
  if (cond) { pass++; if (process.env.VERBOSE) console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 500) : ""}`); }
};
const RULE_ID_RE = /\b(CC\d*\.[a-z_]+|NCCI\.(ptp|mue)|DEN\.\d+|PT\.(missing|drg|unpriced))\b|(^|\s)#\d+\b/;
const INTERNAL_MARKS = ["OVR_EFFORT_MARK", "OVR_DAYS_MARK", "OVR_DEPS_MARK", "Days to cash", "Dependencies"];
const OUT = path.join(process.cwd(), "outputs-sample");
const cellStr = (c: ExcelJS.Cell) => { const v: any = c.value; return v == null ? "" : typeof v === "object" && "result" in v ? String(v.result ?? "") : typeof v === "object" && "richText" in v ? v.richText.map((r: any) => r.text).join("") : String(v); };
const xmlText = (xml: string) => xml.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\s+/g, " ");

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const full = await loadInputs({ cdm: "01_charge_master.csv" });
  // Unanswered setup questions: some rules are blocked, so there are open items.
  const eng = runEngine(full, { tier: "full", facilityType: "short_term_acute", setupFacts: {}, reviewDate: new Date("2026-10-01") });
  const rows: (OppFinding & Record<string, any>)[] = eng.findings.map((f: EngineFinding, i: number) => ({
    id: `F${i}`, rule_id: f.rule_id, category: f.result.category, title: f.result.title, description: f.result.description, recommendation: f.result.recommendation,
    client_issue: f.client_issue, client_change: f.client_change, owner_dept: f.owner_dept, level: f.level, net_realizable: f.net_realizable, gross_scope: f.gross_scope,
    financial_impact: f.result.financial_impact ?? null, confidence: f.confidence, cadence: f.cadence, client_status: f.client_status, line_tied: f.line_tied,
    charge_item_id: f.charge_item_id, charge_code: f.charge_code, basis: f.basis, report_tab: f.report_tab,
    question: null, question_level: null, suggested_answerer: null, answer: null, hospital_note: null,
    source_lines: f.source_lines, ref_vintage: f.ref_vintage,
  }));
  // The golden run pins no reference versions; give the rows one, as a live run would.
  for (const r of rows) if (!r.ref_vintage) r.ref_vintage = { mpfs: "Jul 2026", addendum_b: "2026 April" };
  // A one-time recovery and an analyst question, so every path is exercised.
  const dollar = rows.find((r) => r.level === "$" && isClientFacing(r))!;
  rows.push({ ...dollar, id: "ONE", cadence: "one_time", net_realizable: 1000, gross_scope: 2500 });
  const pq = rows.find((r) => r.owner_dept === "Pharmacy" && isClientFacing(r))!;
  pq.question = "Is the NDC on the formulary the one you stock?"; pq.suggested_answerer = "Pharmacy buyer";
  // Internal-only fields on an action must never reach a client file.
  const override = { [dollar.rule_id || ""]: { effort: "OVR_EFFORT_MARK", days: "OVR_DAYS_MARK", deps: "OVR_DEPS_MARK" } };
  const opp = buildOpportunity(rows, { overrides: override });

  const items = full.items;
  const usage = [...full.usageByCode.values()].map((u: any) => ({ ...u, audit_id: "A1" }));
  const admin = fakeDb({ charge_items: items, charge_usage: usage });
  const blocked = eng.blockedRules.map((b: any) => ({ rule: b.rule, what: b.what, question_id: b.question_id, owner: b.owner }));
  const asks: Record<string, string> = {};
  if (blocked[0]) asks[blocked[0].question_id] = "Pharmacy";
  if (blocked[1] && blocked[1].question_id !== blocked[0].question_id) asks[blocked[1].question_id] = "Chargemaster / Finance";
  const ctx = { userId: "u", orgId: "o", isOwner: true, locked: false, settings: {}, audit: { id: "A1", metadata: { setup_facts: {}, blocked_rules: blocked, open_item_asks: asks } } };
  const meta = { clientName: "Golden Valley Medical Center", engagement: "Phase 0 · Full Diagnostic", preparedOn: "2026-12-01", dataPeriod: "Jan 2025 to Dec 2025" };

  // ── (1) Client workbook ──
  console.log("\n(1) Client workbook");
  const departments: { department: string; questions: any[]; lines: any[] }[] = [];
  const perDept: Record<string, any> = {};
  for (const d of DEPARTMENTS) {
    const c = await departmentContents(admin, ctx, rows, d);
    if (!c.findings.length) continue;
    perDept[d] = c;
    departments.push({ department: d, questions: c.questions, lines: c.lines });
  }
  const openItems: WbOpenItem[] = Object.entries(asks).map(([qid, dept]) => {
    const q = SETUP_QUESTIONS.find((x) => x.id === qid)!;
    return { qid, question: q.question, why: q.why, answer: "", dept };
  });
  const cw = await buildClientWorkbook({ clientName: meta.clientName, marker: `A1|${ALL_DEPTS}`, actions: opp.actions, departments, openItems, meta });
  fs.writeFileSync(path.join(OUT, "client_workbook.xlsx"), cw.buffer);
  check("client-output check passes", cw.violations.length === 0, cw.violations.slice(0, 3));
  const expectTabs = ["Start Here", ...departments.map((d) => sheetName(d.department)), "Open Items"];
  check("tabs: Start Here + one per department with a qualifying finding + Open Items", JSON.stringify(cw.tabs) === JSON.stringify(expectTabs), cw.tabs);
  check("no department tab without a qualifying finding", departments.every((d) => d.questions.length + d.lines.length > 0));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(cw.buffer as any);
  check("file properties carry the marker", wb.subject === `A1|${ALL_DEPTS}`, wb.subject);
  for (const ws of wb.worksheets) {
    check(`${ws.name}: sheet is protected`, !!(ws as any).sheetProtection?.sheet);
    check(`${ws.name}: no protection password`, !(ws as any).sheetProtection?.hashValue);
    check(`${ws.name}: header rows frozen`, ws.views?.[0]?.state === "frozen" && Number((ws.views[0] as any).ySplit) >= 1);
    check(`${ws.name}: title block (client, engagement, data period)`, cellStr(ws.getCell(2, 2)) === meta.clientName && cellStr(ws.getCell(3, 2)) === meta.engagement && cellStr(ws.getCell(5, 2)) === meta.dataPeriod);
  }
  // Start Here: owner links, columns
  const sh = wb.getWorksheet("Start Here")!;
  let links = 0, badLinks: string[] = [], hdrRow = 0;
  sh.eachRow((row, rn) => { if (cellStr(row.getCell(1)) === "Rank") hdrRow = rn; });
  check("Start Here columns: rank, action, owner, phase, net realizable $, recurring or one-time, confidence",
    ["Rank", "Action", "Owner", "Phase", "Net realizable $", "Recurring or one-time", "Confidence"].every((h, i) => cellStr(sh.getCell(hdrRow, i + 1)) === h));
  sh.eachRow((row, rn) => {
    if (rn <= hdrRow) return;
    const v: any = row.getCell(3).value;
    if (v && typeof v === "object" && "formula" in v) {
      links++;
      const m = /HYPERLINK\("#'([^']+)'!A1"/.exec(v.formula);
      if (!m || !wb.getWorksheet(m[1])) badLinks.push(v.formula);
    }
  });
  check("Start Here: owner cells link to that department's tab", links > 0 && !badLinks.length, { links, badLinks: badLinks.slice(0, 2) });
  check("Start Here: never shows effort, days to cash or dependencies", !(JSON.stringify(sh.getSheetValues()).match(/OVR_|Effort|Days to cash|Dependencies/)));

  let unlockedOk = true, lockedOk = true, dvOk = true, hiddenOk = true, shadedOk = true;
  for (const d of departments) {
    const ws = wb.getWorksheet(sheetName(d.department))!;
    if (!ws.getColumn(9).hidden || !ws.getColumn(10).hidden) hiddenOk = false;
    let mode = "";
    ws.eachRow((row) => {
      const vals = [1, 2, 3, 4, 5, 6, 7, 8].map((c) => cellStr(row.getCell(c)));
      if (vals.includes("YOUR ANSWER")) { mode = "q"; return; }
      if (vals.includes("What to change")) { mode = "l"; return; }
      if (!cellStr(row.getCell(9))) return;
      const editable = mode === "q" ? [7, 8] : [8];
      for (let c = 1; c <= 10; c++) {
        const cell = row.getCell(c);
        const unlocked = cell.protection?.locked === false;
        if (editable.includes(c)) {
          if (!unlocked) unlockedOk = false;
          if ((cell.fill as any)?.fgColor?.argb !== "FFFFF4D6") shadedOk = false;
        } else if (unlocked) lockedOk = false;
      }
      const dv: any = row.getCell(8).dataValidation;
      if (!dv || dv.type !== "list" || dv.formulae?.[0] !== `"${STATUS_CHOICES.join(",")}"`) dvOk = false;
    });
  }
  check("YOUR ANSWER and Status cells unlocked", unlockedOk);
  check("YOUR ANSWER and Status cells shaded", shadedOk);
  check("every other cell locked", lockedOk);
  check("Status is a dropdown: Open / Done / Won't change / Question", dvOk);
  check("Row ID and Row Key columns hidden", hiddenOk);
  {
    const ow = wb.getWorksheet("Open Items")!;
    let ans = 0, idHidden = ow.getColumn(5).hidden;
    ow.eachRow((row) => { if (/^q\d+$/.test(cellStr(row.getCell(5))) && row.getCell(4).protection?.locked === false) ans++; });
    check("Open Items: YOUR ANSWER unlocked, Row ID hidden", ans === openItems.length && idHidden, { ans, idHidden });
  }
  const book = await readWorkbook(cw.buffer);
  const allText = book.sheetNames.flatMap((n) => book.sheets[n].text.flat());
  check("no engine rule ids or rule numbers in any cell", !allText.some((v) => RULE_ID_RE.test(v)), allText.filter((v) => RULE_ID_RE.test(v)).slice(0, 3));
  check("no internal-only fields in any cell", !allText.some((v) => INTERNAL_MARKS.some((m) => v.includes(m))));

  // Round trip: the hospital answers in every department tab and the open items.
  const edits: Record<string, string> = {};
  wb.worksheets.forEach((ws) => {
    if (!deptForSheet(ws.name)) return;
    let mode = "";
    ws.eachRow((row) => {
      const vals = [1, 2, 3, 4, 5, 6, 7, 8].map((c) => cellStr(row.getCell(c)));
      if (vals.includes("YOUR ANSWER")) { mode = "q"; return; }
      if (vals.includes("What to change")) { mode = "l"; return; }
      const id = cellStr(row.getCell(9));
      if (!id) return;
      if (mode === "q") { row.getCell(7).value = `Answer ${id}`; edits[id] = `Answer ${id}`; }
      if (mode === "l") { const k = Object.keys(edits).length % 4; const st = ["Done", "Won't change: contract carve-out", "Question", "Open"][k]; row.getCell(8).value = st; edits[id] = st; }
    });
  });
  wb.getWorksheet("Open Items")!.eachRow((row) => { if (/^q\d+$/.test(cellStr(row.getCell(5)))) row.getCell(4).value = "Yes, we have it"; });
  const returned = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  const back = await parseReturnedWorkbook(returned);
  const totalQ = departments.reduce((s, d) => s + d.questions.length, 0), totalL = departments.reduce((s, d) => s + d.lines.length, 0);
  check("round trip: marker", back.marker === `A1|${ALL_DEPTS}`, back.marker);
  check("round trip: every department sheet found", back.sheets.length === departments.length, back.sheets);
  check("round trip: every question with its answer and department", back.questions.length === totalQ && back.questions.every((q) => q.answer === edits[q.id] && !!q.dept), [back.questions.length, totalQ]);
  check("round trip: every line with its status and department", back.lines.length === totalL && back.lines.every((l) => l.status === edits[l.id] && !!l.dept), [back.lines.length, totalL]);
  check("round trip: Won't change reason parsed", back.lines.filter((l) => l.status.startsWith("Won't")).every((l) => lineStatusFrom(l.status).note === "contract carve-out"));
  check("round trip: Open and Question statuses change nothing", back.lines.filter((l) => l.status === "Open" || l.status === "Question").every((l) => lineStatusFrom(l.status).status === null));
  check("round trip: open item answers", back.openItems.length === openItems.length && back.openItems.every((o) => o.answer === "Yes, we have it"), back.openItems);
  let resolvedAll = true;
  for (const d of departments) {
    const mine = [...back.questions, ...back.lines].filter((x) => x.dept === d.department);
    const res = resolveWorkbookRows(mine, rows, d.department);
    if (res.unknown.length || res.byRowId.size !== mine.length) resolvedAll = false;
  }
  check("round trip: every returned row resolves to its finding in its department", resolvedAll);
  check("client workbook carries every client-facing finding exactly once", totalQ + totalL === rows.filter((r) => isClientFacing(r)).length, [totalQ + totalL, rows.filter((r) => isClientFacing(r)).length]);

  // Per-department files still build and parse to the same rows (import accepts both).
  let sameRows = true;
  for (const d of departments) {
    const c = perDept[d.department];
    const one = await buildDepartmentWorkbook({ clientName: meta.clientName, department: d.department, version: 1, marker: `A1|${d.department}`, actions: opp.actions, questions: c.questions, lines: c.lines, openItems: c.openItems, meta });
    const p = await parseReturnedWorkbook(one.buffer);
    const ids = new Set([...p.questions, ...p.lines].map((x) => x.id));
    const fromAll = [...back.questions, ...back.lines].filter((x) => x.dept === d.department).map((x) => x.id);
    if (p.marker !== `A1|${d.department}` || ids.size !== fromAll.length || !fromAll.every((id) => ids.has(id)) || one.violations.length) sameRows = false;
    if (d.department === "Pharmacy") fs.writeFileSync(path.join(OUT, "dept_workbook_pharmacy.xlsx"), one.buffer);
  }
  check("per-department workbooks parse to the same rows as the client workbook", sameRows);

  // Start Here: realization rates as a labelled assumptions block the client can change (expert answers, item 4).
  {
    // The engagement's rates (the payer-class planning assumptions), and a client who set Medicare to 30%.
    const valuedOpp = buildOpportunity(rows.filter((r) => r.id !== "ONE"));
    const shb = await buildStartHereWorkbook(meta.clientName, valuedOpp.actions, meta, null);
    const shc = await buildStartHereWorkbook(meta.clientName, valuedOpp.actions, meta, { medicare: 0.3 });
    {
      const w3 = new ExcelJS.Workbook(); await w3.xlsx.load(shc.buffer as any);
      const s3 = w3.getWorksheet("Start Here")!;
      let ok65 = false;
      s3.eachRow((row) => { if (/^Medicare \(planning assumption\)/.test(cellStr(row.getCell(2))) && Number(row.getCell(5).value) === 0.3) ok65 = true; });
      check("Start Here: the client's own rate is used (Medicare 30%)", ok65);
      const AdmZip = require("adm-zip");
      const wbXml = new AdmZip(shc.buffer).readAsText("xl/workbook.xml");
      check("Start Here: the workbook recalculates on open (so a changed rate flows to the totals)", /fullCalcOnLoad="1"/.test(wbXml));
    }
    const w2 = new ExcelJS.Workbook(); await w2.xlsx.load(shb.buffer as any);
    const s2 = w2.getWorksheet("Start Here")!;
    let asmRow = 0, hdr2 = 0; const rateCells = new Map<number, ExcelJS.Cell>();
    s2.eachRow((row, rn) => { if (cellStr(row.getCell(1)) === "Assumptions you can change") asmRow = rn; if (cellStr(row.getCell(1)) === "Rank") hdr2 = rn; });
    s2.eachRow((row, rn) => { if (asmRow && rn > asmRow + 2 && typeof row.getCell(5).value === "number") rateCells.set(rn, row.getCell(5)); });
    check("Start Here: a labelled assumptions block with the five payer-class rates", asmRow > hdr2 && rateCells.size === 5, { asmRow, rates: rateCells.size });
    {
      const labels: string[] = []; s2.eachRow((row, rn) => { if (asmRow && rn > asmRow + 2 && rn <= asmRow + 7) labels.push(cellStr(row.getCell(2))); });
      check("Start Here: payer classes labelled as planning assumptions (Medicare 22%, MA 20%, commercial 35%, Medicaid 15%, self pay 5%)",
        labels.length === 5 && labels.every((l) => /\(planning assumption\)$/.test(l)) && [0.22, 0.2, 0.35, 0.15, 0.05].every((v, i) => Number(s2.getCell(asmRow + 3 + i, 5).value) === v), labels);
    }
    check("Start Here: rate cells are editable (unlocked, shaded) percentages", [...rateCells.values()].every((c) => c.protection?.locked === false && c.numFmt === "0%" && (c.fill as any)?.fgColor?.argb === "FFFFF4D6"));
    let formulas = 0, okFormula = true, notValuedShown = 0;
    s2.eachRow((row, rn) => {
      if (rn <= hdr2 || (asmRow && rn >= asmRow)) return;
      const v: any = row.getCell(5).value;
      if (v && typeof v === "object" && v.formula) {
        formulas++;
        // ROUND(H<r>*$E$a+I<r>*$E$b+...+L<r>*$E$e+M<r>,0): charges by payer class x rate cells, plus payment dollars.
        const m = /^ROUND\(H(\d+)\*\$E\$(\d+)\+I\1\*\$E\$(\d+)\+J\1\*\$E\$(\d+)\+K\1\*\$E\$(\d+)\+L\1\*\$E\$(\d+)\+M\1,0\)$/.exec(v.formula);
        let calc = NaN;
        if (m) {
          calc = Number(row.getCell(13).value) || 0;
          for (let j = 0; j < 5; j++) calc += (Number(row.getCell(8 + j).value) || 0) * Number(s2.getCell(Number(m[2 + j]), 5).value);
        }
        if (!m || Number(m[1]) !== rn || ![2, 3, 4, 5, 6].every((j) => rateCells.has(Number(m[j]))) || Math.abs(calc - Number(v.result)) > 1.01) okFormula = false;
      }
      if (cellStr(row.getCell(5)) === "Not valued") notValuedShown++;
    });
    check("Start Here: each valued action's net = its charges by payer class x the rate cells + payment dollars (formula, cached result agrees)", formulas === valuedOpp.actions.filter((x) => x.net > 0).length && formulas > 0 && okFormula, { formulas, okFormula });
    check("Start Here: count-only actions say Not valued, with no dollars", notValuedShown === valuedOpp.actions.filter((x) => x.net <= 0).length);
    let kpi: any = null;
    s2.eachRow((row) => { if (cellStr(row.getCell(2)) === "Net recurring per year (expected)") kpi = row.getCell(5).value; });
    check("Start Here: the headline sums the net cells (SUMIF on Recurring), unchanged by Not valued actions", !!kpi && /^SUMIF\(F\d+:F\d+,"Recurring",E\d+:E\d+\)$/.test(kpi.formula) && Math.abs(Number(kpi.result) - Math.round(valuedOpp.netRecurring)) <= valuedOpp.actions.length, [kpi, valuedOpp.netRecurring]);
  }

  // ── (2) Internal report ──
  console.log("\n(2) Internal report");
  const irItems = items.map((i: any) => ({ id: i.id, code: String(i.procedure_number ?? ""), desc: String(i.charge_description ?? ""), hcpcs: String(i.hcpcs_cpt_code ?? ""), rev: String(i.revenue_code ?? ""), dept: String(i.department ?? ""), price: i.gross_charge == null ? null : Number(i.gross_charge) }));
  const usageByCode = new Map<string, any>([...full.usageByCode.entries()].map(([k, u]: any) => [k, { gross: Number(u.gross) || 0, mcma: Number(u.mc_ma) || 0, units: Number(u.units) || 0 }]));
  const ir = await buildInternalReport({ ...meta, opp, findings: rows, items: irItems, usageByCode, openItems: blocked, grossReviewed: [...usageByCode.values()].reduce((s, u) => s + u.gross, 0), rates: { medicare: 0.3 }, phaseOverrides: { "#37": 3 } });
  fs.writeFileSync(path.join(OUT, "internal_report.xlsx"), ir.buffer);
  check("reconciliation: sum of report tabs = headline (recurring, one-time, exposure)", ir.recon.ok, ir.recon);
  check("headline is the Summary page's buildOpportunity", Math.abs(ir.recon.headRecurring - Math.round(opp.netRecurring * 100) / 100) < 0.01 && Math.abs(ir.recon.headExposure - Math.round(opp.exposureTotal * 100) / 100) < 0.01);
  check("tab 1 is Executive Summary, last is Hospital CDM + All Flags", ir.sheets[0] === "Executive Summary" && ir.sheets[ir.sheets.length - 1] === MASTER_TAB, ir.sheets);
  const tabsPresent = new Set(rows.map(tabOf));
  check("one sheet per report tab present", ir.recon.tabs.length === tabsPresent.size, [ir.recon.tabs.length, tabsPresent.size]);
  check("every finding on exactly one tab", ir.recon.tabs.reduce((s, t) => s + t.findings, 0) === rows.length);
  {
    const rw = new ExcelJS.Workbook();
    await rw.xlsx.load(ir.buffer as any);
    const ex = rw.getWorksheet("Executive Summary")!;
    let checkText = "", sumRow: any[] = [], headRow: any[] = [];
    ex.eachRow((row) => {
      const a = cellStr(row.getCell(1));
      if (a.startsWith("Check:")) checkText = a;
      if (a === "Sum of report tabs") sumRow = [4, 5, 6].map((c) => Number(cellStr(row.getCell(c))));
      if (a === "Headline (above)") headRow = [4, 5, 6].map((c) => Number(cellStr(row.getCell(c))));
    });
    check("Executive Summary check row says the tabs reconcile", checkText === "Check: tabs reconcile to the headline", checkText);
    {
      const col1: string[] = []; const rateRows: [string, string, string][] = [];
      ex.eachRow((row) => { col1.push(cellStr(row.getCell(1))); if (/^(Medicare|Commercial)$/.test(cellStr(row.getCell(1)))) rateRows.push([cellStr(row.getCell(1)), cellStr(row.getCell(2)), cellStr(row.getCell(3))]); });
      check("internal report: realization by payer class (planning assumptions, client setting marked)", col1.some((x) => /^Realization rates by payer class \(planning assumptions/.test(x)) && rateRows.some((r) => r[0] === "Medicare" && Number(r[1]) === 0.3 && r[2] === "Client setting") && rateRows.some((r) => r[0] === "Commercial" && Number(r[1]) === 0.35 && r[2] === "Planning assumption"), rateRows);
      check("internal report: Not valued section and the engagement's phase overrides", col1.some((x) => /^Not valued \(count and reason/.test(x)) && col1.some((x) => x === "Phase overrides for this engagement"));
    }
    check("Executive Summary sum row = headline row (read back from the file)", sumRow.length === 3 && sumRow.every((v, i) => Math.abs(v - headRow[i]) < 0.05), { sumRow, headRow });
    // Tab totals read from each tab's row 3 add up to the headline too.
    let rec = 0;
    for (const t of ir.recon.tabs) {
      const ws = rw.getWorksheet(t.sheet)!;
      let col = 0;
      ws.getRow(5).eachCell((c, n) => { if (cellStr(c) === "Counted net recurring") col = n; });
      rec += Number(cellStr(ws.getCell(3, col))) || 0;
    }
    check("tab total cells (row 3) add up to net recurring", Math.abs(rec - ir.recon.headRecurring) < 0.05, [rec, ir.recon.headRecurring]);
    const core = ["CDM Code", "HCPCS", "Short Description", "Department", "Rev Code", "Gross Charges", "MC+MA $", "Flag Reason", "Recommended Action", "Questions"];
    const t0 = rw.getWorksheet(ir.recon.tabs[0].sheet)!;
    check("flag tabs carry the core columns in order", core.every((h, i) => cellStr(t0.getCell(5, i + 1)) === h));
    const hdrs: string[] = []; t0.getRow(5).eachCell((c) => { hdrs.push(cellStr(c)); });
    check("flag tabs carry status, rule, level, net, source lines and vintage", ["Client status", "Rule", "Level", "Net realizable", "Source lines", "Vintage"].every((h) => hdrs.includes(h)), hdrs);
    const m = rw.getWorksheet(MASTER_TAB)!;
    check("Hospital CDM + All Flags lists every CDM line", m.rowCount - 4 === items.length, [m.rowCount - 4, items.length]);
  }

  // ── (3) Decide: narrative + deck ──
  console.log("\n(3) Decide outputs");
  const model = buildDecideModel({
    clientName: meta.clientName, engagement: meta.engagement, preparedOn: meta.preparedOn, dataPeriod: meta.dataPeriod, opp,
    grossReviewed: [...usageByCode.values()].reduce((s, u) => s + u.gross, 0),
    openItems: blocked.map((b) => ({ question_id: b.question_id, owner: b.owner, askedIn: asks[b.question_id] || null })),
    references: { addendum_b: "2026 April", mpfs: "Jul 2026", asp: "2026 Q3" },
  });
  check("decide model text passes the client-output check", !modelTexts(model).some(hasClientViolation), modelTexts(model).filter(hasClientViolation).slice(0, 3));
  check("waterfall ends at net recurring", Math.abs(model.waterfall[model.waterfall.length - 1].value - opp.netRecurring) < 0.01);
  const headline = [usd(opp.netRecurring), usd(opp.exposureTotal)];
  {
    const docx = await buildNarrativeDocx(model);
    fs.writeFileSync(path.join(OUT, "findings_narrative.docx"), docx);
    const z = new AdmZip(docx);
    const text = xmlText(z.readAsText("word/document.xml"));
    check("narrative: generates a valid docx", docx.length > 5000 && !!z.getEntry("word/document.xml"));
    check("narrative: headline numbers present (net recurring, exposure)", headline.every((h) => text.includes(h)), headline);
    check("narrative: sections in order", ["The net opportunity", "How the opportunity builds, by phase", "The cost of inaction", "Prioritized action list", "Open items", "Assumptions", "Method and reference vintages"]
      .map((h) => text.indexOf(h)).every((v, i, a) => v >= 0 && (i === 0 || v > a[i - 1])));
    check("narrative: top action present", text.includes(model.actions[0].text));
    check("narrative: placeholders await sign-off", /placeholders awaiting sign-off/.test(text));
    check("narrative: no rule numbers", !RULE_ID_RE.test(text) && !hasClientViolation(text));
    check("narrative: no effort / timing / internal fields", !INTERNAL_MARKS.some((m2) => text.includes(m2)) && !/\beffort\b/i.test(text));
  }
  {
    const pptx = await buildDeckPptx(model);
    fs.writeFileSync(path.join(OUT, "executive_deck.pptx"), pptx);
    const z = new AdmZip(pptx);
    const slides = z.getEntries().filter((e: any) => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName));
    const text = slides.map((e: any) => xmlText(z.readAsText(e))).join(" | ");
    const charts = z.getEntries().filter((e: any) => /^ppt\/charts\/chart\d+\.xml$/.test(e.entryName));
    check("deck: generates a valid pptx with 9 slides", slides.length === 9, slides.length);
    check("deck: waterfall is a native chart", charts.length >= 1 && /<c:barChart>/.test(z.readAsText(charts[0])));
    check("deck: headline numbers present (net recurring, exposure)", headline.every((h) => text.includes(h)), headline);
    check("deck: prioritized action list slide", text.includes("Prioritized action list") && text.includes(model.actions[0].text));
    check("deck: placeholders await sign-off", /placeholders awaiting sign-off/.test(text));
    check("deck: no rule numbers", !RULE_ID_RE.test(text) && !hasClientViolation(text));
    check("deck: no effort / timing / internal fields", !INTERNAL_MARKS.some((m2) => text.includes(m2)) && !/\beffort\b/i.test(text));
  }

  console.log("\n--------------------------------------------------------");
  console.log(`Samples: ${OUT}`);
  console.log(`PASS ${pass}   FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
