// ─── Wave 4 reference sources: download, parse, validate, store ──────
// Three public CMS sources, loaded the same way as the other automated
// reference pulls (resolve the newest release, download, parse, validate, and
// only then replace the live rows; a failed check keeps the last good data and
// records the error on cms_reference_sources):
//
//   level_benchmarks  National level mix for the X1 to X4 level distributions.
//                     data.cms.gov "Medicare Physician & Other Practitioners - by
//                     Geography and Service" (national, facility place of service)
//                     gives the E/M, ED and endoscopy shares; "Medicare Outpatient
//                     Hospitals - by Geography and Service" (national, by APC) gives
//                     the surgical APC level families and the HCPCS to APC map.
//                     -> level_benchmarks, apc_hcpcs_map
//   clia_waived       CMS "Tests granted waived status under CLIA" (quarterly).
//                     -> clia_waived_tests
//   lab_ncd           CMS "Lab NCDs - ICD-10" quarterly code list (per NCD: the
//                     covered HCPCS and the ICD-10-CM codes that support / do not
//                     support coverage). -> lab_ncd, lab_ncd_hcpcs, lab_ncd_icd10
//
// This file has NO imports on purpose: the GitHub Action script
// (scripts/refresh-reference.mjs, run with node --experimental-strip-types) loads
// it directly, and the app wraps it in reference-wave4.ts. Spreadsheet reading is
// injected (readSheets) so each side uses its own reader; zip and zlib are
// loaded with dynamic imports.

export type Cell = string | number | boolean | Date | null | undefined;
export type Grid = Cell[][];
export interface SheetTable { name: string; rows: Grid }
/** Reads an xlsx / csv buffer into its sheets. */
export type ReadSheets = (buf: Uint8Array) => Promise<{ name: string; rows: Grid }[]>;
export type Fetcher = (url: string, init?: any) => Promise<any>;

const UA = "Mozilla/5.0 (Converge reference refresher)";
const defaultFetch: Fetcher = (u, i) => (globalThis as any).fetch(u, i);

// ── Small helpers ───────────────────────────────────────────
/** HCPCS / CPT key as used by cms_reference (numeric codes zero-padded to 5). */
export function normCode(raw: any): string {
  if (raw == null) return "";
  let s = String(raw).trim().toUpperCase().replace(/\.0+$/, "");
  if (!s) return "";
  if (/^\d+$/.test(s)) return s.padStart(5, "0");
  const m = s.match(/^([A-Z])(\d+)$/);
  if (m) return m[1] + m[2].padStart(4, "0");
  return s;
}
/** ICD-10-CM without the dot, upper case. */
export function normIcd(raw: any): string { return String(raw ?? "").trim().toUpperCase().replace(/\./g, ""); }
const normHdr = (c: any) => String(c ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** A plain number ("1,234", "$5.10", "12") or NaN. Blank is NaN. */
export function numOf(v: any): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  return /^-?\d+(\.\d+)?$/.test(s) ? +s : NaN;
}
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Index of the header row: the first row (in the first `maxScan`) where every
 * group has a SHORT cell matching one of its patterns. Title blocks and long
 * disclaimer paragraphs above the table are skipped because they fail a group.
 */
export function findHeaderRow(grid: Grid, groups: RegExp[][], maxScan = 60): number {
  for (let i = 0; i < Math.min(grid.length, maxScan); i++) {
    const cells = (grid[i] || []).map((c) => String(c ?? "").trim()).filter((c) => c.length > 0 && c.length <= 60).map(normHdr);
    if (groups.every((g) => cells.some((c) => g.some((re) => re.test(c))))) return i;
  }
  return -1;
}
/** Column index whose header matches the first pattern that hits. */
function colOf(header: Cell[], ...res: RegExp[]): number {
  const h = header.map(normHdr);
  for (const re of res) { const i = h.findIndex((x) => re.test(x)); if (i >= 0) return i; }
  return -1;
}
/** Key of an object whose normalized name matches (data.cms.gov rows, CSV rows). */
function keyOf(row: Record<string, any>, ...res: RegExp[]): string | null {
  const keys = Object.keys(row || {});
  for (const re of res) { const k = keys.find((x) => re.test(normHdr(x))); if (k) return k; }
  return null;
}

// ══════════════════════════════════════════════════════════════
// 1. Level distribution benchmarks (data.cms.gov)
// ══════════════════════════════════════════════════════════════
export interface DataCmsSpec { key: "physicianGeo" | "outpatientGeo"; title: string; uuid: string; landing: string }
export const DATA_CMS: Record<"physicianGeo" | "outpatientGeo", DataCmsSpec> = {
  physicianGeo: {
    key: "physicianGeo",
    title: "Medicare Physician & Other Practitioners - by Geography and Service",
    uuid: "6fea9d79-0129-4e4c-b1b8-23cd86a4f435",
    landing: "https://data.cms.gov/provider-summary-by-type-of-service/medicare-physician-other-practitioners/medicare-physician-other-practitioners-by-geography-and-service",
  },
  outpatientGeo: {
    key: "outpatientGeo",
    title: "Medicare Outpatient Hospitals - by Geography and Service",
    uuid: "04baec39-4a54-400e-824d-8e75251ceda9",
    landing: "https://data.cms.gov/provider-summary-by-type-of-service/medicare-outpatient-hospitals/medicare-outpatient-hospitals-by-geography-and-service",
  },
};
export const SOURCE_PHYS = "CMS Medicare Physician & Other Practitioners by Geography and Service (national, facility setting)";
export const SOURCE_OPPS = "CMS Medicare Outpatient Hospitals by Geography and Service (national, comprehensive APCs)";

export interface DataCmsRelease {
  spec: DataCmsSpec;
  uuid: string;
  resolvedBy: "catalog" | "pinned";
  fileName: string | null;
  fileUrl: string | null;
  year: number | null;
  apiUrl: string;
}

/** Data year from a data.cms.gov file name: MUP_PHY_R26_P05_V10_D24_Geo.csv -> 2024, MUP_OUT_RY26_P04_V10_DY24_Geo.csv -> 2024. */
export function dataYearFromFileName(name: string | null | undefined): number | null {
  const s = String(name || "");
  const m = s.match(/_DY?(\d{2})(?:_|\.|$)/i);
  if (m) return 2000 + +m[1];
  const y = s.match(/(20\d\d)/);
  return y ? +y[1] : null;
}

async function getJson(url: string, f: Fetcher): Promise<any> {
  const r = await f(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!r.ok) throw new Error(`${url} returned HTTP ${r.status}`);
  return r.json();
}

/**
 * Resolve the newest release of a data.cms.gov dataset. The dataset (series) id
 * is looked up in the data.cms.gov catalog by its title, so a renamed or
 * re-issued series is still found; the series id always serves the current
 * version (the catalog's field_current_dataset_version), and the data year is
 * read from the current file's name. The pinned id is the fallback when the
 * catalog cannot be read.
 */
export async function resolveDataCmsRelease(spec: DataCmsSpec, f: Fetcher = defaultFetch): Promise<DataCmsRelease> {
  let uuid = spec.uuid, resolvedBy: DataCmsRelease["resolvedBy"] = "pinned";
  try {
    const cat = await getJson(`https://data.cms.gov/jsonapi/taxonomy_term/dataset?filter[name]=${encodeURIComponent(spec.title)}`, f);
    const hit = (cat?.data || []).find((d: any) => !d?.attributes?.field_term_retired && String(d?.attributes?.name || "").trim() === spec.title) || (cat?.data || [])[0];
    if (hit?.id) { uuid = String(hit.id); resolvedBy = "catalog"; }
  } catch { /* catalog unreachable: use the pinned id */ }
  let fileName: string | null = null, fileUrl: string | null = null;
  try {
    const meta = await getJson(`https://data.cms.gov/data-api/v1/dataset/${uuid}/data-viewer?size=1`, f);
    fileName = meta?.meta?.data_file_name ?? null;
    fileUrl = meta?.meta?.data_file_url ? `https://data.cms.gov${meta.meta.data_file_url}` : null;
  } catch { /* year unknown: validation reports it */ }
  return { spec, uuid, resolvedBy, fileName, fileUrl, year: dataYearFromFileName(fileName), apiUrl: `https://data.cms.gov/data-api/v1/dataset/${uuid}/data` };
}

