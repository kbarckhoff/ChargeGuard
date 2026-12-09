// ─── Client workbooks (xlsx, exceljs) ────────────────────────
// Builds and parses the workbook sent to the hospital (Output Tabs Part D,
// Build Guide 6.1) plus the Start Here, SOW draft and scoping sheets.
//
// Client workbook (the default "Download client workbook"):
//   Start Here    ranked actions (rank, action, owner, phase, net realizable $,
//                 confidence); each owner cell links to that department's tab
//   <Department>  one tab per owning department with at least one qualifying
//                 finding: Questions block, then Lines to correct (fixed columns,
//                 incl. Coding method and Also notify), then Not valued (count and
//                 reason, no dollars) and, for HIM, Shared with you
//   Open Items    setup questions that block rules, with YOUR ANSWER
// Department workbook: the same three kinds of sheet for one department, for
// sending to that department alone. The importer accepts both.
//
// Every row a hospital edits carries a hidden "Row ID" column so answers and
// line statuses round-trip to the exact finding (or setup question), plus a
// hidden "Row Key" column with the finding's stable carry key (finding-carry's
// carryKey: rule + charge code). A re-run deletes and re-inserts findings, so
// the Row ID can go stale; the importer then matches the row by its key.
//
// Sheets are protected without a password (Review > Unprotect Sheet opens them).
// Only YOUR ANSWER, Status, Coding method (line tables) and the Start Here
// realization-rate cells are unlocked and shaded; Status is a
// dropdown (Open / Done / Won't change / Question) that also accepts a reason
// after Won't change ("Won't change: contract carve-out").
//
// Client files never carry rule numbers, status indicators, APCs, internal
// fields (effort, days to cash, dependencies) or internal-only findings. Every
// text cell we write goes through clientSafe(), and the violations list re-scans
// what we wrote; the build route refuses to hand out a file that fails it.

import { clientSafeText, DEPARTMENTS, CODING_METHODS, NOT_VALUED, REALIZATION_LABELS, DEFAULT_REALIZATION_RATES, REALIZATION_NOTE, PAYER_CLASSES, netOfSplit, type RealizationKey } from "./greg-model";
import { carryKey } from "./finding-carry";
import { fitLogo, logoForExcel } from "./client-logo";
import { money, PHASES, type NotValuedRow, type OppAction } from "./opportunity";
import { ExcelJS, applyProps, readWorkbook, toBytes, type CellValue } from "./sheet";

export const ROW_ID = "Row ID";
export const ROW_KEY = "Row Key";
export const Q_HEADERS = ["Priority", "Level", "Question", "Topic", "Why / what it unlocks", "Suggested answerer", "YOUR ANSWER", "Status", ROW_ID, ROW_KEY];
// Lines: Status, Row ID and Row Key stay in columns 8 to 10 (the question block's
// positions, so the hidden columns line up); Coding method (the hospital fills it
// in) and Also notify (a secondary owner) follow in 11 and 12.
export const L_HEADERS = ["CDM Code", "HCPCS", "Description", "Issue", "What to change", "Gross $", "MC+MA $", "Status", ROW_ID, ROW_KEY, "Coding method", "Also notify"];
export const NV_HEADERS = ["Findings", "Value", "Issue", "Why it is not valued"];
export const SHARED_HEADERS = ["CDM Code", "HCPCS", "Description", "Issue", "Owner", "Why you are told"];
export const O_HEADERS = ["Question", "Why it matters", "YOUR ANSWER", ROW_ID];
export const O_HEADERS_ALL = ["Question", "Why it matters", "For", "YOUR ANSWER", ROW_ID];
export const START_HEADERS = ["Rank", "Action", "Owner", "Phase", "Net realizable $", "Recurring or one-time", "Confidence"];
export const STATUS_CHOICES = ["Open", "Done", "Won't change", "Question"];
/** Marker department for the single client workbook (all departments). */
export const ALL_DEPTS = "*";

// ── Stable row key ──────────────────────────────────────────
// The carry key holds the internal rule id, which a client file must never show
// in plain text, so the hidden cell stores it base64url-encoded.
const KEY_PREFIX = "k1.";
export function encodeRowKey(key: string | null | undefined): string {
  return key ? KEY_PREFIX + Buffer.from(key, "utf8").toString("base64url") : "";
}
export function decodeRowKey(cellValue: string | null | undefined): string | null {
  const v = String(cellValue ?? "").trim();
  if (!v.startsWith(KEY_PREFIX)) return null;
  try { return Buffer.from(v.slice(KEY_PREFIX.length), "base64url").toString("utf8") || null; } catch { return null; }
}
/** Encoded stable key for a finding row (rule + charge code; see finding-carry). */
export function rowKeyFor(f: { rule_id?: string | null; charge_item_id?: string | null; charge_code?: string | null; basis?: string | null; title?: string | null }): string {
  return encodeRowKey(carryKey(f));
}

// ── Client-safe text ────────────────────────────────────────
const VIOLATION = /(^|[^A-Za-z0-9&])#\s?\d+[A-Za-z]?\b|\b(?:CC|HY)-\d+\b|\bSI\s*=|\bstatus indicator|\bAPCs?\b|\bC-APC\b|\brule\s+\d/i;

/** Plain client text: rule refs, status indicators and APCs removed. */
export function clientSafe(s: string | null | undefined): string {
  return clientSafeText(s);
}

/**
 * "Why it matters" for an open item, client-safe. Some setup questions explain
 * themselves only by rule reference ("Needed for CC-1 and CC-6."), which leaves
 * nothing once the references are removed; those get a plain sentence.
 */
