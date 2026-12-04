// ─── Internal report (xlsx, exceljs) ─────────────────────────
// The audit trail (Output Tabs Part A/B): never sent to the client.
//
//   1 Executive Summary   the SAME opportunity model as the Summary page
//                         (buildOpportunity in src/lib/opportunity.ts), plus a
//                         reconciliation block: each report tab's counted totals
//                         (cell formulas pointing at the tab) must add up to the
//                         headline, and the check row says so.
//   one sheet per report tab present (findings.report_tab, falling back to
//                         reportTabFor), with the core columns: CDM Code, HCPCS,
//                         Short Description, Department, Rev Code, Gross Charges,
//                         MC+MA $, Flag Reason, Recommended Action, Questions,
//                         then status, rule, level, owner, cadence, confidence,
//                         counted net / exposure, source lines and vintage when
//                         those columns exist.
//   Hospital CDM + All Flags   the full chargemaster with every flag on its line.
//
// "Counted" uses exactly the Summary rules: only client-facing findings
// (not excluded / internal-only); compliance findings count as exposure
// (financial_impact); other findings count their net only when level is $ and
// net > 0, recurring and one-time kept apart.

import { NOT_TIED, reportTabFor, REALIZATION_LABELS, DEFAULT_REALIZATION_RATES, type RealizationKey } from "../greg-model";
import { isClientFacing, PHASES, type Opportunity } from "../opportunity";
import { ExcelJS, applyProps, toBytes } from "../sheet";

export const MASTER_TAB = "Hospital CDM + All Flags";
const MASTER_FALLBACK_TAB = "49 Hospital CDM + All Flags";
/** Findings whose rule maps to the master tab get their own flag sheet under this name. */
export const OTHER_FLAGS_TAB = "Other line flags";

export interface IrFinding {
  id: string;
  rule_id?: string | null;
  category?: string | null;
  title?: string | null;
  description?: string | null;
  recommendation?: string | null;
  report_tab?: string | null;
  level?: string | null;
  owner_dept?: string | null;
  client_status?: string | null;
  net_realizable?: number | null;
  gross_scope?: number | null;
  financial_impact?: number | null;
  confidence?: string | null;
  cadence?: string | null;
  line_tied?: boolean | null;
  charge_item_id?: string | null;
  charge_code?: string | null;
  question?: string | null;
  answer?: string | null;
  severity?: string | null;
  [k: string]: any;
}
export interface IrItem { id: string; code: string; desc: string; hcpcs: string; rev: string; dept: string; price: number | null }
export interface IrUsage { gross: number; mcma: number; units?: number }

export interface IrTabTotal { tab: string; sheet: string; findings: number; clientFacing: number; recurring: number; oneTime: number; exposure: number }
export interface IrReconciliation {
  tabs: IrTabTotal[];
  sumRecurring: number; sumOneTime: number; sumExposure: number;
  headRecurring: number; headOneTime: number; headExposure: number;
  ok: boolean;
}

/** Counted amounts for one finding, the way buildOpportunity counts them. */
export function countedFor(f: IrFinding): { recurring: number; oneTime: number; exposure: number } {
  if (!isClientFacing(f)) return { recurring: 0, oneTime: 0, exposure: 0 };
  if (f.level === "compliance") return { recurring: 0, oneTime: 0, exposure: Math.max(0, Number(f.financial_impact) || 0) };
  const net = f.level === "$" ? Math.max(0, Number(f.net_realizable) || 0) : 0;
  if (net <= 0) return { recurring: 0, oneTime: 0, exposure: 0 };
  return f.cadence === "one_time" ? { recurring: 0, oneTime: net, exposure: 0 } : { recurring: net, oneTime: 0, exposure: 0 };
}

export function tabOf(f: IrFinding): string {
  let t = (f.report_tab || "").trim() || reportTabFor(f.rule_id, f.category, f.line_tied !== false);
  if (t === MASTER_FALLBACK_TAB || t === MASTER_TAB) t = OTHER_FLAGS_TAB;
  return t;
}

function tabOrder(a: string, b: string): number {
  const rank = (t: string) => (t === NOT_TIED ? 1e6 : t === OTHER_FLAGS_TAB ? 1e6 - 1 : (/^(\d+)\s/.exec(t) ? Number(/^(\d+)\s/.exec(t)![1]) : 5e5));
  return rank(a) - rank(b) || a.localeCompare(b);
}

