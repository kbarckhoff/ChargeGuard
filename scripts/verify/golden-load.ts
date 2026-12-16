/* Loads the golden test files through the SAME parsers/mappers the app uses and
 * builds the engine inputs the scan route would read back from the database. */
import * as fs from "fs";
import * as path from "path";
import Papa from "papaparse";
import { autoMapCdm, mapCdmRow, mapRuRow, mapFormularyRow } from "@/lib/import-mappers";
import { readWorkbook, sheetToObjects } from "@/lib/sheet";
import { parseClaimsExtract, parseItemMaster, parseGlDepartments, parseWith } from "@/lib/converge-inputs-parser";
import { parseMrf } from "@/lib/mrf-parser";
import { makeScrubber } from "@/lib/phi-guard";
import { loadRelevantPtp, type PtpMap } from "@/lib/ncci";
import { loadReferenceFromDb } from "@/lib/cms-reference";
import type { EngineInputs } from "@/lib/scan-engine";

export const GOLDEN = process.env.GOLDEN_DIR || "/sessions/hopeful-wonderful-mayer/mnt/Converge/golden-test-data";
const read = (f: string) => fs.readFileSync(path.join(GOLDEN, f), "utf8");
const exists = (f: string) => fs.existsSync(path.join(GOLDEN, f));

// ── tiny fake Supabase query builder (select / eq / in / range / order) ──
export function fakeDb(tables: Record<string, any[]>) {
  return {
    from(table: string) {
      let rows = [...(tables[table] || [])];
      const q: any = {
        select() { return q; },
        eq(c: string, v: any) { rows = rows.filter((r) => r[c] === v); return q; },
        in(c: string, vs: any[]) { const s = new Set(vs); rows = rows.filter((r) => s.has(r[c])); return q; },
        order() { return q; },
        range(a: number, b: number) { return Promise.resolve({ data: rows.slice(a, b + 1), error: null }); },
        then(res: any, rej: any) { return Promise.resolve({ data: rows, error: null }).then(res, rej); },
      };
      return q;
    },
  };
}

/** Papa header:true parse, the way the R&U / formulary / CDM-CSV upload components read files. */
export const papaRows = (text: string) => (Papa.parse(text, { header: true, skipEmptyLines: true }).data as any[]).filter((r) => r && Object.keys(r).length);

/** CDM file -> charge_items rows (ids assigned like the database would).
 * .xlsx is read through src/lib/sheet.ts (exceljs) as shown text, which is what
 * import-mappers' cdmSheetAsText returns once it is switched to the adapter. */
export async function loadCdm(file: string, idPrefix = "cdm"): Promise<any[]> {
  let rows: Record<string, any>[];
  if (file.toLowerCase().endsWith(".xlsx")) {
    const wb = await readWorkbook(fs.readFileSync(path.join(GOLDEN, file)));
    rows = sheetToObjects(wb.sheets[wb.sheetNames[0]], { raw: false });
  } else rows = papaRows(read(file));
  const headers = Object.keys(rows[0] || {});
  const mapping = autoMapCdm(headers);
  return rows.map((r, i) => {
    const m = mapCdmRow(r, mapping) as any;
    // gross_charge is numeric in the database; is_active defaults to true
    return { id: `${idPrefix}_${String(i + 1).padStart(4, "0")}`, ...m, is_active: true };
  });
}
export const cdmMappingFor = (file: string) => autoMapCdm(Object.keys(papaRows(read(file))[0] || {}));

