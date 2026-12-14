// ─── Import row mappers ──────────────────────────────────────
// The header-to-column mapping each importer applies to an uploaded file's rows.
// Shared by the import routes (server), the CDM upload component (browser) and
// the offline harness, so all three read a file the same way. Pure; no I/O.

import { sheetToObjects, type SheetData } from "./sheet";

// Read a sheet as text, cell by cell, the way the file shows it: a code formatted
// "00123" stays "00123". Long whole numbers in General format are kept in full
// (the adapter never writes 1.23457E+11). Every row is sent as text and the import
// stores it as the line's original row (charge_items.raw_data).
export function cdmSheetAsText(ws: SheetData): Record<string, string>[] {
  const shown = sheetToObjects(ws, { raw: false, defval: "" });
  return shown.map((r) => {
    const out: Record<string, string> = {};
    for (const k of Object.keys(r)) out[k] = r[k] == null ? "" : String(r[k]);
    return out;
  });
}


// ── Flexible header match (R&U, formulary) ──
/** First value whose header (lower-cased, spaces/underscores removed) contains a hint, in hint order. */
export function pick(row: Record<string, any>, ...hints: string[]): any {
  const keys = Object.keys(row);
  for (const h of hints) {
    const k = keys.find((k) => k.toLowerCase().replace(/[\s_]/g, "").includes(h));
    if (k != null) return row[k];
  }
  return undefined;
}
const num = (v: any) => {
  if (v == null || v === "") return null;
  const n = parseFloat(String(v).replace(/[$,]/g, ""));
  return isNaN(n) ? null : n;
};
const txt = (v: any) => String(v ?? "").trim() || null;

export interface RuRecord {
  charge_code: string | null; hcpcs: string | null; modifier: string | null; department: string | null;
  units: number | null; gross: number | null; visits: number | null; medicare: number | null; mc_adv: number | null; mc_ma: number | null;
  /** One row per payer layout: Payer and Financial Class on each row (only set when the file has them). */
  payer_name?: string | null; financial_class?: string | null;
}
/** Revenue & Usage row (charge_usage). Rows with no charge code are dropped by the caller. */
export function mapRuRow(r: Record<string, any>): RuRecord {
  return {
    charge_code: txt(pick(r, "chargecode", "charge", "code")),
    hcpcs: txt(pick(r, "hcpcs")),
    modifier: txt(pick(r, "modifier", "mod")),
    department: txt(pick(r, "department", "dept")),
    units: num(pick(r, "units")),
    gross: num(pick(r, "grosscharges", "gross")),
    visits: num(pick(r, "visits")),
    medicare: num(pick(r, "medicare$", "medicare")),
    mc_adv: num(pick(r, "mcadv", "advantage")),
    mc_ma: num(pick(r, "mc+matotal", "mcmatotal", "mc+ma", "mcma")),
    // Only present when the file has the columns, so older databases without them still accept the rows.
    ...(() => {
      const fc = txt(pick(r, "financialclass", "finclass", "fincls", "payerclass", "payorclass"));
      const pn = txt(pick(r, "payername", "payorname", "payer", "payor", "insurance", "healthplan"));
      return { ...(fc ? { financial_class: fc } : {}), ...(pn && pn !== fc ? { payer_name: pn } : {}) };
    })(),
  };
}

/** "Y" / "Yes" / "Active" / "true" -> "Active"; "N" / "No" / "Inactive" / "false" -> "Inactive"; else the text as given. */
function activeToStatus(v: any): string | null {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (/^(y|yes|true|1|active|a)$/i.test(t)) return "Active";
  if (/^(n|no|false|0|inactive|i)$/i.test(t)) return "Inactive";
  return t;
}

export interface FormularyRecord {
  charge_code: string | null; status: string | null; ndc: string | null; drug_name: string | null; pkg_amt: number | null; pkg_unit: string | null;
  acq_cost_pkg?: number | null;
}
/** Formulary row (charge_formulary). Rows with no charge code are dropped by the caller. */
export function mapFormularyRow(r: Record<string, any>): FormularyRecord {
  return {
    charge_code: txt(pick(r, "chargecode", "charge", "code")),
    // The intake spec documents an "Active" (Y/N) column; a "Status" column wins when both are present.
    status: txt(pick(r, "status")) ?? activeToStatus(pick(r, "active")),
    ndc: txt(pick(r, "ndc")),
    drug_name: txt(pick(r, "drugname", "name", "description")),
    pkg_amt: num(pick(r, "pkgamt", "packageamount", "pkgamount")),
    pkg_unit: txt(pick(r, "pkgunit", "packageunit", "unit")),
    // Package acquisition cost (CR-3, drug price below cost).
    acq_cost_pkg: num(pick(r, "acquisitioncostperpackage", "acquisitioncost", "acqcost", "packagecost", "costperpackage")),
  };
}