export function openItemWhy(why: string | null | undefined): string {
  const t = clientSafe(why).replace(/[\s,;:]+(and|or|for|of)?[\s.]*$/i, "").trim();
  if (t.length < 25 || /^needed for\b/i.test(t)) return "Some checks can't run until this is answered. Without it they are left out rather than guessed.";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/** Does a string still carry anything a client file must not show? */
export function hasClientViolation(s: unknown): boolean {
  return typeof s === "string" && VIOLATION.test(s);
}

// ── Sheet helpers ───────────────────────────────────────────
export function sheetName(dept: string): string {
  return dept.replace(/[\\/?*[\]:]/g, "-").replace(/\s+-\s+|-/g, " - ").replace(/\s{2,}/g, " ").slice(0, 31).trim();
}
/** Department for a sheet name written by sheetName(), or null. */
export function deptForSheet(name: string): string | null {
  return (DEPARTMENTS as readonly string[]).find((d) => sheetName(d) === name) || null;
}

// ── Inputs ──────────────────────────────────────────────────
export interface WbQuestion {
  id: string;
  priority: string;      // High | Medium | Low
  level: string;         // GATE | $ | COMPLIANCE
  question: string;
  topic: string;
  why: string;
  answerer: string;
  answer: string;
  status: string;        // "" | Answered
  key?: string;          // encoded stable key (rowKeyFor)
}
export interface WbLine {
  id: string;
  cdmCode: string;
  hcpcs: string;
  description: string;   // the hospital's own CDM description
  issue: string;
  change: string;
  gross: number | null;
  mcma: number | null;
  status: string;        // "" | Done | Won't change: note
  key?: string;          // encoded stable key (rowKeyFor)
  codingMethod?: string; // Soft-coded | Hard-coded | "" (the hospital completes it)
  alsoNotify?: string;   // secondary owner (HIM on soft-coded retired-code lines)
}
/** A line owned by another department that this department is told about (read only). */
export interface WbShared { cdmCode: string; hcpcs: string; description: string; issue: string; owner: string; why: string }
/** Extra blocks on a department tab. */
export interface WbDeptExtras { notValued?: NotValuedRow[]; shared?: WbShared[] }
export interface WbOpenItem { qid: string; question: string; why: string; answer: string; dept?: string }

/** Title block shown at the top of every client sheet. */
export interface WbMeta {
  clientName: string;
  engagement?: string;   // e.g. "Phase 0 · Full Diagnostic"
  preparedOn?: string;   // YYYY-MM-DD (defaults to today)
  dataPeriod?: string;   // e.g. "Jan 2025 to Dec 2025"
  logo?: string | null;  // client logo data URL (organizations.settings.logo)
}

// One image per workbook, placed in the top-right of every title block.
const logoIds = new WeakMap<ExcelJS.Workbook, { id: number; width: number; height: number } | null>();
function placeLogo(ws: WS, logo: string | null | undefined, col: number) {
  const wb = ws.workbook;
  if (!logoIds.has(wb)) {
    const l = logoForExcel(logo);
    logoIds.set(wb, l ? { id: wb.addImage({ base64: l.base64, extension: l.extension }), width: l.width, height: l.height } : null);
  }
  const l = logoIds.get(wb);
  if (!l) return;
  ws.addImage(l.id, { tl: { col, row: 0.15 }, ext: fitLogo(l.width, l.height, 200, 60), editAs: "oneCell" } as any);
}

export function levelLabel(level: string | null | undefined): string {
  if (level === "gate") return "GATE";
  if (level === "compliance") return "COMPLIANCE";
  if (level === "$") return "$";
  return "";
}

export function priorityFor(level: string | null | undefined, net: number): "High" | "Medium" | "Low" {
  if (level === "gate") return "High";
  if (level === "compliance") return "Medium";
  if (net >= 10_000) return "High";
  if (net >= 1_000) return "Medium";
  return "Low";
}

// ── Styling ─────────────────────────────────────────────────
const NAVY = "FF1F3864";
const INK = "FF0F172A";
const MUTED = "FF64748B";
const RULE = "FFD5DBE5";
const HEAD_FILL = "FFE9EEF5";
const INPUT_FILL = "FFFFF4D6";
const BAND_FILL = "FFF7F9FC";
export const MONEY_FMT = '"$"#,##0';
const thin = { style: "thin" as const, color: { argb: RULE } };
const BORDER = { top: thin, bottom: thin, left: thin, right: thin };

type WS = ExcelJS.Worksheet;

function setWidths(ws: WS, widths: number[], hidden: number[] = []) {
  widths.forEach((w, i) => {
    const col = ws.getColumn(i + 1);
    col.width = w;
    if (hidden.includes(i)) col.hidden = true;
  });
}

/** Title block: title, then Client / Engagement / Prepared / Data period. Returns the next free row. */
function titleBlock(ws: WS, title: string, meta: WbMeta, span: number): number {
  const t = ws.getCell(1, 1);
  t.value = title;
  t.font = { bold: true, size: 16, color: { argb: NAVY } };
  ws.getRow(1).height = 24;
  placeLogo(ws, meta.logo, Math.max(span, 4) + 1);
  const rows: [string, string][] = [
    ["Client", meta.clientName || ""],
    ["Engagement", meta.engagement || ""],
    ["Prepared", meta.preparedOn || new Date().toISOString().slice(0, 10)],
    ["Data period", meta.dataPeriod || "Not set"],
  ];
  rows.forEach(([k, v], i) => {
    const r = 2 + i;
    const a = ws.getCell(r, 1), b = ws.getCell(r, 2);
    a.value = k; a.font = { size: 10, color: { argb: MUTED } };
    b.value = clientSafe(v); b.font = { size: 10, color: { argb: INK } };
    if (span > 2) ws.mergeCells(r, 2, r, Math.min(span, 4));
  });
  return 2 + rows.length + 1; // one blank row
}

function note(ws: WS, r: number, text: string, span: number, height = 30) {
  const c = ws.getCell(r, 1);
  c.value = text;
  c.font = { size: 10, color: { argb: INK } };
  c.alignment = { wrapText: true, vertical: "top" };
  ws.mergeCells(r, 1, r, span);
  ws.getRow(r).height = height;
}

function sectionLabel(ws: WS, r: number, text: string) {
  const c = ws.getCell(r, 1);
  c.value = text;
  c.font = { bold: true, size: 12, color: { argb: NAVY } };
}

function headerRow(ws: WS, r: number, headers: string[]) {
  const row = ws.getRow(r);
  headers.forEach((h, i) => {
    const c = row.getCell(i + 1);
    c.value = h;
    c.font = { bold: true, color: { argb: NAVY }, size: 10 };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD_FILL } };
    c.border = BORDER;
    c.alignment = { vertical: "middle", wrapText: true };
  });
  row.height = 20;
}

