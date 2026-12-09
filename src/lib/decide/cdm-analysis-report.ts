import { fitLogo, logoForExcel } from "@/lib/client-logo";
// ─── CDM Analysis Report (xlsx) ──────────────────────────────
// The end-of-engagement analyst report, in the same layout as the CDM Analysis
// Report v9 workbook the CDM analyst builds by hand:
//
//   Executive Summary        title banner, CDM & revenue scope, payer mix, the
//                            column-header color key, and FLAGS REQUIRING REVIEW
//                            ranked by financial exposure (Count, Priority, Gross $
//                            Impact, MC+MA $ Impact, Fee Schedule Ref, R&U Data, Key
//                            Findings, Flag Definition, Questions, Action), then the
//                            net realizable opportunity tied to the Summary page.
//   Impact Analysis          markup band by department (lines below / above the
//                            target band and the repricing gap to the floor).
//   Pharmacy / Clinical Laboratory / Supply Summary   key metrics + that area's flags.
//   FLAG - <tab>             one sheet per report tab: banner, color-keyed headers
//                            (client data blue, CMS reference orange, analytical
//                            navy), one row per flagged CDM line.
//   Findings Not Tied to a Line   rate and pattern findings.
//   R&U by Charge Code       activity rolled up by charge code with payer columns.
//   Dept Revenue Summary     revenue and utilization by department.
//   Hospital CDM + All Flags every CDM line, CMS reference values and a YES per flag.
//
// Dollars, defined the way the v9 report defines them:
//   Gross $ Impact   R&U gross charges on the distinct CDM lines a flag touches.
//   MC+MA $ Impact   the Medicare + Medicare Advantage part of those charges.
// Neither is revenue. The net realizable block and each tab's "Counted net"
// column use exactly the Summary page rules (countedFor), so the report ties to
// the Summary page and the check row says so.

import { NOT_TIED, familyFor, gregRefFor, payerClassOf, reportTabFor, type RuleFamily } from "../greg-model";
import { isClientFacing, type Opportunity } from "../opportunity";
import { RULE_CATALOG } from "../rule-catalog";
import { ExcelJS, applyProps, toBytes } from "../sheet";
import { countedFor } from "./internal-report";

export interface CarFinding {
  id: string; rule_id?: string | null; category?: string | null; title?: string | null; description?: string | null;
  recommendation?: string | null; report_tab?: string | null; level?: string | null; owner_dept?: string | null;
  client_status?: string | null; net_realizable?: number | null; financial_impact?: number | null; cadence?: string | null;
  line_tied?: boolean | null; charge_item_id?: string | null; charge_code?: string | null; question?: string | null;
  severity?: string | null; client_change?: string | null; client_issue?: string | null; basis?: string | null;
  [k: string]: any;
}
export interface CarItem { id: string; code: string; desc: string; hcpcs: string; rev: string; dept: string; price: number | null; modifier?: string }
export interface CarUsage { charge_code: string; hcpcs?: string | null; department?: string | null; units: number; gross: number; visits: number; medicare: number; mc_adv: number; mc_ma: number; payer_name?: string | null; financial_class?: string | null; modifier?: string | null }
export interface CarRef { si?: string | null; apc_payment?: number | null; mc_fee?: number | null; clfs?: number | null; asp?: number | null; retired?: string | null; short_desc?: string | null }

export interface CdmAnalysisArgs {
  clientName: string;
  engagement: string;
  preparedOn: string;
  dataPeriod: string;
  logo?: string | null;                  // client logo data URL, shown right of the title banner
  opp: Opportunity;
  findings: CarFinding[];
  items: CarItem[];
  usage: CarUsage[];                     // R&U rows as loaded (one per code, or one per code per payer)
  refByHcpcs: Map<string, CarRef>;       // CMS reference values for the CDM's codes
  activeFormulary: number | null;
  references?: Record<string, string | null> | null;
}

// ── Palette (the v9 report's) ───────────────────────────────
const C = {
  title: "FF1F3864", sub: "FF2E4057", section: "FF44546A", mini: "FFF2F2F2", val: "FFBDD7EE", red: "FFF4B6B6", green: "FFC6E0B4", yellow: "FFFFE699",
  client: "FF2E75B6", cms: "FFC55A11", analytic: "FF1F3864", zebra: "FFF2F2F2", code: "FFE8F0FE", flagRow: "FFFFF0F0", yes: "FFC00000",
  q: "FF9C6500", act: "FF375623", rule: "FFBFBFBF",
};
const PRIO_FILL: Record<string, string> = { CRITICAL: "FFC00000", HIGH: "FFED7D31", MEDIUM: "FFFFC000", LOW: "FFD9D9D9", INFO: "FFF2F2F2" };
const PRIO_FONT: Record<string, string> = { CRITICAL: "FFFFFFFF", HIGH: "FFFFFFFF", MEDIUM: "FF000000", LOW: "FF000000", INFO: "FF000000" };
const BANNER: Record<string, [string, string]> = { CRITICAL: ["FFC00000", "FFFF6B6B"], HIGH: ["FFC55A11", "FFF4B183"], MEDIUM: ["FFFFA500", "FFFFD27F"], LOW: ["FF8EA9DB", "FFD9E1F2"], INFO: ["FF595959", "FFBFBFBF"] };
const MONEY = '"$"#,##0';
const MONEY2 = '"$"#,##0.00';
const thin = { style: "thin" as const, color: { argb: C.rule } };
const BORDER = { top: thin, bottom: thin, left: thin, right: thin };
const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const PRIO_OF = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v: number) => Math.round(v * 100) / 100;
const fmt$ = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
const nz = (v: number | null | undefined) => (v == null || !Number.isFinite(v) || v === 0 ? null : v);

type Src = "client" | "cms" | "analytic";

function fill(c: ExcelJS.Cell, argb: string) { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb } }; }
function banner(ws: ExcelJS.Worksheet, row: number, col: number, lastCol: number, text: string, bg: string, fg = "FFFFFFFF", size = 11, bold = true) {
  const c = ws.getCell(row, col); c.value = text; fill(c, bg); c.font = { bold, size, color: { argb: fg } };
  c.alignment = { vertical: "middle", wrapText: false };
  if (lastCol > col) ws.mergeCells(row, col, row, lastCol);
  ws.getRow(row).height = size >= 14 ? 26 : 20;
}
function headerRow(ws: ExcelJS.Worksheet, row: number, cols: { h: string; src: Src }[], c0 = 1) {
  cols.forEach((x, i) => {
    const c = ws.getCell(row, c0 + i); c.value = x.h;
    fill(c, x.src === "client" ? C.client : x.src === "cms" ? C.cms : C.analytic);
    c.font = { bold: true, size: 10, color: { argb: "FFFFFFFF" } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true }; c.border = BORDER;
  });
  ws.getRow(row).height = 30;
}
function plainHeader(ws: ExcelJS.Worksheet, row: number, heads: string[], bg = C.section, c0 = 1) {
  heads.forEach((h, i) => {
    const c = ws.getCell(row, c0 + i); c.value = h; fill(c, bg);
    c.font = { bold: true, size: 10, color: { argb: "FFFFFFFF" } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true }; c.border = BORDER;
  });
  ws.getRow(row).height = 30;
}
function miniTable(ws: ExcelJS.Worksheet, row: number, c0: number, heads: string[], vals: (string | number)[], valFills: string[] = []) {
  heads.forEach((h, i) => {
    const c = ws.getCell(row, c0 + i); c.value = h; fill(c, C.mini); c.font = { bold: true, size: 10, color: { argb: C.title } };
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true }; c.border = BORDER;
    const v = ws.getCell(row + 1, c0 + i); v.value = vals[i] as any; fill(v, valFills[i] || C.val); v.font = { bold: true, size: 11, color: { argb: C.title } };
    v.alignment = { horizontal: "center" }; v.border = BORDER;
  });
  ws.getRow(row).height = 30;
}
function cell(ws: ExcelJS.Worksheet, row: number, col: number, v: any, o: { money?: boolean | 2; zebra?: boolean; bold?: boolean; color?: string; wrap?: boolean; fillArgb?: string } = {}) {
  const c = ws.getCell(row, col); c.value = v; c.border = BORDER;
  c.font = { size: 10, bold: !!o.bold, color: { argb: o.color || "FF000000" } };
  c.alignment = { vertical: "top", wrapText: o.wrap ?? (typeof v === "string" && v.length > 40) };
  if (o.fillArgb) fill(c, o.fillArgb); else if (o.zebra) fill(c, C.zebra);
  if (o.money && typeof v === "number") c.numFmt = o.money === 2 ? MONEY2 : MONEY;
  return c;
}
function sheetName(raw: string, used: Set<string>): string {
  let s = raw.replace(/[\\/?*[\]:]/g, "-").replace(/[–—]/g, "-").replace(/\s+/g, " ").trim().slice(0, 31).trim();
  let i = 2;
  while (used.has(s.toLowerCase())) s = `${raw.slice(0, 27).trim()} ${i++}`;
  used.add(s.toLowerCase());
  return s;
}
const plainTab = (t: string) => t.replace(/^FLAG\s*[–-]\s*/i, "").replace(/^\d+\s+/, "").replace(/\s*\(proposed\)$/, "").trim();