/** All rows matching simple equality filters, paged (data.cms.gov allows up to 5000 per page). */
export async function fetchDataCmsRows(uuid: string, filters: Record<string, string>, f: Fetcher = defaultFetch, pageSize = 5000, maxPages = 20): Promise<Record<string, any>[]> {
  const q = Object.entries(filters).map(([k, v]) => `filter[${encodeURIComponent(k)}]=${encodeURIComponent(v)}`).join("&");
  const out: Record<string, any>[] = [];
  for (let p = 0; p < maxPages; p++) {
    const page = await getJson(`https://data.cms.gov/data-api/v1/dataset/${uuid}/data?${q}&size=${pageSize}&offset=${p * pageSize}`, f);
    if (!Array.isArray(page)) throw new Error("data.cms.gov did not return a row list (API layout changed?)");
    out.push(...page);
    if (page.length < pageSize) return out;
  }
  throw new Error(`more than ${maxPages * pageSize} rows; filter did not apply (API layout changed?)`);
}

// Level sets (codes and labels match level-distribution.ts; the harness checks they agree).
export const EM_SETS: Record<"ED" | "CLINIC_NEW" | "CLINIC_EST", [string, string][]> = {
  ED: [["99281", "Level 1"], ["99282", "Level 2"], ["99283", "Level 3"], ["99284", "Level 4"], ["99285", "Level 5"], ["99291", "Critical care"]],
  CLINIC_NEW: [["99202", "New, level 2"], ["99203", "New, level 3"], ["99204", "New, level 4"], ["99205", "New, level 5"]],
  CLINIC_EST: [["99211", "Established, level 1"], ["99212", "Established, level 2"], ["99213", "Established, level 3"], ["99214", "Established, level 4"], ["99215", "Established, level 5"]],
};
export const ENDO_FAMILY_DEFS: { key: string; diag: string[]; ther: [number, number] }[] = [
  { key: "UPPER_GI", diag: ["43235"], ther: [43236, 43270] },
  { key: "COLONOSCOPY", diag: ["45378"], ther: [45379, 45398] },
  { key: "SIGMOIDOSCOPY", diag: ["45330"], ther: [45331, 45350] },
  { key: "BRONCHOSCOPY", diag: ["31622"], ther: [31623, 31661] },
  { key: "CYSTOSCOPY", diag: ["52000"], ther: [52001, 52356] },
];

export interface LevelBenchRow {
  service_line: string; level_code: string; level_label: string | null; share: number; volume: number;
  source: string; year: number; scope: "national"; source_url: string | null; dataset_id: string | null;
}
export interface ApcMapRow { hcpcs: string; apc: string; apc_desc: string | null; family: string; family_label: string; level_no: number; year: number; source: string }

export interface BuildResult<T> { rows: T[]; problems: string[]; stats: Record<string, any> }

/**
 * E/M, ED and endoscopy shares from the national rows of the physician dataset,
 * facility place of service (Place_Of_Srvc = "F": services in a hospital or
 * other facility, the setting the facility's own claims come from).
 * Columns are found by name; a value that is not a number is counted and fails
 * validation rather than being read as zero.
 */
export function buildEmBenchmarks(rows: Record<string, any>[], rel: { year: number | null; sourceUrl?: string | null; datasetId?: string | null }): BuildResult<LevelBenchRow> {
  const problems: string[] = [];
  const first = rows[0] || {};
  const kGeo = keyOf(first, /^rndrng prvdr geo lvl$/, /geo lvl/, /geography level/);
  const kCode = keyOf(first, /^hcpcs cd$/, /^hcpcs( code)?$/);
  const kPos = keyOf(first, /^place of srvc$/, /place of serv/);
  const kSrv = keyOf(first, /^tot srvcs$/, /total services/);
  const missing = [["geography level", kGeo], ["HCPCS code", kCode], ["place of service", kPos], ["total services", kSrv]].filter(([, k]) => !k).map(([n]) => n);
  if (missing.length) return { rows: [], problems: [`physician file: missing column(s) ${missing.join(", ")} (layout changed?)`], stats: { rows: rows.length } };
  const vol = new Map<string, number>();
  let considered = 0, notNumber = 0, national = 0;
  const wanted = new Set<string>([...Object.values(EM_SETS).flat().map(([c]) => c)]);
  const isEndo = (c: string) => { const n = /^\d{5}$/.test(c) ? +c : NaN; return ENDO_FAMILY_DEFS.some((f) => f.diag.includes(c) || (n >= f.ther[0] && n <= f.ther[1])); };
  for (const r of rows) {
    if (!/^national$/i.test(String(r[kGeo!] ?? "").trim())) continue;
    national++;
    if (String(r[kPos!] ?? "").trim().toUpperCase() !== "F") continue;
    const c = normCode(r[kCode!]);
    if (!wanted.has(c) && !isEndo(c)) continue;
    considered++;
    const v = numOf(r[kSrv!]);
    if (!Number.isFinite(v)) { notNumber++; continue; }
    vol.set(c, (vol.get(c) || 0) + v);
  }
  if (considered && notNumber / considered > 0.05) problems.push(`physician file: ${notNumber} of ${considered} total-services values are not numbers (column shifted?)`);
  if (!rel.year) problems.push("physician file: data year unknown (file name not recognized)");
  const out: LevelBenchRow[] = [];
  const base = { source: SOURCE_PHYS, year: rel.year || 0, scope: "national" as const, source_url: rel.sourceUrl ?? null, dataset_id: rel.datasetId ?? null };
  for (const [line, set] of Object.entries(EM_SETS)) {
    const total = set.reduce((s, [c]) => s + (vol.get(c) || 0), 0);
    const absent = set.filter(([c]) => !(vol.get(c)! > 0)).map(([c]) => c);
    if (!(total > 0) || absent.length) { problems.push(`physician file: ${line} has no national facility volume for ${absent.join(", ") || "any level"}`); continue; }
    for (const [c, l] of set) out.push({ ...base, service_line: line, level_code: c, level_label: l, volume: vol.get(c)!, share: vol.get(c)! / total });
  }
  for (const f of ENDO_FAMILY_DEFS) {
    let d = 0, t = 0;
    for (const [c, v] of vol) { const n = +c; if (f.diag.includes(c)) d += v; else if (n >= f.ther[0] && n <= f.ther[1]) t += v; }
    if (!(d + t > 0)) continue;   // a family with no volume is simply not benchmarked
    out.push({ ...base, service_line: `ENDO_${f.key}`, level_code: "DIAG", level_label: "Diagnostic", volume: d, share: d / (d + t) });
    out.push({ ...base, service_line: `ENDO_${f.key}`, level_code: "THER", level_label: "Therapeutic", volume: t, share: t / (d + t) });
  }
  return { rows: out, problems, stats: { rows: rows.length, national, considered, codes: vol.size } };
}

/** Surgical APC family from an APC description: "Level 2 Musculoskeletal Procedures" -> { level 2, family }. */
export function apcFamilyOf(apc: string, desc: string): { level: number; family: string; label: string } | null {
  const n = +apc;
  if (!/^\d{4}$/.test(apc) || n < 5051 || n > 5504) return null;          // procedure APCs (skin through eye)
  const m = String(desc || "").trim().match(/^level\s+(\d{1,2})\s+(.+)$/i);
  if (!m) return null;
  const label = m[2].replace(/\s*\/\s*/g, "/").replace(/\s+/g, " ").trim();
  if (/blood product|radiation|imaging|drug/i.test(label)) return null;
  return { level: +m[1], family: label.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, ""), label };
}

/**
 * Surgical APC level shares (by family) and the HCPCS to APC map, from the
 * national rows of the outpatient hospital dataset. That dataset reports
 * comprehensive APCs only, so a family's lower levels that are not
 * comprehensive APCs are absent; the shares are within the levels it reports,
 * and the facility side is measured on the same APCs.
 */