function bodyCell(c: ExcelJS.Cell, opts: { money?: boolean; wrap?: boolean; band?: boolean } = {}) {
  c.border = BORDER;
  c.font = { size: 10, color: { argb: INK } };
  c.alignment = { vertical: "top", wrapText: opts.wrap !== false };
  if (opts.money) c.numFmt = MONEY_FMT;
  if (opts.band) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BAND_FILL } };
}

/** YOUR ANSWER / Status: unlocked, shaded. */
function inputCell(c: ExcelJS.Cell) {
  c.protection = { locked: false };
  c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: INPUT_FILL } };
  c.border = BORDER;
  c.font = { size: 10, color: { argb: INK } };
  c.alignment = { vertical: "top", wrapText: true };
}

function statusDropdown(c: ExcelJS.Cell) {
  c.dataValidation = {
    type: "list",
    allowBlank: true,
    formulae: [`"${STATUS_CHOICES.join(",")}"`],
    showInputMessage: true,
    promptTitle: "Status",
    prompt: "Pick a status. For Won't change, add the reason after a colon.",
    showErrorMessage: true,
    errorStyle: "information",
    errorTitle: "Status",
    error: "Use Open, Done, Won't change or Question. A reason after Won't change is fine, for example: Won't change: contract carve-out.",
  };
}

async function protect(ws: WS) {
  // Print: landscape, one page wide.
  ws.pageSetup = { ...ws.pageSetup, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 } };
  // No password: the hospital can unprotect if it must. Selecting, resizing
  // and filtering stay allowed; structure and locked cells don't change.
  await ws.protect("", { selectLockedCells: true, selectUnlockedCells: true, formatColumns: false, formatRows: true, autoFilter: true, sort: false });
}

// ── Start Here ──────────────────────────────────────────────
const startText = (a: OppAction) => clientSafe(a.text);
const PCT_FMT = "0%";

/**
 * Start Here: headline, ranked actions, and the realization assumptions by payer
 * class. The rates are planning assumptions the client can change: each action's
 * net is a formula (its charges by payer class x each class's rate cell, plus
 * payment dollars at 100%), and the headline sums those cells, so a changed rate
 * flows through. Count-only actions carry no dollars.
 */