/** The report tab a finding belongs on (stored tab, else the register's). */
export function carTabOf(f: CarFinding): string {
  return (f.report_tab || "").trim() || reportTabFor(f.rule_id, f.category, f.line_tied !== false);
}
const isNotTied = (f: CarFinding) => f.line_tied === false || !f.charge_item_id || carTabOf(f) === NOT_TIED;

const mode = (vals: (string | null | undefined)[]): string => {
  const m = new Map<string, number>(); let best = "", k = 0;
  for (const v of vals) { const s = String(v || "").trim(); if (!s) continue; const c = (m.get(s) || 0) + 1; m.set(s, c); if (c > k) { k = c; best = s; } }
  return best;
};

/** The engine checks' plain description for a rule (the Rule library's "What it checks"). */
function ruleDefinition(ruleIds: string[]): string {
  const out: string[] = [];
  for (const id of ruleIds) {
    const ref = gregRefFor(id, null);
    for (const g of RULE_CATALOG) for (const it of g.items) {
      if (it.ids.includes(id) || (ref && it.ids.some((x) => gregRefFor(x, null) === ref))) { if (!out.includes(it.desc)) out.push(it.desc); }
    }
  }
  return out.slice(0, 2).join(" ");
}

/** The fee schedule / reference a flag is measured against. */
export function feeScheduleRef(tab: string): string {
  const t = tab.toLowerCase();
  if (/self-admin|rev ?637/.test(t)) return "Rev Code 637 / Medicare Benefit Policy Manual Ch. 15";
  if (/pharm|drug|asp|340b|ndc|formulary|billing unit|uom|waste/.test(t)) return "ASP / Part B Payment Limit";
  if (/price transparency/.test(t)) return "45 CFR Part 180 (Hospital Price Transparency)";
  if (/ncci|mue|unbundl/.test(t)) return "NCCI PTP / MUE (hospital outpatient)";
  if (/retired|hcpcs/.test(t)) return "HCPCS quarterly update / Addendum B";
  if (/lab|clfs|panel|clia|waived/.test(t)) return "CLFS / CLIA";
  if (/vaccine/.test(t)) return "CMS Vaccine Admin Fee Schedule";
  if (/si=b|bundled|packag|q1|pass-through|si=a|non-opps|inpatient-only|ipo|observation|non-covered/.test(t)) return "Addendum B / OPPS Status Indicator";
  if (/bilateral|underpriced|markup|fee sched|level/.test(t)) return "MC Fee Schedule (MPFS) / OPPS";
  if (/device|c-code/.test(t)) return "OPPS I/OCE Device Edits";
  if (/modifier/.test(t)) return "CPT / HCPCS modifier rules";
  if (/rev code|revenue code/.test(t)) return "UB-04 revenue codes";
  if (/peer/.test(t)) return "Peer price transparency files";
  if (/denial|claims|charge capture|companion/.test(t)) return "Claims extract";
  return "CDM / R&U";
}

const PHARM_REV = /^0?(25\d|63\d)$/, LAB_REV = /^0?(30\d|31\d)$/, SUPPLY_REV = /^0?(27\d)$/;
const pad4 = (rev: string) => { const d = String(rev || "").replace(/\D/g, ""); return d ? d.padStart(4, "0") : ""; };

interface FlagRow {
  tab: string; sheet: string; findings: CarFinding[]; lines: Set<string>; codes: Set<string>; priority: string;
  gross: number; mcma: number; hasRU: boolean; recurring: number; oneTime: number; exposure: number; netAll: number;
  definition: string; question: string; action: string; family: RuleFamily;
}

export interface CdmAnalysisResult {
  buffer: Buffer; sheets: string[];
  flags: { tab: string; sheet: string; count: number; gross: number; mcma: number; priority: string; recurring: number; oneTime: number; exposure: number }[];
  scope: { lines: number; withHcpcs: number; gross: number; pharmacy: number; lab: number; supply: number; retired: number };
  tieOut: { recurring: number; oneTime: number; exposure: number; headRecurring: number; headOneTime: number; headExposure: number; ok: boolean };
}