// ── Styling ─────────────────────────────────────────────────
const NAVY = "FF1F3864", INK = "FF0F172A", MUTED = "FF64748B", RULE = "FFD5DBE5", HEAD = "FFE9EEF5", OKC = "FF15803D", BAD = "FFB91C1C";
const MONEY = '"$"#,##0';
const thin = { style: "thin" as const, color: { argb: RULE } };
const BORDER = { top: thin, bottom: thin, left: thin, right: thin };

function hdr(ws: ExcelJS.Worksheet, r: number, headers: string[], c0 = 1) {
  headers.forEach((h, i) => {
    const c = ws.getCell(r, c0 + i);
    c.value = h;
    c.font = { bold: true, size: 10, color: { argb: NAVY } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD } };
    c.border = BORDER;
    c.alignment = { vertical: "middle", wrapText: true };
  });
}
function body(c: ExcelJS.Cell, money = false) {
  c.border = BORDER;
  c.font = { size: 10, color: { argb: INK } };
  c.alignment = { vertical: "top", wrapText: typeof c.value === "string" && c.value.length > 30 };
  if (money) c.numFmt = MONEY;
}
function title(ws: ExcelJS.Worksheet, text: string, sub: string) {
  const t = ws.getCell(1, 1); t.value = text; t.font = { bold: true, size: 15, color: { argb: NAVY } };
  const s = ws.getCell(2, 1); s.value = sub; s.font = { size: 10, color: { argb: MUTED } };
}
const colLetter = (n: number) => { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const q = (sheet: string) => `'${sheet.replace(/'/g, "''")}'`;
const r0 = (n: number) => Math.round(n * 100) / 100;

export interface InternalReportArgs {
  clientName: string;
  engagement: string;
  preparedOn: string;
  dataPeriod: string;
  opp: Opportunity;                          // buildOpportunity(rows) / opportunityFor(ctx, rows)
  findings: IrFinding[];                     // the same rows
  items: IrItem[];                           // charge_items for the engagement
  usageByCode: Map<string, IrUsage>;
  openItems: { rule: string; what: string; question_id: string; owner: string }[];
  grossReviewed: number;
  references?: Record<string, string | null>;
  /** The client's realization rates (organizations.settings.realization_rates); defaults when absent. */
  rates?: Record<string, number> | null;
  /** Per-engagement phase overrides by rule family (audits.metadata.phase_overrides). */
  phaseOverrides?: Record<string, number> | null;
}

export async function buildInternalReport(a: InternalReportArgs): Promise<{ buffer: Buffer; recon: IrReconciliation; sheets: string[] }> {
  const wb = new ExcelJS.Workbook();
  applyProps(wb, { title: "Internal report", company: a.clientName, comments: "Internal only. Never send to the client." });
  const itemById = new Map(a.items.map((i) => [i.id, i]));

  // Group findings by report tab.
  const byTab = new Map<string, IrFinding[]>();
  for (const f of a.findings) { const t = tabOf(f); const arr = byTab.get(t) || []; arr.push(f); byTab.set(t, arr); }
  const tabs = [...byTab.keys()].sort(tabOrder);

  const exec = wb.addWorksheet("Executive Summary", { properties: { tabColor: { argb: NAVY } } });
  const usedNames = new Set(["executive summary", MASTER_TAB.toLowerCase()]);
  const sheetFor = (t: string) => {
    let n = t.replace(/[\\/?*[\]:]/g, "-").replace(/[–—]/g, "-").slice(0, 31).trim();
    let i = 2;
    while (usedNames.has(n.toLowerCase())) n = `${t.slice(0, 27).trim()} ${i++}`;
    usedNames.add(n.toLowerCase());
    return n;
  };

  const hasSrc = a.findings.some((f) => srcLines(f) != null);
  const hasVintage = a.findings.some((f) => vintageOf(f) != null);
  const CORE = ["CDM Code", "HCPCS", "Short Description", "Department", "Rev Code", "Gross Charges", "MC+MA $", "Flag Reason", "Recommended Action", "Questions"];
  const EXTRA = ["Client status", "Rule", "Level", "Owner", "Cadence", "Confidence", "Net realizable", "Counted net recurring", "Counted net one-time", "Counted exposure",
    ...(hasSrc ? ["Source lines"] : []), ...(hasVintage ? ["Vintage"] : [])];
  const HEAD_ALL = [...CORE, ...EXTRA];
  const col = (name: string) => HEAD_ALL.indexOf(name) + 1;
  const C_REC = col("Counted net recurring"), C_ONE = col("Counted net one-time"), C_EXP = col("Counted exposure");
  const HDR_ROW = 5, FIRST = 6;

  const totals: IrTabTotal[] = [];
  for (const t of tabs) {
    const fs = byTab.get(t)!.slice().sort((x, y) => (codeOf(x, itemById)).localeCompare(codeOf(y, itemById)));
    const name = sheetFor(t);
    const ws = wb.addWorksheet(name);
    title(ws, t, `${a.clientName} · internal report tab · ${fs.length} finding${fs.length === 1 ? "" : "s"}. Counted columns follow the Summary page rules.`);
    const tot = { tab: t, sheet: name, findings: fs.length, clientFacing: 0, recurring: 0, oneTime: 0, exposure: 0 };
    hdr(ws, HDR_ROW, HEAD_ALL);
    fs.forEach((f, i) => {
      const it = f.charge_item_id ? itemById.get(f.charge_item_id) : undefined;
      const code = it?.code || f.charge_code || "";
      const u = code ? a.usageByCode.get(code) : undefined;
      const k = countedFor(f);
      if (isClientFacing(f)) tot.clientFacing++;
      tot.recurring += k.recurring; tot.oneTime += k.oneTime; tot.exposure += k.exposure;
      const q2 = [f.question, f.answer ? `Answer: ${f.answer}` : ""].filter(Boolean).join("\n");
      const vals: (string | number | null)[] = [
        code, it?.hcpcs || "", it?.desc || "", it?.dept || "", it?.rev || "",
        u ? Math.round(u.gross) : null, u ? Math.round(u.mcma) : null,
        f.description || f.title || "", f.recommendation || "", q2,
        f.client_status || "included", f.rule_id || f.category || "", f.level || "", f.owner_dept || "", f.cadence === "one_time" ? "One-time" : f.cadence ? "Recurring" : "",
        f.confidence || "", f.net_realizable == null ? null : r0(Number(f.net_realizable) || 0),
        r0(k.recurring), r0(k.oneTime), r0(k.exposure),
        ...(hasSrc ? [srcLines(f)] : []), ...(hasVintage ? [vintageOf(f)] : []),
      ];
      const row = ws.getRow(FIRST + i);
      vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v as any; body(c, [5, 6].includes(j) || j + 1 >= col("Net realizable") && j + 1 <= C_EXP); });
    });
    // Tab totals (row 3): SUM formulas with cached results, referenced by the Executive Summary.
    const last = FIRST + Math.max(fs.length, 1) - 1;
    const lab = ws.getCell(3, C_REC - 1); lab.value = "Counted totals"; lab.font = { bold: true, size: 10, color: { argb: NAVY } }; lab.alignment = { horizontal: "right" };
    for (const [c, v] of [[C_REC, tot.recurring], [C_ONE, tot.oneTime], [C_EXP, tot.exposure]] as [number, number][]) {
      const cell = ws.getCell(3, c);
      cell.value = { formula: `SUM(${colLetter(c)}${FIRST}:${colLetter(c)}${last})`, result: r0(v) } as any;
      cell.numFmt = MONEY; cell.font = { bold: true, size: 10 }; cell.border = BORDER;
    }
    const widths = [12, 10, 34, 20, 9, 13, 12, 48, 44, 36, 13, 12, 10, 22, 11, 11, 13, 14, 14, 13, 10, 14];
    HEAD_ALL.forEach((_, j) => { ws.getColumn(j + 1).width = widths[j] || 12; });
    ws.getColumn(1).numFmt = "@"; ws.getColumn(2).numFmt = "@";
    ws.views = [{ state: "frozen", ySplit: HDR_ROW, xSplit: 1 }];
    ws.autoFilter = { from: { row: HDR_ROW, column: 1 }, to: { row: HDR_ROW, column: HEAD_ALL.length } };
    totals.push(tot);
  }

  // ── Executive Summary ──
  const o = a.opp;
  exec.getColumn(1).width = 44;
  [16, 16, 16, 16, 16, 16].forEach((w, i) => { exec.getColumn(i + 2).width = w; });
  title(exec, `Internal report: ${a.clientName}`, `${a.engagement} · Data period ${a.dataPeriod} · Prepared ${a.preparedOn} · Internal only, never sent to the client`);
  let r = 4;
  const section = (text: string) => { const c = exec.getCell(r, 1); c.value = text; c.font = { bold: true, size: 12, color: { argb: NAVY } }; r++; };
  const kv = (k: string, vals: (string | number | null)[], moneyIdx: number[] = []) => {
    const a1 = exec.getCell(r, 1); a1.value = k; body(a1);
    vals.forEach((v, i) => { const c = exec.getCell(r, i + 2); c.value = v as any; body(c, moneyIdx.includes(i)); });
    r++;
  };

  section("Net realizable opportunity (same figures as the Summary page)");
  hdr(exec, r, ["", "Expected", "Low", "High"]); r++;
  const HEAD_REC = r; kv("Net recurring per year", [r0(o.netRecurring), r0(o.lowRecurring), r0(o.highRecurring)], [0, 1, 2]);
  const HEAD_ONE = r; kv("Net one-time", [r0(o.netOneTime), r0(o.lowOneTime), r0(o.highOneTime)], [0, 1, 2]);
  const HEAD_EXP = r; kv("Compliance exposure (cost of inaction)", [r0(o.exposureTotal)], [0]);
  kv("Gross scope behind the net (analysis scope)", [r0(o.grossScope)], [0]);
  kv("Gross charges reviewed (Revenue and Usage file)", [r0(a.grossReviewed)], [0]);
  kv("Client-facing findings", [o.counted]);
  kv("Count-only findings (never summed)", [o.judgment]);
  kv("All findings, including internal-only and excluded", [a.findings.length]);
  kv("Open (blocked) items", [a.openItems.length]);
  r++;

  section("Realization rates by payer class (planning assumptions, not client actuals; the client can change them on Start Here)");
  hdr(exec, r, ["Payer class", "Share of charges collected", "Source"]); r++;
  for (const k of Object.keys(REALIZATION_LABELS) as RealizationKey[]) {
    const own = a.rates && (a.rates as any)[k] != null && Number.isFinite(Number((a.rates as any)[k])) ? Number((a.rates as any)[k]) : null;
    const a1 = exec.getCell(r, 1); a1.value = REALIZATION_LABELS[k]; body(a1);
    const b1 = exec.getCell(r, 2); b1.value = own ?? DEFAULT_REALIZATION_RATES[k]; body(b1); b1.numFmt = "0%";
    const c1 = exec.getCell(r, 3); c1.value = own != null ? "Client setting" : "Planning assumption"; body(c1);
    r++;
  }
  r++;

  section("Phase sequence");
  hdr(exec, r, ["Phase", "Net recurring", "Actions", "When"]); r++;
  for (const p of o.phases) kv(`Phase ${p.p}: ${p.name}`, [r0(p.net), p.actions, p.when], [0]);
  const po = Object.entries(a.phaseOverrides || {});
  if (po.length) kv("Phase overrides for this engagement", [po.map(([ref, ph]) => `${ref} to phase ${ph}`).join("; ")]);
  r++;

  if (o.notValued.length) {
    section("Not valued (count and reason, never in any total)");
    hdr(exec, r, ["Issue", "Owner", "Findings", "Why it is not valued"]); r++;
    for (const n of o.notValued.slice(0, 60)) kv(n.text, [n.owner, n.findings, n.reason]);
    r++;
  }

  section("By department");
  hdr(exec, r, ["Department", "Net recurring", "Net one-time", "Exposure", "Findings"]); r++;
  for (const d of o.byDept) kv(d.dept, [r0(d.recurring), r0(d.oneTime), r0(d.exposure), d.findings], [0, 1, 2]);
  r++;

  section("Ranked actions");
  hdr(exec, r, ["Action", "Owner", "Phase", "Net", "Cadence", "Confidence"]); r++;
  o.actions.slice(0, 40).forEach((x) => kv(x.text, [x.owner, `Phase ${x.phase}`, r0(x.net), x.cadence === "one_time" ? "One-time" : "Recurring", x.confidence], [2]));
  r++;

  if (a.openItems.length) {
    section("Open (blocked) items");
    hdr(exec, r, ["Rule", "What it checks", "Waiting on", "Usually answered by"]); r++;
    for (const x of a.openItems) kv(x.rule, [x.what, x.question_id, x.owner]);
    r++;
  }

  section("Reconciliation: report tabs to the headline");
  hdr(exec, r, ["Report tab", "Findings", "Client-facing", "Counted net recurring", "Counted net one-time", "Counted exposure"]); r++;
  const tabStart = r;
  for (const t of totals) {
    const a1 = exec.getCell(r, 1); a1.value = { formula: `HYPERLINK("#${q(t.sheet)}!A1","${t.tab.replace(/"/g, '""')}")`, result: t.tab } as any; body(a1); a1.font = { size: 10, color: { argb: NAVY }, underline: true };
    const vals: any[] = [t.findings, t.clientFacing,
      { formula: `${q(t.sheet)}!${colLetter(C_REC)}3`, result: r0(t.recurring) },
      { formula: `${q(t.sheet)}!${colLetter(C_ONE)}3`, result: r0(t.oneTime) },
      { formula: `${q(t.sheet)}!${colLetter(C_EXP)}3`, result: r0(t.exposure) }];
    vals.forEach((v, i) => { const c = exec.getCell(r, i + 2); c.value = v; body(c, i >= 2); });
    r++;
  }
  const tabEnd = r - 1;
  const sum = (k: "recurring" | "oneTime" | "exposure") => r0(totals.reduce((s, t) => s + t[k], 0));
  const sums = { recurring: sum("recurring"), oneTime: sum("oneTime"), exposure: sum("exposure") };
  const sumRow = r;
  kv("Sum of report tabs", [null, null,
    { formula: `SUM(D${tabStart}:D${tabEnd})`, result: sums.recurring } as any,
    { formula: `SUM(E${tabStart}:E${tabEnd})`, result: sums.oneTime } as any,
    { formula: `SUM(F${tabStart}:F${tabEnd})`, result: sums.exposure } as any], [2, 3, 4]);
  const headRow = r;
  kv("Headline (above)", [null, null,
    { formula: `B${HEAD_REC}`, result: r0(o.netRecurring) } as any,
    { formula: `B${HEAD_ONE}`, result: r0(o.netOneTime) } as any,
    { formula: `B${HEAD_EXP}`, result: r0(o.exposureTotal) } as any], [2, 3, 4]);
  const ok = Math.abs(sums.recurring - r0(o.netRecurring)) < 0.05 && Math.abs(sums.oneTime - r0(o.netOneTime)) < 0.05 && Math.abs(sums.exposure - r0(o.exposureTotal)) < 0.05;
  const chk = exec.getCell(r, 1);
  chk.value = { formula: `IF(AND(ABS(D${sumRow}-D${headRow})<0.05,ABS(E${sumRow}-E${headRow})<0.05,ABS(F${sumRow}-F${headRow})<0.05),"Check: tabs reconcile to the headline","Check: tabs DO NOT reconcile to the headline")`,
    result: ok ? "Check: tabs reconcile to the headline" : "Check: tabs DO NOT reconcile to the headline" } as any;
  chk.font = { bold: true, size: 11, color: { argb: ok ? OKC : BAD } };
  r += 2;

  section("Method and reference vintages");
  const method = [
    "Net realizable = charge dollars split by payer mix x each payer class's realization rate (client settings, else planning assumptions), plus dollars already measured in payment counted in full. Recurring and one-time are never added together.",
    "Bands: low and high cases scale each net by confidence (placeholder factors until signed off).",
    "Confidence: High = the file data alone proves it; Medium = needs an assumption such as payer mix or a rate; Low = depends on a benchmark or judgment. Set per rule (Rule library override, else the default map).",
    "Cadence: recurring = the cause keeps producing the loss; one-time = a single CDM correction fixes it.",
    "Compliance findings are shown as exposure, not revenue. Count-only findings are labelled Not valued: a count and a reason, never dollars.",
    "Ranking: confidence-weighted net. Phases by test: 1 CDM correction, 2 department workflow, 3 price change, 4 structural or monitoring (engagement overrides above).",
  ];
  for (const m of method) { const c = exec.getCell(r, 1); c.value = m; c.font = { size: 10 }; exec.mergeCells(r, 1, r, 7); c.alignment = { wrapText: true }; exec.getRow(r).height = 28; r++; }
  for (const [k, v] of Object.entries(a.references || {})) kv(k, [v || "not recorded"]);
  exec.views = [{ state: "frozen", ySplit: 3, xSplit: 0 }];

  // ── Hospital CDM + All Flags ──
  const m = wb.addWorksheet(MASTER_TAB);
  title(m, MASTER_TAB, `${a.items.length.toLocaleString("en-US")} CDM lines. Every flag attached to its line.`);
  const flagsByItem = new Map<string, Set<string>>();
  const cfByItem = new Map<string, number>();
  for (const f of a.findings) {
    if (!f.charge_item_id) continue;
    const s = flagsByItem.get(f.charge_item_id) || new Set<string>(); s.add(tabOf(f)); flagsByItem.set(f.charge_item_id, s);
    if (isClientFacing(f)) cfByItem.set(f.charge_item_id, (cfByItem.get(f.charge_item_id) || 0) + 1);
  }
  const MH = ["CDM Code", "Department", "Short Description", "Rev Code", "HCPCS", "Price", "R&U Units", "Gross Charges", "MC+MA $", "Flags", "Client-facing flags", "Report tabs"];
  hdr(m, 4, MH);
  const sorted = a.items.slice().sort((x, y) => x.code.localeCompare(y.code));
  sorted.forEach((it, i) => {
    const u = it.code ? a.usageByCode.get(it.code) : undefined;
    const fl = flagsByItem.get(it.id);
    const vals = [it.code, it.dept, it.desc, it.rev, it.hcpcs, it.price, u?.units ?? null, u ? Math.round(u.gross) : null, u ? Math.round(u.mcma) : null,
      fl ? fl.size : 0, cfByItem.get(it.id) || 0, fl ? [...fl].sort(tabOrder).join("; ") : ""];
    const row = m.getRow(5 + i);
    vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v as any; c.font = { size: 10 }; if ([5, 7, 8].includes(j)) c.numFmt = MONEY; });
  });
  [12, 22, 36, 9, 10, 11, 10, 14, 12, 7, 10, 60].forEach((w, j) => { m.getColumn(j + 1).width = w; });
  m.getColumn(1).numFmt = "@";
  m.views = [{ state: "frozen", ySplit: 4, xSplit: 1 }];
  m.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: MH.length } };

  const recon: IrReconciliation = {
    tabs: totals, sumRecurring: sums.recurring, sumOneTime: sums.oneTime, sumExposure: sums.exposure,
    headRecurring: r0(o.netRecurring), headOneTime: r0(o.netOneTime), headExposure: r0(o.exposureTotal), ok,
  };
  return { buffer: Buffer.from(await toBytes(wb)), recon, sheets: wb.worksheets.map((w) => w.name) };
}