export function buildApcBenchmarks(rows: Record<string, any>[], rel: { year: number | null; sourceUrl?: string | null; datasetId?: string | null }, min: { families: number; mapped: number } = { families: 5, mapped: 200 }): { benchmarks: LevelBenchRow[]; map: ApcMapRow[]; problems: string[]; stats: Record<string, any> } {
  const problems: string[] = [];
  const first = rows[0] || {};
  const kGeo = keyOf(first, /^rndrng prvdr geo lvl$/, /geo lvl/);
  const kLvl = keyOf(first, /^srvc lvl$/, /service level/);
  const kApc = keyOf(first, /^apc cd$/, /^apc( code)?$/);
  const kDesc = keyOf(first, /^apc desc$/, /apc desc/);
  const kCode = keyOf(first, /^hcpcs cd$/, /^hcpcs( code)?$/);
  const kSrv = keyOf(first, /^capc srvcs$/, /srvcs$/, /services/);
  const missing = [["geography level", kGeo], ["APC code", kApc], ["APC description", kDesc], ["HCPCS code", kCode], ["services", kSrv]].filter(([, k]) => !k).map(([n]) => n);
  if (missing.length) return { benchmarks: [], map: [], problems: [`outpatient file: missing column(s) ${missing.join(", ")} (layout changed?)`], stats: { rows: rows.length } };
  const fam = new Map<string, { label: string; levels: Map<string, { level: number; desc: string; vol: number }> }>();
  const hcpcsRows: { h: string; apc: string }[] = [];
  let apcRows = 0, notNumber = 0, badApc = 0, national = 0;
  for (const r of rows) {
    if (!/^national$/i.test(String(r[kGeo!] ?? "").trim())) continue;
    national++;
    const apc = String(r[kApc!] ?? "").trim();
    const h = normCode(r[kCode!]);
    const lvl = kLvl ? String(r[kLvl] ?? "").trim().toUpperCase() : (h ? "APC-HCPCS" : "APC");
    if (!/^\d{4}$/.test(apc)) { badApc++; continue; }
    if (lvl === "APC" || (!h && lvl !== "APC-HCPCS")) {
      apcRows++;
      const v = numOf(r[kSrv!]);
      if (!Number.isFinite(v)) { notNumber++; continue; }
      const f = apcFamilyOf(apc, String(r[kDesc!] ?? ""));
      if (!f) continue;
      const g = fam.get(f.family) || { label: f.label, levels: new Map() };
      const prev = g.levels.get(apc);
      g.levels.set(apc, { level: f.level, desc: String(r[kDesc!] ?? ""), vol: (prev?.vol || 0) + v });
      fam.set(f.family, g);
    } else if (h) hcpcsRows.push({ h, apc });
  }
  if (national && badApc / national > 0.05) problems.push(`outpatient file: ${badApc} of ${national} APC codes are not 4-digit APCs (column shifted?)`);
  if (apcRows && notNumber / apcRows > 0.05) problems.push(`outpatient file: ${notNumber} of ${apcRows} APC service counts are not numbers (column shifted?)`);
  if (!rel.year) problems.push("outpatient file: data year unknown (file name not recognized)");
  const base = { source: SOURCE_OPPS, year: rel.year || 0, scope: "national" as const, source_url: rel.sourceUrl ?? null, dataset_id: rel.datasetId ?? null };
  const benchmarks: LevelBenchRow[] = [];
  const apcFamily = new Map<string, { family: string; label: string; level: number; desc: string }>();
  for (const [key, g] of fam) {
    const lv = [...g.levels.entries()].filter(([, x]) => x.vol > 0).sort((a, b) => a[1].level - b[1].level || a[0].localeCompare(b[0]));
    if (lv.length < 2) continue;    // one reported level is not a distribution
    const total = lv.reduce((s, [, x]) => s + x.vol, 0);
    for (const [apc, x] of lv) {
      benchmarks.push({ ...base, service_line: `APC_${key}`, level_code: apc, level_label: `Level ${x.level} (APC ${apc})`, volume: x.vol, share: x.vol / total });
      apcFamily.set(apc, { family: key, label: g.label, level: x.level, desc: x.desc });
    }
  }
  const seen = new Set<string>();
  const map: ApcMapRow[] = [];
  for (const { h, apc } of hcpcsRows) {
    const f = apcFamily.get(apc);
    if (!f || seen.has(h)) continue;
    seen.add(h);
    map.push({ hcpcs: h, apc, apc_desc: f.desc || null, family: f.family, family_label: f.label, level_no: f.level, year: rel.year || 0, source: SOURCE_OPPS });
  }
  const families = new Set(benchmarks.map((b) => b.service_line)).size;
  if (families < min.families) problems.push(`outpatient file: only ${families} surgical APC families with two or more levels (expected at least ${min.families})`);
  if (map.length < min.mapped) problems.push(`outpatient file: only ${map.length} HCPCS mapped to a surgical APC level (expected at least ${min.mapped})`);
  return { benchmarks, map, problems, stats: { rows: rows.length, national, apcRows, families, mapped: map.length } };
}

export const LEVEL_MIN_ROWS = { physician: 1000, outpatient: 300 };

// ══════════════════════════════════════════════════════════════
// 2. CLIA waived tests
// ══════════════════════════════════════════════════════════════
export interface CliaRow { hcpcs: string; qw_required: boolean; tests: number; test_names: string | null }
export const CLIA_MIN_CODES = 40;
/** Lab codes that can carry QW: 8xxxx CPT, PLA 0xxxU, G0xxx. */
export const isLabCode = (c: string) => /^8\d{4}$/.test(c) || /^0\d{3}U$/.test(c) || /^G0\d{3}$/.test(c);
const CLIA_TOKEN = /(?<![0-9A-Z])(8\d{4}|0\d{3}U|G0\d{3})(?:[\s-]?(QW))?(?![0-9A-Z])/g;

function addClia(acc: Map<string, CliaRow & { names: Set<string> }>, code: string, qw: boolean, name: string) {
  const r = acc.get(code) || { hcpcs: code, qw_required: false, tests: 0, test_names: null, names: new Set<string>() };
  r.qw_required = r.qw_required || qw;
  r.tests++;
  const n = name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (n && r.names.size < 5) r.names.add(n);
  acc.set(code, r);
}
function finishClia(acc: Map<string, CliaRow & { names: Set<string> }>): CliaRow[] {
  return [...acc.values()].map(({ names, ...r }) => ({ ...r, test_names: names.size ? [...names].join("; ") : null })).sort((a, b) => a.hcpcs.localeCompare(b.hcpcs));
}

/**
 * The waived-test table as text (from the CMS PDF). A code written with QW
 * ("87880QW") requires the modifier; a code that appears only without it (the
 * list's "do not require QW" exceptions such as 81002) is waived but QW-exempt.
 */
export function parseCliaText(text: string): CliaRow[] {
  const acc = new Map<string, CliaRow & { names: Set<string> }>();
  for (const line of String(text || "").split(/\r?\n/)) {
    const hits = [...line.matchAll(CLIA_TOKEN)];
    hits.forEach((m, i) => {
      const end = (m.index ?? 0) + m[0].length;
      const next = i + 1 < hits.length ? hits[i + 1].index ?? line.length : line.length;
      addClia(acc, m[1], !!m[2], line.slice(end, next).replace(/^[\s,;:]+/, ""));
    });
  }
  return finishClia(acc);
}

/** The waived-test table as a spreadsheet: code column found by name; QW from the code cell ("87880QW") or a modifier column. */
export function parseCliaGrid(grid: Grid): { rows: CliaRow[]; badCodes: number; seen: number } {
  const hi = findHeaderRow(grid, [[/\bcpt\b/, /\bhcpcs\b/, /^code/, /codes?$/]]);
  if (hi < 0) return { rows: [], badCodes: 0, seen: 0 };
  const h = grid[hi];
  const ic = colOf(h, /\bcpt\b/, /\bhcpcs\b/, /^code/, /codes?$/);
  const im = colOf(h, /modifier/);
  const it = colOf(h, /test name/, /^test/, /description/);
  const acc = new Map<string, CliaRow & { names: Set<string> }>();
  let bad = 0, seen = 0;
  for (const r of grid.slice(hi + 1)) {
    const raw = String(r[ic] ?? "").toUpperCase();
    if (!raw.trim()) continue;
    seen++;
    const toks = [...raw.matchAll(CLIA_TOKEN)];
    if (!toks.length) { bad++; continue; }
    const modQw = im >= 0 && /QW/.test(String(r[im] ?? "").toUpperCase());
    for (const m of toks) addClia(acc, m[1], !!m[2] || modQw, it >= 0 ? String(r[it] ?? "") : "");
  }
  return { rows: finishClia(acc), badCodes: bad, seen };
}

