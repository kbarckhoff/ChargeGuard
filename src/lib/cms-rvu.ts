// ─── CMS PFS Relative Value File parsers (PPRRVU + GPCI) ─────
// The quarterly CMS "PFS Relative Value Files" zip (RVU<yy><A-D>, e.g. RVU26D)
// carries, among others:
//   PPRRVU<yyyy>_<Mon>_nonQPP.csv / .xlsx   (from 2026; earlier PPRRVU<yy>_<MON>.csv)
//       per HCPCS + modifier: work RVU, non-facility and facility PE RVU, MP RVU,
//       totals, and the conversion factor (CONV FACTOR column)
//   GPCI<yyyy>.csv / .xlsx
//       per MAC + locality: PW, PE and MP GPCIs
// These parsers turn the table rows (a grid of cells, from CSV or a sheet) into
// cms_reference / cms_gpci rows. Nothing here ships numbers: every value comes
// from the file. Columns are found by their header text (the header can span
// more than one row), and the column mapping is checked against the file's own
// totals (work + PE + MP = total) before anything is accepted.
//
// Pure and import-free on purpose: the GitHub Action loader
// (scripts/refresh-reference.mjs) imports this file directly with Node's
// --experimental-strip-types, so keep it to erasable TypeScript only.

export type Cell = string | number | boolean | Date | null | undefined;

const str = (v: Cell) => (v == null ? "" : v instanceof Date ? v.toISOString() : String(v)).trim();
const num = (v: Cell) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = str(v).replace(/[$,\s]/g, "");
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};
const fix = (n: number, d: number) => (Number.isFinite(n) ? n.toFixed(d) : null);

/** HCPCS / CPT as stored in cms_reference (5 characters, numeric zero-padded). */
export function normCode(raw: Cell): string {
  let s = str(raw).toUpperCase().replace(/\.0+$/, "");
  if (!s) return "";
  if (/^\d+$/.test(s)) return s.length <= 5 ? s.padStart(5, "0") : "";
  const m = s.match(/^([A-Z])(\d{1,4})$/);
  if (m) s = m[1] + m[2].padStart(4, "0");
  const m2 = s.match(/^(\d{4})([A-Z])$/);   // Category II / III codes (0001F, 0042T)
  if (m2) return s;
  return /^[A-Z0-9]{5}$/.test(s) && /\d/.test(s) ? s : "";
}

/** Split CSV text into a grid (quotes, doubled quotes, CRLF). */
export function csvGrid(text: string): string[][] {
  const out: string[][] = [];
  const src = String(text || "").replace(/^﻿/, "");
  let row: string[] = [], cur = "", q = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
      continue;
    }
    if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.some((c) => c.trim() !== "")) out.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((c) => c.trim() !== "")) out.push(row);
  return out;
}

// ── PPRRVU ──────────────────────────────────────────────────
export interface PprrvuRow {
  hcpcs: string;
  status: string | null;        // PFS status code (A, R, T, I, X, ...)
  work_rvu: string | null;
  pe_rvu_nf: string | null;     // non-facility PE RVU
  pe_rvu_fac: string | null;    // facility PE RVU
  mp_rvu: string | null;
  mc_rvu: string | null;        // non-facility total RVU
  pf_rvu: string | null;        // facility total RVU
  conv_factor: string | null;
  mc_fee: string | null;        // national non-facility amount = total x CF
  pf_fee: string | null;        // national facility amount = total x CF
}

export interface PprrvuParse {
  rows: PprrvuRow[];
  convFactor: number | null;
  headerRow: number;
  columns: Record<string, number>;
  checked: number;              // rows whose components were checked against the totals
  mismatched: number;           // of those, rows where work + PE + MP != total
  skippedModifier: number;      // modifier rows (26, TC, 53): only the global (no modifier) row is kept
  errors: string[];
}

const PPRRVU_COLS: { key: string; test: (label: string) => boolean; fixed: number }[] = [
  { key: "hcpcs", test: (l) => /^hcpcs\b|\bhcpcs$/.test(l) && !/mod/.test(l), fixed: 0 },
  { key: "mod", test: (l) => /^mod\b|modifier$/.test(l), fixed: 1 },
  { key: "status", test: (l) => /status/.test(l) && !/not used/.test(l), fixed: 3 },
  { key: "work", test: (l) => /\bwork\b/.test(l) && /rvu/.test(l), fixed: 5 },
  { key: "pe_nf", test: (l) => /non-?\s?fac(ility)?\b.*\bpe\b.*rvu/.test(l) && !/opps|indicator|\bna\b/.test(l), fixed: 6 },
  { key: "pe_fac", test: (l) => /(^|[^-n])facility\b.*\bpe\b.*rvu/.test(l) && !/non-?\s?fac/.test(l) && !/opps|indicator|\bna\b/.test(l), fixed: 8 },
  { key: "mp", test: (l) => /(\bmp\b|malpractice)/.test(l) && /rvu/.test(l) && !/opps/.test(l), fixed: 10 },
  { key: "nf_total", test: (l) => /non-?\s?fac(ility)?\b.*total/.test(l), fixed: 11 },
  { key: "fac_total", test: (l) => /(^|[^-n])facility\b.*total/.test(l) && !/non-?\s?fac/.test(l), fixed: 12 },
  { key: "cf", test: (l) => /conv(ersion)?\.?\s*factor/.test(l), fixed: 24 },
];