function addStartHere(wb: ExcelJS.Workbook, meta: WbMeta, actions: OppAction[], intro: string, linkTo: Map<string, string>, rates?: Partial<Record<RealizationKey, number>> | null) {
  const ws = wb.addWorksheet("Start Here", { properties: { tabColor: { argb: NAVY } } });
  // Columns H to M: the gross behind each net, by payer class (charges) and payment dollars.
  setWidths(ws, [12, 70, 28, 12, 18, 16, 13, 14, 14, 14, 14, 14, 14]);
  let r = titleBlock(ws, "Start Here", meta, START_HEADERS.length);
  const rec = actions.filter((a) => a.cadence !== "one_time"), one = actions.filter((a) => a.cadence === "one_time");
  const sum = (xs: OppAction[], k: "net" | "low" | "high") => xs.reduce((s, a) => s + a[k], 0);
  note(ws, r, intro, START_HEADERS.length, 32); r++;
  // Headline: recurring and one-time are never added together. Formulas are filled in once the table rows are known.
  const kpiRows: { row: number; cadence: "Recurring" | "One-time"; value: number }[] = [];
  const kpis: [string, number, string, "Recurring" | "One-time"][] = [
    ["Net recurring per year (expected)", sum(rec, "net"), `Range ${money(sum(rec, "low"))} to ${money(sum(rec, "high"))} at the rates below`, "Recurring"],
    ["Net one-time", sum(one, "net"), one.length ? `Range ${money(sum(one, "low"))} to ${money(sum(one, "high"))} at the rates below` : "", "One-time"],
  ];
  for (const [k, v, band, cad] of kpis) {
    const a = ws.getCell(r, 2), c = ws.getCell(r, 3);
    a.value = k; a.font = { bold: true, size: 10, color: { argb: INK } };
    c.value = band; c.font = { size: 10, color: { argb: MUTED } };
    kpiRows.push({ row: r, cadence: cad, value: v });
    r++;
  }
  r++;
  const hdr = r;
  headerRow(ws, hdr, START_HEADERS);
  const grossCols: (RealizationKey | "payment")[] = [...PAYER_CLASSES, "payment"];
  grossCols.forEach((k, j) => {
    const g = ws.getCell(hdr, 8 + j);
    g.value = k === "payment" ? "Payment $ (100%)" : `${REALIZATION_LABELS[k]} charges`;
    g.font = { bold: true, size: 10, color: { argb: NAVY } }; g.alignment = { wrapText: true, vertical: "middle" };
  });
  r++;
  const first = r;
  // Assumptions block sits under the table: action rows + one blank row + label + note + header, then one row per payer class.
  const last = first + Math.max(actions.length, 1) - 1;
  const asmStart = last + 2;
  const rateRow = new Map<RealizationKey, number>(PAYER_CLASSES.map((k, i) => [k, asmStart + 3 + i]));
  const rateOf = (k: RealizationKey) => rates?.[k] ?? DEFAULT_REALIZATION_RATES[k];
  const col = (j: number) => String.fromCharCode(72 + j); // H, I, J, ...
  const shown = { Recurring: 0, "One-time": 0 } as Record<string, number>;
  actions.forEach((a, i) => {
    const row = ws.getRow(r);
    const tab = linkTo.get(a.owner);
    const split = a.grossByPayer || {};
    const hasSplit = a.net > 0 && Object.values(split).some((v) => Number(v) > 0);
    // Net = each payer class's charges x its rate, plus payment dollars at 100%. Cached result = what Excel computes.
    const val = a.net > 0 ? (hasSplit ? Math.round(netOfSplit(split, rates)) : Math.round(a.net)) : 0;
    shown[a.cadence === "one_time" ? "One-time" : "Recurring"] += val;
    const terms = PAYER_CLASSES.map((k, j) => `${col(j)}${r}*$E$${rateRow.get(k)}`);
    const netCell: CellValue = a.net > 0
      ? (hasSplit ? ({ formula: `ROUND(${terms.join("+")}+${col(PAYER_CLASSES.length)}${r},0)`, result: val } as any) : val)
      : null;
    const vals: CellValue[] = [i + 1, startText(a), a.owner, `Phase ${a.phase}`, netCell, a.cadence === "one_time" ? "One-time" : "Recurring", a.confidence];
    vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v as any; bodyCell(c, { money: j === 4, band: i % 2 === 1 }); });
    if (a.net <= 0) { const c = row.getCell(5); c.value = NOT_VALUED; c.font = { size: 10, color: { argb: MUTED } }; }
    grossCols.forEach((k, j) => {
      const gc = row.getCell(8 + j);
      const v = hasSplit ? Math.round((Number(split[k]) || 0) * 100) / 100 : null;
      gc.value = v ? v : null; gc.numFmt = MONEY_FMT; gc.font = { size: 10, color: { argb: MUTED } };
    });
    if (tab) {
      const c = row.getCell(3);
      c.value = { formula: `HYPERLINK("#'${tab.replace(/'/g, "''")}'!A1","${a.owner.replace(/"/g, '""')}")`, result: a.owner } as any;
      c.font = { size: 10, color: { argb: "FF197FF9" }, underline: true };
    }
    r++;
  });
  if (!actions.length) { ws.getCell(r, 2).value = "No actions yet."; r++; }
  for (const k of kpiRows) {
    const b = ws.getCell(k.row, 5);
    b.value = actions.length
      ? ({ formula: `SUMIF(F${first}:F${last},"${k.cadence}",E${first}:E${last})`, result: shown[k.cadence] } as any)
      : 0;
    b.numFmt = MONEY_FMT; b.font = { bold: true, size: 11, color: { argb: NAVY } };
  }
  // Assumptions you can change: realization by payer class.
  r = asmStart;
  sectionLabel(ws, r, "Assumptions you can change"); r++;
  note(ws, r, `Realization rates: ${REALIZATION_NOTE} Each action's charge dollars are split by the payer mix of its lines (columns H to L) and each payer class collects its rate. Dollars already measured in payment (lab below the Medicare fee, fee-schedule and payer-allowed gaps, drugs below ASP) count in full (column M). Change a rate in a shaded cell and the net column and the totals above update. Findings marked Not valued are counted, never added to the totals.`, START_HEADERS.length, 70); r++;
  const ah = ws.getRow(r);
  [["Payer class", 2], ["Share of charges collected", 5]].forEach(([t, c]) => { const x = ah.getCell(c as number); x.value = t as string; x.font = { bold: true, color: { argb: NAVY }, size: 10 }; x.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD_FILL } }; x.border = BORDER; });
  r++;
  for (const k of PAYER_CLASSES) {
    const a = ws.getCell(r, 2); a.value = `${REALIZATION_LABELS[k]} (planning assumption)`; bodyCell(a);
    const v = ws.getCell(r, 5); v.value = rateOf(k); inputCell(v); v.numFmt = PCT_FMT;
    r++;
  }
  ws.views = [{ state: "normal", showGridLines: true }]; // no frozen panes: the title block sits above the header, so a freeze locked most of the screen
  return ws;
}

// ── Department tab ──────────────────────────────────────────
interface Written { questions: number; lines: number }

function codingDropdown(c: ExcelJS.Cell) {
  c.dataValidation = {
    type: "list", allowBlank: true, formulae: [`"${CODING_METHODS.join(",")}"`],
    showInputMessage: true, promptTitle: "Coding method",
    prompt: "Soft-coded: HIM coders assign the code on the claim. Hard-coded: the CDM line carries the code.",
    showErrorMessage: true, errorStyle: "information", errorTitle: "Coding method", error: "Use Soft-coded or Hard-coded.",
  };
}