export function cliaProblems(rows: CliaRow[], o: { badCodes?: number; seen?: number; min?: number } = {}): string[] {
  const p: string[] = [];
  const min = o.min ?? CLIA_MIN_CODES;
  if (!rows.length) return ["no waived-test codes found (layout changed, or the PDF text could not be read; upload the list as .xlsx or .csv)"];
  if (rows.length < min) p.push(`only ${rows.length} waived-test codes parsed (expected at least ${min}); likely a layout change`);
  const qw = rows.filter((r) => r.qw_required).length;
  if (qw / rows.length < 0.6) p.push(`only ${qw} of ${rows.length} codes carry QW (expected most of the list); the code column is likely misread`);
  const nonLab = rows.filter((r) => !isLabCode(r.hcpcs)).length;
  if (nonLab) p.push(`${nonLab} parsed codes are not laboratory codes`);
  if (o.seen && (o.badCodes || 0) / o.seen > 0.1) p.push(`${o.badCodes} of ${o.seen} code cells are not CPT / HCPCS codes (column shifted?)`);
  return p;
}

// ══════════════════════════════════════════════════════════════
// 3. Lab NCDs (ICD-10 code lists)
// ══════════════════════════════════════════════════════════════
export type IcdList = "covered" | "non_covered";
export interface LabNcd { id: string; title: string; hcpcs: string[]; icd: { list: IcdList; from: string; to: string | null }[] }
export interface LabNcdParsed { ncds: LabNcd[]; badIcd: number; badHcpcs: number; seen: number }
export const LAB_NCD_MIN = { ncds: 15, hcpcs: 40, icd: 1000 };

