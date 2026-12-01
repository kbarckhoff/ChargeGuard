// ─── Spreadsheet adapter (exceljs) ───────────────────────────
// One small API for reading and writing .xlsx files, so no code imports a
// spreadsheet library directly. Replaces the SheetJS `xlsx` package (0.18.5,
// CVE-2023-30533 / CVE-2024-22363). Works in the browser and in Node.
//
//   readWorkbook(bytes)            -> { sheetNames, sheets, props }   (async)
//   sheetRows(sheet, { raw })      -> rows as arrays (header: 1 style)
//   sheetToObjects(sheet, { raw }) -> rows keyed by the first row's headers
//   writeWorkbook(sheets, props)   -> Uint8Array .xlsx                 (async)
//   downloadWorkbook(sheets, name) -> browser download                 (async)
//
// .csv / .txt bytes are read as one sheet (papaparse). Legacy binary .xls
// files are not supported by exceljs: readWorkbook throws a clear message.

import ExcelJS from "exceljs";
import Papa from "papaparse";

export type CellValue = string | number | boolean | Date | null;

export interface SheetData {
  name: string;
  /** Raw values (numbers stay numbers, dates are Date). */
  values: CellValue[][];
  /** The text Excel shows for each cell (number formats applied, e.g. "00123"). */
  text: string[][];
}

export interface WorkbookProps { title?: string; subject?: string; company?: string; comments?: string; creator?: string }

export interface WorkbookData {
  sheetNames: string[];
  sheets: Record<string, SheetData>;
  props: WorkbookProps;
}

export class UnsupportedSheetError extends Error {}

type Bytes = ArrayBuffer | Uint8Array;

function toU8(b: Bytes): Uint8Array {
  return b instanceof Uint8Array ? b : new Uint8Array(b);
}

// ── Number-format text (the subset hospital files use) ──────
function pad(n: number, w: number) { return String(n).padStart(w, "0"); }

function formatDate(d: Date, fmt: string): string {
  const f = fmt.toLowerCase();
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate();
  if (/yyyy-mm-dd/.test(f)) return `${y}-${pad(m, 2)}-${pad(day, 2)}`;
  if (/h/.test(f) && !/d/.test(f)) return `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}`;
  const yy = /yyyy/.test(f) ? String(y) : /yy/.test(f) ? String(y).slice(-2) : String(y);
  const mm = /mm\/|mm-/.test(f) ? pad(m, 2) : String(m);
  const dd = /dd/.test(f) ? pad(day, 2) : String(day);
  return `${mm}/${dd}/${yy}`;
}

