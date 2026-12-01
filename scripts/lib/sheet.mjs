// Spreadsheet reading for the offline .mjs scripts (exceljs). Replaces the
// SheetJS `xlsx` package. readSheets(buf) -> [{ name, rows }] with raw cell
// values (padded with ""), like sheet_to_json(ws, { header: 1, raw: true, defval: "" }).
// Legacy binary .xls files are not supported (save as .xlsx); CSV/TXT bytes are
// split into rows (comma, tab or pipe).
import ExcelJS from "exceljs";

function cellRaw(v) {
  if (v == null) return "";
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    if ("result" in v) return cellRaw(v.result);
    if ("richText" in v) return v.richText.map((r) => r.text).join("");
    if ("text" in v) return String(v.text ?? "");
    if ("error" in v) return String(v.error);
    return "";
  }
  return v;
}

function csvRows(buf) {
  const text = Buffer.from(buf).toString("utf8").replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0] || "";
  const delim = first.includes("\t") ? "\t" : first.includes("|") ? "|" : ",";
  return text.split(/\r?\n/).filter((l) => l.trim() !== "").map((line) => {
    if (delim !== ",") return line.split(delim);
    const out = []; let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
    }
    out.push(cur);
    return out;
  });
}

export async function readSheets(buf) {
  const b = Buffer.from(buf);
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) throw new Error("legacy .xls is not supported: save the file as .xlsx");
  if (!(b[0] === 0x50 && b[1] === 0x4b)) return [{ name: "Sheet1", rows: csvRows(b) }];
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(b);
  const out = [];
  wb.eachSheet((ws) => {
    const rows = [];
    let width = 0;
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const vals = [];
      for (let c = 1; c <= row.cellCount; c++) vals.push(cellRaw(row.getCell(c).value));
      width = Math.max(width, vals.length);
      rows.push(vals);
    }
    for (const r of rows) while (r.length < width) r.push("");
    out.push({ name: ws.name, rows: rows.filter((r) => r.some((v) => v !== "" && v != null)) });
  });
  return out;
}
