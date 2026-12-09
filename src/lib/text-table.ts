// ─── Text-file tables (.txt / .tsv / .dat / .prn / .csv) ─────
// Smaller hospital systems often have IT pull the CDM, R&U or formulary as a
// plain text file instead of Excel/CSV. This reads any of the common layouts
// into the same shape the CSV path produces (header row -> records, every
// value kept as text so codes like 0450 keep their leading zeros):
//
//   tab-delimited, pipe-delimited, comma-delimited (quoted fields allowed),
//   semicolon-delimited, and fixed-width (columns aligned with spaces).
//
// The delimiter is the one that splits the first lines into the same number
// of fields most consistently. Fixed-width is used only when no delimiter
// does, and its column edges are where every sampled line has a space.

import Papa from "papaparse";

export type TextLayout = "comma" | "tab" | "pipe" | "semicolon" | "fixed";
export interface TextTable { fields: string[]; rows: Record<string, string>[]; layout: TextLayout }

const DELIMS: { layout: TextLayout; ch: string }[] = [
  { layout: "tab", ch: "\t" }, { layout: "pipe", ch: "|" }, { layout: "comma", ch: "," }, { layout: "semicolon", ch: ";" },
];

/**
 * Count fields in a line for a delimiter, ignoring delimiters inside a quoted field.
 * A quote only opens a field when it is the field's first character, so inch marks
 * like CATH 12" in a pipe or tab file don't swallow the rest of the line.
 */
function fieldCount(line: string, ch: string): number {
  let n = 1, q = false, start = true;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') i++; else q = false; }
      continue;
    }
    if (c === ch) { n++; start = true; continue; }
    if (c === '"' && start) { q = true; start = false; continue; }
    if (c !== " ") start = false;
  }
  return n;
}

/** The delimiter whose field counts are the most consistent (and > 1) over the sample. */
export function detectLayout(lines: string[]): TextLayout {
  const sample = lines.filter((l) => l.trim()).slice(0, 30);
  if (!sample.length) return "comma";
  let best: { layout: TextLayout; score: number } | null = null;
  for (const d of DELIMS) {
    const counts = sample.map((l) => fieldCount(l, d.ch));
    const head = counts[0];
    if (head < 2) continue;
    const same = counts.filter((c) => c === head).length / counts.length;
    // Prefer consistent splits; ties go to more fields, then the DELIMS order (tab, pipe, comma, semicolon).
    const score = same * 1000 + Math.min(head, 200);
    if (same >= 0.8 && (!best || score > best.score)) best = { layout: d.layout, score };
  }
  if (best) return best.layout;
  return sample.length >= 2 && fixedEdges(sample).length >= 1 ? "fixed" : "comma";
}

/** Column start positions for a fixed-width file: a column starts after a position that is a space on every line. */
function fixedEdges(lines: string[]): number[] {
  const width = Math.max(...lines.map((l) => l.length));
  const blank = new Array(width).fill(true);
  for (const l of lines) for (let i = 0; i < width; i++) if (i < l.length && l[i] !== " ") blank[i] = false;
  // A column starts where the header row starts a word and the position before it is a space on every line
  // (so a value with an inner space, like "BASIC METABOLIC PANEL", never splits).
  const head = lines[0] || "";
  const starts: number[] = [0];
  for (let i = 1; i < width; i++) if (blank[i - 1] && !blank[i] && head[i] && head[i] !== " " && head[i - 1] === " ") starts.push(i);
  return starts.length > 1 ? starts : [];
}

function splitFixed(line: string, starts: number[]): string[] {
  return starts.map((s, i) => line.slice(s, i + 1 < starts.length ? starts[i + 1] : undefined).trim());
}

/** Unique, non-empty header names (blank -> "Column N", repeats -> "Name 2"). */
function cleanHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let name = String(h ?? "").replace(/^﻿/, "").trim() || `Column ${i + 1}`;
    const k = name.toLowerCase();
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    if (n > 1) name = `${name} ${n}`;
    return name;
  });
}

/** Read a delimited or fixed-width text file into header-keyed records (all values text). */
export function parseTextTable(text: string): TextTable {
  const src = String(text || "").replace(/^﻿/, "");
  const lines = src.split(/\r?\n/);
  const layout = detectLayout(lines);
  if (layout === "fixed") {
    const used = lines.filter((l) => l.trim());
    const starts = fixedEdges(used.slice(0, 200));
    const fields = cleanHeaders(splitFixed(used[0] || "", starts));
    const rows = used.slice(1).map((l) => {
      const cells = splitFixed(l, starts);
      const r: Record<string, string> = {};
      fields.forEach((f, i) => { r[f] = cells[i] ?? ""; });
      return r;
    }).filter((r) => Object.values(r).some((v) => v !== ""));
    return { fields, rows, layout };
  }
  const ch = DELIMS.find((d) => d.layout === layout)!.ch;
  const res = Papa.parse<string[]>(src, { delimiter: ch, skipEmptyLines: "greedy", quoteChar: '"' });
  const grid = (res.data as string[][]).map((r) => r.map((c) => (c == null ? "" : String(c).trim())));
  const fields = cleanHeaders(grid[0] || []);
  const rows = grid.slice(1).map((cells) => {
    const r: Record<string, string> = {};
    fields.forEach((f, i) => { r[f] = cells[i] ?? ""; });
    return r;
  }).filter((r) => Object.values(r).some((v) => v !== ""));
  return { fields, rows, layout };
}

/** File extensions every import accepts as text tables. */
export const TEXT_TABLE_EXT = [".csv", ".txt", ".tsv", ".tab", ".dat", ".prn"];
export const isTextTableName = (name: string) => TEXT_TABLE_EXT.some((e) => name.toLowerCase().endsWith(e));
export const LAYOUT_LABEL: Record<TextLayout, string> = { comma: "comma-delimited", tab: "tab-delimited", pipe: "pipe-delimited", semicolon: "semicolon-delimited", fixed: "fixed-width" };