/** Text for a number under an Excel number format (common formats only; otherwise the full number). */
export function formatNumber(v: number, fmt?: string | null): string {
  const f = String(fmt || "").split(";")[0].replace(/\[[^\]]*\]/g, "").replace(/\\(.)/g, "$1").replace(/"([^"]*)"/g, "$1").trim();
  if (!f || /^general$/i.test(f) || f === "@") return Number.isInteger(v) ? String(v) : String(+v.toPrecision(15));
  if (/^0+$/.test(f)) return v < 0 ? "-" + pad(Math.round(-v), f.length) : pad(Math.round(v), f.length);
  const pct = f.endsWith("%");
  const core = f.replace(/%$/, "");
  const m = core.match(/^([^#0]*)([#,0]+)(?:\.(0+))?(.*)$/);
  if (!m) return String(v);
  const [, pre, intPart, dec, post] = m;
  const n = pct ? v * 100 : v;
  const places = dec ? dec.length : 0;
  const fixed = Math.abs(n).toFixed(places);
  let [ip, dp] = fixed.split(".");
  if (intPart.includes(",")) ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const minInt = (intPart.replace(/[#,]/g, "").length);
  if (minInt > 1) ip = ip.padStart(minInt, "0");
  return `${n < 0 ? "-" : ""}${pre}${ip}${dp ? "." + dp : ""}${post}${pct ? "%" : ""}`;
}

function cellRaw(v: ExcelJS.CellValue): CellValue {
  if (v == null) return null;
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    const o = v as any;
    if ("result" in o) return cellRaw(o.result);                 // formula
    if ("richText" in o) return (o.richText as any[]).map((r) => r.text).join("");
    if ("text" in o) return String(o.text ?? "");                // hyperlink
    if ("error" in o) return String(o.error);
    return null;
  }
  return v as CellValue;
}

function cellText(raw: CellValue, fmt?: string): string {
  if (raw == null) return "";
  if (raw instanceof Date) return formatDate(raw, fmt || "m/d/yy");
  if (typeof raw === "number") return formatNumber(raw, fmt);
  if (typeof raw === "boolean") return raw ? "TRUE" : "FALSE";
  return String(raw);
}

function fromCsv(bytes: Uint8Array, name = "Sheet1"): WorkbookData {
  const txt = new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
  const rows = (Papa.parse(txt, { skipEmptyLines: false }).data as string[][]).map((r) => r.map((c) => String(c ?? "")));
  while (rows.length && rows[rows.length - 1].every((c) => c === "")) rows.pop();
  return { sheetNames: [name], sheets: { [name]: { name, values: rows, text: rows } }, props: {} };
}

/** Read an .xlsx (or .csv) file. */
export async function readWorkbook(bytes: Bytes): Promise<WorkbookData> {
  const u8 = toU8(bytes);
  if (u8[0] === 0xd0 && u8[1] === 0xcf && u8[2] === 0x11 && u8[3] === 0xe0) {
    throw new UnsupportedSheetError("This is an old-style .xls file. Open it in Excel and save it as .xlsx, then upload it again.");
  }
  if (!(u8[0] === 0x50 && u8[1] === 0x4b)) return fromCsv(u8);   // not a zip: treat as CSV text
  const wb = new ExcelJS.Workbook();
  // exceljs accepts a Buffer in Node and an ArrayBuffer in the browser.
  const input: any = typeof Buffer !== "undefined" ? Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength) : u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  await wb.xlsx.load(input);
  const out: WorkbookData = {
    sheetNames: [], sheets: {},
    props: { title: wb.title || undefined, subject: wb.subject || undefined, company: wb.company || undefined, comments: (wb as any).description || undefined, creator: wb.creator || undefined },
  };
  wb.eachSheet((ws) => {
    const values: CellValue[][] = [];
    const text: string[][] = [];
    const last = ws.actualRowCount ? ws.rowCount : 0;
    for (let r = 1; r <= last; r++) {
      const row = ws.getRow(r);
      const vr: CellValue[] = [], tr: string[] = [];
      const n = row.cellCount;
      for (let c = 1; c <= n; c++) {
        const cell = row.getCell(c);
        const raw = cellRaw(cell.value);
        vr.push(raw);
        tr.push(cellText(raw, cell.numFmt));
      }
      values.push(vr); text.push(tr);
    }
    while (values.length && values[values.length - 1].every((v) => v == null || v === "")) { values.pop(); text.pop(); }
    out.sheetNames.push(ws.name);
    out.sheets[ws.name] = { name: ws.name, values, text };
  });
  return out;
}

/** Rows as arrays. raw=false (default) gives the shown text; raw=true the values. Short rows are padded to the widest row. */
export function sheetRows(sheet: SheetData, opts: { raw?: boolean; blankRows?: boolean } = {}): (CellValue | string)[][] {
  const src: (CellValue | string)[][] = opts.raw ? sheet.values : sheet.text;
  const width = src.reduce((w, r) => Math.max(w, r.length), 0);
  const rows = src.map((r) => { const a = r.slice(); while (a.length < width) a.push(opts.raw ? null : ""); return a; });
  return opts.blankRows === false ? rows.filter((r) => r.some((v) => v != null && v !== "")) : rows;
}

/**
 * Rows keyed by the header row (the first non-blank row), like SheetJS
 * sheet_to_json(ws, { defval: "" }). raw=false gives the shown text, raw=true
 * the values. Blank data rows are skipped. Duplicate headers get "_1", "_2".
 */
export function sheetToObjects(sheet: SheetData, opts: { raw?: boolean; defval?: any } = {}): Record<string, any>[] {
  const rows = sheetRows(sheet, { raw: opts.raw });
  const h = rows.findIndex((r) => r.some((v) => v != null && v !== ""));
  if (h < 0) return [];
  const seen = new Map<string, number>();
  const headers = rows[h].map((v, i) => {
    let k = String(v ?? "").trim() || `__EMPTY${i ? "_" + i : ""}`;
    const n = seen.get(k) || 0; seen.set(k, n + 1);
    if (n) k = `${k}_${n}`;
    return k;
  });
  const def = "defval" in opts ? opts.defval : "";
  const out: Record<string, any>[] = [];
  for (let i = h + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r.some((v) => v != null && v !== "")) continue;
    const o: Record<string, any> = {};
    headers.forEach((k, j) => { const v = r[j]; o[k] = v == null || v === "" ? def : v; });
    out.push(o);
  }
  return out;
}

// ── Writing ─────────────────────────────────────────────────
export interface SimpleSheet {
  name: string;
  rows: CellValue[][];
  /** Column widths in characters. */
  cols?: number[];
  /** Bold, shaded first row + frozen header + autofilter. */
  header?: boolean;
  /** 0-based columns shown as $#,##0. */
  money?: number[];
  /** 0-based column -> Excel number format (e.g. "$#,##0.00", "0%"). */
  formats?: Record<number, string>;
  /** Header fill colour (ARGB); default navy. */
  headerFill?: string;
}

/** Write plain sheets (array of arrays) to .xlsx bytes. */
export async function writeWorkbook(sheets: SimpleSheet[], props: WorkbookProps = {}): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  applyProps(wb, props);
  for (const s of sheets) {
    const ws = wb.addWorksheet(safeSheetName(s.name, wb));
    for (const r of s.rows) ws.addRow(r.map((v) => (v === null ? null : v)));
    if (s.cols) s.cols.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    for (const c of s.money || []) ws.getColumn(c + 1).numFmt = '"$"#,##0';
    for (const [c, fmt] of Object.entries(s.formats || {})) ws.getColumn(Number(c) + 1).numFmt = fmt;
    if (s.header && s.rows.length) {
      const hr = ws.getRow(1);
      hr.font = { bold: true, color: { argb: "FFFFFFFF" } };
      hr.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: s.headerFill || "FF1F3864" } }; c.alignment = { vertical: "middle", wrapText: true }; c.numFmt = "General"; });
      ws.views = [{ state: "frozen", ySplit: 1 }];
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(1, s.rows[0].length) } };
    }
  }
  return toBytes(wb);
}