function addDepartmentSheet(wb: ExcelJS.Workbook, meta: WbMeta, department: string, questions: WbQuestion[], lines: WbLine[], violations: string[], extras: WbDeptExtras = {}): Written {
  const ws = wb.addWorksheet(sheetName(department));
  setWidths(ws, [13, 13, 52, 24, 44, 22, 36, 20, 4, 4, 16, 18], [8, 9]);
  const span = 8;
  let r = titleBlock(ws, department, meta, span);
  note(ws, r, "Please answer the questions in the YOUR ANSWER column, set each line's Status and Coding method, and send this file back. For a line you won't change, pick Won't change and add the reason after a colon, for example: Won't change: contract carve-out. Only the shaded cells can be edited.", span, 44);
  r += 2;

  const firstHeader = r + 1;
  sectionLabel(ws, r, "Questions"); r++;
  headerRow(ws, r, Q_HEADERS); r++;
  questions.forEach((q, i) => {
    const row = ws.getRow(r);
    const text = [q.priority, q.level, clientSafe(q.question), clientSafe(q.topic), clientSafe(q.why), clientSafe(q.answerer)];
    text.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v; bodyCell(c, { band: i % 2 === 1 }); if (hasClientViolation(v)) violations.push(v); });
    const ans = row.getCell(7); ans.value = q.answer || null; inputCell(ans);
    const st = row.getCell(8); st.value = q.status === "Answered" ? "Done" : (q.status || "Open"); inputCell(st); statusDropdown(st);
    row.getCell(9).value = q.id; row.getCell(10).value = q.key || "";
    r++;
  });
  if (!questions.length) { ws.getCell(r, 3).value = "No questions for this department."; ws.getCell(r, 3).font = { italic: true, size: 10, color: { argb: MUTED } }; r++; }
  r++; // blank row ends the block

  const linesHeader = r + 1;
  sectionLabel(ws, r, "Lines to correct"); r++;
  headerRow(ws, r, L_HEADERS); r++;
  lines.forEach((l, i) => {
    const row = ws.getRow(r);
    // CDM code, HCPCS and description are the hospital's own data: written as text, not scanned.
    const vals: CellValue[] = [l.cdmCode, l.hcpcs, l.description, clientSafe(l.issue), clientSafe(l.change), l.gross ?? null, l.mcma ?? null];
    vals.forEach((v, j) => {
      const c = row.getCell(j + 1); c.value = v as any;
      bodyCell(c, { money: j === 5 || j === 6, band: i % 2 === 1 });
      if (j <= 1) c.numFmt = "@";
      if (j >= 3 && j <= 4 && hasClientViolation(v)) violations.push(String(v));
    });
    const st = row.getCell(8); st.value = l.status || "Open"; inputCell(st); statusDropdown(st);
    row.getCell(9).value = l.id; row.getCell(10).value = l.key || "";
    const cm = row.getCell(11); cm.value = l.codingMethod || null; inputCell(cm); codingDropdown(cm);
    const an = row.getCell(12); an.value = l.alsoNotify || null; bodyCell(an, { band: i % 2 === 1 });
    r++;
  });
  if (!lines.length) { ws.getCell(r, 3).value = "No lines to correct for this department."; ws.getCell(r, 3).font = { italic: true, size: 10, color: { argb: MUTED } }; r++; }

  // Not valued: count-only findings, a count and a reason, never dollars (never in any total).
  const nv = extras.notValued || [];
  if (nv.length) {
    r++;
    sectionLabel(ws, r, NOT_VALUED); r++;
    note(ws, r, "These findings carry no dollar figure, so they are counted here and never added to any total. Each one is also listed under Lines to correct.", span, 30); r++;
    headerRow(ws, r, NV_HEADERS);
    ws.mergeCells(r, 4, r, 8);
    r++;
    nv.forEach((x, i) => {
      const row = ws.getRow(r);
      const vals: CellValue[] = [x.findings, NOT_VALUED, clientSafe(x.text), clientSafe(x.reason)];
      vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v as any; bodyCell(c, { band: i % 2 === 1 }); if (j >= 2 && hasClientViolation(v)) violations.push(String(v)); });
      ws.mergeCells(r, 4, r, 8);
      row.height = 30;
      r++;
    });
  }

  // Shared with this department: lines another department owns where this one is told too (read only).
  const sh = extras.shared || [];
  if (sh.length) {
    r++;
    sectionLabel(ws, r, "Shared with you"); r++;
    note(ws, r, "Lines another department owns that also need your team. No status is needed here; the owning department sets it.", span, 30); r++;
    headerRow(ws, r, SHARED_HEADERS); r++;
    sh.forEach((x, i) => {
      const row = ws.getRow(r);
      const vals: CellValue[] = [x.cdmCode, x.hcpcs, x.description, clientSafe(x.issue), x.owner, clientSafe(x.why)];
      vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v as any; bodyCell(c, { band: i % 2 === 1 }); if (j <= 1) c.numFmt = "@"; if ((j === 3 || j === 5) && hasClientViolation(v)) violations.push(String(v)); });
      r++;
    });
  }

  ws.views = [{ state: "normal", showGridLines: true }]; // no frozen panes: the title block sits above the header, so a freeze locked most of the screen
  return { questions: questions.length, lines: lines.length };
}

