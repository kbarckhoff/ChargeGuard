// ─── Client workbooks (xlsx) ────────────────────────────────
// Builds and parses the department workbook Greg sends to the hospital
// (Output Tabs, Part D) plus the Start Here, SOW draft and scoping sheets.
//
// Department workbook sheets:
//   Start Here    ranked actions (rank, action, owner, phase, net, confidence)
//   <Department>  Questions block, then Lines to correct (fixed columns)
//   Open Items    setup questions that block rules, with YOUR ANSWER
// Every row a hospital edits carries a hidden "Row ID" column so answers and
// line statuses round-trip to the exact finding (or setup question), plus a
// hidden "Row Key" column with the finding's stable carry key (finding-carry's
// carryKey: rule + charge code). A re-run deletes and re-inserts findings, so
// the Row ID can go stale; the importer then matches the row by its key.
//
// Client files never carry rule numbers, status indicators, APCs, internal
// fields (effort, days to cash, dependencies) or internal-only findings. Every
// text cell we write goes through clientSafe(), and clientCheck() re-scans the
// finished sheets; the build route refuses to hand out a file that fails it.

import * as XLSX from "xlsx";
import { clientSafeText } from "./greg-model";
import { carryKey } from "./finding-carry";
import { money, PHASES, type OppAction } from "./opportunity";

export const ROW_ID = "Row ID";
export const ROW_KEY = "Row Key";
export const Q_HEADERS = ["Priority", "Level", "Question", "Topic", "Why / what it unlocks", "Suggested answerer", "YOUR ANSWER", "Status", ROW_ID, ROW_KEY];
export const L_HEADERS = ["CDM Code", "HCPCS", "Description", "Issue", "What to change", "Gross $", "MC+MA $", "Status", ROW_ID, ROW_KEY];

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
export const O_HEADERS = ["Question", "Why it matters", "YOUR ANSWER", ROW_ID];
export const START_HEADERS = ["Rank", "Action", "Owner", "Phase", "Net per year", "Confidence"];

// ── Client-safe text ────────────────────────────────────────
const VIOLATION = /(^|[^A-Za-z0-9&])#\s?\d+[A-Za-z]?\b|\b(?:CC|HY)-\d+\b|\bSI\s*=|\bstatus indicator|\bAPCs?\b|\bC-APC\b|\brule\s+\d/i;

/** Plain client text: rule refs, status indicators and APCs removed. */
export function clientSafe(s: string | null | undefined): string {
  return clientSafeText(s);
}

/** Does a string still carry anything a client file must not show? */
export function hasClientViolation(s: unknown): boolean {
  return typeof s === "string" && VIOLATION.test(s);
}

// ── Sheet helpers ───────────────────────────────────────────
export function sheetName(dept: string): string {
  return dept.replace(/[\\/?*[\]:]/g, "-").replace(/\s+-\s+|-/g, " - ").replace(/\s{2,}/g, " ").slice(0, 31).trim();
}

function widths(ws: XLSX.WorkSheet, cols: number[], hiddenIdx?: number | number[]) {
  const hidden = new Set(Array.isArray(hiddenIdx) ? hiddenIdx : hiddenIdx == null ? [] : [hiddenIdx]);
  ws["!cols"] = cols.map((wch, i) => (hidden.has(i) ? { wch: 2, hidden: true } : { wch }));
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
}
export interface WbOpenItem { qid: string; question: string; why: string; answer: string }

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

function startHereSheet(actions: OppAction[], intro: string): XLSX.WorkSheet {
  const aoa: (string | number)[][] = [
    ["Start Here"],
    [intro],
    [],
    START_HEADERS,
    ...actions.map((a, i) => [
      i + 1, clientSafe(a.text), a.owner, `Phase ${a.phase}`,
      a.net > 0 ? Math.round(a.net) : "", a.confidence,
    ]),
  ];
  if (!actions.length) aoa.push(["", "No actions yet."]);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  widths(ws, [6, 70, 26, 10, 14, 12]);
  return ws;
}