export function applyProps(wb: ExcelJS.Workbook, p: WorkbookProps) {
  wb.creator = p.creator || "Converge";
  wb.created = new Date();
  if (p.title) wb.title = p.title;
  if (p.subject) wb.subject = p.subject;
  if (p.company) wb.company = p.company;
  if (p.comments) (wb as any).description = p.comments;
}

export async function toBytes(wb: ExcelJS.Workbook): Promise<Uint8Array> {
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

/** Excel sheet names: max 31 chars, no \ / ? * [ ] :, unique within the workbook. */
export function safeSheetName(name: string, wb?: ExcelJS.Workbook): string {
  const base = (name || "Sheet").replace(/[\\/?*[\]:]/g, "-").slice(0, 31).trim() || "Sheet";
  if (!wb) return base;
  const taken = new Set(wb.worksheets.map((w) => w.name.toLowerCase()));
  let n = base, i = 1;
  while (taken.has(n.toLowerCase())) n = `${base.slice(0, 27)} (${i++})`;
  return n;
}

/** Browser only: build and download a workbook. */
export async function downloadWorkbook(sheets: SimpleSheet[], fileName: string, props: WorkbookProps = {}): Promise<void> {
  const bytes = await writeWorkbook(sheets, props);
  const blob = new Blob([bytes as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export { ExcelJS };