function codeOf(f: IrFinding, items: Map<string, IrItem>): string {
  return (f.charge_item_id ? items.get(f.charge_item_id)?.code : "") || f.charge_code || "";
}
function srcLines(f: IrFinding): number | null {
  // findings.source_lines (supabase-scan-infra-migration.sql): { refs: [...], total, basis }
  const sl = f.source_lines;
  if (sl && typeof sl === "object" && typeof sl.total === "number") return sl.total;
  if (sl && typeof sl === "object" && Array.isArray(sl.refs)) return sl.refs.length;
  const v = f.source_line_count ?? f.evidence_count ?? sl;
  if (typeof v === "number") return v;
  if (Array.isArray(f.evidence)) return f.evidence.length;
  if (f.evidence && typeof f.evidence === "object" && Array.isArray(f.evidence.lines)) return f.evidence.lines.length;
  return null;
}
function vintageOf(f: IrFinding): string | null {
  // findings.ref_vintage (jsonb): reference versions pinned for the run.
  const v = f.ref_vintage ?? f.reference_vintage ?? f.vintage;
  if (v == null || v === "") return null;
  if (typeof v === "object") {
    const parts = Object.entries(v).filter(([, x]) => x != null && x !== "").map(([k, x]) => `${k} ${typeof x === "object" ? (x as any).vintage ?? JSON.stringify(x) : x}`);
    return parts.length ? parts.join("; ") : null;
  }
  return String(v);
}

export { PHASES };