// ── Open Items ──────────────────────────────────────────────
function addOpenItems(wb: ExcelJS.Workbook, meta: WbMeta, items: WbOpenItem[], withDept: boolean, violations: string[]) {
  const ws = wb.addWorksheet("Open Items");
  const headers = withDept ? O_HEADERS_ALL : O_HEADERS;
  setWidths(ws, withDept ? [60, 60, 26, 40, 4] : [60, 60, 40, 4], [headers.length - 1]);
  let r = titleBlock(ws, "Open Items", meta, headers.length - 1);
  note(ws, r, "Checks we couldn't finish until these are answered. An unanswered question is shown here, never as a silent wrong number. Please answer in the shaded column.", headers.length - 1, 30);
  r += 2;
  const hdr = r;
  headerRow(ws, r, headers); r++;
  items.forEach((x, i) => {
    const row = ws.getRow(r);
    const vals = withDept ? [clientSafe(x.question), openItemWhy(x.why), x.dept || ""] : [clientSafe(x.question), openItemWhy(x.why)];
    vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v; bodyCell(c, { band: i % 2 === 1 }); if (hasClientViolation(v)) violations.push(v); });
    const ans = row.getCell(vals.length + 1); ans.value = x.answer || null; inputCell(ans);
    row.getCell(vals.length + 2).value = x.qid;
    r++;
  });
  if (!items.length) { ws.getCell(r, 1).value = withDept ? "No open items." : "No open items for this department."; ws.getCell(r, 1).font = { italic: true, size: 10, color: { argb: MUTED } }; }
  ws.views = [{ state: "normal", showGridLines: true }]; // no frozen panes: the title block sits above the header, so a freeze locked most of the screen
  return ws;
}

// ── Builders ────────────────────────────────────────────────
function metaOf(args: { clientName: string; meta?: Partial<WbMeta> }): WbMeta {
  return { clientName: args.clientName, ...(args.meta || {}) } as WbMeta;
}

export interface BuiltFile { buffer: Buffer; violations: string[] }

export async function buildDepartmentWorkbook(args: {
  clientName: string;
  department: string;
  version: number;
  marker: string;           // "auditId|department" stored in the file properties
  actions: OppAction[];
  questions: WbQuestion[];
  lines: WbLine[];
  openItems: WbOpenItem[];
  meta?: Partial<WbMeta>;
  extras?: WbDeptExtras;
  rates?: Partial<Record<RealizationKey, number>> | null;
}): Promise<BuiltFile> {
  const meta = metaOf(args);
  const wb = new ExcelJS.Workbook();
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  applyProps(wb, { title: `${args.department} workbook`, subject: args.marker, company: args.clientName, comments: `Version ${args.version}` });
  const violations: string[] = [];
  const tab = sheetName(args.department);
  const sh = addStartHere(wb, meta, args.actions,
    `What to fix first, who owns it and what it is worth. Your department's questions and lines are on the ${tab} tab.`, new Map([[args.department, tab]]), args.rates);
  addDepartmentSheet(wb, meta, args.department, args.questions, args.lines, violations, args.extras);
  addOpenItems(wb, meta, args.openItems, false, violations);
  for (const a of args.actions) if (hasClientViolation(startText(a))) violations.push(a.text);
  for (const ws of wb.worksheets) await protect(ws);
  void sh;
  return { buffer: Buffer.from(await toBytes(wb)), violations };
}

/**
 * The single client workbook: Start Here + one tab per department that has at
 * least one qualifying finding + Open Items. Marker "auditId|*".
 */
export async function buildClientWorkbook(args: {
  clientName: string;
  marker: string;           // "auditId|*"
  version?: number;
  actions: OppAction[];
  departments: { department: string; questions: WbQuestion[]; lines: WbLine[]; extras?: WbDeptExtras }[];
  openItems: WbOpenItem[];  // each with dept
  meta?: Partial<WbMeta>;
  rates?: Partial<Record<RealizationKey, number>> | null;
}): Promise<BuiltFile & { tabs: string[] }> {
  const meta = metaOf(args);
  const wb = new ExcelJS.Workbook();
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  applyProps(wb, { title: "Client workbook", subject: args.marker, company: args.clientName, comments: `Version ${args.version || 1}` });
  const violations: string[] = [];
  const depts = args.departments.filter((d) => d.questions.length || d.lines.length);
  const links = new Map(depts.map((d) => [d.department, sheetName(d.department)]));
  addStartHere(wb, meta, args.actions,
    `${args.clientName}: what to fix first, who owns it and what it is worth. Click an owner to go to that department's tab, where its questions and correction lines sit.`, links, args.rates);
  for (const d of depts) addDepartmentSheet(wb, meta, d.department, d.questions, d.lines, violations, d.extras);
  addOpenItems(wb, meta, args.openItems, true, violations);
  for (const a of args.actions) if (hasClientViolation(startText(a))) violations.push(a.text);
  for (const ws of wb.worksheets) await protect(ws);
  return { buffer: Buffer.from(await toBytes(wb)), violations, tabs: wb.worksheets.map((w) => w.name) };
}

export async function buildStartHereWorkbook(clientName: string, actions: OppAction[], meta?: Partial<WbMeta>, rates?: Partial<Record<RealizationKey, number>> | null): Promise<BuiltFile> {
  const wb = new ExcelJS.Workbook();
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  applyProps(wb, { title: "Start Here", company: clientName });
  addStartHere(wb, { clientName, ...(meta || {}) } as WbMeta, actions, `${clientName}: what to fix first, who owns it and what it is worth.`, new Map(), rates);
  await protect(wb.worksheets[0]);
  const violations = actions.map(startText).filter(hasClientViolation);
  return { buffer: Buffer.from(await toBytes(wb)), violations };
}