/** Column labels for a header that may span several rows (rows above the "HCPCS" row are joined in). */
function headerLabels(grid: Cell[][], h: number): string[] {
  const width = Math.max(...grid.slice(Math.max(0, h - 3), h + 2).map((r) => r.length));
  const above: Cell[][] = [];
  for (let k = h - 1; k >= Math.max(0, h - 3); k--) {
    const r = grid[k] || [];
    const short = r.filter((c) => { const s = str(c); return s && s.length <= 40; }).length;
    if (short < 4) break;                          // a title / notes line, not part of the header
    above.unshift(r);
  }
  const below = grid[h + 1] || [];
  const belowIsHeader = normCode(below[0]) === "" && below.filter((c) => /[a-z]/i.test(str(c)) && str(c).length <= 40).length >= 4;
  const rows = [...above, grid[h], ...(belowIsHeader ? [below] : [])];
  return Array.from({ length: width }, (_, j) => rows.map((r) => str(r[j])).filter(Boolean).join(" ").toLowerCase().replace(/\s+/g, " "));
}

/**
 * Parse the PPRRVU table. Keeps the global row of each code (no modifier). The
 * conversion factor is read from the file's CONV FACTOR column; the file must
 * carry one value (the most common one is used and the rest reported).
 */
export function parsePprrvuGrid(grid: Cell[][]): PprrvuParse {
  const errors: string[] = [];
  const empty = (msg: string): PprrvuParse => ({ rows: [], convFactor: null, headerRow: -1, columns: {}, checked: 0, mismatched: 0, skippedModifier: 0, errors: [msg] });
  const h = grid.findIndex((r) => str(r?.[0]).toUpperCase() === "HCPCS");
  if (h < 0) return empty("No header row starting with HCPCS was found. Is this the PPRRVU file from the CMS RVU zip?");
  const labels = headerLabels(grid, h);
  const columns: Record<string, number> = {};
  for (const c of PPRRVU_COLS) {
    const i = labels.findIndex((l) => c.test(l));
    columns[c.key] = i;
  }
  const missing = PPRRVU_COLS.filter((c) => columns[c.key] < 0).map((c) => c.key);
  if (missing.length) {
    // The published layout has been stable for years; use it only when every label we could not
    // find sits where the layout puts it (checked below against the totals).
    for (const c of PPRRVU_COLS) if (columns[c.key] < 0) columns[c.key] = c.fixed;
    errors.push(`Header text not recognised for: ${missing.join(", ")}; used the published column positions (checked against the totals).`);
  }
  const at = (r: Cell[], k: string) => r[columns[k]];

  // Conversion factor: the value the file carries (one per file).
  const cfCount = new Map<string, number>();
  for (const r of grid.slice(h + 1)) {
    const cf = num(at(r, "cf"));
    if (cf > 0) cfCount.set(cf.toFixed(4), (cfCount.get(cf.toFixed(4)) || 0) + 1);
  }
  const cfSorted = [...cfCount.entries()].sort((a, b) => b[1] - a[1]);
  const convFactor = cfSorted.length ? Number(cfSorted[0][0]) : null;
  if (!convFactor) errors.push("The file has no conversion factor (CONV FACTOR column is empty).");
  else if (cfSorted.length > 1) errors.push(`The file carries ${cfSorted.length} conversion factors; ${convFactor} (on ${cfSorted[0][1]} rows) was used.`);

  const rows: PprrvuRow[] = [];
  const seen = new Set<string>();
  let checked = 0, mismatched = 0, skippedModifier = 0;
  for (const r of grid.slice(h + 1)) {
    const code = normCode(at(r, "hcpcs"));
    if (!code) continue;
    if (str(at(r, "mod"))) { skippedModifier++; continue; }
    if (seen.has(code)) continue;
    seen.add(code);
    const work = num(at(r, "work")), peNf = num(at(r, "pe_nf")), peFac = num(at(r, "pe_fac")), mp = num(at(r, "mp"));
    const nfTot = num(at(r, "nf_total")), facTot = num(at(r, "fac_total"));
    const cfRow = num(at(r, "cf"));
    const cf = cfRow > 0 ? cfRow : convFactor ?? NaN;
    if (Number.isFinite(work) && Number.isFinite(peNf) && Number.isFinite(mp) && nfTot > 0) {
      checked++;
      if (Math.abs(work + peNf + mp - nfTot) > 0.015) mismatched++;
    }
    const nf = nfTot > 0 ? nfTot : (Number.isFinite(work) && Number.isFinite(peNf) && Number.isFinite(mp) ? work + peNf + mp : NaN);
    const fc = facTot > 0 ? facTot : (Number.isFinite(work) && Number.isFinite(peFac) && Number.isFinite(mp) ? work + peFac + mp : NaN);
    rows.push({
      hcpcs: code,
      status: str(at(r, "status")) || null,
      work_rvu: fix(work, 2), pe_rvu_nf: fix(peNf, 2), pe_rvu_fac: fix(peFac, 2), mp_rvu: fix(mp, 2),
      mc_rvu: nf > 0 ? fix(nf, 2) : null, pf_rvu: fc > 0 ? fix(fc, 2) : null,
      conv_factor: cf > 0 ? fix(cf, 4) : null,
      mc_fee: nf > 0 && cf > 0 ? fix(nf * cf, 2) : null,
      pf_fee: fc > 0 && cf > 0 ? fix(fc * cf, 2) : null,
    });
  }
  if (!rows.length) errors.push("No HCPCS rows could be read from the PPRRVU table.");
  return { rows, convFactor, headerRow: h, columns, checked, mismatched, skippedModifier, errors };
}

