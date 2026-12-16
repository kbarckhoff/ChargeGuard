// ─── Ingest controls ─────────────────────────────────────────
// Control totals, trailer (total-row) detection, code validation and schema
// checks for every uploaded file. Pure and framework-free: the upload
// components run it in the browser before anything is sent, the import routes
// use the same field lists, and scripts/verify/run-ingest.ts tests it offline.
//
// No spreadsheet library is imported here. Callers hand in rows that were
// already read as text (Papa for CSV, cdmSheetAsText for xlsx, or the
// converge-inputs-parser line splitter); this module never re-reads a file.
//
// The server side lives in supabase-ingest-controls-migration.sql
// (import_batches, import_batch_rows, ingest_commit_batch) and
// src/app/api/import-batches/**.

export type IngestKind = "cdm" | "ru" | "formulary" | "claims_extract" | "item_master" | "gl" | "peer"
  | "claims_pro" | "claims_ip" | "encounters" | "pbd_sites" | "contracts" | "ccr";
export const INGEST_KINDS: IngestKind[] = ["cdm", "ru", "formulary", "claims_extract", "item_master", "gl", "peer", "claims_pro", "claims_ip", "encounters", "pbd_sites", "contracts", "ccr"];

/** Live table each kind loads into (real table names). */
export const KIND_TABLE: Record<IngestKind, string> = {
  cdm: "charge_items", ru: "charge_usage", formulary: "charge_formulary", claims_extract: "claims_extract",
  item_master: "item_master", gl: "gl_departments", peer: "peer_prices",
  claims_pro: "claims_professional", claims_ip: "claims_inpatient", encounters: "encounter_log", pbd_sites: "pbd_sites", contracts: "payer_contracts", ccr: "cost_report_ccr",
};
export const KIND_LABEL: Record<IngestKind, string> = {
  cdm: "Charge master", ru: "Revenue and usage", formulary: "Formulary", claims_extract: "Claims extract",
  item_master: "Item master", gl: "GL / departments", peer: "Peer prices",
  claims_pro: "Professional claims", claims_ip: "Inpatient and behavioral health claims", encounters: "Encounter charge log",
  pbd_sites: "Provider-based site inventory", contracts: "Payer contract terms", ccr: "Cost report cost-to-charge ratios",
};

/** Numeric columns summed as control totals, per kind (names as stored in the live table). */
export const TOTAL_FIELDS: Record<IngestKind, string[]> = {
  cdm: ["gross_charge"],
  ru: ["units", "gross"],
  formulary: [],
  claims_extract: ["units", "billed_amount", "allowed_amount", "paid_amount"],
  item_master: [],
  gl: [],
  peer: ["gross_charge"],
  claims_pro: ["units", "billed_amount", "allowed_amount", "paid_amount"],
  claims_ip: ["units", "billed_amount", "allowed_amount", "paid_amount"],
  encounters: [], pbd_sites: [], contracts: [], ccr: ["total_charges", "total_cost"],
};
/** Columns whose live type rounds each row to cents (numeric(12,2)): round per row before summing. */
const ROW_ROUND_CENTS: Record<string, true> = { "cdm.gross_charge": true };

export const FIELD_LABEL: Record<string, { label: string; money: boolean }> = {
  gross_charge: { label: "gross charges", money: true },
  gross: { label: "gross charges", money: true },
  billed_amount: { label: "billed", money: true },
  allowed_amount: { label: "allowed", money: true },
  paid_amount: { label: "paid", money: true },
  units: { label: "units", money: false },
  total_charges: { label: "total charges", money: true },
  total_cost: { label: "total cost", money: true },
};

/** Code fields validated per kind (mapped record keys). */
export const CODE_FIELDS: Record<IngestKind, string[]> = {
  cdm: ["procedure_number", "hcpcs_cpt_code", "revenue_code", "ndc_code"],
  ru: ["charge_code", "hcpcs"],
  formulary: ["charge_code", "ndc"],
  claims_extract: ["hcpcs", "rev_code"],
  item_master: ["item_number", "hcpcs", "rev_code", "c_code", "charge_code"],
  gl: ["gl_number", "charge_prefix"],
  peer: ["hcpcs"],
  claims_pro: ["hcpcs"], claims_ip: ["hcpcs", "rev_code"], encounters: [], pbd_sites: [], contracts: [], ccr: [],
};
const REV_FIELDS = new Set(["revenue_code", "rev_code"]);

