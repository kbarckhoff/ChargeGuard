import { detectLayout, parseTextTable } from "./text-table";
// ─── Converge intake parsers (step 1: imports) ───────────────
// Header-mapped CSV parsers for the three new de-identified inputs: the claims
// extract, the item master, and the GL/department list. Framework-free (browser
// + Node). Columns are matched loosely by header keyword so they tolerate what-
// ever the client's export calls them; tighten the hints when the spec firms up.

import { classifyHeaders, makeScrubber, patientKeyIndex, hashPatientKey, type PhiReport } from "./phi-guard";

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
  /** Salted one-way hash of the patient identifier (phi-guard hashPatientKey); null when no salt or no column. */
  patient_key?: string | null;
  // Inpatient / behavioral health claims (04c): stay dates, bill type and date, DRG, secondary diagnoses, discharge status.
  admit_date?: string | null; discharge_date?: string | null; bill_type?: string | null; bill_date?: string | null;
  drg?: string | null; secondary_dx?: string | null; discharge_status?: string | null;
  // Professional claims (04b): rendering provider (surrogate NPI), specialty, charge entry date.
  rendering_npi?: string | null; specialty?: string | null; charge_entry_date?: string | null;
  /** Clinic department on a clinic level file (X2 by department). */
  clinic_department?: string | null;
}
export interface ClaimsMapperOpts { /** Salt for the patient key (the engagement id). Without it no patient key is kept. */ salt?: string }
/** Row mapper for a claims extract with these headers (PHI columns never mapped, reference values scrubbed). */
export function claimsExtractMapper(headerCells: string[], opts: ClaimsMapperOpts = {}): CellMapper<ClaimsExtractRow> {
  // PHI guardrail: identifier columns are excluded from mapping before any field
  // is read, so e.g. a "Date of Birth" column can never be picked up as the
  // service date, and the user is told which columns were left out.
  const { phi: removedColumns, phiIndexes } = classifyHeaders(headerCells);
  const scrubber = makeScrubber("REF");
  const idx = headerIndexer(headerCells.map(csvQuote).join(","), phiIndexes);
  // The patient identifier is hashed in the browser, never stored as is.
  const pkIdx = opts.salt ? patientKeyIndex(headerCells) : -1;
  const hashedColumns = pkIdx >= 0 ? [String(headerCells[pkIdx]).trim()] : [];
  const ix2 = {
    admit: idx("admitdate", "admissiondate", "admitdt", "admit"),
    discharge: idx("dischargedate", "dischargedt", "dischdate"),
    billType: idx("billtype", "typeofbill", "tob"),
    billDate: idx("billdate", "billeddate", "claimdate", "submitdate", "submissiondate"),
    drg: idx("msdrg", "drg"),
    secDx: idx("secondarydiagnos", "secondarydx", "otherdiagnos", "otherdx", "additionaldiagnos"),
    status: idx("dischargestatus", "patientstatus", "dischargedisposition", "disposition"),
    npi: idx("renderingnpi", "renderingprovider", "providernpi", "npi", "provider"),
    specialty: idx("specialty", "providerspecialty", "taxonomy"),
    entry: idx("chargeentrydate", "entrydate", "postdate", "posteddate"),
    clinic: idx("clinicdepartment", "clinic", "department", "dept"),
  };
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
        ...(pkIdx >= 0 ? { patient_key: hashPatientKey(opts.salt!, c[pkIdx]) } : {}),
        ...(ix2.admit >= 0 ? { admit_date: g(ix2.admit) } : {}), ...(ix2.discharge >= 0 ? { discharge_date: g(ix2.discharge) } : {}),
        ...(ix2.billType >= 0 ? { bill_type: g(ix2.billType) } : {}), ...(ix2.billDate >= 0 ? { bill_date: g(ix2.billDate) } : {}),
        ...(ix2.drg >= 0 ? { drg: g(ix2.drg) } : {}), ...(ix2.secDx >= 0 ? { secondary_dx: g(ix2.secDx) } : {}),
        ...(ix2.status >= 0 ? { discharge_status: g(ix2.status) } : {}),
        ...(ix2.npi >= 0 ? { rendering_npi: g(ix2.npi) } : {}), ...(ix2.specialty >= 0 ? { specialty: g(ix2.specialty) } : {}),
        ...(ix2.entry >= 0 ? { charge_entry_date: g(ix2.entry) } : {}), ...(ix2.clinic >= 0 ? { clinic_department: g(ix2.clinic) } : {}),
      };
    },
    keep: (r) => !!(r.claim_id || r.hcpcs || r.rev_code),
    phi: () => ({ removedColumns: removedColumns.filter((h) => !hashedColumns.includes(h)), transformedValues: scrubber.count, hashedColumns }),
  };
}
export function parseClaimsExtract(text: string, opts: ClaimsMapperOpts = {}): { rows: ClaimsExtractRow[]; meta: ParseMeta } {
  const t = csvTable(text);
  if (!t.rows.length) return { rows: [], meta: { rows: 0, format: "csv", note: "empty" } };
  const m = claimsExtractMapper(t.headers, opts);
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

// ── Encounter / charge log (09): services documented vs charges posted (#27, BL-1, BL-2, PF-4) ──
export interface EncounterRow {
  encounter_id: string | null; patient_key: string | null; record_type: string | null; encounter_date: string | null;
  service_line: string | null; provider_npi: string | null; service_documented: boolean | null; charge_posted: boolean | null;
  charge_code: string | null; charge_entry_date: string | null; bill_drop_date: string | null; claim_id: string | null; doc_source: string | null;
}
export function encounterLogMapper(headerCells: string[], opts: ClaimsMapperOpts = {}): CellMapper<EncounterRow> {
  const { phi, phiIndexes } = classifyHeaders(headerCells);
  const idx = headerIndexer(headerCells.map(csvQuote).join(","), phiIndexes);
  const pkIdx = opts.salt ? patientKeyIndex(headerCells) : -1;
  const ix = {
    enc: idx("encounterid", "encounternumber", "encounter", "visitid", "visit"),
    type: idx("recordtype", "type", "billingtype"),
    date: idx("encounterdate", "servicedate", "dateofservice", "dos"),
    line: idx("serviceline", "department", "dept"),
    npi: idx("providernpi", "renderingnpi", "npi", "provider"),
    doc: idx("servicedocumented", "documented"),
    posted: idx("chargeposted", "posted"),
    code: idx("chargecodecpt", "chargecode", "cpt", "hcpcs", "code"),
    entry: idx("chargeentrydate", "entrydate", "postdate"),
    drop: idx("billdropdate", "billdate", "dropdate", "claimdate"),
    claim: idx("claimnumber", "claimid", "claim"),
    src: idx("documentationsource", "source"),
  };
  return {
    map(c) {
      const g = (j: number) => (j >= 0 ? clean(c[j]) : null);
      return {
        encounter_id: g(ix.enc), patient_key: pkIdx >= 0 ? hashPatientKey(opts.salt!, c[pkIdx]) : null, record_type: g(ix.type), encounter_date: g(ix.date),
        service_line: g(ix.line), provider_npi: g(ix.npi), service_documented: ix.doc >= 0 ? boolOf(c[ix.doc]) : null, charge_posted: ix.posted >= 0 ? boolOf(c[ix.posted]) : null,
        charge_code: g(ix.code), charge_entry_date: g(ix.entry), bill_drop_date: g(ix.drop), claim_id: g(ix.claim), doc_source: g(ix.src),
      };
    },
    keep: (r) => !!(r.encounter_id || r.encounter_date),
    phi: () => ({ removedColumns: phi.filter((_, i) => i !== pkIdx), transformedValues: 0, hashedColumns: pkIdx >= 0 ? [String(headerCells[pkIdx]).trim()] : [] }),
  };
}

// ── Provider-based site inventory (10): off-campus departments (#41, #44) ──
export interface PbdSiteRow { site_id: string | null; site_name: string | null; location_type: string | null; pbd_status: string | null; scope: string | null }
export function pbdSitesMapper(headerCells: string[]): CellMapper<PbdSiteRow> {
  const idx = headerIndexer(headerCells.map(csvQuote).join(","));
  const ix = { id: idx("siteid", "site#", "siteno", "id"), name: idx("sitename", "name", "location"), loc: idx("locationtype", "campus", "oncampus", "offcampus"), status: idx("pbdstatus", "status", "excepted"), scope: idx("chargecodes", "departmentsbilled", "billedfrom", "departments", "scope") };
  return {
    map(c) { const g = (j: number) => (j >= 0 ? clean(c[j]) : null); return { site_id: g(ix.id), site_name: g(ix.name === ix.loc ? -1 : ix.name), location_type: g(ix.loc), pbd_status: g(ix.status), scope: g(ix.scope) }; },
    keep: (r) => !!(r.site_id || r.site_name),
  };
}

// ── Payer contract terms (11): percent-of-charge terms (CR-1) ──
export interface ContractRow {
  payer: string | null; product: string | null; effective_date: string | null; term_date: string | null; applies_to: string | null;
  methodology: string | null; rate: number | null; lesser_of: boolean | null; stop_loss: number | null; carve_outs: string | null; notes: string | null;
}
export function contractTermsMapper(headerCells: string[]): CellMapper<ContractRow> {
  const idx = headerIndexer(headerCells.map(csvQuote).join(","));
  const ix = {
    payer: idx("payer", "payor", "plan"), product: idx("product", "network"), eff: idx("effectivedate", "contracteffective", "effective"), term: idx("termdate", "contractterm", "enddate", "expiration"),
    applies: idx("appliesto", "setting", "scope"), method: idx("methodology", "method", "reimbursementtype", "basis"), rate: idx("rate", "percent", "pct"),
    lesser: idx("lesserof", "lesser"), stop: idx("stoploss", "outlier"), carve: idx("carveout", "carve"), notes: idx("notes", "comment"),
  };
  return {
    map(c) {
      const g = (j: number) => (j >= 0 ? clean(c[j]) : null);
      let rate = numOrNull(ix.rate >= 0 ? String(c[ix.rate] ?? "").replace("%", "") : null);
      if (rate != null && rate > 1 && /percent|%|charge/i.test(String(g(ix.method) || ""))) rate = rate / 100;
      return {
        payer: g(ix.payer), product: g(ix.product), effective_date: g(ix.eff), term_date: g(ix.term), applies_to: g(ix.applies), methodology: g(ix.method), rate,
        lesser_of: ix.lesser >= 0 ? boolOf(c[ix.lesser]) : null, stop_loss: numOrNull(ix.stop >= 0 ? c[ix.stop] : null), carve_outs: g(ix.carve), notes: g(ix.notes),
      };
    },
    keep: (r) => !!r.payer,
  };
}

// ── Cost report cost-to-charge ratios (12): department ratios (CR-2) ──
export interface CcrRow { cost_center: string | null; report_line: string | null; cdm_department: string | null; total_charges: number | null; total_cost: number | null; ccr: number | null; source: string | null }
export function costReportCcrMapper(headerCells: string[]): CellMapper<CcrRow> {
  const idx = headerIndexer(headerCells.map(csvQuote).join(","));
  const ix = { cc: idx("costcenter", "cc"), line: idx("costreportline", "reportline", "line"), dept: idx("cdmdepartment", "department", "dept"), charges: idx("totalcharges", "charges"), cost: idx("totalcost", "cost"), ccr: idx("costtocharge", "ccr", "ratio"), src: idx("source") };
  return {
    map(c) {
      const g = (j: number) => (j >= 0 ? clean(c[j]) : null);
      const charges = numOrNull(ix.charges >= 0 ? c[ix.charges] : null), cost = numOrNull(ix.cost >= 0 && ix.cost !== ix.ccr ? c[ix.cost] : null);
      const ccr = numOrNull(ix.ccr >= 0 ? c[ix.ccr] : null) ?? (charges && cost != null ? cost / charges : null);
      return { cost_center: g(ix.cc), report_line: g(ix.line), cdm_department: g(ix.dept), total_charges: charges, total_cost: cost, ccr, source: g(ix.src) };
    },
    keep: (r) => !!(r.cdm_department || r.cost_center),
  };
}

/** Parse any of the supplemental inputs with its mapper (tests and the harness). */
export function parseWith<R>(text: string, mapper: (h: string[]) => CellMapper<R>): R[] {
  const t = csvTable(text);
  const m = mapper(t.headers);
  return t.rows.map(m.map).filter(m.keep);
}