export function loadRu(file = "02_revenue_usage.csv"): Map<string, any> {
  const m = new Map<string, any>();
  for (const r of papaRows(read(file)).map(mapRuRow).filter((r) => r.charge_code)) m.set(String(r.charge_code), r);
  return m;
}
export function loadFormulary(file = "03_formulary.csv"): Map<string, any> {
  const m = new Map<string, any>();
  for (const r of papaRows(read(file)).map(mapFormularyRow).filter((r) => r.charge_code)) m.set(String(r.charge_code), r);
  return m;
}
/** Claims extract: browser parser, then the route's server-side mapping. */
export function loadClaims(file = "04_claims_extract.csv", salt?: string): any[] {
  if (!fs.existsSync(path.join(GOLDEN, file))) return [];
  const { rows } = parseClaimsExtract(read(file), { salt });
  const str = (v: any) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
  const num = (v: any) => { if (v == null || v === "") return null; const n = parseFloat(String(v).replace(/[$,]/g, "")); return isNaN(n) ? null : n; };
  const scrubber = makeScrubber("REF");
  return rows.map((r: any) => ({
    claim_id: scrubber.scrub(str(r.claim_id)), line_control: scrubber.scrub(str(r.line_control)), service_date: str(r.service_date), hcpcs: str(r.hcpcs),
    mod1: str(r.mod1), mod2: str(r.mod2), mod3: str(r.mod3), mod4: str(r.mod4),
    rev_code: str(r.rev_code), units: num(r.units), dx_code: str(r.dx_code), place_of_service: str(r.place_of_service),
    billed_amount: num(r.billed_amount), allowed_amount: num(r.allowed_amount), paid_amount: num(r.paid_amount),
    contractual_adj: num(r.contractual_adj), patient_resp: num(r.patient_resp),
    denial_code: str(r.denial_code), rarc_code: str(r.rarc_code), cas_group: str(r.cas_group), payer: str(r.payer),
    patient_key: r.patient_key ?? null, admit_date: r.admit_date ?? null, discharge_date: r.discharge_date ?? null, bill_type: r.bill_type ?? null,
    bill_date: r.bill_date ?? null, drg: r.drg ?? null, secondary_dx: r.secondary_dx ?? null, discharge_status: r.discharge_status ?? null,
    rendering_npi: r.rendering_npi ?? null, specialty: r.specialty ?? null, charge_entry_date: r.charge_entry_date ?? null, clinic_department: r.clinic_department ?? null,
  })).filter((r: any) => r.hcpcs || r.claim_id);
}
export function loadItemMaster(file = "05_item_master.csv"): any[] {
  const str = (v: any) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
  const bool = (v: any) => (v === true || v === false ? v : null);
  return parseItemMaster(read(file)).rows.map((r: any) => ({
    item_number: str(r.item_number), description: str(r.description), hcpcs: str(r.hcpcs), rev_code: str(r.rev_code),
    c_code: str(r.c_code), is_device: bool(r.is_device), charge_code: str(r.charge_code), cost_center: str(r.cost_center), uom: str(r.uom), is_active: bool(r.is_active),
    unit_cost: r.unit_cost ?? null,
  })).filter((r: any) => r.item_number || r.hcpcs || r.description);
}
export const loadGl = (file = "06_gl_departments.csv") => parseGlDepartments(read(file)).rows;
/** Peer MRF files: parseMrf, then the import-peer route mapping (competitor = hospital name). */
export function loadPeers(): any[] {
  const out: any[] = [];
  for (const f of fs.readdirSync(GOLDEN).filter((f) => /^07_peer_mrf_.*\.csv$/.test(f))) {
    const res = parseMrf(read(f));
    const name = String(res.competitor || f).trim().replace(/\s+/g, " ");
    for (const r of res.rows as any[]) { const g = Number(r.gross); if (r.hcpcs && g) out.push({ hcpcs: String(r.hcpcs).trim(), gross_charge: g, competitor: name }); }
  }
  return out;
}

/** Load the reference the way production has it: cms_reference (bundled seed + NCCI MUE) and ncci_ptp. */
export async function loadReferenceFixtures(claims: any[]): Promise<PtpMap> {
  const ref = require("../../src/lib/cms-reference-data.json");
  const mue = new Map<string, any>();
  if (exists("reference_fixtures/mue_fixture.csv")) for (const r of papaRows(read("reference_fixtures/mue_fixture.csv"))) mue.set(r.hcpcs, r);
  const rows = Object.keys(ref).map((h) => ({ hcpcs: h, ...ref[h], ...(mue.has(h) ? { mue: Number(mue.get(h).mue), mue_mai: mue.get(h).mue_mai } : {}) }));
  for (const [h, m] of mue) if (!ref[h]) rows.push({ hcpcs: h, mue: Number(m.mue), mue_mai: m.mue_mai });
  await loadReferenceFromDb(fakeDb({ cms_reference: rows }));
  const ptpRows = exists("reference_fixtures/ncci_ptp_fixture.csv") ? papaRows(read("reference_fixtures/ncci_ptp_fixture.csv")) : [];
  const codes = new Set<string>(); for (const r of claims) if (r.hcpcs) codes.add(String(r.hcpcs));
  return loadRelevantPtp(fakeDb({ ncci_ptp: ptpRows }), codes);
}

export async function loadInputs(o: { cdm?: string | null; claims?: string; withOptional?: boolean; ru?: boolean } = {}): Promise<EngineInputs> {
  const claimsExtract = loadClaims(o.claims || "04_claims_extract.csv");
  const ptpMap = await loadReferenceFixtures(claimsExtract);
  const withOpt = o.withOptional !== false;
  return {
    items: o.cdm === null ? [] : await loadCdm(o.cdm || "01_charge_master.csv"),
    usageByCode: o.cdm === null || o.ru === false ? new Map() : loadRu(),
    formularyByCode: o.cdm === null || !withOpt ? new Map() : loadFormulary(),
    claimLines: [],
    claimsExtract,
    itemMaster: o.cdm === null || !withOpt ? [] : loadItemMaster(),
    peerRows: o.cdm === null || !withOpt ? [] : loadPeers(),
    ptpMap,
  };
}

/** Build guide inputs (09 to 12) through the app's mappers. */
export function loadInput(file: string, mapper: (h: string[]) => any): any[] {
  if (!fs.existsSync(path.join(GOLDEN, file))) return [];
  return parseWith(read(file), mapper);
}