/** Halt the load when more than this share of data rows fail code validation. */
export const MAX_BAD_ROW_PCT = 1;
/** Rows listed in a diagnostic. */
export const DIAGNOSTIC_ROWS = 20;

// ── numbers ─────────────────────────────────────────────────
/** "$1,234.50", "(1,234.50)", "1234.5" -> number; blank or junk -> null. */
export function parseMoney(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = String(v).replace(/[,$\s]/g, "");
  if (!t) return null;
  const neg = /^\(.*\)$/.test(t);
  const n = Number(neg ? t.slice(1, -1) : t);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
const MICRO = 1_000_000;
/** Exact-ish running sum: values held as integer millionths so adding 1,768 prices has no float drift. */
export class Summer {
  private micros = 0;
  add(v: unknown, roundCents = false) {
    const n = parseMoney(v);
    if (n == null) return;
    const x = roundCents ? Math.round((n + Math.sign(n) * 1e-9) * 100) / 100 : n;
    this.micros += Math.round(x * MICRO);
  }
  /** Rounded to the cent. */
  get value(): number { return Math.round(this.micros / (MICRO / 100)) / 100; }
}
/** Two totals agree to the cent. */
export const sameCents = (a: number | null | undefined, b: number | null | undefined) =>
  Math.round((Number(a) || 0) * 100) === Math.round((Number(b) || 0) * 100);

export function sumFields(kind: IngestKind, records: Record<string, any>[], fields = TOTAL_FIELDS[kind]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of fields) {
    const s = new Summer();
    const rc = !!ROW_ROUND_CENTS[`${kind}.${f}`];
    for (const r of records) s.add(r?.[f], rc);
    out[f] = s.value;
  }
  return out;
}

// ── codes ───────────────────────────────────────────────────
const SCI = /^[+-]?\d+(\.\d+)?e[+-]?\d+$/i;
/** A code that went through a number type: 1.2E+11, 4.5000281E7, 45000281.0 */
export function isCoercedCode(v: unknown): boolean {
  const s = String(v ?? "").trim();
  if (!s) return false;
  return SCI.test(s) || /^\d+\.0+$/.test(s);
}

export interface RowIssue { row: number; field: string; value: string; reason: string; severity: "error" | "warning" }

/**
 * Validate the code fields of one mapped record. Errors count toward the halt
 * threshold; warnings are listed but never stop a load.
 */
export function codeIssues(kind: IngestKind, rec: Record<string, any>, fileRow: number): RowIssue[] {
  const out: RowIssue[] = [];
  for (const f of CODE_FIELDS[kind]) {
    const raw = rec?.[f];
    if (raw == null || raw === "") continue;
    if (typeof raw === "number") {
      out.push({ row: fileRow, field: f, value: String(raw), reason: "Code arrived as a number, not text", severity: "error" });
      continue;
    }
    const s = String(raw).trim();
    if (isCoercedCode(s)) {
      out.push({ row: fileRow, field: f, value: s, reason: "Code was converted to a number (scientific notation or .0). Ask for an export with codes as text.", severity: "error" });
    } else if (REV_FIELDS.has(f) && /^\d{1,3}$/.test(s)) {
      out.push({ row: fileRow, field: f, value: s, reason: "Revenue code has fewer than 4 digits (leading zero lost?)", severity: "warning" });
    }
  }
  return out;
}

// ── headers / required columns ──────────────────────────────
export const normHeader = (s: string) => String(s ?? "").toLowerCase().replace(/[^a-z0-9$+]/g, "");
/** First header containing any hint (hint order wins), or null. */
export function findHeader(headers: string[], ...hints: string[]): string | null {
  const n = headers.map((h) => ({ raw: h, n: normHeader(h) }));
  for (const h of hints) { const hit = n.find((x) => x.n.includes(h)); if (hit) return hit.raw; }
  return null;
}