function simpleSheet(wb: ExcelJS.Workbook, name: string, title: string, subtitle: string, headers: string[], rows: CellValue[][], widths: number[], moneyCols: number[] = []) {
  const ws = wb.addWorksheet(name.slice(0, 31));
  setWidths(ws, widths);
  const t = ws.getCell(1, 1); t.value = title; t.font = { bold: true, size: 14, color: { argb: NAVY } };
  const s = ws.getCell(2, 1); s.value = subtitle; s.font = { size: 10, color: { argb: MUTED } };
  return { ws, next: 4, headers, rows, moneyCols };
}

function table(ws: WS, r: number, headers: string[], rows: CellValue[][], moneyCols: number[] = []): number {
  headerRow(ws, r, headers);
  const hdr = r;
  r++;
  rows.forEach((vals, i) => {
    const row = ws.getRow(r);
    vals.forEach((v, j) => { const c = row.getCell(j + 1); c.value = v as any; bodyCell(c, { money: moneyCols.includes(j), band: i % 2 === 1 }); });
    r++;
  });
  ws.views = [{ state: "normal", showGridLines: true }]; // no frozen panes: the title block sits above the header, so a freeze locked most of the screen
  return r;
}

/** SOW draft for one phase: client-safe (no effort or dependencies). */
export async function buildSowWorkbook(clientName: string, phase: number, actions: OppAction[], meta?: Partial<WbMeta>): Promise<Buffer> {
  const p = PHASES.find((x) => x.p === phase) || PHASES[0];
  const net = actions.filter((a) => a.cadence === "recurring").reduce((s, a) => s + a.net, 0);
  const one = actions.filter((a) => a.cadence === "one_time").reduce((s, a) => s + a.net, 0);
  const wb = new ExcelJS.Workbook();
  applyProps(wb, { title: `Phase ${p.p} statement of work (draft)`, company: clientName });
  const ws = wb.addWorksheet(`Phase ${p.p} SOW`);
  setWidths(ws, [70, 28, 14, 16, 13]);
  let r = titleBlock(ws, `Statement of work (draft): Phase ${p.p}, ${p.name}`, { clientName, ...(meta || {}) } as WbMeta, 5);
  const facts: [string, CellValue][] = [["Scope", p.desc], ["Timeline", p.when], ["Net recurring per year (expected case)", Math.round(net)], ["Net one-time", Math.round(one)], ["Actions", actions.length]];
  for (const [k, v] of facts) {
    const a = ws.getCell(r, 1), b = ws.getCell(r, 2);
    a.value = k; a.font = { bold: true, size: 10 };
    b.value = v as any; if (typeof v === "number" && k.startsWith("Net")) b.numFmt = MONEY_FMT;
    r++;
  }
  r++;
  table(ws, r, ["Action", "Owner", "Cadence", "Net", "Confidence"],
    actions.map((a) => [clientSafe(a.text), a.owner, a.cadence === "one_time" ? "One-time" : "Recurring", a.net > 0 ? Math.round(a.net) : null, a.confidence]), [3]);
  return Buffer.from(await toBytes(wb));
}

/** Internal scoping sheet: adds effort, days to cash and dependencies. Never sent to the client. */
export async function buildScopingWorkbook(clientName: string, phase: number, actions: OppAction[]): Promise<Buffer> {
  const p = PHASES.find((x) => x.p === phase) || PHASES[0];
  const wb = new ExcelJS.Workbook();
  applyProps(wb, { title: `Phase ${p.p} scoping (internal)`, company: clientName });
  const { ws } = simpleSheet(wb, `Phase ${p.p} scoping`, `Internal scoping sheet: Phase ${p.p}, ${p.name}`, `${clientName}. Internal only: never send this file to the client.`, [], [], [70, 26, 12, 12, 12, 10, 10, 12, 50]);
  table(ws, 4, ["Action", "Owner", "Cadence", "Net", "Confidence", "Findings", "Effort", "Days to cash", "Dependencies"],
    actions.map((a) => [a.text, a.owner, a.cadence === "one_time" ? "One-time" : "Recurring", a.net > 0 ? Math.round(a.net) : null, a.confidence, a.findings,
      a.override.effort || "", a.override.days || "", a.override.deps || ""]), [3]);
  return Buffer.from(await toBytes(wb));
}