// ── CDM column mapping (the Upload CDM dialog) ──
export const CDM_TARGETS = [
  { key: "procedure_number", label: "Procedure Number", req: false },
  { key: "charge_description", label: "Charge Description", req: true },
  { key: "hcpcs_cpt_code", label: "HCPCS/CPT Code", req: true },
  { key: "revenue_code", label: "Revenue Code", req: true },
  { key: "department", label: "Department", req: false },
  { key: "department_gl", label: "Department G/L", req: false },
  { key: "gross_charge", label: "Gross Charge", req: true },
  { key: "unit_of_service", label: "Unit of Service", req: false },
  { key: "units_billed", label: "Units Billed", req: false },
  { key: "ndc_code", label: "NDC Code", req: false },
  { key: "modifier_1", label: "Modifier 1", req: false },
  { key: "modifier_2", label: "Modifier 2", req: false },
  { key: "modifier_3", label: "Modifier 3", req: false },
  { key: "service_line", label: "Service Line", req: false },
];
export const CDM_ALIASES: Record<string, string[]> = {
  procedure_number: ["procedurenumber", "procedureno", "procnum", "cdmnumber", "cdm", "cdmcode", "chargecode", "itemnumber", "chargenumber"],
  charge_description: ["chargedescription", "description", "desc", "chargedesc", "servicedescription", "cdmdescription", "itemdescription"],
  hcpcs_cpt_code: ["hcpcscpt", "hcpcscptcode", "hcpcs", "cptcode", "cpt", "hcpc"],
  revenue_code: ["revenuecode", "revcode", "revenue", "ubrev", "rev"],
  department: ["departmentname", "department", "deptname", "dept"],
  department_gl: ["departmentgl", "deptgl", "glcode", "generalledger", "gl"],
  gross_charge: ["grosscharge", "grosscharges", "gross", "chargeamount", "price", "amount", "fee", "charge"],
  unit_of_service: ["unitofservice", "unitsofservice", "uos", "unitservice"],
  units_billed: ["unitsbilled", "billedunits", "units", "quantity", "qty"],
  ndc_code: ["ndccode", "ndcnumber", "ndc"],
  modifier_1: ["modifier1", "mod1", "modifier"],
  modifier_2: ["modifier2", "mod2"],
  modifier_3: ["modifier3", "mod3"],
  service_line: ["serviceline", "svcline", "servicearea"],
};
const normHeader = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

/** Suggested mapping (target column → file header): exact alias matches first, then contains. */
export function autoMapCdm(headers: string[]): Record<string, string> {
  const normed = headers.map((h) => ({ raw: h, n: normHeader(h) }));
  const used = new Set<string>();
  const mapping: Record<string, string> = {};
  const pass = (mode: "exact" | "contains") => {
    for (const { key } of CDM_TARGETS) {
      if (mapping[key]) continue;
      for (const a of CDM_ALIASES[key]) {
        const hit = normed.find((h) => !used.has(h.raw) && (mode === "exact" ? h.n === a : h.n.includes(a)));
        if (hit) { mapping[key] = hit.raw; used.add(hit.raw); break; }
      }
    }
  };
  pass("exact"); pass("contains");
  return mapping;
}

/** Real, insertable columns on charge_items. A mapped target outside this set is ignored. */
export const KNOWN_CDM_COLUMNS = new Set([
  "procedure_number", "charge_description", "hcpcs_cpt_code", "revenue_code",
  "department", "department_gl", "gross_charge", "unit_of_service", "units_billed",
  "ndc_code", "modifier_1", "modifier_2", "modifier_3", "service_line",
]);

/** One uploaded CDM row → charge_items columns (plus raw_data, the row as text). */
export function mapCdmRow(row: Record<string, any>, columnMappings: Record<string, string>): Record<string, unknown> {
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(row || {})) raw[String(k)] = v == null ? "" : String(v);
  const mapped: Record<string, unknown> = { raw_data: raw };
  Object.entries(columnMappings || {}).forEach(([targetCol, sourceCol]) => {
    if (!KNOWN_CDM_COLUMNS.has(targetCol)) return;
    if (sourceCol && row[sourceCol as string] !== undefined) {
      const val = String(row[sourceCol as string] || "");
      if (targetCol === "gross_charge") {
        // "$1,234.00" and accounting negatives "(1,234.00)" both parse.
        const t = val.replace(/[,$\s]/g, "");
        const neg = /^\(.*\)$/.test(t);
        const n = parseFloat(neg ? t.slice(1, -1) : t);
        mapped[targetCol] = Number.isFinite(n) && n !== 0 ? (neg ? -n : n) : null;
      } else if (targetCol === "units_billed") {
        mapped[targetCol] = parseInt(val.replace(/[,\s]/g, "")) || 1;
      } else {
        mapped[targetCol] = val || null;
      }
    }
  });
  if (!mapped.charge_description) mapped.charge_description = "UNMAPPED";
  return mapped;
}