/** Each requirement is satisfied by any one of its hint groups. */
const REQUIRED: Record<Exclude<IngestKind, "cdm">, { label: string; hints: string[] }[]> = {
  ru: [
    { label: "Charge code", hints: ["chargecode", "charge", "code"] },
    { label: "Units or gross charges", hints: ["units", "grosscharges", "gross"] },
  ],
  formulary: [{ label: "Charge code", hints: ["chargecode", "charge", "code"] }],
  claims_extract: [
    { label: "HCPCS or claim number", hints: ["hcpcs", "cpt", "procedure", "claim"] },
    { label: "Billed amount", hints: ["billed", "charge", "submitted"] },
  ],
  item_master: [{ label: "Item number or description", hints: ["item", "description", "sku"] }],
  gl: [{ label: "GL number or department", hints: ["gl", "account", "department", "dept"] }],
  peer: [{ label: "HCPCS code", hints: ["hcpcs", "code"] }, { label: "Gross charge", hints: ["gross", "charge"] }],
  claims_pro: [{ label: "Claim number", hints: ["claim"] }, { label: "CPT/HCPCS", hints: ["hcpcs", "cpt", "procedure"] }],
  claims_ip: [{ label: "Claim number", hints: ["claim"] }, { label: "Revenue code", hints: ["revcode", "revenuecode", "rev"] }, { label: "Admit or discharge date", hints: ["admit", "discharge"] }],
  encounters: [{ label: "Encounter ID or date", hints: ["encounter", "visit"] }, { label: "Charge posted flag or charge entry date", hints: ["posted", "entry"] }],
  pbd_sites: [{ label: "Site name or ID", hints: ["site"] }, { label: "On- or off-campus", hints: ["location", "campus"] }],
  contracts: [{ label: "Payer", hints: ["payer", "payor"] }, { label: "Rate", hints: ["rate", "percent"] }],
  ccr: [{ label: "Department", hints: ["department", "dept", "costcenter"] }, { label: "Cost-to-charge ratio or cost and charges", hints: ["ratio", "ccr", "cost"] }],
};
/** CDM required targets (mapping keys) and labels; mirrors CDM_TARGETS req flags. */
const CDM_REQUIRED: [string, string][] = [
  ["charge_description", "Charge Description"], ["hcpcs_cpt_code", "HCPCS/CPT Code"],
  ["revenue_code", "Revenue Code"], ["gross_charge", "Gross Charge"],
];

export function missingRequiredColumns(kind: IngestKind, headers: string[], cdmMapping?: Record<string, string>): string[] {
  if (kind === "cdm") {
    const m = cdmMapping || {};
    return CDM_REQUIRED.filter(([k]) => !m[k] || !headers.includes(m[k])).map(([, l]) => l);
  }
  return REQUIRED[kind].filter((r) => !findHeader(headers, ...r.hints)).map((r) => r.label);
}

// ── trailer (total row) detection ───────────────────────────
const TOTAL_RE = /^\s*(grand\s+|report\s+|file\s+|sub\s*)?totals?\b|^\s*(record|row|line)\s*count\b/i;

/** Key columns per kind: a trailer row has these blank, or holds the TOTAL label in one of them. */
export function keyHeaders(kind: IngestKind, headers: string[], cdmMapping?: Record<string, string>): string[] {
  const pick = (...hints: string[]) => findHeader(headers, ...hints);
  let keys: (string | null)[];
  switch (kind) {
    case "cdm": keys = [cdmMapping?.procedure_number || null, cdmMapping?.hcpcs_cpt_code || null]; break;
    case "ru": case "formulary": keys = [pick("chargecode", "charge", "code")]; break;
    case "claims_extract": keys = [pick("claimid", "claimnumber", "claimcontrol", "claim", "clm"), pick("hcpcs", "cpt", "procedure")]; break;
    case "item_master": keys = [pick("itemnumber", "itemid", "itemno", "item", "sku"), pick("hcpcs", "cpt")]; break;
    case "gl": keys = [pick("glnumber", "glcode", "glaccount", "gl", "accountnumber", "account")]; break;
    case "peer": keys = [pick("hcpcs", "code")]; break;
    case "claims_pro": case "claims_ip": keys = [pick("claimid", "claimnumber", "claim")]; break;
    case "encounters": keys = [pick("encounterid", "encounter", "visit")]; break;
    case "pbd_sites": keys = [pick("siteid", "sitename", "site")]; break;
    case "contracts": keys = [pick("payer", "payor")]; break;
    case "ccr": keys = [pick("cdmdepartment", "department", "costcenter")]; break;
    default: keys = [];
  }
  return keys.filter((k): k is string => !!k);
}

export interface TrailerSplit<R> { data: R[]; trailers: { index: number; row: R }[] }