// ── Builders ────────────────────────────────────────────────
export function buildDepartmentWorkbook(args: {
  clientName: string;
  department: string;
  version: number;
  marker: string;           // "auditId|department" stored in the file properties
  actions: OppAction[];
  questions: WbQuestion[];
  lines: WbLine[];
  openItems: WbOpenItem[];
}): { buffer: Buffer; violations: string[] } {
  const wb = XLSX.utils.book_new();
  wb.Props = { Title: `${args.department} workbook`, Subject: args.marker, Company: args.clientName, Comments: `Version ${args.version}` };

  XLSX.utils.book_append_sheet(wb, startHereSheet(args.actions,
    `What to fix first, who owns it and what it is worth. Your department's questions and lines are on the ${sheetName(args.department)} tab.`), "Start Here");

  const d: (string | number)[][] = [
    [args.department],
    ["Please answer the questions in the YOUR ANSWER column, mark each line's status, and send this file back. For a line you won't change, write Won't change and the reason in Status, for example: Won't change: contract carve-out."],
    [],
    ["Questions"],
    Q_HEADERS,
  ];
  for (const q of args.questions) d.push([q.priority, q.level, clientSafe(q.question), clientSafe(q.topic), clientSafe(q.why), q.answerer, q.answer, q.status, q.id, q.key || ""]);
  if (!args.questions.length) d.push(["", "", "No questions for this department."]);
  d.push([], ["Lines to correct"], L_HEADERS);
  for (const l of args.lines) d.push([l.cdmCode, l.hcpcs, l.description, clientSafe(l.issue), clientSafe(l.change), l.gross ?? "", l.mcma ?? "", l.status, l.id, l.key || ""]);
  if (!args.lines.length) d.push(["", "", "No lines to correct for this department."]);
  const ws = XLSX.utils.aoa_to_sheet(d);
  widths(ws, [12, 12, 52, 22, 44, 22, 36, 18, 0, 0], [8, 9]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName(args.department));

  const o: string[][] = [
    ["Open Items"],
    ["Checks we couldn't finish until these are answered. An unanswered question is shown here, never as a silent wrong number."],
    [],
    O_HEADERS,
    ...args.openItems.map((x) => [clientSafe(x.question), clientSafe(x.why), x.answer, x.qid]),
  ];
  if (!args.openItems.length) o.push(["No open items for this department."]);
  const wo = XLSX.utils.aoa_to_sheet(o);
  widths(wo, [60, 60, 36, 0], 3);
  XLSX.utils.book_append_sheet(wb, wo, "Open Items");

  // Client-output check on every text cell we wrote (the hospital's own CDM
  // description and codes are their data, so those columns are skipped).
  const violations: string[] = [];
  const scan = (rows: (string | number)[][], skipCols: number[] = []) => {
    for (const r of rows) r.forEach((v, i) => { if (!skipCols.includes(i) && hasClientViolation(v)) violations.push(String(v)); });
  };
  // Department sheet: in the lines block skip CDM code, HCPCS and description.
  let inLines = false;
  for (const r of d) {
    if (r[0] === "Lines to correct") { inLines = true; continue; }
    if (r === Q_HEADERS || r === L_HEADERS) continue;
    r.forEach((v, i) => {
      if (i === 8 || i === 9) return;
      if (inLines && i <= 2) return;
      if (hasClientViolation(v)) violations.push(String(v));
    });
  }
  scan(o.slice(4), [3]);
  for (const a of args.actions) if (hasClientViolation(clientSafe(a.text))) violations.push(a.text);

  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return { buffer, violations };
}

export function buildStartHereWorkbook(clientName: string, actions: OppAction[]): { buffer: Buffer; violations: string[] } {
  const wb = XLSX.utils.book_new();
  wb.Props = { Title: "Start Here", Company: clientName };
  XLSX.utils.book_append_sheet(wb, startHereSheet(actions, `${clientName}: what to fix first, who owns it and what it is worth.`), "Start Here");
  const violations = actions.map((a) => clientSafe(a.text)).filter(hasClientViolation);
  return { buffer: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, violations };
}