/** Reasons a parsed PPRRVU table must not replace live data (empty = OK). */
export function pprrvuProblems(p: PprrvuParse, minRows = 5000): string[] {
  const out: string[] = [];
  if (p.rows.length < minRows) out.push(`only ${p.rows.length} codes parsed (expected at least ${minRows}); likely a layout change`);
  if (!p.convFactor) out.push("no conversion factor in the file");
  else if (!(p.convFactor > 10 && p.convFactor < 100)) out.push(`conversion factor ${p.convFactor} is outside any plausible range; the column mapping is wrong`);
  if (p.checked < Math.min(minRows, p.rows.length) * 0.5) out.push(`only ${p.checked} rows had components and a total to check`);
  else if (p.mismatched / Math.max(1, p.checked) > 0.02) out.push(`${p.mismatched} of ${p.checked} rows: work + PE + MP RVU do not add up to the total; the column mapping is wrong`);
  return out;
}

// ── GPCI ────────────────────────────────────────────────────
export interface GpciParsed {
  year: number; mac: string; locality_code: string; locality_name: string | null; state: string | null;
  pw_gpci: number; pe_gpci: number; mp_gpci: number;
}

const normMac = (v: Cell) => { const d = str(v).replace(/\D/g, ""); return d ? d.padStart(5, "0") : ""; };
const normLoc = (v: Cell) => { const d = str(v).replace(/\D/g, ""); return d ? d.padStart(2, "0") : ""; };

/**
 * Parse a CMS GPCI table (a few title lines, then a header row with "Medicare
 * Administrative Contractor (MAC)", "State", "Locality Number", "Locality Name",
 * "<year> PW GPCI (with 1.0 Floor)", "<year> PE GPCI", "<year> MP GPCI";
 * footnotes at the end). Header names are matched loosely.
 */