/**
 * Split trailing summary rows (TOTAL / Grand Total / Record count) off the end
 * of a file. Only rows at the very end are considered, and only when the key
 * columns are blank or themselves say TOTAL, so a charge described as
 * "Total knee arthroplasty" with a code is never mistaken for a trailer.
 */
export function splitTrailer<R extends Record<string, any>>(rows: R[], keys: string[]): TrailerSplit<R> {
  const trailers: { index: number; row: R }[] = [];
  let end = rows.length;
  while (end > 0 && trailers.length < 3) {
    const r = rows[end - 1];
    const cells = Object.values(r || {}).map((v) => String(v ?? "").trim());
    if (cells.every((c) => !c)) { end--; continue; } // blank tail line
    const keyVals = keys.map((k) => String(r?.[k] ?? "").trim());
    const keyBlankOrTotal = keyVals.length === 0 || keyVals.every((v) => !v || TOTAL_RE.test(v));
    const saysTotal = cells.some((c) => TOTAL_RE.test(c));
    if (keyBlankOrTotal && saysTotal) { trailers.unshift({ index: end - 1, row: r }); end--; continue; }
    break;
  }
  return { data: rows.slice(0, end).filter((_, i) => !trailers.some((t) => t.index === i)), trailers };
}

/** "Record count: 1,768" / "TOTAL (1768 rows)" -> 1768. */
export function trailerRowCount(row: Record<string, any>): number | null {
  for (const v of Object.values(row || {})) {
    const s = String(v ?? "");
    const m = s.match(/(\d[\d,]*)\s*(rows|records|lines|items)\b/i) || (/(record|row|line)\s*count/i.test(s) ? s.match(/(\d[\d,]*)/) : null);
    if (m) return Number(m[1].replace(/,/g, ""));
  }
  return null;
}

// ── the control report ──────────────────────────────────────
export interface FileFingerprint { name: string; sha256: string; byteSize: number }

export interface IngestControls {
  kind: IngestKind;
  headers: string[];
  /** Data rows in the file (trailer rows excluded). */
  rowsInFile: number;
  /** Rows that will be loaded (rowsInFile minus skipped). */
  rowsExpected: number;
  /** Rows not loaded (blank key), with the file row number. */
  skipped: { row: number; reason: string }[];
  /** Sums over every data row / over the rows that load. */
  fileTotals: Record<string, number>;
  loadedTotals: Record<string, number>;
  trailer: null | {
    rowNumber: number;
    totals: Record<string, number | null>;
    rowCount: number | null;
    matches: boolean;
    differences: { field: string; file: number | null; computed: number }[];
  };
  issues: RowIssue[];
  errorRows: number;
  warningRows: number;
  halt: null | { reason: "missing_columns" | "bad_codes" | "empty"; message: string };
}

export interface BuildInput<R> {
  kind: IngestKind;
  headers: string[];
  /** Raw data rows in file order (header row excluded), as read from the file. */
  rows: R[];
  /** Raw row -> mapped record (live-table column names). */
  map: (row: R) => Record<string, any>;
  /** A mapped record the importer would drop (no key). Returns the reason, or null to keep. */
  skipReason: (rec: Record<string, any>) => string | null;
  cdmMapping?: Record<string, string>;
  /** First data row's 1-based line in the file (header = 1 -> 2). */
  firstLine?: number;
  /** Exact file line of data row i (overrides firstLine). */
  lineOf?: (i: number) => number;
  /** Key columns for trailer detection (defaults to keyHeaders(); for array rows pass column indexes as strings). */
  keys?: string[];
  maxBadPct?: number;
}

export interface BuiltControls<R> { controls: IngestControls; keep: { row: R; record: Record<string, any>; fileRow: number }[] }