const NCD_HEAD = /^\s*(?:NCD\s*)?((?:19\d|210)\.\d{1,2})\s*[-–:]?\s+([A-Za-z(].{2,140}?)\s*(?:\.{3,}\s*\d+)?\s*$/;
const ICD_RE = /[A-Z]\d[0-9A-Z](?:\.[0-9A-Z]{1,4})?/;
const ICD_TOKEN = new RegExp(`(?<![0-9A-Z.])(${ICD_RE.source})(?:\\s*[-–]\\s*(${ICD_RE.source}))?(?![0-9A-Z])`, "g");
const ICD_FULL = new RegExp(`^(${ICD_RE.source})$`);
const HCPCS_LINE = /^\s*(\d{4}[0-9A-Z]|[A-V]\d{4})\b/;
const isHcpcs = (c: string) => /^(\d{4}[0-9A-Z]|[A-V]\d{4})$/.test(c);

function ncdGet(m: Map<string, LabNcd>, id: string, title = ""): LabNcd {
  let n = m.get(id);
  if (!n) { n = { id, title: title.trim(), hcpcs: [], icd: [] }; m.set(id, n); }
  else if (title && (!n.title || n.title.length < title.trim().length)) n.title = title.trim();
  return n;
}
function listOfHeading(s: string): IcdList | null {
  const t = s.toLowerCase();
  if (!/icd/.test(t) || !/code/.test(t)) return null;
  if (/(do not|does not|not) support|non-?covered|not covered|denied|never covered|non-?supported/.test(t)) return "non_covered";
  return "covered";
}
function finishNcd(m: Map<string, LabNcd>): LabNcd[] {
  const out: LabNcd[] = [];
  for (const n of m.values()) {
    n.hcpcs = [...new Set(n.hcpcs)].sort();
    const seen = new Set<string>();
    n.icd = n.icd.filter((x) => { const k = `${x.list}|${x.from}|${x.to ?? ""}`; if (seen.has(k)) return false; seen.add(k); return true; });
    if (n.hcpcs.length || n.icd.length) out.push(n);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

/**
 * The NCD coding policy manual as text (from the CMS PDF in the quarterly zip).
 * Each NCD section ("190.15 Blood Counts") lists "HCPCS Codes", "ICD-10-CM
 * Codes Covered by Medicare Program" and, for some, "ICD-10-CM Codes That Do
 * Not Support Medical Necessity". Codes are read in the section they sit in;
 * a range "A00.0-A09.9" is kept as a range.
 */
export function parseLabNcdText(text: string): LabNcdParsed {
  const m = new Map<string, LabNcd>();
  let cur: LabNcd | null = null;
  let mode: "hcpcs" | IcdList | null = null;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const h = line.match(NCD_HEAD);
    if (h && !/^\d/.test(h[2])) { cur = ncdGet(m, h[1], h[2].replace(/\.{2,}.*$/, "")); mode = null; continue; }
    if (/hcpcs\s+codes?/i.test(line) && line.length < 80) { mode = "hcpcs"; continue; }
    const lh = line.length < 120 ? listOfHeading(line) : null;
    if (lh) { mode = lh; continue; }
    if (!cur || !mode) continue;
    if (mode === "hcpcs") {
      const c = line.match(HCPCS_LINE);
      if (c) cur.hcpcs.push(normCode(c[1]));
      continue;
    }
    // ICD lines: a code (or range) at the start, plus any further dotted codes on the line (two-column layouts).
    let any = false;
    for (const t of line.matchAll(ICD_TOKEN)) {
      const atStart = (t.index ?? 0) === 0;
      if (!atStart && !/\./.test(t[1])) continue;
      any = true;
      cur.icd.push({ list: mode, from: normIcd(t[1]), to: t[2] ? normIcd(t[2]) : null });
    }
    void any;
  }
  return { ncds: finishNcd(m), badIcd: 0, badHcpcs: 0, seen: 0 };
}

/**
 * The code list as spreadsheet tables: a header row naming the NCD and the code
 * column(s) is found by name. Rows carry an NCD number and either a HCPCS code
 * or an ICD-10-CM code (or range); the list (covered / does not support) comes
 * from a list / indicator column or the sheet name, default covered.
 */
export function parseLabNcdGrids(tables: SheetTable[]): LabNcdParsed {
  const m = new Map<string, LabNcd>();
  let badIcd = 0, badHcpcs = 0, seen = 0;
  for (const t of tables) {
    const hi = findHeaderRow(t.rows, [[/\bncd\b/], [/\bicd/, /diagnos/, /\bhcpcs\b/, /\bcpt\b/]]);
    if (hi < 0) continue;
    const h = t.rows[hi];
    const iN = colOf(h, /^ncd( number| no| id| #)?$/, /\bncd\b(?!.*(title|name|desc))/);
    const iT = colOf(h, /ncd (title|name)/, /^title$/, /^name$/);
    const iH = colOf(h, /\bhcpcs\b/, /\bcpt\b/);
    const iI = colOf(h, /\bicd.*\b(from|start|begin|low)\b/, /^icd ?10( cm)?( code)?$/, /\bicd\b(?!.*(desc|to|end|through|high))/, /diagnosis code/);
    const iTo = colOf(h, /\bicd.*\b(to|end|through|high)\b/);
    const iL = colOf(h, /non ?covered|covered|coverage|support|^list|indicator|^type|category|status/);
    const sheetList: IcdList | null = /non.?cov|not.?support|denied/i.test(t.name) ? "non_covered" : /cover/i.test(t.name) ? "covered" : null;
    const sheetNcd = (t.name.match(/(19\d|210)\.\d{1,2}/) || [])[0] || null;
    for (const r of t.rows.slice(hi + 1)) {
      const ncd = (String(iN >= 0 ? r[iN] ?? "" : "").match(/(19\d|210)\.\d{1,2}/) || [])[0] || sheetNcd;
      if (!ncd) continue;
      const n = ncdGet(m, ncd, iT >= 0 ? String(r[iT] ?? "") : "");
      if (iH >= 0 && String(r[iH] ?? "").trim()) {
        seen++;
        const c = normCode(r[iH]);
        if (isHcpcs(c)) n.hcpcs.push(c); else badHcpcs++;
      }
      if (iI >= 0 && String(r[iI] ?? "").trim()) {
        seen++;
        const raw = String(r[iI]).trim().toUpperCase();
        const rng = raw.split(/\s*[-–]\s*/);
        const from = rng[0], to = iTo >= 0 && String(r[iTo] ?? "").trim() ? String(r[iTo]).trim().toUpperCase() : (rng[1] || null);
        if (!ICD_FULL.test(from) && !/^[A-Z]\d[0-9A-Z]{1,5}$/.test(from)) { badIcd++; continue; }
        const lv = iL >= 0 ? String(r[iL] ?? "") : "";
        const list: IcdList = lv ? (/non|not|denied|never|n\b|^no$/i.test(lv) ? "non_covered" : "covered") : (sheetList || "covered");
        n.icd.push({ list, from: normIcd(from), to: to ? normIcd(to) : null });
      }
    }
  }
  return { ncds: finishNcd(m), badIcd, badHcpcs, seen };
}

export function labNcdProblems(p: LabNcdParsed, min = LAB_NCD_MIN): string[] {
  const out: string[] = [];
  const withH = p.ncds.filter((n) => n.hcpcs.length);
  const hcpcs = withH.reduce((s, n) => s + n.hcpcs.length, 0);
  const icd = p.ncds.reduce((s, n) => s + n.icd.length, 0);
  if (!p.ncds.length) return ["no NCD sections found (layout changed, or the PDF text could not be read; upload the code list as .xlsx or .csv)"];
  if (withH.length < min.ncds) out.push(`only ${withH.length} NCDs with HCPCS codes parsed (expected at least ${min.ncds})`);
  if (hcpcs < min.hcpcs) out.push(`only ${hcpcs} NCD HCPCS codes parsed (expected at least ${min.hcpcs})`);
  if (icd < min.icd) out.push(`only ${icd} ICD-10-CM entries parsed (expected at least ${min.icd})`);
  const noList = withH.filter((n) => !n.icd.length).map((n) => n.id);
  if (withH.length && noList.length / withH.length > 0.2) out.push(`${noList.length} NCDs have HCPCS codes but no ICD-10-CM list (${noList.slice(0, 6).join(", ")})`);
  const badH = p.ncds.flatMap((n) => n.hcpcs).filter((c) => !isHcpcs(c)).length;
  if (badH) out.push(`${badH} NCD HCPCS values are not HCPCS codes`);
  if (p.seen && (p.badIcd + p.badHcpcs) / p.seen > 0.05) out.push(`${p.badIcd + p.badHcpcs} of ${p.seen} code cells are not ICD-10-CM / HCPCS codes (column shifted?)`);
  return out;
}

// ══════════════════════════════════════════════════════════════
// PDF text (no library: Flate streams + text operators)
// ══════════════════════════════════════════════════════════════
function pdfLiteral(s: string, i: number): { str: string; end: number } {
  let depth = 1, out = "";
  i++;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (ch === "\\") {
      const n = s[i + 1];
      if (n === "n") { out += "\n"; i += 2; continue; }
      if (n === "r") { out += "\r"; i += 2; continue; }
      if (n === "t") { out += "\t"; i += 2; continue; }
      if (n === "b" || n === "f") { i += 2; continue; }
      if (n === "\r" || n === "\n") { i += 2; if (n === "\r" && s[i] === "\n") i++; continue; }
      if (/[0-7]/.test(n)) { let o = ""; let j = i + 1; while (j < s.length && o.length < 3 && /[0-7]/.test(s[j])) o += s[j++]; out += String.fromCharCode(parseInt(o, 8)); i = j; continue; }
      out += n; i += 2; continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") { depth--; if (depth === 0) break; }
    out += ch; i++;
  }
  return { str: out, end: i + 1 };
}
function pdfHex(h: string): string {
  const x = h.replace(/[^0-9a-f]/gi, "");
  const bytes: number[] = [];
  for (let i = 0; i < x.length; i += 2) bytes.push(parseInt((x[i] + (x[i + 1] || "0")), 16));
  // Two-byte text (UTF-16BE with a zero high byte) vs single-byte text.
  if (bytes.length >= 2 && bytes.length % 2 === 0 && bytes.filter((_, i) => i % 2 === 0).every((b) => b === 0)) return bytes.filter((_, i) => i % 2 === 1).map((b) => String.fromCharCode(b)).join("");
  return bytes.map((b) => String.fromCharCode(b)).join("");
}
/** Text from one content stream: Tj / TJ / ' / " with line breaks on Td / TD / T* / Tm moves. */
export function pdfContentText(s: string): string {
  let out = "";
  const ops: any[] = [];
  let lastY: number | null = null;
  let i = 0;
  const nl = () => { if (out && !out.endsWith("\n")) out += "\n"; };
  while (i < s.length) {
    const ch = s[i];
    if (ch === "(") { const r = pdfLiteral(s, i); ops.push({ s: r.str }); i = r.end; continue; }
    if (ch === "<" && s[i + 1] !== "<") { const e = s.indexOf(">", i); ops.push({ s: pdfHex(s.slice(i + 1, e < 0 ? s.length : e)) }); i = e < 0 ? s.length : e + 1; continue; }
    if (ch === "<" || ch === ">") { i += 2; continue; }
    if (ch === "[") { ops.push({ arr: [] }); i++; continue; }
    if (ch === "]") {
      const items: any[] = [];
      while (ops.length && !(ops[ops.length - 1] && ops[ops.length - 1].arr && !ops[ops.length - 1].closed)) items.unshift(ops.pop());
      const a = ops.pop();
      if (a) { a.arr = items; a.closed = true; ops.push(a); }
      i++; continue;
    }
    if (ch === "%") { while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    let j = i;
    while (j < s.length && !/[\s()<>\[\]\/%]/.test(s[j])) j++;
    if (ch === "/") { j = i + 1; while (j < s.length && !/[\s()<>\[\]\/%]/.test(s[j])) j++; ops.push({ name: s.slice(i, j) }); i = j; continue; }
    const tok = s.slice(i, j);
    i = j;
    if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(tok)) { ops.push({ n: +tok }); continue; }
    const nums = ops.filter((o) => typeof o?.n === "number").map((o) => o.n);
    switch (tok) {
      case "Tj": case "'": case "\"": {
        if (tok !== "Tj") nl();
        const last = [...ops].reverse().find((o) => typeof o?.s === "string");
        if (last) out += last.s;
        break;
      }
      case "TJ": {
        const a = [...ops].reverse().find((o) => o?.arr);
        if (a) for (const it of a.arr) { if (typeof it?.s === "string") out += it.s; else if (typeof it?.n === "number" && it.n < -180) out += " "; }
        break;
      }
      case "Td": case "TD": { const ty = nums[nums.length - 1] ?? 0, tx = nums[nums.length - 2] ?? 0; if (Math.abs(ty) > 0.5) nl(); else if (tx > 0.5) out += " "; break; }
      case "T*": nl(); break;
      case "Tm": { const y = nums[nums.length - 1]; if (lastY == null || Math.abs((y ?? 0) - lastY) > 0.5) nl(); else out += " "; lastY = y ?? null; break; }
      case "ET": out += " "; break;
      default: break;
    }
    ops.length = 0;
  }
  return out;
}

/** Plain text of a PDF (best effort: Flate-compressed or raw content streams; fonts with custom encodings may not decode). */
export async function pdfText(buf: Uint8Array): Promise<string> {
  const zlib: any = await import("zlib");
  const b = Buffer.from(buf);
  const s = b.toString("latin1");
  const parts: string[] = [];
  let pos = 0;
  for (;;) {
    const k = s.indexOf("stream", pos);
    if (k < 0) break;
    if (s.slice(k - 3, k) === "end") { pos = k + 6; continue; }
    let start = k + 6;
    if (s[start] === "\r") start++;
    if (s[start] === "\n") start++;
    const end = s.indexOf("endstream", start);
    if (end < 0) break;
    const dictStart = s.lastIndexOf("obj", k);
    const dict = s.slice(dictStart < 0 ? Math.max(0, k - 400) : dictStart, k);
    pos = end + 9;
    if (/\/Subtype\s*\/Image|\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/.test(dict)) continue;
    let data = b.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      try { data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { continue; }
    } else if (/\/Filter/.test(dict)) continue;
    const txt = data.toString("latin1");
    if (!/\bBT\b/.test(txt) || !/T[jJ]/.test(txt)) continue;
    parts.push(pdfContentText(txt));
  }
  return parts.join("\n").replace(/[ \t]+\n/g, "\n");
}
export const isPdf = (b: Uint8Array) => b.length > 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;   // %PDF
export const isZip = (b: Uint8Array) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b;

// ══════════════════════════════════════════════════════════════
// cms.gov file resolution
// ══════════════════════════════════════════════════════════════
export const CLIA_LANDING = "https://www.cms.gov/medicare/quality/clinical-laboratory-improvement-amendments/categorization-tests";
export const CLIA_FALLBACK_URLS = [
  "https://www.cms.gov/regulations-and-guidance/legislation/clia/downloads/waivetbl.pdf",
  "https://www.cms.gov/Regulations-and-Guidance/Legislation/CLIA/Downloads/waivetbl.pdf",
];
export const LAB_NCD_LANDING = "https://www.cms.gov/medicare/coverage/determination-process/basics/lab-ncds-icd-10";

/** Absolute download links on a CMS page (unwrapping the "?file=" license interstitial). */
export function cmsLinks(html: string, ext: RegExp): { url: string; text: string }[] {
  const out: { url: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const m of String(html).matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let u = m[1].replace(/&amp;/g, "&");
    const f = u.match(/[?&]file=([^&]+)/);
    if (f) u = decodeURIComponent(f[1]);
    if (!ext.test(u.split("?")[0])) continue;
    const abs = u.startsWith("http") ? u : `https://www.cms.gov${u.startsWith("/") ? "" : "/"}${u}`;
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push({ url: abs, text: m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() });
  }
  return out;
}
/** year*100 + month from "january-2027", "2027-january", "Jan 2027", "2027q1"; 0 when none. */
export function releaseRank(s: string): number {
  const t = String(s || "").toLowerCase();
  let m = t.match(/(january|february|march|april|may|june|july|august|september|october|november|december)[^a-z0-9]{0,3}(20\d\d)/);
  if (m) return +m[2] * 100 + MONTHS.indexOf(m[1]) + 1;
  m = t.match(/(20\d\d)[^a-z0-9]{0,3}(january|february|march|april|may|june|july|august|september|october|november|december)/);
  if (m) return +m[1] * 100 + MONTHS.indexOf(m[2]) + 1;
  m = t.match(/(20\d\d)\s*q([1-4])/) || t.match(/q([1-4])\s*(20\d\d)/);
  if (m) { const y = +(m[1].length === 4 ? m[1] : m[2]), q = +(m[1].length === 4 ? m[2] : m[1]); return y * 100 + (q - 1) * 3 + 1; }
  m = t.match(/(20\d\d)/);
  return m ? +m[1] * 100 : 0;
}
/** "January 2027" from a rank. */
export function rankLabel(rank: number): string | null {
  if (!rank) return null;
  const y = Math.floor(rank / 100), mo = rank % 100;
  return mo ? `${cap(MONTHS[mo - 1])} ${y}` : String(y);
}

async function fetchBuf(url: string, f: Fetcher): Promise<{ buf: Uint8Array; lastModified: string | null } | null> {
  try {
    const r = await f(url, { headers: { "User-Agent": UA }, redirect: "follow" });
    if (!r.ok) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length < 64) return null;
    // An HTML page (soft 404 or license interstitial) is not the file.
    const head = Buffer.from(buf.subarray(0, 64)).toString("latin1").toLowerCase();
    if (/<!doctype html|<html/.test(head)) return null;
    return { buf, lastModified: r.headers?.get?.("last-modified") ?? null };
  } catch { return null; }
}
async function pageHtml(url: string, f: Fetcher): Promise<string> {
  try { const r = await f(url, { headers: { "User-Agent": UA } }); return r.ok ? await r.text() : ""; } catch { return ""; }
}

/** Newest CLIA waived-test list: a spreadsheet link on the CLIA page if there is one, else the PDF. */
export async function downloadCliaList(o: { url?: string | null; landing?: string } = {}, f: Fetcher = defaultFetch): Promise<{ buf: Uint8Array; url: string; lastModified: string | null }> {
  const tried: string[] = [];
  const cands: string[] = [];
  if (o.url) cands.push(o.url);
  else {
    const html = await pageHtml(o.landing || CLIA_LANDING, f);
    const links = cmsLinks(html, /\.(xlsx|xls|csv|pdf|zip)$/i).filter((l) => /waive/i.test(l.url + " " + l.text));
    links.sort((a, b) => (/\.(xlsx|csv)$/i.test(b.url) ? 1 : 0) - (/\.(xlsx|csv)$/i.test(a.url) ? 1 : 0) || releaseRank(b.url + " " + b.text) - releaseRank(a.url + " " + a.text));
    cands.push(...links.map((l) => l.url), ...CLIA_FALLBACK_URLS);
  }
  for (const u of cands) {
    tried.push(u);
    const r = await fetchBuf(u, f);
    if (r) return { ...r, url: u };
  }
  throw new Error(`no CLIA waived-test list could be downloaded (tried ${tried.join(", ")})`);
}

/** Newest Lab NCD code-list zip from the Lab NCDs page, else the quarter-named candidates. */
export async function downloadLabNcdZip(o: { url?: string | null; landing?: string; now?: Date } = {}, f: Fetcher = defaultFetch): Promise<{ buf: Uint8Array; url: string; label: string | null }> {
  const tried: string[] = [];
  let cands: { url: string; rank: number }[] = [];
  if (o.url) cands = [{ url: o.url, rank: releaseRank(o.url) }];
  else {
    const html = await pageHtml(o.landing || LAB_NCD_LANDING, f);
    cands = cmsLinks(html, /\.zip$/i).map((l) => ({ url: l.url, rank: releaseRank(l.url) || releaseRank(l.text) })).sort((a, b) => b.rank - a.rank);
    // Quarter-named guesses (newest quarter first) when the page cannot be read.
    const now = o.now || new Date();
    for (let k = 0; k < 4; k++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3 - k * 3 + 3, 1));
      const mo = MONTHS[d.getUTCMonth()], y = d.getUTCFullYear();
      for (const slug of [`${mo}-${y}-lab-code-list.zip`, `${mo}-${y}-lab-ncd-code-list.zip`, `lab-code-list-${mo}-${y}.zip`, `${cap(mo)}-${y}.zip`]) cands.push({ url: `https://www.cms.gov/files/zip/${slug}`, rank: y * 100 + d.getUTCMonth() + 1 });
    }
  }
  for (const c of cands) {
    tried.push(c.url);
    const r = await fetchBuf(c.url, f);
    if (r && isZip(r.buf)) return { buf: r.buf, url: c.url, label: rankLabel(c.rank) };
  }
  throw new Error(`no Lab NCD code-list zip could be downloaded (tried ${tried.slice(0, 8).join(", ")}${tried.length > 8 ? ", ..." : ""})`);
}

/** Every table and every PDF's text inside a buffer (zip, xlsx, csv, pdf, txt). */
export async function readAnyFile(buf: Uint8Array, name: string, readSheets: ReadSheets): Promise<{ tables: SheetTable[]; texts: { name: string; text: string }[] }> {
  const tables: SheetTable[] = [], texts: { name: string; text: string }[] = [];
  const one = async (b: Uint8Array, n: string) => {
    if (isPdf(b) || /\.pdf$/i.test(n)) { try { texts.push({ name: n, text: await pdfText(b) }); } catch { /* unreadable PDF */ } return; }
    if (/\.(txt|rtf)$/i.test(n)) { texts.push({ name: n, text: Buffer.from(b).toString("latin1") }); return; }
    if (/\.(docx?|html?)$/i.test(n)) return;
    try { for (const s of await readSheets(b)) tables.push({ name: `${n}:${s.name}`, rows: s.rows }); } catch { /* not a sheet */ }
  };
  const isXlsx = isZip(buf) && Buffer.from(buf).includes(Buffer.from("[Content_Types].xml")) && Buffer.from(buf).includes(Buffer.from("xl/"));
  if (isZip(buf) && !isXlsx && !/\.xlsx$/i.test(name)) {
    const AdmZip: any = (await import("adm-zip" as any)).default;
    const zip = new AdmZip(Buffer.from(buf));
    for (const e of zip.getEntries()) {
      if (e.isDirectory) continue;
      const en = String(e.entryName);
      if (/readme|layout|record/i.test(en)) continue;
      const data: Uint8Array = e.getData();
      if (isZip(data) && /\.zip$/i.test(en)) { const inner = await readAnyFile(data, en, readSheets); tables.push(...inner.tables); texts.push(...inner.texts); continue; }
      await one(data, en);
    }
  } else await one(buf, name);
  return { tables, texts };
}

// ══════════════════════════════════════════════════════════════
// Storage
// ══════════════════════════════════════════════════════════════
const missingColumn = (e: any) => !!e && (e.code === "42703" || e.code === "PGRST204" || /column .* does not exist|could not find the .* column/i.test(e.message || ""));
const missingTable = (e: any) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message || ""));
const MIGRATION = "run supabase-reference-wave4-migration.sql";

