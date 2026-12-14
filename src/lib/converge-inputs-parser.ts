import { detectLayout, parseTextTable } from "./text-table";
// ─── Converge intake parsers (step 1: imports) ───────────────
// Header-mapped CSV parsers for the three new de-identified inputs: the claims
// extract, the item master, and the GL/department list. Framework-free (browser
// + Node). Columns are matched loosely by header keyword so they tolerate what-
// ever the client's export calls them; tighten the hints when the spec firms up.

import { classifyHeaders, makeScrubber, type PhiReport } from "./phi-guard";

const numOrNull = (v: any): number | null => {
  if (v == null || v === "") return null;
  const n = parseFloat(String(v).replace(/[$,]/g, ""));
  return isNaN(n) ? null : n;
};
const clean = (v: any): string | null => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
const boolOf = (v: any): boolean | null => {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return null;
  if (["y", "yes", "true", "1", "active", "a"].includes(s)) return true;
  if (["n", "no", "false", "0", "inactive", "i"].includes(s)) return false;
  return null;
};

export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else { if (c === '"') q = true; else if (c === ",") { out.push(cur); cur = ""; } else cur += c; }
  }
  out.push(cur);
  return out;
}
const csvQuote = (h: string) => (/[",]/.test(h) ? `"${h.replace(/"/g, '""')}"` : h);
// `skip` = column indexes that must never be mapped (PHI columns, see phi-guard.ts).
function headerIndexer(headerLine: string, skip?: Set<number>) {
  const headers = splitCsvLine(headerLine).map((h) => h.toLowerCase().replace(/[\s_\-./]/g, ""));
  return (...hints: string[]) => { for (const h of hints) { const i = headers.findIndex((c, j) => !skip?.has(j) && c.includes(h)); if (i >= 0) return i; } return -1; };
}

export interface ParseMeta { rows: number; format: "csv"; note?: string; phi?: PhiReport; skipped?: number }

/** A CSV file as cells: header + data rows (blank lines dropped), each with its 1-based line number. */
export function csvTable(text: string): { headers: string[]; rows: string[][]; lineNos: number[] } {
  const all = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  // Text files from IT may be tab, pipe, semicolon or fixed-width instead of comma-delimited.
  const layout = detectLayout(all);
  if (layout !== "comma") {
    const tt = parseTextTable(text);
    const nonBlank = all.map((l, i) => (l.trim() ? i + 1 : 0)).filter(Boolean);
    return { headers: tt.fields, rows: tt.rows.map((r) => tt.fields.map((f) => r[f] ?? "")), lineNos: tt.rows.map((_, i) => nonBlank[i + 1] || i + 2) };
  }
  const rows: string[][] = []; const lineNos: number[] = [];
  let headers: string[] | null = null;
  all.forEach((l, i) => {
    if (!l.trim()) return;
    if (!headers) { headers = splitCsvLine(l); return; }
    rows.push(splitCsvLine(l)); lineNos.push(i + 1);
  });
  return { headers: headers || [], rows, lineNos };
}

/** A per-file row mapper: cells of one data row -> the record the import route stores. */
export interface CellMapper<R> { map: (cells: string[]) => R; keep: (r: R) => boolean; phi?: () => PhiReport }

export interface ClaimsExtractRow {
  claim_id: string | null; line_control: string | null; service_date: string | null; hcpcs: string | null;
  mod1: string | null; mod2: string | null; mod3: string | null; mod4: string | null;
  rev_code: string | null; units: number | null; dx_code: string | null; place_of_service: string | null;
  billed_amount: number | null; allowed_amount: number | null; paid_amount: number | null;
  contractual_adj: number | null; patient_resp: number | null;
  denial_code: string | null; rarc_code: string | null; cas_group: string | null; payer: string | null;
}
/** Row mapper for a claims extract with these headers (PHI columns never mapped, reference values scrubbed). */
export function claimsExtractMapper(headerCells: string[]): CellMapper<ClaimsExtractRow> {
  // PHI guardrail: identifier columns are excluded from mapping before any field
  // is read, so e.g. a "Date of Birth" column can never be picked up as the
  // service date, and the user is told which columns were left out.
  const { phi: removedColumns, phiIndexes } = classifyHeaders(headerCells);
  const scrubber = makeScrubber("REF");
  const idx = headerIndexer(headerCells.map(csvQuote).join(","), phiIndexes);
  const ix = {
    claim: idx("claimid", "claimnumber", "claimcontrol", "claim", "clm", "patientcontrol", "referencenumber", "refnumber"),
    line: idx("linecontrol", "linenumber", "lineid", "linenum", "svcline"),
    date: idx("servicedate", "dos", "dateofservice", "paiddate", "date"),
    hcpcs: idx("hcpcs", "cpt", "procedure", "code"),
    mod1: idx("modifier1", "mod1", "modifier"),
    mod2: idx("modifier2", "mod2"),
    mod3: idx("modifier3", "mod3"),
    mod4: idx("modifier4", "mod4"),
    rev: idx("revcode", "revenuecode", "rev"),
    units: idx("units", "unit", "qty"),
    dx: idx("diagnosis", "dxcode", "icd", "principaldx", "dx"),
    pos: idx("placeofservice", "pos"),
    billed: idx("billed", "charge", "submitted", "grosscharge"),
    allowed: idx("allowed", "allowable", "contracted"),
    paid: idx("paid", "payment", "paidamount"),
    contractual: idx("contractual", "contractadj", "coadjustment", "writeoff"),
    patresp: idx("patientresp", "patientresponsibility", "patientliability", "pramount", "pramt"),
    carc: idx("denial", "carc", "adjustmentreason", "reasoncode"),
    rarc: idx("rarc", "remark", "remittanceremark"),
    group: idx("casgroup", "group", "adjustmentgroup"),
    payer: idx("payer", "payor", "insurance", "plan"),
  };
  return {
    map(c) {
      const g = (j: number) => (j >= 0 ? clean(c[j]) : null);
      const n = (j: number) => numOrNull(j >= 0 ? c[j] : null);
      return {
        claim_id: scrubber.scrub(g(ix.claim)), line_control: scrubber.scrub(g(ix.line)), service_date: g(ix.date), hcpcs: g(ix.hcpcs),
        mod1: g(ix.mod1), mod2: g(ix.mod2), mod3: g(ix.mod3), mod4: g(ix.mod4),
        rev_code: g(ix.rev), units: n(ix.units), dx_code: g(ix.dx), place_of_service: g(ix.pos),
        billed_amount: n(ix.billed), allowed_amount: n(ix.allowed), paid_amount: n(ix.paid),
        contractual_adj: n(ix.contractual), patient_resp: n(ix.patresp),
        denial_code: g(ix.carc), rarc_code: g(ix.rarc), cas_group: g(ix.group), payer: g(ix.payer),
      };
    },
    keep: (r) => !!(r.claim_id || r.hcpcs),
    phi: () => ({ removedColumns, transformedValues: scrubber.count }),
  };
}
export function parseClaimsExtract(text: string): { rows: ClaimsExtractRow[]; meta: ParseMeta } {
  const t = csvTable(text);
  if (!t.rows.length) return { rows: [], meta: { rows: 0, format: "csv", note: "empty" } };
  const m = claimsExtractMapper(t.headers);
  const all = t.rows.map(m.map);
  const rows = all.filter(m.keep);
  return { rows, meta: { rows: rows.length, format: "csv", phi: m.phi!(), skipped: all.length - rows.length } };
}

export interface ItemMasterRow {
  item_number: string | null; description: string | null; hcpcs: string | null; rev_code: string | null;
  c_code: string | null; is_device: boolean | null; charge_code: string | null;
  cost_center: string | null; uom: string | null; is_active: boolean | null;
  /** Unit cost (IM-2, item cost against CDM price). */
  unit_cost?: number | null;
}
export function itemMasterMapper(headerCells: string[]): CellMapper<ItemMasterRow> {
  const idx = headerIndexer(headerCells.map(csvQuote).join(","));
  const ix = {
    item: idx("itemnumber", "itemid", "itemno", "item", "materialnumber", "sku"),
    desc: idx("description", "itemdescription", "desc", "name"),
    hcpcs: idx("hcpcs", "cpt", "procedure", "code"),
    rev: idx("revcode", "revenuecode", "rev"),
    ccode: idx("ccode", "devicecode", "hcpcsdevice"),
    device: idx("isdevice", "device", "implant"),
    charge: idx("chargecode", "chargenumber", "cdmcode", "cdm"),
    cc: idx("costcenter", "department", "dept"),
    uom: idx("uom", "unitofmeasure", "billingunit", "packageunit"),
    active: idx("active", "status", "isactive"),
    cost: idx("unitcost", "itemcost", "avgcost", "averagecost", "lastcost"),
  };
  return {
    map(c) {
      const g = (j: number) => (j >= 0 ? clean(c[j]) : null);
      const ccode = g(ix.ccode);
      const costN = ix.cost >= 0 ? parseFloat(String(c[ix.cost] ?? "").replace(/[$,]/g, "")) : NaN;
      return {
        item_number: g(ix.item), description: g(ix.desc), hcpcs: g(ix.hcpcs), rev_code: g(ix.rev),
        c_code: ccode, is_device: ix.device >= 0 ? boolOf(c[ix.device]) : (ccode ? true : null),
        charge_code: g(ix.charge), cost_center: g(ix.cc), uom: g(ix.uom),
        is_active: ix.active >= 0 ? boolOf(c[ix.active]) : null,
        unit_cost: Number.isFinite(costN) ? costN : null,
      };
    },
    keep: (r) => !!(r.item_number || r.hcpcs || r.description),
  };
}
export function parseItemMaster(text: string): { rows: ItemMasterRow[]; meta: ParseMeta } {
  const t = csvTable(text);
  if (!t.rows.length) return { rows: [], meta: { rows: 0, format: "csv", note: "empty" } };
  const m = itemMasterMapper(t.headers);
  const all = t.rows.map(m.map);
  const rows = all.filter(m.keep);
  return { rows, meta: { rows: rows.length, format: "csv", skipped: all.length - rows.length } };
}

export interface GlDeptRow { gl_number: string | null; department_name: string | null; charge_prefix: string | null; cost_center: string | null; /** The CDM department name the prefix belongs to (HY-17). */ cdm_department?: string | null }
export function glDepartmentsMapper(headerCells: string[]): CellMapper<GlDeptRow> {
  const idx = headerIndexer(headerCells.map(csvQuote).join(","));
  const ix = {
    gl: idx("glnumber", "glcode", "glaccount", "gl", "accountnumber", "account"),
    dept: idx("departmentname", "department", "deptname", "dept"),
    prefix: idx("chargeprefix", "prefix", "chargecodeprefix", "chargenumberprefix"),
    cc: idx("costcenter", "cc"),
    cdm: idx("cdmdepartment", "cdmdept", "chargemasterdepartment"),
  };
  return {
    map(c) {
      const g = (j: number) => (j >= 0 ? clean(c[j]) : null);
      return { gl_number: g(ix.gl), department_name: g(ix.dept === ix.cdm ? -1 : ix.dept), charge_prefix: g(ix.prefix), cost_center: g(ix.cc), cdm_department: g(ix.cdm) };
    },
    keep: (r) => !!(r.gl_number || r.department_name),
  };
}
export function parseGlDepartments(text: string): { rows: GlDeptRow[]; meta: ParseMeta } {
  const t = csvTable(text);
  if (!t.rows.length) return { rows: [], meta: { rows: 0, format: "csv", note: "empty" } };
  const m = glDepartmentsMapper(t.headers);
  const all = t.rows.map(m.map);
  const rows = all.filter(m.keep);
  return { rows, meta: { rows: rows.length, format: "csv", skipped: all.length - rows.length } };
}