export function buildControls<R extends Record<string, any>>(inp: BuildInput<R>): BuiltControls<R> {
  const { kind, headers } = inp;
  const firstLine = inp.firstLine ?? 2;
  const fields = TOTAL_FIELDS[kind];
  const missing = missingRequiredColumns(kind, headers, inp.cdmMapping);

  const { data, trailers } = splitTrailer(inp.rows, inp.keys ?? keyHeaders(kind, headers, inp.cdmMapping));
  const indexOf = new Map<R, number>();
  inp.rows.forEach((r, i) => indexOf.set(r, i));
  const lineOf = (r: R) => { const i = indexOf.get(r) ?? 0; return inp.lineOf ? inp.lineOf(i) : i + firstLine; };

  const all: Record<string, any>[] = [];
  const keep: BuiltControls<R>["keep"] = [];
  const skipped: IngestControls["skipped"] = [];
  const issues: RowIssue[] = [];
  const errRows = new Set<number>(), warnRows = new Set<number>();
  for (const row of data) {
    const fileRow = lineOf(row);
    const rec = inp.map(row);
    all.push(rec);
    const skip = inp.skipReason(rec);
    if (skip) {
      skipped.push({ row: fileRow, reason: skip });
      issues.push({ row: fileRow, field: "(row)", value: "", reason: skip, severity: "error" });
      errRows.add(fileRow);
      continue;
    }
    for (const iss of codeIssues(kind, rec, fileRow)) {
      issues.push(iss);
      (iss.severity === "error" ? errRows : warnRows).add(fileRow);
    }
    keep.push({ row, record: rec, fileRow });
  }

  const fileTotals = sumFields(kind, all, fields);
  const loadedTotals = sumFields(kind, keep.map((k) => k.record), fields);

  let trailer: IngestControls["trailer"] = null;
  if (trailers.length) {
    const t = trailers[trailers.length - 1];
    const firstWithNumbers = trailers.find((x) => fields.some((f) => parseMoney(inp.map(x.row)[f]) != null)) || t;
    const trec = inp.map(firstWithNumbers.row);
    const totals: Record<string, number | null> = {};
    const differences: { field: string; file: number | null; computed: number }[] = [];
    for (const f of fields) {
      const v = parseMoney(trec[f]);
      totals[f] = v;
      if (v != null && !sameCents(v, fileTotals[f])) differences.push({ field: f, file: v, computed: fileTotals[f] });
    }
    let rowCount: number | null = null;
    for (const x of trailers) { const c = trailerRowCount(x.row); if (c != null) rowCount = c; }
    if (rowCount != null && rowCount !== data.length) differences.push({ field: "rows", file: rowCount, computed: data.length });
    trailer = { rowNumber: lineOf(firstWithNumbers.row), totals, rowCount, matches: differences.length === 0, differences };
  }

  const maxPct = inp.maxBadPct ?? MAX_BAD_ROW_PCT;
  let halt: IngestControls["halt"] = null;
  if (missing.length) {
    halt = { reason: "missing_columns", message: `Required column${missing.length === 1 ? "" : "s"} missing: ${missing.join(", ")}. Nothing was loaded.` };
  } else if (!data.length || !keep.length) {
    halt = { reason: "empty", message: "No usable rows found in the file. Nothing was loaded." };
  } else if (errRows.size / data.length * 100 > maxPct) {
    halt = { reason: "bad_codes", message: `${errRows.size.toLocaleString("en-US")} of ${data.length.toLocaleString("en-US")} rows (${(errRows.size / data.length * 100).toFixed(1)}%) failed code checks, above the ${maxPct}% limit. Nothing was loaded. Download the row report to see the first ${DIAGNOSTIC_ROWS}.` };
  }

  return {
    controls: {
      kind, headers, rowsInFile: data.length, rowsExpected: keep.length, skipped, fileTotals, loadedTotals, trailer,
      issues, errorRows: errRows.size, warningRows: warnRows.size, halt,
    },
    keep,
  };
}

/** Errors first, then warnings, capped for storage and display. */
export function topIssues(issues: RowIssue[], n = DIAGNOSTIC_ROWS): RowIssue[] {
  return [...issues.filter((i) => i.severity === "error"), ...issues.filter((i) => i.severity === "warning")].slice(0, n);
}

/** The diagnostic stored on the batch (small: counts plus the first rows). */
export function diagnosticOf(c: IngestControls, extra: Record<string, any> = {}) {
  return {
    halt: c.halt, rows_in_file: c.rowsInFile, skipped: c.skipped.length, error_rows: c.errorRows, warning_rows: c.warningRows,
    trailer: c.trailer, rows: topIssues(c.issues), ...extra,
  };
}

const csvCell = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** Row-level diagnostic as CSV text (first 20 issues by default). */
export function diagnosticCsv(rows: RowIssue[], header?: string): string {
  const lines = ["File row,Field,Value,Severity,Reason", ...rows.map((r) => [r.row, r.field, r.value, r.severity, r.reason].map(csvCell).join(","))];
  return (header ? `${csvCell(header)}\n` : "") + lines.join("\n") + "\n";
}