/** One plain sheet with a styled, frozen header row. */
export async function aoaWorkbook(sheet: string, aoa: (string | number | null)[][], cols?: number[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  applyProps(wb, { title: sheet });
  const ws = wb.addWorksheet(sheet.slice(0, 31));
  if (cols) setWidths(ws, cols);
  if (aoa.length) table(ws, 1, aoa[0].map((v) => String(v ?? "")), aoa.slice(1));
  return Buffer.from(await toBytes(wb));
}

// ── Parse a returned workbook ───────────────────────────────
export interface ParsedQuestion { id: string; key: string | null; question: string; answer: string; status: string; sheet: string; dept: string | null }
export interface ParsedLine { id: string; key: string | null; cdmCode: string; description: string; status: string; sheet: string; dept: string | null; codingMethod: string }
export interface ParsedOpenItem { qid: string; question: string; answer: string }
export interface ParsedWorkbook {
  marker: string | null;
  sheet: string | null;           // first department sheet found
  sheets: string[];               // every department sheet found
  questions: ParsedQuestion[];
  lines: ParsedLine[];
  openItems: ParsedOpenItem[];
}

const cell = (v: unknown) => String(v ?? "").trim();
const norm = (v: unknown) => cell(v).toLowerCase();

function block(rows: unknown[][], headerAt: number): { header: string[]; rows: unknown[][] } {
  const header = rows[headerAt].map(norm);
  const out: unknown[][] = [];
  for (let i = headerAt + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (r.every((v) => cell(v) === "")) break;                       // blank row ends a block
    if (r.filter((v) => cell(v) !== "").length === 1 && /^lines to correct$/i.test(cell(r[0]))) break;
    out.push(r);
  }
  return { header, rows: out };
}

/** Read a returned client or department workbook (async: exceljs). */
export async function parseReturnedWorkbook(buf: ArrayBuffer | Uint8Array): Promise<ParsedWorkbook> {
  const wb = await readWorkbook(buf);
  const res: ParsedWorkbook = { marker: wb.props.subject || null, sheet: null, sheets: [], questions: [], lines: [], openItems: [] };
  const mark = (name: string) => { if (!res.sheets.includes(name)) res.sheets.push(name); res.sheet = res.sheet || name; };
  for (const name of wb.sheetNames) {
    const rows = wb.sheets[name].text as unknown[][];
    // A department sheet's title cell (A1) holds the department name.
    const dept = deptForSheet(name) || ((DEPARTMENTS as readonly string[]).includes(cell(rows[0]?.[0])) ? cell(rows[0][0]) : null);
    for (let i = 0; i < rows.length; i++) {
      const h = (rows[i] || []).map(norm);
      const idCol = h.indexOf(ROW_ID.toLowerCase());
      if (idCol < 0) continue;
      if (h.includes("priority") && h.includes("your answer")) {
        mark(name);
        const b = block(rows, i);
        const c = (k: string) => b.header.indexOf(k);
        for (const r of b.rows) {
          const id = cell(r[idCol]);
          if (!id) continue;
          res.questions.push({ id, key: decodeRowKey(cell(r[c(ROW_KEY.toLowerCase())])), question: cell(r[c("question")]), answer: cell(r[c("your answer")]), status: cell(r[c("status")]), sheet: name, dept });
        }
      } else if (h.includes("what to change")) {
        mark(name);
        const b = block(rows, i);
        const c = (k: string) => b.header.indexOf(k);
        for (const r of b.rows) {
          const id = cell(r[idCol]);
          if (!id) continue;
          const cmAt = c("coding method");
          res.lines.push({ id, key: decodeRowKey(cell(r[c(ROW_KEY.toLowerCase())])), cdmCode: cell(r[c("cdm code")]), description: cell(r[c("description")]), status: cell(r[c("status")]), sheet: name, dept, codingMethod: cmAt >= 0 ? cell(r[cmAt]) : "" });
        }
      } else if (h.includes("why it matters") && h.includes("your answer")) {
        const b = block(rows, i);
        const c = (k: string) => b.header.indexOf(k);
        for (const r of b.rows) {
          const qid = cell(r[idCol]);
          if (!/^q\d+$/.test(qid)) continue;
          res.openItems.push({ qid, question: cell(r[c("question")]), answer: cell(r[c("your answer")]) });
        }
      }
    }
  }
  return res;
}

/** Marker "auditId|department" (department workbook) or "auditId|*" (client workbook). */
export function parseMarker(marker: string | null): { auditId: string; dept: string } | null {
  if (!marker || !marker.includes("|")) return null;
  const i = marker.indexOf("|");
  return { auditId: marker.slice(0, i), dept: marker.slice(i + 1) };
}

// ── Resolve returned rows to the current findings ───────────
export interface ResolvableFinding {
  id: string;
  rule_id?: string | null;
  charge_item_id?: string | null;
  charge_code?: string | null;
  basis?: string | null;
  title?: string | null;
  owner_dept?: string | null;
  client_status?: string | null;
}

/**
 * Match each returned row to a current finding of this engagement + department:
 * by Row ID first, then by the stable Row Key (a re-run since the workbook was
 * built gave the findings new ids). Internal-only and excluded findings never
 * match. Returns the current finding id per returned row id (unmatched rows are
 * left out) and how each was matched.
 */
export function resolveWorkbookRows<T extends ResolvableFinding>(
  rows: { id: string; key: string | null }[],
  current: T[],
  dept: string,
): { byRowId: Map<string, T>; byKey: number; unknown: string[] } {
  const eligible = current.filter((f) => (f.owner_dept || "Chargemaster / Finance") === dept && !["excluded", "internal_only"].includes(f.client_status || "included"));
  const byId = new Map(eligible.map((f) => [f.id, f]));
  const byStable = new Map<string, T>();
  for (const f of eligible) { const k = carryKey(f); if (k && !byStable.has(k)) byStable.set(k, f); }
  const out = new Map<string, T>();
  const unknown: string[] = [];
  let viaKey = 0;
  for (const r of rows) {
    if (out.has(r.id)) continue;
    const hit = byId.get(r.id);
    if (hit) { out.set(r.id, hit); continue; }
    const k = r.key ? byStable.get(r.key) : undefined;
    if (k) { out.set(r.id, k); viaKey++; continue; }
    unknown.push(r.id);
  }
  return { byRowId: out, byKey: viaKey, unknown };
}

/** Interpret a line Status cell: Done, Won't change (with the reason after it), or nothing (Open, Question, blank). */
export function lineStatusFrom(s: string): { status: "done" | "wont_change" | null; note: string } {
  const t = s.trim();
  if (/^done\b/i.test(t)) return { status: "done", note: "" };
  const m = t.match(/^won['’]?t\s*change\b\s*[:\-,.]?\s*(.*)$/i) || t.match(/^will not change\b\s*[:\-,.]?\s*(.*)$/i);
  if (m) return { status: "wont_change", note: m[1].trim() };
  return { status: null, note: "" };
}

export const fmtMoney = money;
