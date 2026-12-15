// ─── Reference Refresh Framework ─────────────────────────────
// The engine behind /api/cron/refresh-reference. For each due source it runs a
// per-source refresher that downloads the current CMS file, parses it into
// reference rows, validates the result, and only then swaps it into the live
// Supabase reference table. A validation failure keeps the existing data and
// records the error — so a CMS format change can never silently corrupt rates.
//
// Adding a source = write its refresher (download + parse to ParsedRow[]) and
// register it in REFRESHERS. Sources with their own tables (NCCI PTP, MPFS +
// GPCI, and the wave 4 level benchmarks / CLIA waived tests / Lab NCDs) are
// routed in refreshSource(). Everything else (validation, persistence, metadata,
// the cron trigger, and the Benchmarks status UI) is already wired.

import { createClient } from "@supabase/supabase-js";
import type { SourceStatus } from "./reference-sources";
import { normalizeHcpcs } from "./cms-reference";
import { releaseRank, rankLabel } from "./reference-wave4-load";

// One reference row, keyed by normalized HCPCS. Mirrors the columns in the
// cms_reference table and the CmsReference shape used by the scan.
export interface ParsedRow {
  hcpcs: string;
  short_desc?: string | null;
  si?: string | null;
  apc_payment?: string | null;
  apc?: string | null;
  mc_fee?: string | null;
  mc_rvu?: string | null;
  pf_fee?: string | null;
  pf_rvu?: string | null;
  clfs?: string | null;
  asp?: string | null;
  dosage?: string | null;
  retired?: string | null;
  term_date?: string | null;
  mue?: number | string | null;    // NCCI Medically Unlikely Edit unit cap
  mue_mai?: string | null;         // MUE Adjudication Indicator (1/2/3)
}

export interface RefreshOutcome {
  key: string;
  status: "refreshed" | "failed" | "parser_pending" | "partial";
  rows?: number;
  vintage?: string;
  cmsUrl?: string;
  error?: string;
}

// A refresher fetches + parses the current release for one source. It returns
// the parsed rows and a human vintage label, or throws on any download/parse
// error (the framework turns that into a "failed" outcome).
type Refresher = (s: SourceStatus) => Promise<{ rows: ParsedRow[]; vintage: string; url?: string | null }>;

// Minimum row counts a healthy download must clear — the first line of defense
// against a truncated file or a changed layout that parses to near-nothing.
const MIN_ROWS: Record<string, number> = {
  addendum_b: 8000, addendum_a: 3000, mpfs: 5000, clfs: 800, asp: 400, hcpcs: 5000, vaccine: 3,
  ncci_mue: 2000,
};

// Which reference column(s) a source owns. On refresh we only overwrite these,
// leaving columns populated by other sources intact.
const OWNED_COLUMNS: Record<string, (keyof ParsedRow)[]> = {
  addendum_b: ["si", "short_desc", "apc_payment", "apc"],   // the Addendum B file carries the APC payment rate too (feeds Addendum A)
  addendum_a: ["apc_payment"],
  mpfs: ["mc_fee", "mc_rvu", "pf_fee", "pf_rvu"],   // loaded by rvu-loader.ts (also the RVU components + cms_gpci)
  clfs: ["clfs"],
  asp: ["asp", "dosage"],
  hcpcs: ["retired", "term_date"],
  vaccine: ["mc_fee"],   // the national payment allowance; other columns stay with their own sources
  ncci_mue: ["mue", "mue_mai"],
};

const UA = "Converge reference refresher (+https://chargeguard.app)";

/** Pick a value from a parsed row object by fuzzy header match. */
function pick(row: Record<string, any>, ...needles: string[]): any {
  const keys = Object.keys(row);
  for (const n of needles) {
    const k = keys.find((key) => key.toLowerCase().replace(/\s+/g, " ").trim().includes(n));
    if (k != null) return row[k];
  }
  return undefined;
}

/**
 * The ASP payment-limit zip in effect today, from the links on the CMS ASP page.
 * CMS names them "october-2026-medicare-part-b-payment-limit-files-final.zip",
 * "january-2027-asp-drug-payment-limit-files-preliminary-file.zip", older ones
 * "october-2025-asp-pricing-final-file.zip". The newest release whose quarter has
 * started wins (a January file posted in December is not in effect yet); a final
 * file beats a preliminary one for the same quarter. Crosswalk and vaccine files
 * are skipped.
 */
export function pickAspZip(hrefs: string[], now: Date = new Date()): { url: string; rank: number } | null {
  const nowRank = now.getUTCFullYear() * 100 + now.getUTCMonth() + 1;
  const cands = hrefs
    .map((h) => (h.startsWith("http") ? h : `https://www.cms.gov${h.startsWith("/") ? "" : "/"}${h}`))
    .filter((u) => /\.zip$/i.test(u) && /asp|payment[-_ ]?limit/i.test(u) && !/crosswalk|ndc|vaccine|noc|oppa/i.test(u))
    .map((url) => ({ url, rank: releaseRank(url.split("/").pop() || url), prelim: /prelim/i.test(url) }))
    .filter((c) => c.rank > 0 && c.rank <= nowRank);
  if (!cands.length) return null;
  cands.sort((a, b) => b.rank - a.rank || Number(a.prelim) - Number(b.prelim));
  return { url: cands[0].url, rank: cands[0].rank };
}

async function resolveAspZipUrl(landing: string): Promise<{ url: string; rank: number }> {
  const html = await (await fetch(landing, { headers: { "User-Agent": UA } })).text();
  const hrefs = Array.from(html.matchAll(/href="([^"]+\.zip)"/gi)).map((m) => m[1].replace(/&amp;/g, "&"));
  const pick = pickAspZip(hrefs);
  if (!pick) throw new Error("no current ASP payment-limit zip found on the CMS ASP page (page layout may have changed)");
  return pick;
}