export function parseGpciGrid(grid0: Cell[][], opts: { year?: number } = {}): { rows: GpciParsed[]; year: number | null; skipped: number; errors: string[] } {
  const grid = grid0.map((r) => (r || []).map((c) => str(c)));
  const errors: string[] = [];
  const h = grid.findIndex((r) => r.some((c) => /locality/i.test(c) && !/gpci/i.test(c)) && r.filter((c) => /gpci/i.test(c)).length >= 2);
  if (h < 0) return { rows: [], year: opts.year ?? null, skipped: grid.length, errors: ["No header row with a Locality column and GPCI columns was found. Upload the CMS GPCI file."] };
  const head = grid[h].map((c) => c.toLowerCase().replace(/\s+/g, " "));
  const col = (re: RegExp, not?: RegExp) => head.findIndex((c) => re.test(c) && !(not && not.test(c)));
  const iMac = col(/contractor|\bmac\b/);
  const iState = col(/^state$|\bstate\b/, /locality/);
  const iLoc = col(/locality (number|no|code|#)|^locality$/);
  const iName = col(/locality name|name/);
  // Prefer the PW GPCI "with 1.0 floor" column when both are published.
  let iPw = col(/(pw|work) gpci.*\bwith 1(\.0)? floor/, /without/);
  if (iPw < 0) iPw = col(/(pw|work) gpci/, /without/);
  if (iPw < 0) iPw = col(/(pw|work) gpci/);
  const iPe = col(/pe gpci|practice expense gpci/);
  const iMp = col(/mp gpci|malpractice gpci|pli gpci/);
  const missing = [["MAC", iMac], ["Locality Number", iLoc], ["PW GPCI", iPw], ["PE GPCI", iPe], ["MP GPCI", iMp]].filter(([, i]) => (i as number) < 0).map(([n]) => n);
  if (missing.length) return { rows: [], year: opts.year ?? null, skipped: grid.length, errors: [`The GPCI file is missing column(s): ${missing.join(", ")}.`] };
  const yearInHeader = (() => {
    for (const c of grid[h]) { const m = c.match(/\b(20\d{2})\b/); if (m) return parseInt(m[1], 10); }
    for (const r of grid.slice(0, h)) for (const c of r) { const m = c.match(/\b(20\d{2})\b/); if (m) return parseInt(m[1], 10); }
    return null;
  })();
  const year = opts.year ?? yearInHeader;
  if (!year) errors.push("The file does not say which year it is for; pass the year with the upload.");
  const rows: GpciParsed[] = [];
  let skipped = 0;
  const seen = new Set<string>();
  for (const r of grid.slice(h + 1)) {
    const mac = normMac(r[iMac]), loc = normLoc(r[iLoc]);
    const pw = num(r[iPw]), pe = num(r[iPe]), mp = num(r[iMp]);
    if (!/^\d{5}$/.test(mac) || !loc || !(pw > 0) || !(pe > 0) || !(mp > 0)) { skipped++; continue; }
    const key = `${mac}|${loc}`;
    if (seen.has(key)) { skipped++; errors.push(`Duplicate row for MAC ${mac} locality ${loc}; the first one was kept.`); continue; }
    seen.add(key);
    rows.push({
      year: year || 0, mac, locality_code: loc,
      locality_name: iName >= 0 ? (r[iName] || "").replace(/\*+/g, "").trim() || null : null,
      state: iState >= 0 ? (r[iState] || "").replace(/\*+/g, "").trim() || null : null,
      pw_gpci: pw, pe_gpci: pe, mp_gpci: mp,
    });
  }
  if (!rows.length) errors.push("No locality rows could be read from the file.");
  return { rows, year: year || null, skipped, errors };
}

/** Reasons a parsed GPCI table must not replace live data (empty = OK). */
export function gpciProblems(p: { rows: GpciParsed[]; year: number | null }, minRows = 80): string[] {
  const out: string[] = [];
  if (!p.year) out.push("the GPCI file's year is unknown");
  if (p.rows.length < minRows) out.push(`only ${p.rows.length} localities parsed (expected at least ${minRows})`);
  const odd = p.rows.filter((r) => r.pw_gpci > 3 || r.pe_gpci > 3 || r.mp_gpci > 5).length;
  if (odd) out.push(`${odd} localities have a GPCI above any plausible value; the column mapping is wrong`);
  return out;
}

// ── Picking the tables in the zip ───────────────────────────
/**
 * Which zip entries hold the PPRRVU and GPCI tables. CSV is preferred over XLSX
 * (the TXT files are fixed-width). From 2026 CMS ships a QPP and a non-QPP
 * PPRRVU; the non-QPP one (all codes, the standard conversion factor) is used.
 */
export function pickRvuEntries(names: string[]): { pprrvu: string | null; gpci: string | null } {
  const rank = (n: string) => (/\.csv$/i.test(n) ? 0 : /\.xlsx$/i.test(n) ? 1 : 9);
  const base = (n: string) => n.split("/").pop() || n;
  const all = names.filter((n) => /pprrvu/i.test(base(n)) && /\.(csv|xlsx)$/i.test(n));
  const nonQpp = all.filter((n) => /nonqpp/i.test(base(n)));
  const plain = all.filter((n) => !/qpp/i.test(base(n)));
  const pp = (nonQpp.length ? nonQpp : plain.length ? plain : all).sort((a, b) => rank(a) - rank(b));
  const gp = names.filter((n) => /^gpci/i.test(base(n)) && /\.(csv|xlsx)$/i.test(n)).sort((a, b) => rank(a) - rank(b));
  return { pprrvu: pp[0] || null, gpci: gp[0] || null };
}

/** "RVU26D" from a CMS file URL or file name, else null. */
export function rvuReleaseFrom(nameOrUrl: string): string | null {
  const m = String(nameOrUrl || "").match(/rvu(\d{2})([a-d])/i);
  return m ? `RVU${m[1]}${m[2].toUpperCase()}` : null;
}
