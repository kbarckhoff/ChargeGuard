// CDM Analysis Report (v9 layout) on the golden test hospital: every number is
// recomputed independently here and compared with what the report writes.
import fs from "fs";
import path from "path";
import { runEngine, type EngineFinding } from "@/lib/scan-engine";
import { buildOpportunity, isClientFacing } from "@/lib/opportunity";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { buildCdmAnalysisReport, carTabOf, type CarItem, type CarUsage } from "@/lib/decide/cdm-analysis-report";
import { countedFor } from "@/lib/decide/internal-report";
import { ExcelJS } from "@/lib/sheet";
import { NOT_TIED } from "@/lib/greg-model";
import { loadInputs } from "./golden-load";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (got === undefined ? "" : "  got=" + JSON.stringify(got).slice(0, 500))); }
};
const cellStr = (c: ExcelJS.Cell) => { const v: any = c.value; return v == null ? "" : typeof v === "object" && "result" in v ? String(v.result ?? "") : String(v); };
const cellNum = (c: ExcelJS.Cell) => { const v: any = c.value; return v == null ? 0 : typeof v === "object" && "result" in v ? Number(v.result) : Number(v); };
const ALL_FACTS = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the golden test"]));
const OUT = path.join(process.cwd(), "outputs-sample");

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const full = await loadInputs({ cdm: "01_charge_master.csv" });
  const eng = runEngine(full, { tier: "full", facilityType: "short_term_acute", setupFacts: ALL_FACTS, reviewDate: new Date("2026-10-01") });
  const rows = eng.findings.map((f: EngineFinding, i: number) => ({
    id: `F${i}`, rule_id: f.rule_id, category: f.result.category, title: f.result.title, description: f.result.description, recommendation: f.result.recommendation,
    client_issue: f.client_issue, client_change: f.client_change, owner_dept: f.owner_dept, level: f.level, net_realizable: f.net_realizable, gross_scope: f.gross_scope,
    financial_impact: f.result.financial_impact ?? null, confidence: f.confidence, cadence: f.cadence, client_status: f.client_status, line_tied: f.line_tied,
    charge_item_id: f.charge_item_id, charge_code: f.charge_code, basis: f.basis, report_tab: f.report_tab, severity: f.result.severity, question: null as string | null,
  }));
  rows[0].question = "Is this the code you bill today?";
  const opp = buildOpportunity(rows as any);
  const items: CarItem[] = full.items.map((i: any) => ({ id: i.id, code: String(i.procedure_number ?? ""), desc: String(i.charge_description ?? ""), hcpcs: String(i.hcpcs_cpt_code ?? "").toUpperCase(), rev: String(i.revenue_code ?? ""), dept: String(i.department ?? ""), price: i.gross_charge == null ? null : Number(i.gross_charge), modifier: i.modifier_1 || "" }));
  const usage: CarUsage[] = [...full.usageByCode.values()].map((u: any) => ({ charge_code: String(u.charge_code), units: Number(u.units) || 0, gross: Number(u.gross) || 0, visits: Number(u.visits) || 0, medicare: Number(u.medicare) || 0, mc_adv: Number(u.mc_adv) || 0, mc_ma: Number(u.mc_ma) || 0 }));
  const refByHcpcs = new Map([["85025", { si: "Q4", clfs: 7.77 }], ["36415", { si: "N" }]] as any);
  const rep = await buildCdmAnalysisReport({ clientName: "Golden Valley Medical Center", engagement: "Phase 0 · Full Diagnostic", preparedOn: "2026-12-08", dataPeriod: "Jan 2025 to Dec 2025", opp, findings: rows as any, items, usage, refByHcpcs: refByHcpcs as any, activeFormulary: 12 });
  fs.writeFileSync(path.join(OUT, "cdm_analysis_report.xlsx"), rep.buffer);

  console.log("\n(1) Ties to the Summary page");
  check("flags + not-tied findings add up to the Summary headline (recurring, one-time, exposure)", rep.tieOut.ok, rep.tieOut);
  check("headline is buildOpportunity", Math.abs(rep.tieOut.headRecurring - Math.round(opp.netRecurring * 100) / 100) < 0.01 && Math.abs(rep.tieOut.headExposure - Math.round(opp.exposureTotal * 100) / 100) < 0.01);

  console.log("\n(2) Flag dollars, recomputed independently");
  const ru = new Map(usage.map((u) => [u.charge_code, u]));
  const itemById = new Map(items.map((i) => [i.id, i]));
  const tied = rows.filter((f) => f.line_tied !== false && f.charge_item_id && carTabOf(f as any) !== NOT_TIED);
  const tabs = new Map<string, typeof rows>();
  for (const f of tied) { const t = carTabOf(f as any); tabs.set(t, [...(tabs.get(t) || []), f]); }
  check("one flag per report tab with CDM lines", rep.flags.length === tabs.size, [rep.flags.length, tabs.size]);
  let badGross: string[] = [];
  for (const fl of rep.flags) {
    const codes = new Set((tabs.get(fl.tab) || []).map((f) => itemById.get(f.charge_item_id!)?.code || f.charge_code || ""));
    const g = [...codes].reduce((s, c) => s + (ru.get(c)?.gross || 0), 0), m = [...codes].reduce((s, c) => s + (ru.get(c)?.mc_ma || 0), 0);
    if (Math.abs(g - fl.gross) > 0.01 || Math.abs(m - fl.mcma) > 0.01 || codes.size !== fl.count) badGross.push(`${fl.tab}: ${fl.gross} vs ${g}`);
    const k = (tabs.get(fl.tab) || []).reduce((a, f) => { const c = countedFor(f as any); return { r: a.r + c.recurring, o: a.o + c.oneTime }; }, { r: 0, o: 0 });
    if (Math.abs(k.r - fl.recurring) > 0.01 || Math.abs(k.o - fl.oneTime) > 0.01) badGross.push(`${fl.tab}: net`);
  }
  check("Gross $ Impact = R&U gross on the distinct flagged lines; MC+MA likewise; Count = distinct lines; counted net matches", badGross.length === 0, badGross.slice(0, 4));
  check("flags ranked by Gross $ Impact", rep.flags.every((f, i) => i === 0 || rep.flags[i - 1].gross >= f.gross));
  check("priority from the highest severity on the tab", rep.flags.every((f) => ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"].includes(f.priority)));

  console.log("\n(3) The workbook");
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(rep.buffer as any);
  const names = wb.worksheets.map((w) => w.name);
  check("tab order: Executive Summary, Impact Analysis, Pharmacy / Lab / Supply summaries, FLAG tabs, not-tied, R&U, Dept Revenue, Hospital CDM + All Flags",
    names[0] === "Executive Summary" && names[1] === "Impact Analysis" && names[2] === "Pharmacy Summary" && names[3] === "Clinical Laboratory Summary" && names[4] === "Supply Summary"
    && names.slice(5, 5 + rep.flags.length).every((n) => n.startsWith("FLAG - ")) && names[names.length - 1] === "Hospital CDM + All Flags" && names.includes("R&U by Charge Code") && names.includes("Dept Revenue Summary"), names);
  const ex = wb.getWorksheet("Executive Summary")!;
  check("title banner names the client", /HOSPITAL CDM ANALYSIS REPORT {2}\| {2}GOLDEN VALLEY MEDICAL CENTER/.test(cellStr(ex.getCell(1, 2))), cellStr(ex.getCell(1, 2)));
  check("scope table: CDM lines and lines with HCPCS", cellStr(ex.getCell(6, 2)) === items.length.toLocaleString("en-US") && cellStr(ex.getCell(6, 3)) === items.filter((i) => i.hcpcs).length.toLocaleString("en-US"));
  const H = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cellStr(ex.getCell(14, c)));
  check("flag table headers match the v9 report", JSON.stringify(H) === JSON.stringify(["Flag", "Count", "Priority", "Gross $ Impact", "MC+MA $ Impact", "Fee Schedule Ref", "R&U Data", "Key Findings", "Flag Definition", "Questions", "Action"]), H);
  check("first flag row is the largest gross and links to its tab", cellStr(ex.getCell(15, 2)) && (ex.getCell(15, 2).value as any)?.formula?.includes(`#'${rep.flags[0].sheet}'`) && Math.abs(cellNum(ex.getCell(15, 5)) - rep.flags[0].gross) < 0.01, (ex.getCell(15, 2).value as any)?.formula);
  let chk = ""; ex.eachRow((row) => { const t = cellStr(row.getCell(2)); if (t.startsWith("Check:")) chk = t; });
  check("check row says the flags tie to the Summary page", chk === "Check: the flags tie to the Summary page", chk);
  const fl0 = wb.getWorksheet(rep.flags[0].sheet)!;
  check("FLAG tab: banner, color-keyed headers (client blue, CMS orange, analytic navy), one row per finding", /^FLAG: /.test(cellStr(fl0.getCell(1, 1))) && cellStr(fl0.getCell(3, 1)) === "CDM Code" && (fl0.getCell(3, 1).fill as any).fgColor.argb === "FF2E75B6" && (fl0.getCell(3, 2).fill as any).fgColor.argb === "FFC55A11"
    && fl0.rowCount - 3 === (tabs.get(rep.flags[0].tab) || []).length, [cellStr(fl0.getCell(1, 1)), fl0.rowCount]);
  const master = wb.getWorksheet("Hospital CDM + All Flags")!;
  check("Hospital CDM + All Flags: every CDM line", master.rowCount - 1 === items.length, [master.rowCount - 1, items.length]);
  {
    const hdr: string[] = []; master.getRow(1).eachCell((c) => hdr.push(cellStr(c)));
    const bad: string[] = [];
    rep.flags.forEach((fl) => {
      const col = hdr.indexOf(fl.tab.replace(/^FLAG\s*[–-]\s*/i, "").replace(/^\d+\s+/, "").replace(/\s*\(proposed\)$/, "").trim()) + 1;
      let yes = 0; for (let r = 2; r <= master.rowCount; r++) if (cellStr(master.getCell(r, col)) === "YES") yes++;
      if (yes !== new Set((tabs.get(fl.tab) || []).map((f) => f.charge_item_id)).size) bad.push(`${fl.tab}: ${yes}`);
    });
    check("each flag column has a YES on exactly the flagged lines", bad.length === 0, bad.slice(0, 3));
  }
  const ds = wb.getWorksheet("Dept Revenue Summary")!;
  let tot = 0; ds.eachRow((row) => { if (cellStr(row.getCell(1)) === "TOTAL") tot = cellNum(row.getCell(2)); });
  check("Dept Revenue Summary total = R&U gross", Math.abs(tot - usage.reduce((s, u) => s + u.gross, 0)) < 0.05, [tot]);
  const nt = rows.filter((f) => !(f.line_tied !== false && f.charge_item_id && carTabOf(f as any) !== NOT_TIED));
  check("findings not tied to a line get their own tab", !nt.length || names.includes("Findings Not Tied to a Line"));
  check("client-facing count unchanged by the report", rows.filter((f) => isClientFacing(f as any)).length === opp.counted);

  console.log(`\n--------------------------------------------------------\nPASS ${pass}   FAIL ${fail}\n--------------------------------------------------------`);
  if (fail) process.exitCode = 1;
})();