/** The table inside the ASP zip: .xlsx first, then the CSV (CMS ships a Section 508 CSV beside the old-style .xls), never the crosswalk. */
export function pickAspEntry(names: string[]): string | null {
  const all = names.filter((n) => !/crosswalk|ndc|__macosx|not payable/i.test(n));
  // The zip also carries "Drugs Not Payable Under Part B"; the payment-limit table is the one we want.
  const main = all.filter((n) => /payment limit|pricing|asp/i.test(n));
  const ok = main.length ? main : all;
  return ok.find((n) => /\.xlsx$/i.test(n)) || ok.find((n) => /\.csv$/i.test(n)) || ok.find((n) => /\.xls$/i.test(n)) || null;
}

/** Parse an ASP pricing workbook buffer into reference rows. */
export async function parseAspWorkbook(buf: ArrayBuffer): Promise<ParsedRow[]> {
  const AdmZip: any = (await import("adm-zip" as any)).default;
  const { readWorkbook, sheetRows } = await import("./sheet");
  const zip = new AdmZip(Buffer.from(buf));
  const entries: any[] = zip.getEntries();
  const name = pickAspEntry(entries.map((e) => e.entryName));
  const entry = name ? entries.find((e) => e.entryName === name) : null;
  if (!entry) throw new Error("no xlsx/csv inside the ASP zip");
  const wb = await readWorkbook(entry.getData());
  // Header row varies; scan the first ~12 rows for one containing "HCPCS".
  const grid: any[][] = sheetRows(wb.sheets[wb.sheetNames[0]], { raw: true, blankRows: false }).map((r) => r.map((c) => (c == null ? "" : c)));
  // CMS puts a title block above the table ("Payment Allowance Limits ... HCPCS
  // ..."), so a row that merely mentions HCPCS is not the header: it must have
  // a cell that IS the code column and a cell naming the payment limit. Taking
  // the title row made "limit" match the code column (ASP held the HCPCS code).
  const norm = (c: any) => String(c ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  let hi = grid.findIndex((r) => r.some((c) => /^hcpcs( code)?$/.test(norm(c))) && r.some((c) => norm(c).includes("payment limit")));
  if (hi < 0) hi = grid.findIndex((r) => r.some((c) => /^hcpcs( code)?$/.test(norm(c))));
  if (hi < 0) throw new Error("ASP file: no header row with an HCPCS Code column");
  const rows: ParsedRow[] = [];
  const headers = grid[hi].map((c) => String(c ?? ""));
  for (let i = hi + 1; i < grid.length; i++) {
    const obj: Record<string, any> = {};
    grid[i].forEach((c, j) => { obj[headers[j] || `c${j}`] = c; });
    const rawCode = pick(obj, "hcpcs code", "hcpcs");
    const code = normalizeHcpcs(rawCode == null ? "" : String(rawCode));
    if (!code) continue;
    const limit = pick(obj, "payment limit");
    const dosage = pick(obj, "hcpcs code dosage", "dosage");
    rows.push({
      hcpcs: code,
      asp: limit == null || limit === "" ? null : String(limit),
      dosage: dosage == null || dosage === "" ? null : String(dosage),
    });
  }
  return rows;
}

// ── NCCI (PTP + MUE) download + parse ────────────────────────
// CMS posts NCCI edits quarterly as zips under /files/zip/. We resolve the newest
// zip for the hospital-outpatient variant, unzip, and parse the first table.
// The CMS NCCI pages link both the full edit tables and small "quarterly
// additions/deletions/revisions" change files. We want the FULL table, so we
// exclude the change files and prefer the full one (usually the larger file).
const NCCI_CHANGE = /addition|deletion|revision|\bchange/i;
async function resolveNcciZipUrl(landing: string, mustMatch: RegExp): Promise<string> {
  const html = await (await fetch(landing, { headers: { "User-Agent": UA } })).text();
  const hrefs = Array.from(html.matchAll(/href="([^"]+\.zip[^"]*)"/gi)).map((m) => m[1]);
  const abs = hrefs.map((h) => (h.startsWith("http") ? h : `https://www.cms.gov${h}`)).map((u) => {
    // CMS gates many downloads behind an AMA-license interstitial
    // (/license/ama?file=/files/zip/…). The real file path is the `file` param.
    const m = u.match(/[?&]file=([^&]+)/);
    return (/\/license\//i.test(u) && m) ? `https://www.cms.gov${decodeURIComponent(m[1])}` : u;
  });
  const pool = abs.filter((u) => /\.zip$/i.test(u) && mustMatch.test(u) && !NCCI_CHANGE.test(u));
  if (!pool.length) throw new Error("no full NCCI zip link on CMS page (only change files, or layout changed)");
  // The quarter in effect today: CMS posts next quarter's edits weeks early
  // ("...2027q1..." in December), so a file whose quarter has not started is
  // skipped. Among the same quarter, the shortest URL (full tables have plainer
  // names than the long "...additions-deletions-revisions..." ones).
  const now = new Date();
  const curQ = now.getUTCFullYear() * 10 + Math.floor(now.getUTCMonth() / 3) + 1;
  const qOf = (u: string) => {
    const f = (u.split("/").pop() || u).toLowerCase();
    const m = f.match(/(20\d\d)[-_ ]?q([1-4])/) || f.match(/q([1-4])[-_ ]?(20\d\d)/);
    if (m) return m[1].length === 4 ? +m[1] * 10 + +m[2] : +m[2] * 10 + +m[1];
    const r = releaseRank(f);
    return r ? Math.floor(r / 100) * 10 + Math.floor(((r % 100 || 1) - 1) / 3) + 1 : 0;
  };
  const inEffect = pool.filter((u) => { const q = qOf(u); return q > 0 && q <= curQ; });
  let use = inEffect.length ? inEffect : pool.filter((u) => qOf(u) === 0);
  if (!use.length) {
    // CMS replaces the page links with next quarter's files weeks before they take
    // effect; the current quarter's file is still downloadable under its own name
    // (CMS writes it "q4-2026" or "2026-q4"). Build those names and use the first that exists.
    for (const u of ncciQuarterVariants(pool, curQ)) {
      try {
        const h = await fetch(u, { method: "HEAD", headers: { "User-Agent": UA } });
        if (h.ok && !/text\/html/i.test(h.headers.get("content-type") || "")) { use = [u]; break; }
      } catch { /* try the next name */ }
    }
  }
  if (!use.length) throw new Error("no NCCI file for the current quarter on the CMS page yet");
  use.sort((a, b) => (qOf(b) - qOf(a)) || (a.length - b.length));
  pool.splice(0, pool.length, ...use);
  return pool[0];
}

/** "2026 Q4" from an NCCI file name in any CMS spelling (2026q4, 2026-q4, q4-2026). */
export function ncciVintage(url: string): string {
  const f = (url.split("/").pop() || url).toLowerCase();
  const m = f.match(/(20\d\d)[-_]?q([1-4])/) || f.match(/q([1-4])[-_]?(20\d\d)/);
  if (m) return m[1].length === 4 ? `${m[1]} Q${m[2]}` : `${m[2]} Q${m[1]}`;
  return (f.match(/20\d\d/g)?.pop()) || String(new Date().getUTCFullYear());
}

/** Download names for quarter `q` (year*10+n) built from the page's other-quarter NCCI links, both CMS spellings. */
export function ncciQuarterVariants(urls: string[], q: number): string[] {
  const y = Math.floor(q / 10), n = q % 10;
  const out: string[] = [];
  for (const u of urls) {
    const re = /(20\d\d)[-_]?q([1-4])|q([1-4])[-_]?(20\d\d)/i;
    if (!re.test(u)) continue;
    for (const rep of [`q${n}-${y}`, `${y}-q${n}`]) { const v = u.replace(re, rep); if (v !== u && !out.includes(v)) out.push(v); }
  }
  return out;
}

// Read the data table from an NCCI zip. Handles xlsx/csv/txt, skips the AMA
// license-disclaimer preamble, and finds the real header row (a short cell that
// names a code column), not the long copyright paragraph.
async function readFirstTable(buf: ArrayBuffer): Promise<{ headers: string[]; grid: any[][] }> {
  const AdmZip: any = (await import("adm-zip" as any)).default;
  const { readWorkbook, sheetRows } = await import("./sheet");
  const zip = new AdmZip(Buffer.from(buf));
  const dataFiles = zip.getEntries().filter((e: any) => /\.(xlsx|xls|csv|txt)$/i.test(e.entryName) && !NCCI_CHANGE.test(e.entryName));
  if (!dataFiles.length) throw new Error("no data file inside the NCCI zip");
  // Prefer the largest file (full tables dwarf any readme).
  const entry = dataFiles.sort((a: any, b: any) => b.getData().length - a.getData().length)[0];
  const wb = await readWorkbook(entry.getData());
  const grid: any[][] = sheetRows(wb.sheets[wb.sheetNames[0]], { raw: true, blankRows: false }).map((r) => r.map((c) => (c == null ? "" : c)));
  // Header row = first row with ≥2 SHORT cells that each name a known column.
  // The ≥2 requirement skips the license disclaimer and single-cell title rows
  // (e.g. "Column1/Column2 Edits") that sit above the real header.
  const HDR = /^(hcpcs|cpt|hcpcs\/?cpt|column\s*1|column\s*2|modifier|effective|deletion|mue|adjudication|rationale|units)/i;
  const headerish = (c: any) => { const s = String(c ?? "").trim(); return s.length > 0 && s.length < 40 && HDR.test(s); };
  let hi = grid.findIndex((r) => r.filter(headerish).length >= 2);
  if (hi < 0) hi = grid.findIndex((r) => r.some(headerish));
  if (hi < 0) hi = 0;
  return { headers: grid[hi].map((c) => String(c ?? "")), grid: grid.slice(hi + 1) };
}

// Parse an outpatient-hospital MUE file → per-HCPCS rows (fits cms_reference).
async function parseMueWorkbook(buf: ArrayBuffer): Promise<ParsedRow[]> {
  const { headers, grid } = await readFirstTable(buf);
  const col = (needle: string) => headers.findIndex((h) => h.toLowerCase().includes(needle));
  const ic = col("hcpcs") >= 0 ? col("hcpcs") : col("cpt");
  const iv = headers.findIndex((h) => /mue value|mue values|units/i.test(h));
  const im = headers.findIndex((h) => /adjudication|\bmai\b/i.test(h));
  const rows: ParsedRow[] = [];
  for (const r of grid) {
    const code = normalizeHcpcs(String(r[ic] ?? ""));
    if (!code) continue;
    const v = parseInt(String(r[iv] ?? "").replace(/[^\d-]/g, ""), 10);
    rows.push({ hcpcs: code, mue: Number.isFinite(v) ? v : null, mue_mai: im >= 0 ? (r[im] == null ? null : String(r[im])) : null });
  }
  return rows;
}

// Parse an outpatient-hospital PTP file → code-pair rows (own table).
interface PtpRow { col1: string; col2: string; modifier_indicator: string | null; effective: string | null; deletion: string | null }
async function parsePtpWorkbook(buf: ArrayBuffer): Promise<PtpRow[]> {
  const { headers, grid } = await readFirstTable(buf);
  const find = (re: RegExp) => headers.findIndex((h) => re.test(h));
  // CMS publishes the outpatient PTP table under a single merged title cell
  // ("Column1/Column2 Edits") with NO per-column header, so fall back to the
  // fixed published column order: Col1, Col2, [* pre-1996], Effective, Deletion,
  // Modifier, Rationale. Detect that layout by sampling the first data rows.
  let i1 = find(/column\s*1/i), i2 = find(/column\s*2/i);
  let im = find(/modifier/i), ie = find(/effective/i), id = find(/deletion/i);
  // A single merged title cell ("Column1/Column2 Edits") matches both regexes at
  // the same index — that is NOT a real two-column header, so force positional.
  if (i1 < 0 || i2 < 0 || i1 === i2) {
    // Positional: the two code columns are the first two cells of a data row
    // that both look like HCPCS/CPT codes. Modifier is the 0/1/9 column.
    const sample = grid.slice(0, 50).filter((r) => normalizeHcpcs(String(r[0] ?? "")) && normalizeHcpcs(String(r[1] ?? "")));
    if (sample.length) {
      i1 = 0; i2 = 1;
      const width = Math.max(...sample.map((r) => r.length));
      // Modifier indicator column = the one whose values are all 0/1/9.
      im = -1;
      for (let c = 2; c < width; c++) {
        if (sample.every((r) => /^[019]$/.test(String(r[c] ?? "").trim()))) { im = c; break; }
      }
      // Effective/deletion = the date-like columns (YYYYMMDD or M/D/YYYY).
      const dateCols = [];
      for (let c = 2; c < width; c++) {
        if (sample.some((r) => /\d{8}|\d{1,2}\/\d{1,2}\/\d{2,4}/.test(String(r[c] ?? "").trim()))) dateCols.push(c);
      }
      ie = dateCols[0] ?? -1; id = dateCols[1] ?? -1;
    }
  }
  // Collapse to one row per pair = its current definition (prefer the row that
  // is still active, then the latest effective date). The source lists a pair
  // more than once when an edit was superseded or re-dated.
  const byPair = new Map<string, PtpRow>();
  const score = (r: PtpRow) => (r.deletion ? 0 : 1_000_000_0000) + (parseInt(String(r.effective ?? "").replace(/\D/g, "").slice(0, 8), 10) || 0);
  for (const r of grid) {
    const c1 = normalizeHcpcs(String(r[i1] ?? "")), c2 = normalizeHcpcs(String(r[i2] ?? ""));
    if (!c1 || !c2) continue;
    const row: PtpRow = {
      col1: c1, col2: c2,
      modifier_indicator: im >= 0 ? String(r[im] ?? "").trim().slice(0, 1) || null : null,
      effective: ie >= 0 ? (r[ie] == null ? null : String(r[ie])) : null,
      deletion: id >= 0 ? (String(r[id] ?? "").trim() && !/^\*+$/.test(String(r[id]).trim()) ? String(r[id]) : null) : null,
    };
    const key = `${c1}|${c2}`;
    const prev = byPair.get(key);
    if (!prev || score(row) > score(prev)) byPair.set(key, row);
  }
  return Array.from(byPair.values());
}

/** PTP has its own table (pairs, not per-HCPCS), so it bypasses persist(). */
export async function refreshNcciPtpTable(s: SourceStatus): Promise<RefreshOutcome> {
  try {
    const zipUrl = await resolveNcciZipUrl(s.cmsUrl, /hospital|outpatient/i);
    const resp = await fetch(zipUrl, { headers: { "User-Agent": UA } });
    const buf = await resp.arrayBuffer();
    // Diagnostic guard: confirm we actually got a zip (starts with "PK").
    const head = Buffer.from(buf.slice(0, 4)).toString("latin1");
    if (head.slice(0, 2) !== "PK") {
      const text = Buffer.from(buf.slice(0, 160)).toString("utf8").replace(/\s+/g, " ");
      throw new Error(`DIAG not-a-zip url=${zipUrl} status=${resp.status} ctype=${resp.headers.get("content-type")} bytes=${buf.byteLength} head=${JSON.stringify(text)}`);
    }
    const rows = await parsePtpWorkbook(buf);
    if (rows.length < 50_000) {
      await recordFailure(s.key, `only ${rows.length} pairs parsed — likely a CMS layout change`);
      return { key: s.key, status: "failed", error: "too few pairs" };
    }
    const db = admin();
    await db.from("ncci_ptp").delete().neq("id", 0);
    let written = 0;
    const BATCH = 5000;
    for (let i = 0; i < rows.length; i += BATCH) {
      const slice = rows.slice(i, i + BATCH);
      // upsert on the pair key so any residual duplicate is absorbed, not fatal.
      const { error } = await db.from("ncci_ptp").upsert(slice, { onConflict: "col1,col2", ignoreDuplicates: true });
      if (error) throw new Error(`ncci_ptp insert failed @${i}: ${error.message}`);
      written += slice.length;
    }
    const vintage = ncciVintage(zipUrl);
    await admin().from("cms_reference_sources").upsert({ key: s.key, vintage, last_refreshed: new Date().toISOString(), row_count: written, status: "ok", last_error: null }, { onConflict: "key" });
    return { key: s.key, status: "refreshed", rows: written, vintage };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await recordFailure(s.key, msg);
    return { key: s.key, status: "failed", error: msg };
  }
}

// ── Addendum B, CLFS, HCPCS, vaccine: same downloads as the GitHub Action
// (scripts/refresh-reference.mjs), so the References page button and the cron
// can load them too. Candidate URLs for the newest quarters are tried first,
// then the CMS page is scraped for a matching zip.
const QMONTH = ["january", "april", "july", "october"];
export function quarterCandidates(now = new Date()): { m: string; y: number; qn: number; letter: string; start: number }[] {
  const out: { m: string; y: number; qn: number; letter: string; start: number }[] = [];
  const y = now.getUTCFullYear();
  for (const yy of [y + 1, y, y - 1]) for (let qi = 3; qi >= 0; qi--) {
    const start = Date.UTC(yy, qi * 3, 1);
    // Only quarters already in effect: a January file CMS posts in December is not used until January 1.
    if (start <= now.getTime()) out.push({ m: QMONTH[qi], y: yy, qn: qi + 1, letter: "ABCD"[qi], start });
  }
  return out.sort((a, b) => b.start - a.start).slice(0, 3);
}
/** "October 2026" from a CMS file URL (january-2026-..., 26clabq4, rvu26d), else the year. */
export function labelFromUrl(url: string): string {
  const u = String(url || "").toLowerCase();
  const CAP = (s: string) => s[0].toUpperCase() + s.slice(1);
  const QN: Record<string, string> = { 1: "January", 2: "April", 3: "July", 4: "October" };
  let m: RegExpMatchArray | null;
  if ((m = u.match(/(january|april|july|october)-?(20\d\d)/))) return `${CAP(m[1])} ${m[2]}`;
  if ((m = u.match(/(20\d\d)-(january|april|july|october)/))) return `${CAP(m[2])} ${m[1]}`;
  if ((m = u.match(/(\d\d)clabq(\d)/))) return `${QN[m[2]]} 20${m[1]}`;
  if ((m = u.match(/20\d\d/))) return m[0];
  return "";
}
async function fetchZip(url: string, tries = 3): Promise<Buffer | null> {
  for (let a = 1; a <= tries; a++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow" });
      if ((res.status >= 500 || res.status === 429) && a < tries) { await new Promise((r) => setTimeout(r, 1500 * a)); continue; }
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return buf;
      return /zip/i.test(res.headers.get("content-type") || "") ? buf : null;
    } catch { if (a >= tries) return null; await new Promise((r) => setTimeout(r, 1500 * a)); }
  }
  return null;
}
async function resolveZip(o: { slugs?: string[]; pages?: string[]; include?: RegExp[]; exclude?: RegExp[] }): Promise<{ buf: Buffer; url: string }> {
  for (const s of o.slugs || []) {
    const url = s.startsWith("http") ? s : `https://www.cms.gov/files/zip/${s}`;
    const buf = await fetchZip(url, 1);
    if (buf) return { buf, url };
  }
  for (const page of o.pages || []) {
    let html = "";
    try { html = await (await fetch(page, { headers: { "User-Agent": UA } })).text(); } catch { continue; }
    const zips = new Set<string>();
    for (const m of html.matchAll(/(?:href|file)=["']?([^"'&> ]*\/files\/zip\/[^"'&> ]+\.zip)/gi)) {
      let u = m[1];
      if (u.includes("file=")) u = decodeURIComponent(u.split("file=").pop()!);
      zips.add(u.startsWith("http") ? u : `https://www.cms.gov${u}`);
    }
    let pool = [...zips].filter((u) => (o.include || []).every((re) => re.test(u)) && !(o.exclude || []).some((re) => re.test(u)));
    if (!pool.length) pool = [...zips];
    pool.sort((a, b) => (b.match(/20\d\d/g)?.pop() || "").localeCompare(a.match(/20\d\d/g)?.pop() || ""));
    for (const u of pool) { const buf = await fetchZip(u); if (buf) return { buf, url: u }; }
  }
  throw new Error("no CMS zip could be downloaded (tried the newest quarter file names and the CMS page; the layout or date may have shifted)");
}
async function zipTables(buf: Buffer, excludeEntry = /crosswalk|ndc|readme|layout/i): Promise<{ name: string; rows: any[][] }[]> {
  const AdmZip: any = (await import("adm-zip" as any)).default;
  const { readWorkbook, sheetRows } = await import("./sheet");
  const zip = new AdmZip(buf);
  const out: { name: string; rows: any[][] }[] = [];
  for (const e of zip.getEntries()) {
    if (!/\.(xlsx|xls|csv|txt)$/i.test(e.entryName) || excludeEntry.test(e.entryName)) continue;
    try { const wb = await readWorkbook(e.getData()); for (const n of wb.sheetNames) out.push({ name: `${e.entryName}:${n}`, rows: sheetRows(wb.sheets[n], { raw: true, blankRows: false }) as any[][] }); } catch { /* not a sheet */ }
  }
  return out;
}
/** Header-keyed rows from the table with the most rows below a header row naming `hint`. */
export function rowsFromTables(tables: { name: string; rows: any[][] }[], hint = "hcpcs"): Record<string, any>[] {
  let best: Record<string, any>[] = [];
  for (const t of tables) {
    const hi = t.rows.findIndex((r) => r.some((c) => { const s = String(c ?? "").toLowerCase(); return s.length < 60 && s.includes(hint); }));
    if (hi < 0) continue;
    const headers = t.rows[hi].map((c) => String(c ?? ""));
    const out = t.rows.slice(hi + 1).map((r) => { const o: Record<string, any> = {}; r.forEach((c, j) => { o[headers[j] || `c${j}`] = c; }); return o; });
    if (out.length > best.length) best = out;
  }
  return best;
}
const strOrNull = (v: any) => (v == null || v === "" ? null : String(v).trim());
/** CLFS rows from csv lines: the header is the first line with an HCPCS column; the rate column is found by name. */
export function clfsRowsFromLines(lines: string[]): ParsedRow[] {
  const split = (line: string) => { const o: string[] = []; let cur = "", q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (ch === "," && !q) { o.push(cur); cur = ""; } else cur += ch; } o.push(cur); return o; };
  const n = (h: string) => String(h ?? "").replace(/"/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  let hi = -1, headers: string[] = [];
  for (let i = 0; i < Math.min(lines.length, 80); i++) { const cells = split(lines[i]).map(n); if (cells.some((h) => /^hcpcs( code)?s?$/.test(h))) { hi = i; headers = cells; break; } }
  if (hi < 0) return [];
  const hc = headers.findIndex((h) => /^hcpcs( code)?s?$/.test(h));
  const pay = headers.findIndex((h) => /(payment|rate|fee|amount|price)/.test(h) && !/date|effective|hcpcs|mod/.test(h));
  if (pay < 0) return [];
  const out: ParsedRow[] = [];
  for (const l of lines.slice(hi + 1)) {
    if (!l.trim()) continue;
    const cols = split(l);
    const code = normalizeHcpcs((cols[hc] || "").replace(/"/g, ""));
    const amt = parseFloat(String(cols[pay] || "").replace(/["$,]/g, ""));
    if (!code || !(amt > 0)) continue;
    out.push({ hcpcs: code, clfs: amt.toFixed(2) });
  }
  return out;
}
/**
 * Vaccine payment allowances from the CMS Vaccine Pricing page tables: a row
 * whose first cell is a HCPCS code, a $ amount and an effective-date range.
 * The row in effect on `now` wins, else the one that starts last.
 */
export function parseVaccinePricingHtml(html: string, now = new Date()): { rows: ParsedRow[]; newest: string | null } {
  const strip = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const best = new Map<string, { amt: number; start: string; covers: boolean; desc: string }>();
  const iso = (m: string, d: string, y: string) => `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const today = now.toISOString().slice(0, 10);
  let newest: string | null = null;
  for (const tr of String(html).match(/<tr\b[\s\S]*?<\/tr>/gi) || []) {
    const cells = (tr.match(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi) || []).map(strip);
    const code = normalizeHcpcs(cells[0] || "");
    if (!code || !/^(\d{4}[0-9A-Z]|[A-Z]\d{4})$/.test(code)) continue;
    const amtCell = cells.find((c) => /^\$\s?\d[\d,]*(\.\d+)?/.test(c));
    const rng = cells.map((c) => c.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})\s*-\s*(?:(\d{1,2})\/(\d{1,2})\/(\d{4})|TBD)/i)).find(Boolean);
    if (!amtCell || !rng) continue;
    const amt = parseFloat(amtCell.replace(/[$,\s]/g, ""));
    const start = iso(rng[1], rng[2], rng[3]);
    const end = rng[6] ? iso(rng[4], rng[5], rng[6]) : "9999-12-31";
    const covers = start <= today && today <= end;
    const prev = best.get(code);
    if (!prev || (covers && !prev.covers) || (covers === prev.covers && start > prev.start)) best.set(code, { amt, start, covers, desc: cells[1] || "" });
    if (!newest || start > newest) newest = start;
  }
  return { rows: [...best.entries()].map(([hcpcs, v]) => ({ hcpcs, mc_fee: v.amt.toFixed(3).replace(/0+$/, "").replace(/\.$/, "") })), newest };
}
const VACCINE_PAGE = "https://www.cms.gov/medicare/payment/part-b-drugs/vaccine-pricing";

// Per-source refreshers (the cron, the References page button and the generic
// admin route all use them). The scheduled GitHub Action pulls the same files
// with more headroom than a serverless function; the very large NCCI PTP file
// may not finish inside the 60 s function limit and is loaded by the Action.
const REFRESHERS: Record<string, Refresher> = {
  addendum_b: async () => {
    const slugs = quarterCandidates().flatMap((c) => [`${c.m}-${c.y}-opps-addendum-b.zip`, `${c.m}-${c.y}-addendum-b.zip`]);
    const { buf, url } = await resolveZip({ slugs, pages: ["https://www.cms.gov/medicare/payment/prospective-payment-systems/hospital-outpatient-pps/quarterly-addenda-updates"], include: [/addendum.?b/i] });
    const rows = rowsFromTables(await zipTables(buf)).map((r) => ({ hcpcs: normalizeHcpcs(String(pick(r, "hcpcs") ?? "")), si: strOrNull(pick(r, "status indicator", "si")), short_desc: strOrNull(pick(r, "short desc", "descriptor")), apc_payment: strOrNull(pick(r, "payment rate", "payment")), apc: strOrNull(pick(r, "apc")) })).filter((r) => r.hcpcs);
    return { rows, vintage: labelFromUrl(url) || String(new Date().getUTCFullYear()), url };
  },
  clfs: async () => {
    const AdmZip: any = (await import("adm-zip" as any)).default;
    const parse = async (buf: Buffer): Promise<ParsedRow[]> => {
      const zip = new AdmZip(buf);
      const txt = (re: RegExp) => { const e = zip.getEntries().find((x: any) => re.test(x.entryName) && !/readme|layout|record/i.test(x.entryName)); return e ? e.getData().toString("latin1") : ""; };
      const text = txt(/\.csv$/i) || txt(/\.txt$/i);
      let out = text ? clfsRowsFromLines(text.split(/\r?\n/)) : [];
      if (out.length) return out;
      for (const t of await zipTables(buf)) { out = clfsRowsFromLines(t.rows.map((r) => r.map((c) => String(c ?? "").replace(/,/g, " ")).join(","))); if (out.length) return out; }
      return [];
    };
    // Newest quarter that parses (a PDF-only quarter falls back to the one before; CLFS rates are set yearly).
    for (const c of quarterCandidates()) {
      const url = `https://www.cms.gov/files/zip/${String(c.y).slice(2)}clabq${c.qn}.zip`;
      const buf = await fetchZip(url);
      if (!buf) continue;
      const rows = await parse(buf);
      if (rows.length >= 100) return { rows, vintage: labelFromUrl(url), url };
    }
    const { buf, url } = await resolveZip({ pages: ["https://www.cms.gov/medicare/payment/fee-schedules/clinical-laboratory-fee-schedule-clfs/files"], include: [/clab/i] });
    return { rows: await parse(buf), vintage: labelFromUrl(url) || String(new Date().getUTCFullYear()), url };
  },
  hcpcs: async () => {
    const slugs = quarterCandidates().flatMap((c) => [`${c.m}-${c.y}-alpha-numeric-hcpcs-file.zip`, `${c.m}-${c.y}-alpha-numeric-hcpcs-files.zip`]);
    const { buf, url } = await resolveZip({ slugs, pages: ["https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system/quarterly-update"], include: [/hcpcs/i], exclude: [/record|layout/i] });
    const now = Date.now();
    const past = (v: any) => { if (!v) return false; const t = v instanceof Date ? v.getTime() : Date.parse(String(v)); return !isNaN(t) && t < now; };
    const rows = rowsFromTables(await zipTables(buf), "hcpc").map((r) => {
      const action = String(pick(r, "action code") ?? "").trim().toUpperCase();
      const term = pick(r, "termination date", "term date");
      const t = term instanceof Date ? term : term ? new Date(/^\d{8}$/.test(String(term).trim()) ? String(term).trim().replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : String(term)) : null;
      // term_date (HY-15, codes terminating soon) is kept for future terminations too.
      return { hcpcs: normalizeHcpcs(String(pick(r, "hcpc") ?? "")), retired: past(term) || action === "D" ? "YES" : null, term_date: t && !isNaN(+t) ? t.toISOString().slice(0, 10) : null };
    }).filter((r) => r.hcpcs);
    return { rows, vintage: labelFromUrl(url) || String(new Date().getUTCFullYear()), url };
  },
  vaccine: async (s) => {
    const page = /vaccine-pricing/.test(s.cmsUrl) ? s.cmsUrl : VACCINE_PAGE;
    const res = await fetch(page, { headers: { "User-Agent": UA } });
    if (!res.ok) throw new Error(`${page} returned HTTP ${res.status}`);
    const { rows, newest } = parseVaccinePricingHtml(await res.text());
    const vintage = newest ? `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][+newest.slice(5, 7) - 1]} ${newest.slice(0, 4)} (payment allowances)` : String(new Date().getUTCFullYear());
    return { rows, vintage, url: page };
  },
  ncci_mue: async (s) => {
    const zipUrl = await resolveNcciZipUrl(s.cmsUrl, /hospital|outpatient/i);
    const buf = await (await fetch(zipUrl, { headers: { "User-Agent": UA } })).arrayBuffer();
    const rows = await parseMueWorkbook(buf);
    const vintage = ncciVintage(zipUrl);
    return { rows, vintage };
  },
  asp: async (s) => {
    const { url: zipUrl, rank } = await resolveAspZipUrl(s.cmsUrl);
    const buf = await (await fetch(zipUrl, { headers: { "User-Agent": UA } })).arrayBuffer();
    const rows = await parseAspWorkbook(buf);
    return { rows, vintage: rankLabel(rank) || String(Math.floor(rank / 100)) };
  },
};

function admin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
}

/** Validate a parsed release before it is allowed to replace live data. */
function validate(key: string, rows: ParsedRow[]): string | null {
  if (!Array.isArray(rows) || rows.length === 0) return "no rows parsed";
  const min = MIN_ROWS[key] ?? 1;
  if (rows.length < min) return `only ${rows.length} rows parsed (expected ≥ ${min}) — likely a format change`;
  const withCode = rows.filter((r) => r.hcpcs && String(r.hcpcs).trim()).length;
  if (withCode / rows.length < 0.95) return "more than 5% of rows are missing a HCPCS key";
  if (key === "asp") {
    // The payment limit must be a dollar amount. A shifted column (the code, a
    // description) would silently disable every drug-price rule.
    const withLimit = rows.filter((r) => r.asp != null);
    const numeric = withLimit.filter((r) => /^\$?\s*\d[\d,]*(\.\d+)?$/.test(String(r.asp).trim())).length;
    if (!withLimit.length || numeric / withLimit.length < 0.9) return `ASP payment limits are not numbers (${numeric} of ${withLimit.length}); the column layout likely changed`;
  }
  return null;
}

/** Upsert the owned columns for a source into cms_reference, then update its
 *  metadata row. Throws if the reference tables aren't provisioned yet. */
async function persist(key: string, rows: ParsedRow[], vintage: string, sourceUrl: string | null = null): Promise<number> {
  const db = admin();
  const cols = OWNED_COLUMNS[key] || [];
  // A HCPCS can appear more than once in a CMS file; keep one row (last wins) so the upsert batch has no duplicate keys.
  rows = [...new Map(rows.map((r) => [r.hcpcs, r])).values()];
  // Upsert in batches to stay under payload limits.
  let written = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const batch = rows.slice(i, i + 1000).map((r) => {
      const rec: Record<string, any> = { hcpcs: r.hcpcs };
      for (const c of cols) rec[c] = (r as any)[c] ?? null;
      return rec;
    });
    const { error } = await db.from("cms_reference").upsert(batch, { onConflict: "hcpcs" });
    if (error) throw new Error(`persist failed (is the cms_reference table provisioned?): ${error.message}`);
    written += batch.length;
  }
  const meta = { key, vintage, last_refreshed: new Date().toISOString(), last_checked: new Date().toISOString(), row_count: written, status: "ok", last_error: null };
  const { error: me } = await db.from("cms_reference_sources").upsert(sourceUrl ? { ...meta, source_url: sourceUrl } : meta, { onConflict: "key" });
  if (me && sourceUrl) await db.from("cms_reference_sources").upsert(meta, { onConflict: "key" });
  return written;
}

/** Record a failed refresh in metadata without touching the live data. */
async function recordFailure(key: string, error: string) {
  try {
    await admin().from("cms_reference_sources").upsert(
      { key, status: "error", last_error: error, last_checked: new Date().toISOString() },
      { onConflict: "key" }
    );
  } catch { /* metadata table may not exist yet — swallow */ }
}

/**
 * MPFS: the CMS RVU zip feeds the RVU components, conversion factor and national
 * amounts (cms_reference) AND the GPCI table (cms_gpci) in one download.
 */
export async function refreshMpfsAndGpci(s: SourceStatus, o: { url?: string | null } = {}): Promise<RefreshOutcome> {
  try {
    const { downloadCurrentRvuZip, loadRvuZip } = await import("./rvu-loader");
    const { buf, url } = await downloadCurrentRvuZip({ url: o.url ?? null });
    const r = await loadRvuZip(admin(), buf, { sourceUrl: url });
    if (r.mpfs.status !== "loaded") {
      const msg = `RVU file not loaded: ${(r.mpfs.problems || []).join("; ")}`;
      return { key: s.key, status: "failed", error: msg, cmsUrl: url };
    }
    const gp = r.gpci.status === "loaded" ? `GPCI ${r.gpci.year}: ${r.gpci.rows} localities` : `GPCI not loaded: ${(r.gpci.problems || []).join("; ")}`;
    return { key: s.key, status: "refreshed", rows: r.mpfs.rows, vintage: `${r.release || "RVU"} (CF ${r.mpfs.convFactor}; ${gp})`, cmsUrl: url };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await recordFailure(s.key, msg);
    return { key: s.key, status: "failed", error: msg };
  }
}

/**
 * Wave 4 sources (level_benchmarks, clia_waived, lab_ncd) write their own
 * tables (reference-wave4-load.ts): each resolves the newest release, validates
 * it (minimum rows, key columns present and typed) and only then replaces the
 * live rows, recording vintage + source URL on cms_reference_sources.
 */
export async function refreshWave4Source(s: SourceStatus, o: { url?: string | null; deadline?: number } = {}): Promise<RefreshOutcome> {
  try {
    const { refreshWave4 } = await import("./reference-wave4");
    const r = await refreshWave4(admin(), s.key as any, o);
    if (r.status === "loaded") return { key: s.key, status: "refreshed", rows: r.rows, vintage: r.vintage || undefined, cmsUrl: r.sourceUrl || s.cmsUrl, ...(r.problems?.length ? { error: `partly loaded: ${r.problems.join("; ")}` } : {}) };
    if (r.status === "partial") return { key: s.key, status: "partial", cmsUrl: s.cmsUrl, error: r.progress?.label };
    return { key: s.key, status: "failed", error: (r.problems || []).join("; ") || "not loaded", cmsUrl: s.cmsUrl };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await recordFailure(s.key, msg);
    return { key: s.key, status: "failed", error: msg };
  }
}

/** True when refreshSource has a real loader for the key (not "parser_pending"). */
export function hasRefresher(key: string): boolean {
  return ["ncci_ptp", "mpfs", "addendum_a", "level_benchmarks", "clia_waived", "lab_ncd"].includes(key) || !!REFRESHERS[key];
}

export async function refreshSource(s: SourceStatus): Promise<RefreshOutcome> {
  // NCCI PTP writes code-pairs to its own table, not cms_reference.
  if (s.key === "ncci_ptp") return refreshNcciPtpTable(s);
  // Wave 4 sources have their own tables.
  if (s.key === "level_benchmarks" || s.key === "clia_waived" || s.key === "lab_ncd") return refreshWave4Source(s);
  // The RVU zip loads cms_reference (MPFS) and cms_gpci together.
  if (s.key === "mpfs") return refreshMpfsAndGpci(s);
  // Addendum A (APC payment rates) comes from the Addendum B file.
  if (s.key === "addendum_a") {
    const r = await refreshSource({ ...s, key: "addendum_b" });
    if (r.status === "refreshed") { try { await admin().from("cms_reference_sources").upsert({ key: "addendum_a", vintage: r.vintage, last_refreshed: new Date().toISOString(), last_checked: new Date().toISOString(), row_count: r.rows, status: "ok", last_error: null }, { onConflict: "key" }); } catch { /* the page mirrors addendum_b */ } }
    return { ...r, key: "addendum_a" };
  }
  const refresher = REFRESHERS[s.key];
  if (!refresher) return { key: s.key, status: "parser_pending", cmsUrl: s.cmsUrl };
  try {
    const { rows, vintage, url } = await refresher(s);
    const bad = validate(s.key, rows);
    if (bad) {
      await recordFailure(s.key, bad);
      return { key: s.key, status: "failed", error: bad, cmsUrl: url || s.cmsUrl };
    }
    const written = await persist(s.key, rows, vintage, url ?? null);
    return { key: s.key, status: "refreshed", rows: written, vintage, cmsUrl: url || s.cmsUrl };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await recordFailure(s.key, msg);
    return { key: s.key, status: "failed", error: msg };
  }
}