export async function sourceRow(db: any, key: string, patch: Record<string, any>) {
  const now = new Date().toISOString();
  let { error } = await db.from("cms_reference_sources").upsert({ key, last_checked: now, ...patch }, { onConflict: "key" });
  if (error && missingColumn(error)) {
    const { source_url: _u, ...rest } = patch;
    ({ error } = await db.from("cms_reference_sources").upsert({ key, last_checked: now, ...rest }, { onConflict: "key" }));
  }
  if (error) console.warn(`[reference] cms_reference_sources ${key} not updated:`, error.message);
}

async function insertBatches(db: any, table: string, rows: any[], size = 1000): Promise<number> {
  let n = 0;
  for (let i = 0; i < rows.length; i += size) {
    const { error } = await db.from(table).insert(rows.slice(i, i + size));
    if (error) { const e: any = new Error(`${table} insert failed after ${n} rows: ${error.message}`); e.cause = error; throw e; }
    n += Math.min(size, rows.length - i);
  }
  return n;
}

export interface LoadResult {
  key: string;
  status: "loaded" | "failed";
  rows?: number;
  vintage?: string | null;
  sourceUrl?: string | null;
  problems?: string[];
  notes?: string[];
  detail?: Record<string, any>;
}

/** Replace level_benchmarks rows of one source + year. Falls back to the original columns when the wave 4 columns are missing. */
async function persistBenchmarks(db: any, rows: LevelBenchRow[], notes: string[]): Promise<number> {
  const groups = new Map<string, { source: string; year: number }>();
  for (const r of rows) groups.set(`${r.source}|${r.year}`, { source: r.source, year: r.year });
  for (const g of groups.values()) {
    const { error } = await db.from("level_benchmarks").delete().eq("source", g.source).eq("year", g.year);
    if (error) throw new Error(missingTable(error) ? "the level_benchmarks table is missing (run supabase-locality-levels-migration.sql)" : error.message);
  }
  try { return await insertBatches(db, "level_benchmarks", rows); }
  catch (e: any) {
    if (!missingColumn(e?.cause)) throw e;
    notes.push(`level_benchmarks stored without scope, label, volume and source columns: ${MIGRATION}`);
    return insertBatches(db, "level_benchmarks", rows.map(({ service_line, level_code, share, source, year }) => ({ service_line, level_code, share, source, year })));
  }
}