export async function buildCdmAnalysisReport(a: CdmAnalysisArgs): Promise<CdmAnalysisResult> {
  const wb = new ExcelJS.Workbook();
  applyProps(wb, { title: "CDM Analysis Report", company: a.clientName, comments: "Analyst report. Gross $ Impact and MC+MA $ Impact are the R&U charges on flagged lines, not revenue." });
  const used = new Set<string>();

  // ── Lookups ──
  const itemById = new Map(a.items.map((i) => [i.id, i]));
  const itemByCode = new Map(a.items.map((i) => [i.code, i]));
  const ruByCode = new Map<string, { units: number; gross: number; visits: number; medicare: number; mc_adv: number; mc_ma: number; payer: Record<string, number> }>();
  for (const u of a.usage) {
    const k = String(u.charge_code || "").trim(); if (!k) continue;
    const r = ruByCode.get(k) || { units: 0, gross: 0, visits: 0, medicare: 0, mc_adv: 0, mc_ma: 0, payer: {} };
    r.units += n(u.units); r.gross += n(u.gross); r.visits += n(u.visits); r.medicare += n(u.medicare); r.mc_adv += n(u.mc_adv);
    r.mc_ma += n(u.mc_ma) || n(u.medicare) + n(u.mc_adv);
    const cls = payerClassOf(u.financial_class) || payerClassOf(u.payer_name);
    if (cls) r.payer[cls] = (r.payer[cls] || 0) + n(u.gross);
    ruByCode.set(k, r);
  }
  const hasRU = ruByCode.size > 0;
  const T = { units: 0, gross: 0, visits: 0, medicare: 0, mc_adv: 0, mc_ma: 0 };
  for (const r of ruByCode.values()) { T.units += r.units; T.gross += r.gross; T.visits += r.visits; T.medicare += r.medicare; T.mc_adv += r.mc_adv; T.mc_ma += r.mc_ma; }
  const codeOf = (f: CarFinding) => (f.charge_item_id ? itemById.get(f.charge_item_id)?.code : "") || f.charge_code || "";
  const refOf = (h: string) => (h ? a.refByHcpcs.get(h.trim().toUpperCase()) : undefined);

  // ── Flags (one per report tab, lines tied to the CDM) ──
  const byTab = new Map<string, CarFinding[]>();
  const notTied: CarFinding[] = [];
  for (const f of a.findings) {
    if (isNotTied(f)) { notTied.push(f); continue; }
    const t = carTabOf(f); const arr = byTab.get(t) || []; arr.push(f); byTab.set(t, arr);
  }
  const flags: FlagRow[] = [...byTab.entries()].map(([tab, fs]) => {
    const lines = new Set<string>(), codes = new Set<string>();
    let gross = 0, mcma = 0, ru = false, rec = 0, one = 0, exp = 0, netAll = 0, topSev = 9;
    for (const f of fs) {
      const code = codeOf(f);
      if (code && !lines.has(code)) {
        lines.add(code);
        const r = ruByCode.get(code);
        if (r) { gross += r.gross; mcma += r.mc_ma; ru = true; }
      }
      const h = (f.charge_item_id ? itemById.get(f.charge_item_id)?.hcpcs : "") || "";
      if (h) codes.add(h);
      const k = countedFor(f as any); rec += k.recurring; one += k.oneTime; exp += k.exposure;
      if (isClientFacing(f as any) && f.level === "$") netAll += Math.max(0, n(f.net_realizable));
      topSev = Math.min(topSev, SEV_RANK[String(f.severity || "info").toLowerCase()] ?? 4);
    }
    const ids = [...new Set(fs.map((f) => f.rule_id || "").filter(Boolean))];
    return {
      tab, sheet: "", findings: fs, lines, codes, priority: PRIO_OF[Math.min(topSev, 4)],
      gross, mcma, hasRU: ru, recurring: rec, oneTime: one, exposure: exp, netAll,
      definition: ruleDefinition(ids) || plainTab(tab),
      question: mode(fs.map((f) => f.question)),
      action: mode(fs.map((f) => f.client_change || f.recommendation)),
      family: familyFor(fs[0].rule_id, fs[0].category),
    };
  }).sort((x, y) => y.gross - x.gross || y.findings.length - x.findings.length || x.tab.localeCompare(y.tab));

  const keyFindings = (fl: FlagRow) => {
    const top = [...fl.lines].map((c) => ({ c, g: ruByCode.get(c)?.gross || 0 })).sort((x, y) => y.g - x.g).slice(0, 3)
      .map((x) => `${x.c}${itemByCode.get(x.c)?.desc ? ` ${itemByCode.get(x.c)!.desc}` : ""}${x.g ? ` (${fmt$(x.g)})` : ""}`);
    const net = fl.recurring + fl.oneTime;
    return `${fl.lines.size.toLocaleString("en-US")} CDM line${fl.lines.size === 1 ? "" : "s"} (${fl.codes.size.toLocaleString("en-US")} unique HCPCS)` +
      (fl.hasRU ? `, ${fmt$(fl.gross)} R&U gross / ${fmt$(fl.mcma)} MC+MA` : ", no R&U activity on these lines") +
      (net > 0 ? `. Counted net ${fmt$(fl.recurring)}${fl.oneTime ? ` recurring + ${fmt$(fl.oneTime)} one-time` : " per year"}` : "") +
      (fl.exposure > 0 ? `. Compliance exposure ${fmt$(fl.exposure)}` : "") +
      (top.length ? `. Largest: ${top.join("; ")}.` : ".");
  };

  // ── Scope numbers ──
  const scope = {
    lines: a.items.length,
    withHcpcs: a.items.filter((i) => (i.hcpcs || "").trim()).length,
    gross: T.gross,
    pharmacy: a.items.filter((i) => PHARM_REV.test(pad4(i.rev).slice(1)) || /pharm/i.test(i.dept)).length,
    lab: a.items.filter((i) => LAB_REV.test(pad4(i.rev).slice(1)) || /\blab/i.test(i.dept)).length,
    supply: a.items.filter((i) => SUPPLY_REV.test(pad4(i.rev).slice(1)) || /suppl/i.test(i.dept)).length,
    retired: new Set(a.items.filter((i) => /^(y|yes|true|1)$/i.test(String(refOf(i.hcpcs)?.retired || ""))).map((i) => i.id)).size,
  };
  const deptGross = (re: RegExp, revRe: RegExp) => a.items.filter((i) => revRe.test(pad4(i.rev).slice(1)) || re.test(i.dept)).reduce((s, i) => s + (ruByCode.get(i.code)?.gross || 0), 0);

  // ══ 1. Executive Summary ══
  const ex = wb.addWorksheet("Executive Summary", { properties: { tabColor: { argb: C.title } }, views: [{ showGridLines: false }] });
  const L = 13; // last column (B..M)
  [3, 40, 9, 11, 16, 16, 24, 9, 48, 48, 44, 44, 14].forEach((w, i) => { ex.getColumn(i + 1).width = w; });
  const logo = logoForExcel(a.logo);
  if (logo) {
    ex.getColumn(L + 1).width = 30;
    ex.addImage(wb.addImage({ base64: logo.base64, extension: logo.extension }), { tl: { col: L, row: 0.1 }, ext: fitLogo(logo.width, logo.height, 200, 56), editAs: "oneCell" } as any);
  }
  banner(ex, 1, 2, L, `HOSPITAL CDM ANALYSIS REPORT  |  ${a.clientName.toUpperCase()}`, C.title, "FFFFFFFF", 14);
  banner(ex, 2, 2, L, hasRU
    ? `${Math.round(T.visits).toLocaleString("en-US")} visits  |  ${fmt$(T.gross)} Gross Charges  |  Pharmacy ${fmt$(deptGross(/pharm/i, PHARM_REV))}  |  Lab ${fmt$(deptGross(/\blab/i, LAB_REV))}  |  Supplies ${fmt$(deptGross(/suppl/i, SUPPLY_REV))}  |  ${a.dataPeriod}`
    : `${a.engagement}  |  Prepared ${a.preparedOn}  |  ${a.findings.length.toLocaleString("en-US")} findings  |  Revenue & Usage not loaded, so dollar impact columns are blank`, C.sub, "FFBDD7EE", 10);
  banner(ex, 4, 2, L, "CDM & REVENUE SCOPE", C.section);
  miniTable(ex, 5, 2,
    ["Hospital CDM Lines", "Lines with HCPCS", "Gross Charges (R&U)", "Pharmacy Lines", "Lab Lines", "Supply Lines", "Retired HCPCS", "Active Formulary Items"],
    [scope.lines.toLocaleString("en-US"), scope.withHcpcs.toLocaleString("en-US"), hasRU ? fmt$(T.gross) : "Not loaded", scope.pharmacy.toLocaleString("en-US"), scope.lab.toLocaleString("en-US"), scope.supply.toLocaleString("en-US"), scope.retired.toLocaleString("en-US"), a.activeFormulary == null ? "Not loaded" : a.activeFormulary.toLocaleString("en-US")],
    [C.val, C.val, C.val, C.val, C.val, C.val, C.red, C.green]);

  banner(ex, 8, 2, L, "PAYER MIX  (R&U Gross Charges)", C.section);
  const payerTot: Record<string, number> = {};
  for (const r of ruByCode.values()) for (const [k, v] of Object.entries(r.payer)) payerTot[k] = (payerTot[k] || 0) + v;
  const byPayerRows = Object.keys(payerTot).length > 0;
  const mix: [string, number][] = byPayerRows
    ? [["Medicare", payerTot.medicare || 0], ["MC Advantage", payerTot.medicare_advantage || 0], ["Commercial", payerTot.commercial || 0], ["Medicaid", payerTot.medicaid || 0], ["Self Pay", payerTot.self_pay || 0],
       ["Other / not classed", Math.max(0, T.gross - Object.values(payerTot).reduce((s, v) => s + v, 0))]]
    : [["Medicare", T.medicare], ["MC Advantage", T.mc_adv], ["MC+MA Total", T.medicare + T.mc_adv], ["All other payers", Math.max(0, T.gross - T.medicare - T.mc_adv)]];
  miniTable(ex, 9, 2, mix.map((m) => m[0]), mix.map((m) => (hasRU ? fmt$(m[1]) : "Not loaded")));
  mix.forEach((m, i) => { const c = ex.getCell(11, 2 + i); c.value = hasRU && T.gross ? m[1] / T.gross : null; c.numFmt = "0.0%"; c.font = { italic: true, size: 10 }; c.alignment = { horizontal: "center" }; });

  const kc = ex.getCell(12, 2); kc.value = "COLUMN HEADER COLOR KEY:"; kc.font = { bold: true, size: 10, color: { argb: "FF404040" } };
  ([[3, "CLIENT DATA", C.client], [5, "CMS / REGULATORY REFERENCE", C.cms], [8, "ANALYTICAL / COMPUTED", C.analytic]] as [number, string, string][]).forEach(([col, t, bg]) => {
    const c = ex.getCell(12, col); c.value = t; fill(c, bg); c.font = { bold: true, size: 9, color: { argb: "FFFFFFFF" } }; c.alignment = { horizontal: "center" };
    ex.mergeCells(12, col, 12, col + (col === 3 ? 1 : 2));
  });
  const kn = ex.getCell(12, 11); kn.value = "Applied to column headers on all detail tabs"; kn.font = { size: 9, color: { argb: "FF595959" } };

  banner(ex, 13, 2, L, "FLAGS REQUIRING REVIEW — RANKED BY FINANCIAL EXPOSURE", C.red, C.title);
  const FH = ["Flag", "Count", "Priority", "Gross $ Impact", "MC+MA $ Impact", "Fee Schedule Ref", "R&U Data", "Key Findings", "Flag Definition", "Questions", "Action", "Counted Net (Summary rules)"];
  plainHeader(ex, 14, FH, C.section, 2);
  let r = 15;
  const flagStart = r;
  flags.forEach((fl, i) => {
    const z = i % 2 === 0;
    const link = { formula: `HYPERLINK("#'${"__SHEET__"}'!A1","${fl.tab.replace(/"/g, '""')}")`, result: plainTab(fl.tab) };
    cell(ex, r, 2, link, { zebra: z, bold: true });
    cell(ex, r, 3, fl.lines.size, { fillArgb: C.red, bold: true, color: "FFC00000" }).alignment = { horizontal: "center", vertical: "top" };
    const pc = cell(ex, r, 4, fl.priority, { bold: true }); fill(pc, PRIO_FILL[fl.priority]); pc.font = { bold: true, size: 10, color: { argb: PRIO_FONT[fl.priority] } }; pc.alignment = { horizontal: "center", vertical: "top" };
    cell(ex, r, 5, hasRU ? r2(fl.gross) : null, { money: true, zebra: z });
    cell(ex, r, 6, hasRU ? r2(fl.mcma) : null, { money: true, zebra: z });
    cell(ex, r, 7, feeScheduleRef(fl.tab), { zebra: z, wrap: true });
    cell(ex, r, 8, fl.hasRU ? "Yes" : "No", { zebra: z }).alignment = { horizontal: "center", vertical: "top" };
    cell(ex, r, 9, keyFindings(fl), { zebra: z, wrap: true });
    cell(ex, r, 10, fl.definition, { zebra: z, wrap: true });
    cell(ex, r, 11, fl.question || "", { zebra: z, wrap: true, color: C.q });
    cell(ex, r, 12, fl.action ? `${fl.action}\nSee ${plainTab(fl.tab)} tab for line detail.` : `See ${plainTab(fl.tab)} tab for line detail.`, { zebra: z, wrap: true, color: C.act });
    cell(ex, r, 13, r2(fl.recurring + fl.oneTime), { money: true, zebra: z });
    ex.getRow(r).height = 64;
    (fl as any)._row = r;
    r++;
  });
  if (notTied.length) {
    const z = flags.length % 2 === 0;
    const k = notTied.reduce((acc, f) => { const c = countedFor(f as any); acc.rec += c.recurring; acc.one += c.oneTime; acc.exp += c.exposure; return acc; }, { rec: 0, one: 0, exp: 0 });
    cell(ex, r, 2, "Findings not tied to a CDM line (rates and patterns)", { zebra: z, bold: true });
    cell(ex, r, 3, notTied.length, { zebra: z, bold: true }).alignment = { horizontal: "center", vertical: "top" };
    cell(ex, r, 4, "INFO", { zebra: z }).alignment = { horizontal: "center", vertical: "top" };
    cell(ex, r, 5, null, { zebra: z }); cell(ex, r, 6, null, { zebra: z });
    cell(ex, r, 7, "Claims extract / R&U", { zebra: z });
    cell(ex, r, 8, hasRU ? "Yes" : "No", { zebra: z });
    cell(ex, r, 9, `${notTied.length} findings from a rate or a payer pattern, so there's no single CDM line to show them on.${k.exp ? ` Compliance exposure ${fmt$(k.exp)}.` : ""}`, { zebra: z, wrap: true });
    cell(ex, r, 10, "Level distribution, denial patterns and other rate-based checks.", { zebra: z, wrap: true });
    cell(ex, r, 11, "", { zebra: z }); cell(ex, r, 12, "See the Findings Not Tied to a Line tab.", { zebra: z, color: C.act });
    cell(ex, r, 13, r2(k.rec + k.one), { money: true, zebra: z });
    ex.getRow(r).height = 40;
    r++;
  }
  const flagEnd = r - 1;
  r++;

  // Net realizable: the Summary page's numbers, and the check that the flags add up to them.
  banner(ex, r, 2, L, "NET REALIZABLE OPPORTUNITY  (same figures as the Summary page)", C.section); r++;
  plainHeader(ex, r, ["", "Expected", "Low", "High"], C.mini === "" ? C.section : C.section, 2); r++;
  const o = a.opp;
  const kvRow = (label: string, vals: (number | null)[], money = true) => {
    cell(ex, r, 2, label, { bold: true });
    vals.forEach((v, i) => cell(ex, r, 3 + i, v == null ? null : r2(v), { money }));
    r++;
  };
  const HEAD = r; kvRow("Net recurring per year", [o.netRecurring, o.lowRecurring, o.highRecurring]);
  kvRow("Net one-time", [o.netOneTime, o.lowOneTime, o.highOneTime]);
  kvRow("Compliance exposure (cost of inaction)", [o.exposureTotal]);
  kvRow("Client-facing findings", [o.counted], false);
  kvRow("Count-only findings (never in the dollars)", [o.judgment], false);
  r++;
  const tieRec = r2(flags.reduce((s, f) => s + f.recurring, 0) + notTied.reduce((s, f) => s + countedFor(f as any).recurring, 0));
  const tieOne = r2(flags.reduce((s, f) => s + f.oneTime, 0) + notTied.reduce((s, f) => s + countedFor(f as any).oneTime, 0));
  const tieExp = r2(flags.reduce((s, f) => s + f.exposure, 0) + notTied.reduce((s, f) => s + countedFor(f as any).exposure, 0));
  const ok = Math.abs(tieRec - r2(o.netRecurring)) < 0.05 && Math.abs(tieOne - r2(o.netOneTime)) < 0.05 && Math.abs(tieExp - r2(o.exposureTotal)) < 0.05;
  cell(ex, r, 2, "Sum of the flags above (recurring + one-time)", { bold: true });
  cell(ex, r, 3, { formula: `SUM(M${flagStart}:M${flagEnd})`, result: r2(tieRec + tieOne) }, { money: true });
  cell(ex, r, 4, "Summary page", { bold: true });
  cell(ex, r, 5, { formula: `C${HEAD}+C${HEAD + 1}`, result: r2(o.netRecurring + o.netOneTime) }, { money: true });
  r++;
  const chk = ex.getCell(r, 2);
  chk.value = { formula: `IF(ABS(C${r - 1}-E${r - 1})<0.05,"Check: the flags tie to the Summary page","Check: the flags DO NOT tie to the Summary page")`, result: ok ? "Check: the flags tie to the Summary page" : "Check: the flags DO NOT tie to the Summary page" } as any;
  chk.font = { bold: true, size: 11, color: { argb: ok ? "FF15803D" : "FFB91C1C" } };
  r += 2;
  const notes = [
    "Gross $ Impact = R&U gross charges on the distinct CDM lines a flag touches; MC+MA $ Impact = the Medicare and Medicare Advantage part. Both show the size of what's affected, not revenue, and a line on two flags counts in both.",
    "Counted Net uses the Summary page rules: client-facing findings only, net after realization rates by payer class, recurring and one-time kept apart, compliance as exposure.",
    `Prepared ${a.preparedOn}. ${a.engagement}. Data period ${a.dataPeriod}.`,
  ];
  for (const t of notes) { const c = ex.getCell(r, 2); c.value = t; c.font = { size: 9, italic: true, color: { argb: "FF595959" } }; ex.mergeCells(r, 2, r, L); c.alignment = { wrapText: true }; ex.getRow(r).height = 24; r++; }
  for (const [k, v] of Object.entries(a.references || {})) { cell(ex, r, 2, k); cell(ex, r, 3, v || "not recorded"); r++; }
  ex.views = [{ state: "frozen", ySplit: 3, showGridLines: false }];

  // ══ 2. Impact Analysis (markup band by department) ══
  used.add("executive summary");
  const ia = wb.addWorksheet(sheetName("Impact Analysis", used), { views: [{ showGridLines: false }] });
  [34, 13, 16, 16, 14, 14, 20, 60].forEach((w, i) => { ia.getColumn(i + 1).width = w; });
  banner(ia, 1, 1, 8, "IMPACT ANALYSIS — DEPARTMENTAL REPRICING OPPORTUNITY (MARKUP BAND vs MEDICARE FEE SCHEDULE)", C.title, "FFFFFFFF", 13);
  banner(ia, 2, 1, 8, "Lines priced below the 2.75x floor or far above the 3.25x top of the target band, by department. The repricing gap is to the 2.75x floor on R&U units; it applies to charge-based volume only, not recoverable Medicare revenue.", C.sub, "FFBDD7EE", 9, false);
  const GAP_RE = /floor \(\$([\d,.]+)\) is \$([\d,.]+) on ([\d,]+) R&U units/;
  const deptIA = new Map<string, { below: number; above: number; gap: number; gross: number; mcma: number; codes: Set<string> }>();
  for (const f of a.findings) {
    if (f.rule_id !== "U" && f.rule_id !== "MK.high") continue;
    const it = f.charge_item_id ? itemById.get(f.charge_item_id) : undefined;
    const d = it?.dept || "(no department)";
    const row = deptIA.get(d) || { below: 0, above: 0, gap: 0, gross: 0, mcma: 0, codes: new Set<string>() };
    if (f.rule_id === "U") { row.below++; const m = GAP_RE.exec(f.description || ""); if (m) row.gap += n(m[2].replace(/,/g, "")) * n(m[3].replace(/,/g, "")); }
    else row.above++;
    if (it && !row.codes.has(it.code)) { row.codes.add(it.code); const u = ruByCode.get(it.code); if (u) { row.gross += u.gross; row.mcma += u.mc_ma; } }
    deptIA.set(d, row);
  }
  plainHeader(ia, 4, ["Department", "Lines flagged", "R&U Gross Charges", "R&U MC+MA", "Lines Below 2.75x", "Lines Above Band", "Repricing Opportunity (to 2.75x floor)", "Questions"], C.section);
  let ir = 5;
  const iaRows = [...deptIA.entries()].sort((x, y) => y[1].gap - x[1].gap || y[1].below - x[1].below);
  iaRows.forEach(([d, v], i) => {
    const z = i % 2 === 0;
    cell(ia, ir, 1, d, { zebra: z, bold: true }); cell(ia, ir, 2, v.codes.size, { zebra: z }); cell(ia, ir, 3, hasRU ? r2(v.gross) : null, { money: true, zebra: z });
    cell(ia, ir, 4, hasRU ? r2(v.mcma) : null, { money: true, zebra: z }); cell(ia, ir, 5, v.below, { zebra: z }); cell(ia, ir, 6, v.above, { zebra: z });
    cell(ia, ir, 7, r2(v.gap), { money: true, zebra: z }); cell(ia, ir, 8, v.below ? "Should these lines move up to the 2.75x floor under the facility's markup policy?" : "", { zebra: z, color: C.q, wrap: true });
    ir++;
  });
  if (iaRows.length) {
    cell(ia, ir, 1, `TOTAL (${iaRows.length} department${iaRows.length === 1 ? "" : "s"})`, { bold: true, fillArgb: C.val });
    for (const [col, letter] of [[2, "B"], [3, "C"], [4, "D"], [5, "E"], [6, "F"], [7, "G"]] as [number, string][]) {
      const v = iaRows.reduce((s, [, x]) => s + (col === 2 ? x.codes.size : col === 3 ? x.gross : col === 4 ? x.mcma : col === 5 ? x.below : col === 6 ? x.above : x.gap), 0);
      cell(ia, ir, col, { formula: `SUM(${letter}5:${letter}${ir - 1})`, result: r2(v) }, { money: col >= 3 && col <= 4 || col === 7, bold: true, fillArgb: C.val });
    }
  } else {
    const c = ia.getCell(5, 1); c.value = "No markup-band findings in this run. The markup band needs the locality fee schedule and the MAC answer (setup question 1); until then the rule waits instead of using national amounts."; c.font = { italic: true, size: 10, color: { argb: "FF595959" } }; ia.mergeCells(5, 1, 5, 8); c.alignment = { wrapText: true }; ia.getRow(5).height = 30;
  }
  ia.views = [{ state: "frozen", ySplit: 4, showGridLines: false }];

  // ══ 3. Area summaries ══
  const areaSheet = (title: string, sub: string, metrics: [string, string | number, string?][], fams: RuleFamily[], tabRe: RegExp) => {
    const ws = wb.addWorksheet(sheetName(title, used), { views: [{ showGridLines: false }] });
    [3, 38, 9, 11, 16, 16, 24, 9, 48, 48, 44, 44].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    banner(ws, 1, 2, 12, title.toUpperCase(), C.title, "FFFFFFFF", 13);
    banner(ws, 2, 2, 12, sub, C.sub, "FFBDD7EE", 10, false);
    banner(ws, 4, 2, 12, "KEY METRICS", C.section);
    miniTable(ws, 5, 2, metrics.map((m) => m[0]), metrics.map((m) => m[1]), metrics.map((m) => m[2] || C.val));
    banner(ws, 8, 2, 12, "FLAGS REQUIRING REVIEW — RANKED BY FINANCIAL EXPOSURE", C.red, C.title);
    plainHeader(ws, 9, FH.slice(0, 11), C.section, 2);
    let rr = 10;
    flags.filter((fl) => fams.includes(fl.family) || tabRe.test(fl.tab)).forEach((fl, i) => {
      const z = i % 2 === 0;
      cell(ws, rr, 2, plainTab(fl.tab), { zebra: z, bold: true });
      cell(ws, rr, 3, fl.lines.size, { fillArgb: C.red, bold: true, color: "FFC00000" });
      const pc = cell(ws, rr, 4, fl.priority, { bold: true }); fill(pc, PRIO_FILL[fl.priority]); pc.font = { bold: true, size: 10, color: { argb: PRIO_FONT[fl.priority] } };
      cell(ws, rr, 5, hasRU ? r2(fl.gross) : null, { money: true, zebra: z }); cell(ws, rr, 6, hasRU ? r2(fl.mcma) : null, { money: true, zebra: z });
      cell(ws, rr, 7, feeScheduleRef(fl.tab), { zebra: z, wrap: true }); cell(ws, rr, 8, fl.hasRU ? "Yes" : "No", { zebra: z });
      cell(ws, rr, 9, keyFindings(fl), { zebra: z, wrap: true }); cell(ws, rr, 10, fl.definition, { zebra: z, wrap: true });
      cell(ws, rr, 11, fl.question || "", { zebra: z, wrap: true, color: C.q }); cell(ws, rr, 12, fl.action || "", { zebra: z, wrap: true, color: C.act });
      ws.getRow(rr).height = 60; rr++;
    });
    if (rr === 10) { const c = ws.getCell(10, 2); c.value = "No flags in this area."; c.font = { italic: true, size: 10, color: { argb: "FF595959" } }; }
  };
  const inArea = (re: RegExp, revRe: RegExp) => a.items.filter((i) => revRe.test(pad4(i.rev).slice(1)) || re.test(i.dept));
  {
    const ph = inArea(/pharm/i, PHARM_REV);
    const phGross = ph.reduce((s, i) => s + (ruByCode.get(i.code)?.gross || 0), 0);
    const withAsp = ph.filter((i) => nz(n(refOf(i.hcpcs)?.asp))).length;
    areaSheet("Pharmacy Summary", `${ph.length.toLocaleString("en-US")} pharmacy CDM lines  |  ${hasRU ? `Gross ${fmt$(phGross)}  |  ` : ""}${ph.filter((i) => i.hcpcs).length.toLocaleString("en-US")} with HCPCS  |  ${withAsp.toLocaleString("en-US")} with an ASP payment limit`,
      [["Total Pharmacy Lines", ph.length.toLocaleString("en-US")], ["Gross Charges", hasRU ? fmt$(phGross) : "Not loaded"], ["Active Formulary", a.activeFormulary == null ? "Not loaded" : a.activeFormulary.toLocaleString("en-US"), C.green],
       ["Lines with HCPCS", ph.filter((i) => i.hcpcs).length.toLocaleString("en-US")], ["Lines with ASP", withAsp.toLocaleString("en-US")], ["Lines without HCPCS", ph.filter((i) => !i.hcpcs).length.toLocaleString("en-US"), C.yellow]],
      ["pharmacy"], /pharm|drug|asp|340b|ndc|formulary|rev ?637|self-admin|billing unit|uom|waste/i);
  }
  {
    const lb = inArea(/\blab/i, LAB_REV);
    const lbGross = lb.reduce((s, i) => s + (ruByCode.get(i.code)?.gross || 0), 0);
    const withClfs = lb.filter((i) => nz(n(refOf(i.hcpcs)?.clfs)));
    const over5 = withClfs.filter((i) => n(i.price) > 5 * n(refOf(i.hcpcs)?.clfs)).length;
    const under = withClfs.filter((i) => n(i.price) > 0 && n(i.price) < n(refOf(i.hcpcs)?.clfs)).length;
    areaSheet("Clinical Laboratory Summary", `${lb.length.toLocaleString("en-US")} CDM lines in lab scope  |  ${hasRU ? `Gross ${fmt$(lbGross)}  |  ` : ""}${withClfs.length.toLocaleString("en-US")} with a CLFS rate`,
      [["Total Lab Lines (Scope)", lb.length.toLocaleString("en-US")], ["Gross Charges", hasRU ? fmt$(lbGross) : "Not loaded"], ["Lines with CLFS", withClfs.length.toLocaleString("en-US"), C.green],
       ["Lines Missing CLFS", (lb.length - withClfs.length).toLocaleString("en-US"), C.yellow], ["Price >5x CLFS", over5.toLocaleString("en-US"), C.red], ["Price <CLFS (Underpriced)", under.toLocaleString("en-US"), C.red],
       ["Zero Price Lines", lb.filter((i) => i.price != null && n(i.price) === 0).length.toLocaleString("en-US"), C.yellow], ["Panel Codes (80xxx)", lb.filter((i) => /^80\d{3}$/.test(i.hcpcs)).length.toLocaleString("en-US")]],
      ["lab"], /lab|clfs|panel|clia|waived|qw/i);
  }
  {
    const sp = inArea(/suppl/i, SUPPLY_REV);
    const spGross = sp.reduce((s, i) => s + (ruByCode.get(i.code)?.gross || 0), 0);
    const r278 = sp.filter((i) => pad4(i.rev) === "0278");
    areaSheet("Supply Summary", `${sp.length.toLocaleString("en-US")} CDM lines in supply scope (Rev Code 027x and supply departments)${hasRU ? `  |  Gross ${fmt$(spGross)}` : ""}`,
      [["Total Supply Lines", sp.length.toLocaleString("en-US")], ["Gross Charges", hasRU ? fmt$(spGross) : "Not loaded"], ["Lines with HCPCS", sp.filter((i) => i.hcpcs).length.toLocaleString("en-US")],
       ["Lines with R&U Activity", sp.filter((i) => ruByCode.has(i.code)).length.toLocaleString("en-US"), C.green], ["Zero Price Lines", sp.filter((i) => i.price != null && n(i.price) === 0).length.toLocaleString("en-US"), C.yellow],
       ["Missing Price", sp.filter((i) => i.price == null).length.toLocaleString("en-US"), C.yellow], ["Rev Code 278 Lines", r278.length.toLocaleString("en-US")], ["Rev Code 278 Gross", hasRU ? fmt$(r278.reduce((s, i) => s + (ruByCode.get(i.code)?.gross || 0), 0)) : "Not loaded"]],
      ["surgery"], /suppl|device|item master|c-code|implant/i);
  }

  // ══ 4. FLAG tabs ══
  const COLS: { h: string; src: Src; w: number; get: (f: CarFinding, it: CarItem | undefined, ref: CarRef | undefined, u: any) => any; money?: boolean | 2; opt?: boolean }[] = [
    { h: "CDM Code", src: "client", w: 12, get: (f, it) => it?.code || f.charge_code || "" },
    { h: "HCPCS", src: "cms", w: 10, get: (_f, it) => it?.hcpcs || "" },
    { h: "Short Description", src: "client", w: 32, get: (_f, it, ref) => it?.desc || ref?.short_desc || "" },
    { h: "Department", src: "client", w: 24, get: (_f, it) => it?.dept || "" },
    { h: "Rev Code", src: "client", w: 9, get: (_f, it) => it?.rev || "" },
    { h: "Price", src: "client", w: 11, get: (_f, it) => (it?.price == null ? null : r2(n(it.price))), money: 2 },
    { h: "SI", src: "cms", w: 6, get: (_f, _it, ref) => ref?.si || "", opt: true },
    { h: "APC Payment", src: "cms", w: 12, get: (_f, _it, ref) => nz(n(ref?.apc_payment)), money: 2, opt: true },
    { h: "MC Fee Schedule (national)", src: "cms", w: 14, get: (_f, _it, ref) => nz(n(ref?.mc_fee)), money: 2, opt: true },
    { h: "CLFS", src: "cms", w: 10, get: (_f, _it, ref) => nz(n(ref?.clfs)), money: 2, opt: true },
    { h: "ASP Payment Limit", src: "cms", w: 12, get: (_f, _it, ref) => nz(n(ref?.asp)), money: 2, opt: true },
    { h: "R&U Units", src: "client", w: 10, get: (_f, _it, _r, u) => (u ? Math.round(u.units) : null) },
    { h: "R&U Gross Charges", src: "client", w: 14, get: (_f, _it, _r, u) => (u ? r2(u.gross) : null), money: true },
    { h: "R&U MC+MA", src: "client", w: 12, get: (_f, _it, _r, u) => (u ? r2(u.mc_ma) : null), money: true },
    { h: "Flag Reason", src: "analytic", w: 52, get: (f) => f.description || f.title || "" },
    { h: "Recommended Action", src: "analytic", w: 44, get: (f) => f.client_change || f.recommendation || "" },
    { h: "Questions", src: "analytic", w: 34, get: (f) => f.question || "" },
    { h: "Owner", src: "analytic", w: 20, get: (f) => f.owner_dept || "" },
    { h: "Level", src: "analytic", w: 10, get: (f) => (f.level === "$" ? "Dollars" : f.level === "compliance" ? "Compliance" : f.level === "gate" ? "Question" : "Count only") },
    { h: "Status", src: "analytic", w: 13, get: (f) => f.client_status || "included" },
    { h: "Counted Net", src: "analytic", w: 13, get: (f) => { const k = countedFor(f as any); return r2(k.recurring + k.oneTime); }, money: true },
    { h: "Counted Exposure", src: "analytic", w: 13, get: (f) => r2(countedFor(f as any).exposure), money: true },
  ];
  for (const fl of flags) {
    const fs = fl.findings.slice().sort((x, y) => codeOf(x).localeCompare(codeOf(y)));
    const rows = fs.map((f) => { const it = f.charge_item_id ? itemById.get(f.charge_item_id) : undefined; return { f, it, ref: refOf(it?.hcpcs || ""), u: ruByCode.get(it?.code || f.charge_code || "") }; });
    const cols = COLS.filter((c) => !c.opt || rows.some((x) => { const v = c.get(x.f, x.it, x.ref, x.u); return v != null && v !== ""; }));
    const name = sheetName(`FLAG - ${plainTab(fl.tab)}`, used);
    fl.sheet = name;
    const ws = wb.addWorksheet(name, { properties: { tabColor: { argb: BANNER[fl.priority][0] } }, views: [{ showGridLines: false }] });
    cols.forEach((c, i) => { ws.getColumn(i + 1).width = c.w; });
    const [b1, b2] = BANNER[fl.priority];
    banner(ws, 1, 1, cols.length, `FLAG: ${plainTab(fl.tab).toUpperCase()}  |  ${fl.lines.size.toLocaleString("en-US")} line${fl.lines.size === 1 ? "" : "s"}  |  ${fl.priority}${hasRU ? `  |  ${fmt$(fl.gross)} R&U gross` : ""}${fl.recurring + fl.oneTime > 0 ? `  |  counted net ${fmt$(fl.recurring + fl.oneTime)}` : ""}`, b1);
    banner(ws, 2, 1, cols.length, `CDM Charge Code (col A) for lookup. ${fl.definition}  Reference: ${feeScheduleRef(fl.tab)}.`, b2, "FFFFFFFF", 9);
    headerRow(ws, 3, cols);
    rows.forEach((x, i) => {
      const z = i % 2 === 0;
      cols.forEach((c, j) => {
        const v = c.get(x.f, x.it, x.ref, x.u);
        const cc = cell(ws, 4 + i, j + 1, v === "" ? null : v, { money: c.money, zebra: z, wrap: c.w >= 32 });
        if (j === 0) { fill(cc, C.code); cc.font = { bold: true, size: 10, color: { argb: C.title } }; cc.numFmt = "@"; }
        if (c.h === "Questions") cc.font = { size: 10, color: { argb: C.q } };
        if (c.h === "Recommended Action") cc.font = { size: 10, color: { argb: C.act } };
      });
    });
    ws.getColumn(2).numFmt = "@";
    ws.views = [{ state: "frozen", ySplit: 3, xSplit: 1, showGridLines: false }];
    ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
  }
  // Exec summary flag links point at the real sheet names now.
  for (const fl of flags) {
    const row = (fl as any)._row as number;
    ex.getCell(row, 2).value = { formula: `HYPERLINK("#'${fl.sheet.replace(/'/g, "''")}'!A1","${plainTab(fl.tab).replace(/"/g, '""')}")`, result: plainTab(fl.tab) } as any;
    ex.getCell(row, 2).font = { bold: true, size: 10, color: { argb: C.title }, underline: true };
  }

  // ══ 5. Findings not tied to a line ══
  if (notTied.length) {
    const ws = wb.addWorksheet(sheetName("Findings Not Tied to a Line", used), { views: [{ showGridLines: false }] });
    const H = [{ h: "Finding", src: "analytic" as Src, w: 46 }, { h: "Report Tab", src: "analytic" as Src, w: 28 }, { h: "Basis", src: "client" as Src, w: 46 }, { h: "Owner", src: "analytic" as Src, w: 22 }, { h: "Level", src: "analytic" as Src, w: 11 }, { h: "Recommended Action", src: "analytic" as Src, w: 44 }, { h: "Questions", src: "analytic" as Src, w: 34 }, { h: "Status", src: "analytic" as Src, w: 12 }, { h: "Counted Net", src: "analytic" as Src, w: 13 }, { h: "Counted Exposure", src: "analytic" as Src, w: 13 }];
    H.forEach((c, i) => { ws.getColumn(i + 1).width = c.w; });
    banner(ws, 1, 1, H.length, `FINDINGS NOT TIED TO A CDM LINE  |  ${notTied.length} findings`, C.section);
    banner(ws, 2, 1, H.length, "These come from a rate or a payer pattern (level distribution, denial patterns, claims checks), so there's no single CDM line to show them on.", C.sub, "FFBDD7EE", 9, false);
    headerRow(ws, 3, H);
    notTied.forEach((f, i) => {
      const k = countedFor(f as any); const z = i % 2 === 0;
      [f.title || f.client_issue || "", plainTab(carTabOf(f)), f.basis || "", f.owner_dept || "", f.level === "$" ? "Dollars" : f.level === "compliance" ? "Compliance" : f.level === "gate" ? "Question" : "Count only",
        f.client_change || f.recommendation || "", f.question || "", f.client_status || "included", r2(k.recurring + k.oneTime), r2(k.exposure)]
        .forEach((v, j) => cell(ws, 4 + i, j + 1, v === "" ? null : v, { zebra: z, money: j >= 8, wrap: H[j].w >= 34 }));
    });
    ws.views = [{ state: "frozen", ySplit: 3, showGridLines: false }];
  }

  // ══ 6. R&U by Charge Code ══
  if (hasRU) {
    const ws = wb.addWorksheet(sheetName("R&U by Charge Code", used), { views: [{ showGridLines: false }] });
    const payerCols = byPayerRows ? ["Commercial $", "Medicaid $", "Self Pay $"] : ["All Other Payers $"];
    const H = ["Charge Code", "HCPCS", "Rev Code", "Description", "Department", "Units", "Gross Charges", "Avg Charge", "Visits", "Medicare $", "MC Adv $", "MC+MA Total", "MC+MA %", ...payerCols];
    [12, 9, 9, 36, 26, 10, 14, 11, 9, 13, 13, 13, 9, 13, 13, 13].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    banner(ws, 1, 1, H.length, `CHARGE CODE REVENUE & UTILIZATION  |  ${a.dataPeriod}  |  ${ruByCode.size.toLocaleString("en-US")} charge codes  |  ${fmt$(T.gross)} gross`, C.title);
    banner(ws, 2, 1, H.length, "Charge Code (col A) for CDM lookup. All activity rolled up by charge code, highest gross first.", "FF595959", "FFFFFFFF", 9, false);
    plainHeader(ws, 3, H, "FF404040");
    const list = [...ruByCode.entries()].sort((x, y) => y[1].gross - x[1].gross);
    list.forEach(([code, u], i) => {
      const it = itemByCode.get(code); const z = i % 2 === 0;
      const other = Math.max(0, u.gross - u.medicare - u.mc_adv);
      const vals: any[] = [code, it?.hcpcs || "", it?.rev || "", it?.desc || "", it?.dept || "", Math.round(u.units), r2(u.gross), u.units ? r2(u.gross / u.units) : null, Math.round(u.visits),
        r2(u.medicare), r2(u.mc_adv), r2(u.mc_ma), u.gross ? u.mc_ma / u.gross : null,
        ...(byPayerRows ? [r2(u.payer.commercial || 0), r2(u.payer.medicaid || 0), r2(u.payer.self_pay || 0)] : [r2(other)])];
      vals.forEach((v, j) => { const c = cell(ws, 4 + i, j + 1, v, { zebra: z, money: [6, 9, 10, 11].includes(j) || j >= 13 ? true : j === 7 ? 2 : undefined }); if (j === 12 && v != null) c.numFmt = "0.0%"; if (j === 0) { fill(c, C.code); c.font = { bold: true, size: 10, color: { argb: C.title } }; } });
    });
    ws.getColumn(1).numFmt = "@";
    ws.views = [{ state: "frozen", ySplit: 3, xSplit: 1, showGridLines: false }];
    ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: H.length } };

    // ══ 7. Dept Revenue Summary ══
    const ds = wb.addWorksheet(sheetName("Dept Revenue Summary", used), { views: [{ showGridLines: false }] });
    const deptOf = (code: string) => itemByCode.get(code)?.dept || a.usage.find((u) => u.charge_code === code)?.department || "(no department)";
    const byDept = new Map<string, { gross: number; units: number; visits: number; hcpcs: Set<string>; medicare: number; mc_adv: number; mc_ma: number; payer: Record<string, number> }>();
    for (const [code, u] of ruByCode) {
      const d = deptOf(code);
      const x = byDept.get(d) || { gross: 0, units: 0, visits: 0, hcpcs: new Set<string>(), medicare: 0, mc_adv: 0, mc_ma: 0, payer: {} };
      x.gross += u.gross; x.units += u.units; x.visits += u.visits; x.medicare += u.medicare; x.mc_adv += u.mc_adv; x.mc_ma += u.mc_ma;
      const h = itemByCode.get(code)?.hcpcs; if (h) x.hcpcs.add(h);
      for (const [k, v] of Object.entries(u.payer)) x.payer[k] = (x.payer[k] || 0) + v;
      byDept.set(d, x);
    }
    const DH = ["Department", "Gross Charges", "Units", "Visits", "Unique HCPCS", "Medicare $", "MC Advantage $", "MC+MA Total", "MC+MA %", ...payerCols];
    [32, 15, 11, 10, 11, 14, 14, 14, 9, 14, 14, 14].forEach((w, i) => { ds.getColumn(i + 1).width = w; });
    banner(ds, 1, 1, DH.length, `DEPARTMENT REVENUE SUMMARY  |  ${a.dataPeriod}  |  ${byDept.size} Departments`, C.title);
    banner(ds, 2, 1, DH.length, "Revenue and utilization by department. Use to prioritize CDM work by where the charges are.", C.sub, "FFBDD7EE", 9, false);
    plainHeader(ds, 3, DH, C.section);
    const dl = [...byDept.entries()].sort((x, y) => y[1].gross - x[1].gross);
    dl.forEach(([d, x], i) => {
      const z = i % 2 === 0;
      const vals: any[] = [d, r2(x.gross), Math.round(x.units), Math.round(x.visits), x.hcpcs.size, r2(x.medicare), r2(x.mc_adv), r2(x.mc_ma), x.gross ? x.mc_ma / x.gross : null,
        ...(byPayerRows ? [r2(x.payer.commercial || 0), r2(x.payer.medicaid || 0), r2(x.payer.self_pay || 0)] : [r2(Math.max(0, x.gross - x.medicare - x.mc_adv))])];
      vals.forEach((v, j) => { const c = cell(ds, 4 + i, j + 1, v, { zebra: z, bold: j === 0, money: [1, 5, 6, 7].includes(j) || j >= 9 }); if (j === 8 && v != null) c.numFmt = "0.0%"; });
    });
    const tr = 4 + dl.length;
    cell(ds, tr, 1, "TOTAL", { bold: true, fillArgb: C.val });
    const tot = [dl.reduce((s, [, x]) => s + x.gross, 0), dl.reduce((s, [, x]) => s + x.units, 0), dl.reduce((s, [, x]) => s + x.visits, 0), new Set(dl.flatMap(([, x]) => [...x.hcpcs])).size,
      dl.reduce((s, [, x]) => s + x.medicare, 0), dl.reduce((s, [, x]) => s + x.mc_adv, 0), dl.reduce((s, [, x]) => s + x.mc_ma, 0)];
    ["B", "C", "D", "E", "F", "G", "H"].forEach((L2, j) => cell(ds, tr, j + 2, j === 3 ? tot[3] : { formula: `SUM(${L2}4:${L2}${tr - 1})`, result: r2(tot[j]) }, { bold: true, fillArgb: C.val, money: [0, 4, 5, 6].includes(j) }));
    ds.views = [{ state: "frozen", ySplit: 3, xSplit: 1, showGridLines: false }];
  }

  // ══ 8. Hospital CDM + All Flags ══
  {
    const ws = wb.addWorksheet(sheetName("Hospital CDM + All Flags", used), { views: [{ showGridLines: false }] });
    const flagCols = flags.map((fl) => plainTab(fl.tab));
    const flagsByItem = new Map<string, Set<number>>();
    flags.forEach((fl, k) => { for (const f of fl.findings) if (f.charge_item_id) { const s = flagsByItem.get(f.charge_item_id) || new Set<number>(); s.add(k); flagsByItem.set(f.charge_item_id, s); } });
    const base: { h: string; src: Src; w: number }[] = [
      { h: "CDM Code", src: "client", w: 12 }, { h: "Department", src: "client", w: 24 }, { h: "Description", src: "client", w: 34 }, { h: "Rev Code", src: "client", w: 9 },
      { h: "HCPCS", src: "client", w: 9 }, { h: "CDM Modifier", src: "client", w: 9 }, { h: "Price", src: "client", w: 11 },
      { h: "SI", src: "cms", w: 6 }, { h: "APC Payment", src: "cms", w: 11 }, { h: "MC Fee Sched (national)", src: "cms", w: 12 }, { h: "CLFS", src: "cms", w: 10 }, { h: "ASP", src: "cms", w: 10 }, { h: "Retired (HCPCS file)", src: "cms", w: 10 },
      { h: "Markup vs MC", src: "analytic", w: 10 }, { h: "R&U Units", src: "client", w: 10 }, { h: "R&U Gross", src: "client", w: 13 }, { h: "R&U MC+MA", src: "client", w: 12 },
      { h: "Flag Count", src: "analytic", w: 8 },
    ];
    const H = [...base, ...flagCols.map((h) => ({ h, src: "analytic" as Src, w: Math.min(16, Math.max(9, Math.ceil(h.length / 2))) }))];
    H.forEach((c, i) => { ws.getColumn(i + 1).width = c.w; });
    headerRow(ws, 1, H);
    const sorted = a.items.slice().sort((x, y) => x.code.localeCompare(y.code));
    sorted.forEach((it, i) => {
      const ref = refOf(it.hcpcs); const u = ruByCode.get(it.code); const fl = flagsByItem.get(it.id);
      const tint = fl ? (i % 2 ? "FFFFF0F0" : "FFFFE8E8") : i % 2 ? undefined : C.zebra;
      const mc = n(ref?.mc_fee);
      const vals: any[] = [it.code, it.dept, it.desc, it.rev, it.hcpcs, it.modifier || "", it.price == null ? null : r2(n(it.price)),
        ref?.si || "", nz(n(ref?.apc_payment)), nz(mc), nz(n(ref?.clfs)), nz(n(ref?.asp)), /^(y|yes|true|1)$/i.test(String(ref?.retired || "")) ? "YES" : "",
        mc > 0 && n(it.price) > 0 ? r2(n(it.price) / mc) : null, u ? Math.round(u.units) : null, u ? r2(u.gross) : null, u ? r2(u.mc_ma) : null, fl ? fl.size : 0,
        ...flags.map((_, k) => (fl?.has(k) ? "YES" : ""))];
      const row = ws.getRow(2 + i);
      vals.forEach((v, j) => {
        const c = row.getCell(j + 1); c.value = v === "" ? null : v; c.font = { size: 10 };
        if (tint) fill(c, tint);
        if ([6, 8, 9, 10, 11].includes(j) && typeof v === "number") c.numFmt = MONEY2;
        if ([15, 16].includes(j) && typeof v === "number") c.numFmt = MONEY;
        if (v === "YES") { fill(c, C.yes); c.font = { bold: true, size: 10, color: { argb: "FFFFFFFF" } }; c.alignment = { horizontal: "center" }; }
        if (j === 0) { fill(c, C.code); c.font = { bold: true, size: 10, color: { argb: C.title } }; }
      });
    });
    ws.getColumn(1).numFmt = "@"; ws.getColumn(5).numFmt = "@";
    ws.views = [{ state: "frozen", ySplit: 1, xSplit: 1, showGridLines: false }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: H.length } };
  }

  return {
    buffer: Buffer.from(await toBytes(wb)),
    sheets: wb.worksheets.map((w) => w.name),
    flags: flags.map((fl) => ({ tab: fl.tab, sheet: fl.sheet, count: fl.lines.size, gross: r2(fl.gross), mcma: r2(fl.mcma), priority: fl.priority, recurring: r2(fl.recurring), oneTime: r2(fl.oneTime), exposure: r2(fl.exposure) })),
    scope,
    tieOut: { recurring: tieRec, oneTime: tieOne, exposure: tieExp, headRecurring: r2(o.netRecurring), headOneTime: r2(o.netOneTime), headExposure: r2(o.exposureTotal), ok },
  };
}