// ── what the batch stores as totals ─────────────────────────
export interface BatchTotals {
  loaded: Record<string, number>;
  file: Record<string, number>;
  trailer: IngestControls["trailer"];
  rows_in_file: number;
  skipped: number;
}
export const batchTotalsOf = (c: IngestControls): BatchTotals => ({
  loaded: c.loadedTotals, file: c.fileTotals, trailer: c.trailer, rows_in_file: c.rowsInFile, skipped: c.skipped.length,
});

// ── display ─────────────────────────────────────────────────
const money2 = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function formatTotal(field: string, v: number): string {
  const l = FIELD_LABEL[field] || { label: field.replace(/_/g, " "), money: false };
  return `${l.money ? money2(v) : v.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${l.label}`;
}
/** "1,768 rows · $1,234,567.00 billed" (money fields first; units only when nothing else). */
export function totalsPhrase(kind: IngestKind, rows: number, totals: Record<string, number> | null | undefined): string {
  const parts = [`${rows.toLocaleString("en-US")} rows`];
  const fs = TOTAL_FIELDS[kind].filter((f) => totals && totals[f] != null);
  const money = fs.filter((f) => FIELD_LABEL[f]?.money);
  for (const f of (money.length ? money.slice(0, 2) : fs.slice(0, 1))) parts.push(formatTotal(f, Number(totals![f])));
  return parts.join(" · ");
}
/** How the file's own total row compared. */
export function trailerPhrase(t: IngestControls["trailer"] | null | undefined): string {
  if (!t) return "file has no total row";
  if (t.matches) return `matches the file's total row (row ${t.rowNumber})`;
  return `does not match the file's total row (row ${t.rowNumber}): ` +
    t.differences.map((d) => d.field === "rows" ? `${d.file} rows stated, ${d.computed} found` : `${formatTotal(d.field, d.file ?? 0)} stated, ${formatTotal(d.field, d.computed)} found`).join("; ");
}

export const shortHash = (sha: string | null | undefined) => (sha ? String(sha).slice(0, 12) : "");

/** SHA-256 hex of file bytes (Web Crypto: browser, and Node 20+ via globalThis.crypto). */
export async function sha256Hex(buf: ArrayBuffer | Uint8Array): Promise<string> {
  const subtle = (globalThis as any).crypto?.subtle;
  if (!subtle) throw new Error("This browser cannot fingerprint files (Web Crypto unavailable).");
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const d = await subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── commit verification (mirrors ingest_commit_batch in SQL) ─
export interface CommitCheck { ok: boolean; reason?: "row_count" | "totals"; message?: string; mismatches: { field: string; file: number; loaded: number }[]; serverTotals: Record<string, number> }
/**
 * The decision the commit RPC makes, in TypeScript so the harness can exercise
 * it: staged row count must equal rows_expected, and each control total
 * recomputed from the loaded rows must equal the client's total to the cent.
 */
export function verifyCommit(kind: IngestKind, rowsExpected: number, clientLoadedTotals: Record<string, number>, loadedRecords: Record<string, any>[]): CommitCheck {
  const serverTotals = sumFields(kind, loadedRecords);
  if (loadedRecords.length !== rowsExpected) {
    return { ok: false, reason: "row_count", message: `Row count does not match: the file has ${rowsExpected} rows, ${loadedRecords.length} arrived. Nothing was loaded.`, mismatches: [], serverTotals };
  }
  const mismatches = TOTAL_FIELDS[kind]
    .filter((f) => !sameCents(serverTotals[f], clientLoadedTotals?.[f]))
    .map((f) => ({ field: f, file: Number(clientLoadedTotals?.[f]) || 0, loaded: serverTotals[f] }));
  if (mismatches.length) return { ok: false, reason: "totals", message: "Control totals do not match the file. Nothing was loaded; the previous file is still in place.", mismatches, serverTotals };
  return { ok: true, mismatches: [], serverTotals };
}

/** Postgres / PostgREST error meaning the ingest-controls migration has not run. */
export function isMissingIngestSchema(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42P01" || err.code === "PGRST205" || err.code === "PGRST202" || err.code === "42883"
    || /import_batch|ingest_commit_batch|ingest_cleanup_abandoned/.test(err.message || "") && /does not exist|could not find|schema cache/i.test(err.message || "");
}
export const INGEST_MIGRATION_MSG = "Import controls are not set up in the database yet (run supabase-ingest-controls-migration.sql).";