/**
 * Level distribution benchmarks: resolve both datasets, pull the national rows
 * from the data API (or use rows passed in, e.g. an uploaded CSV), build,
 * validate each part, and store each part that passes.
 */
export async function loadLevelBenchmarks(db: any, o: { fetcher?: Fetcher; physicianRows?: Record<string, any>[] | null; outpatientRows?: Record<string, any>[] | null; physicianYear?: number | null; outpatientYear?: number | null; only?: ("em" | "apc")[]; apcMin?: { families: number; mapped: number } } = {}): Promise<LoadResult> {
  const f = o.fetcher || defaultFetch;
  const want = (k: "em" | "apc") => !o.only || o.only.includes(k);
  const problems: string[] = [], notes: string[] = [], loaded: string[] = [];
  const detail: Record<string, any> = {};
  let rowsWritten = 0, srcUrl: string | null = null;
  let emYear: number | null = null, apcYear: number | null = null;

  if (want("em")) {
    try {
      let rows = o.physicianRows ?? null, rel: { year: number | null; sourceUrl: string | null; datasetId: string | null; file?: string | null };
      if (rows) rel = { year: o.physicianYear ?? null, sourceUrl: null, datasetId: null, file: "uploaded file" };
      else {
        const r = await resolveDataCmsRelease(DATA_CMS.physicianGeo, f);
        rows = await fetchDataCmsRows(r.uuid, { Rndrng_Prvdr_Geo_Lvl: "National", Place_Of_Srvc: "F" }, f);
        rel = { year: r.year, sourceUrl: r.apiUrl, datasetId: r.uuid, file: r.fileName };
        detail.physician = { uuid: r.uuid, resolvedBy: r.resolvedBy, file: r.fileName, year: r.year };
      }
      const b = buildEmBenchmarks(rows, rel);
      const p = [...b.problems];
      if ((b.stats.national ?? 0) < LEVEL_MIN_ROWS.physician && !o.physicianRows) p.push(`physician file: only ${b.stats.national ?? 0} national rows (expected at least ${LEVEL_MIN_ROWS.physician})`);
      if (o.physicianRows && (b.stats.considered ?? 0) < 15) p.push(`physician file: only ${b.stats.considered ?? 0} E/M, ED and endoscopy rows (expected the national facility rows for those codes)`);
      detail.physicianStats = b.stats;
      if (p.length) problems.push(...p);
      else {
        rowsWritten += await persistBenchmarks(db, b.rows, notes);
        loaded.push(`E/M, ED and endoscopy CY${rel.year}`);
        emYear = rel.year; srcUrl = rel.sourceUrl;
        detail.physicianLines = [...new Set(b.rows.map((x) => x.service_line))];
      }
    } catch (e: any) { problems.push(`physician file: ${e?.message || e}`); }
  }

  if (want("apc")) {
    try {
      let rows = o.outpatientRows ?? null, rel: { year: number | null; sourceUrl: string | null; datasetId: string | null };
      if (rows) rel = { year: o.outpatientYear ?? null, sourceUrl: null, datasetId: null };
      else {
        const r = await resolveDataCmsRelease(DATA_CMS.outpatientGeo, f);
        rows = await fetchDataCmsRows(r.uuid, { Rndrng_Prvdr_Geo_Lvl: "National" }, f);
        rel = { year: r.year, sourceUrl: r.apiUrl, datasetId: r.uuid };
        detail.outpatient = { uuid: r.uuid, resolvedBy: r.resolvedBy, file: r.fileName, year: r.year };
      }
      const b = buildApcBenchmarks(rows, rel, o.apcMin);
      const p = [...b.problems];
      if ((b.stats.national ?? 0) < LEVEL_MIN_ROWS.outpatient && !o.outpatientRows) p.push(`outpatient file: only ${b.stats.national ?? 0} national rows (expected at least ${LEVEL_MIN_ROWS.outpatient})`);
      detail.outpatientStats = b.stats;
      if (p.length) problems.push(...p);
      else {
        rowsWritten += await persistBenchmarks(db, b.benchmarks, notes);
        const { error: delErr } = await db.from("apc_hcpcs_map").delete().eq("year", rel.year);
        if (delErr) notes.push(missingTable(delErr) ? `HCPCS to APC map not stored: ${MIGRATION}` : `HCPCS to APC map not stored: ${delErr.message}`);
        else { await insertBatches(db, "apc_hcpcs_map", b.map); detail.apcMapped = b.map.length; }
        loaded.push(`surgical APC levels CY${rel.year}`);
        apcYear = rel.year; srcUrl = srcUrl || rel.sourceUrl;
      }
    } catch (e: any) { problems.push(`outpatient file: ${e?.message || e}`); }
  }

  const vintage = loaded.length ? `${loaded.join("; ")} (national)` : null;
  if (loaded.length) await sourceRow(db, "level_benchmarks", { vintage, source_url: srcUrl || DATA_CMS.physicianGeo.landing, status: problems.length ? "error" : "ok", row_count: rowsWritten, last_refreshed: new Date().toISOString(), last_error: problems.length ? `Partly loaded. ${problems.join("; ")}`.slice(0, 900) : (notes.join("; ") || null) });
  else await sourceRow(db, "level_benchmarks", { status: "error", last_error: problems.join("; ").slice(0, 900) });
  detail.years = { em: emYear, apc: apcYear };
  return { key: "level_benchmarks", status: loaded.length ? "loaded" : "failed", rows: rowsWritten, vintage, sourceUrl: srcUrl, problems, notes, detail };
}