/** SOW draft for one phase: client-safe (no effort or dependencies). */
export function buildSowWorkbook(clientName: string, phase: number, actions: OppAction[]): Buffer {
  const p = PHASES.find((x) => x.p === phase) || PHASES[0];
  const net = actions.filter((a) => a.cadence === "recurring").reduce((s, a) => s + a.net, 0);
  const one = actions.filter((a) => a.cadence === "one_time").reduce((s, a) => s + a.net, 0);
  const aoa: (string | number)[][] = [
    [`Statement of work (draft): Phase ${p.p}, ${p.name}`],
    [clientName],
    [],
    ["Scope", p.desc],
    ["Timeline", p.when],
    ["Net recurring per year (expected case)", Math.round(net)],
    ["Net one-time", Math.round(one)],
    ["Actions", actions.length],
    [],
    ["Action", "Owner", "Cadence", "Net", "Confidence"],
    ...actions.map((a) => [clientSafe(a.text), a.owner, a.cadence === "one_time" ? "One-time" : "Recurring", a.net > 0 ? Math.round(a.net) : "", a.confidence]),
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 70 }, { wch: 26 }, { wch: 12 }, { wch: 14 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws, `Phase ${p.p} SOW`);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/** Internal scoping sheet: adds effort, days to cash and dependencies. Never sent to the client. */
export function buildScopingWorkbook(clientName: string, phase: number, actions: OppAction[]): Buffer {
  const p = PHASES.find((x) => x.p === phase) || PHASES[0];
  const aoa: (string | number)[][] = [
    [`Internal scoping sheet: Phase ${p.p}, ${p.name}`],
    [`${clientName}. Internal only: never send this file to the client.`],
    [],
    ["Action", "Owner", "Cadence", "Net", "Confidence", "Findings", "Effort", "Days to cash", "Dependencies"],
    ...actions.map((a) => [a.text, a.owner, a.cadence === "one_time" ? "One-time" : "Recurring", a.net > 0 ? Math.round(a.net) : "", a.confidence, a.findings,
      a.override.effort || "", a.override.days || "", a.override.deps || ""]),
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = [{ wch: 70 }, { wch: 26 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 50 }];
  XLSX.utils.book_append_sheet(wb, ws, `Phase ${p.p} scoping`);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

export function aoaWorkbook(sheet: string, aoa: (string | number | null)[][], cols?: number[]): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  if (cols) ws["!cols"] = cols.map((wch) => ({ wch }));
  XLSX.utils.book_append_sheet(wb, ws, sheet.slice(0, 31));
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

// ── Parse a returned workbook ───────────────────────────────
export interface ParsedQuestion { id: string; key: string | null; question: string; answer: string; status: string }
export interface ParsedLine { id: string; key: string | null; cdmCode: string; description: string; status: string }
export interface ParsedOpenItem { qid: string; question: string; answer: string }
export interface ParsedWorkbook {
  marker: string | null;
  sheet: string | null;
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

export function parseReturnedWorkbook(buf: ArrayBuffer | Buffer): ParsedWorkbook {
  const wb = XLSX.read(buf, { type: "buffer" });
  const res: ParsedWorkbook = { marker: (wb.Props?.Subject as string) || null, sheet: null, questions: [], lines: [], openItems: [] };
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: "", raw: false });
    for (let i = 0; i < rows.length; i++) {
      const h = (rows[i] || []).map(norm);
      const idCol = h.indexOf(ROW_ID.toLowerCase());
      if (idCol < 0) continue;
      if (h.includes("priority") && h.includes("your answer")) {
        res.sheet = name;
        const b = block(rows, i);
        const c = (k: string) => b.header.indexOf(k);
        for (const r of b.rows) {
          const id = cell(r[idCol]);
          if (!id) continue;
          res.questions.push({ id, key: decodeRowKey(cell(r[c(ROW_KEY.toLowerCase())])), question: cell(r[c("question")]), answer: cell(r[c("your answer")]), status: cell(r[c("status")]) });
        }
      } else if (h.includes("what to change")) {
        res.sheet = res.sheet || name;
        const b = block(rows, i);
        const c = (k: string) => b.header.indexOf(k);
        for (const r of b.rows) {
          const id = cell(r[idCol]);
          if (!id) continue;
          res.lines.push({ id, key: decodeRowKey(cell(r[c(ROW_KEY.toLowerCase())])), cdmCode: cell(r[c("cdm code")]), description: cell(r[c("description")]), status: cell(r[c("status")]) });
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

/** Interpret a line Status cell: Done, Won't change (with the reason after it), or nothing. */
export function lineStatusFrom(s: string): { status: "done" | "wont_change" | null; note: string } {
  const t = s.trim();
  if (/^done\b/i.test(t)) return { status: "done", note: "" };
  const m = t.match(/^won['’]?t\s*change\b\s*[:\-,.]?\s*(.*)$/i) || t.match(/^will not change\b\s*[:\-,.]?\s*(.*)$/i);
  if (m) return { status: "wont_change", note: m[1].trim() };
  return { status: null, note: "" };
}

export const fmtMoney = money;