/** "December 2023 (list dated December 5, 2023)" from the list text, else from the file date. */
export function cliaVintage(text: string, lastModified: string | null, url: string): string {
  const m = String(text || "").match(/(?:updated|revised|as of|effective)\s*:?\s*((january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+(20\d\d))/i);
  if (m) return `${cap(m[2].toLowerCase())} ${m[3]} (list dated ${m[1].replace(/\s+/g, " ")})`;
  const r = releaseRank(url);
  if (r && r % 100) return rankLabel(r)!;
  if (lastModified) { const d = new Date(lastModified); if (!isNaN(d.getTime())) return `${cap(MONTHS[d.getUTCMonth()])} ${d.getUTCFullYear()} (file date)`; }
  const d = new Date();
  return `${cap(MONTHS[d.getUTCMonth()])} ${d.getUTCFullYear()} (downloaded)`;
}

/** Parse a CLIA list buffer (pdf, xlsx, csv, zip). */
export async function parseCliaBuffer(buf: Uint8Array, name: string, readSheets: ReadSheets): Promise<{ rows: CliaRow[]; problems: string[]; text: string; form: "table" | "text" | "none" }> {
  const { tables, texts } = await readAnyFile(buf, name, readSheets);
  let best: { rows: CliaRow[]; badCodes: number; seen: number } | null = null;
  for (const t of tables) { const p = parseCliaGrid(t.rows); if (!best || p.rows.length > best.rows.length) best = p; }
  if (best && best.rows.length) return { rows: best.rows, problems: cliaProblems(best.rows, best), text: "", form: "table" };
  const text = texts.map((t) => t.text).join("\n");
  const rows = parseCliaText(text);
  return { rows, problems: cliaProblems(rows), text, form: text.trim() ? "text" : "none" };
}

export async function loadCliaWaived(db: any, o: { buf?: Uint8Array | null; fileName?: string | null; url?: string | null; readSheets: ReadSheets; fetcher?: Fetcher }): Promise<LoadResult> {
  try {
    let buf = o.buf ?? null, url: string | null = null, lastModified: string | null = null;
    if (!buf) { const d = await downloadCliaList({ url: o.url }, o.fetcher || defaultFetch); buf = d.buf; url = d.url; lastModified = d.lastModified; }
    const name = o.fileName || url || "waived-tests";
    const p = await parseCliaBuffer(buf, name, o.readSheets);
    if (p.problems.length) {
      await sourceRow(db, "clia_waived", { status: "error", last_error: p.problems.join("; ").slice(0, 900) });
      return { key: "clia_waived", status: "failed", problems: p.problems, sourceUrl: url, detail: { form: p.form, parsed: p.rows.length } };
    }
    const vintage = cliaVintage(p.text, lastModified, url || o.fileName || "");
    const { error: delErr } = await db.from("clia_waived_tests").delete().neq("hcpcs", "");
    if (delErr) throw new Error(missingTable(delErr) ? `the clia_waived_tests table is missing (${MIGRATION})` : delErr.message);
    const n = await insertBatches(db, "clia_waived_tests", p.rows.map((r) => ({ ...r, vintage, source_url: url || (o.fileName ? `upload:${o.fileName}` : null) })));
    await sourceRow(db, "clia_waived", { vintage, source_url: url || null, status: "ok", row_count: n, last_refreshed: new Date().toISOString(), last_error: null });
    return { key: "clia_waived", status: "loaded", rows: n, vintage, sourceUrl: url, detail: { form: p.form, qwRequired: p.rows.filter((r) => r.qw_required).length, exempt: p.rows.filter((r) => !r.qw_required).map((r) => r.hcpcs) } };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await sourceRow(db, "clia_waived", { status: "error", last_error: msg.slice(0, 900) });
    return { key: "clia_waived", status: "failed", problems: [msg] };
  }
}

/** Parse a Lab NCD buffer (zip with xlsx / csv / pdf, or one of those). Tables win over PDF text when they parse. */
export async function parseLabNcdBuffer(buf: Uint8Array, name: string, readSheets: ReadSheets, min = LAB_NCD_MIN): Promise<{ parsed: LabNcdParsed; problems: string[]; form: "table" | "text" | "none" }> {
  const { tables, texts } = await readAnyFile(buf, name, readSheets);
  const g = parseLabNcdGrids(tables);
  if (g.ncds.length) return { parsed: g, problems: labNcdProblems(g, min), form: "table" };
  // The coding policy manual, not the change report (which lists only this quarter's edits).
  const manual = texts.filter((t) => !/change\s*report|changes/i.test(t.name));
  const p = parseLabNcdText((manual.length ? manual : texts).map((t) => t.text).join("\n"));
  return { parsed: p, problems: labNcdProblems(p, min), form: texts.length ? "text" : "none" };
}

export async function loadLabNcd(db: any, o: { buf?: Uint8Array | null; fileName?: string | null; url?: string | null; readSheets: ReadSheets; fetcher?: Fetcher; min?: typeof LAB_NCD_MIN }): Promise<LoadResult> {
  try {
    let buf = o.buf ?? null, url: string | null = null, label: string | null = null;
    if (!buf) { const d = await downloadLabNcdZip({ url: o.url }, o.fetcher || defaultFetch); buf = d.buf; url = d.url; label = d.label; }
    const name = o.fileName || url || "lab-ncd.zip";
    const { parsed, problems, form } = await parseLabNcdBuffer(buf, name, o.readSheets, o.min);
    if (problems.length) {
      await sourceRow(db, "lab_ncd", { status: "error", last_error: problems.join("; ").slice(0, 900) });
      return { key: "lab_ncd", status: "failed", problems, sourceUrl: url, detail: { form, ncds: parsed.ncds.length } };
    }
    const vintage = label || rankLabel(releaseRank(name)) || cliaVintage("", null, "");
    const src = url || (o.fileName ? `upload:${o.fileName}` : null);
    // Replace all three tables (children first).
    for (const t of ["lab_ncd_icd10", "lab_ncd_hcpcs", "lab_ncd"]) {
      const { error } = await db.from(t).delete().neq("ncd_id", "");
      if (error) throw new Error(missingTable(error) ? `the ${t} table is missing (${MIGRATION})` : error.message);
    }
    await insertBatches(db, "lab_ncd", parsed.ncds.map((n) => ({ ncd_id: n.id, title: n.title || null, vintage, source_url: src })));
    const hRows = parsed.ncds.flatMap((n) => n.hcpcs.map((h) => ({ ncd_id: n.id, hcpcs: h })));
    await insertBatches(db, "lab_ncd_hcpcs", hRows);
    const iRows = parsed.ncds.flatMap((n) => n.icd.map((x) => ({ ncd_id: n.id, list: x.list, icd10_from: x.from, icd10_to: x.to })));
    await insertBatches(db, "lab_ncd_icd10", iRows, 2000);
    const total = parsed.ncds.length + hRows.length + iRows.length;
    await sourceRow(db, "lab_ncd", { vintage, source_url: url || null, status: "ok", row_count: iRows.length, last_refreshed: new Date().toISOString(), last_error: null });
    return { key: "lab_ncd", status: "loaded", rows: total, vintage, sourceUrl: url, detail: { form, ncds: parsed.ncds.length, hcpcs: hRows.length, icd10: iRows.length } };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await sourceRow(db, "lab_ncd", { status: "error", last_error: msg.slice(0, 900) });
    return { key: "lab_ncd", status: "failed", problems: [msg] };
  }
}
