// Supplemental inputs from the build guide (Greg's test files 04b, 04c, 09 to 12):
// professional claims, inpatient / behavioral health claims, encounter charge
// log, provider-based site inventory, payer contract terms, cost report ratios.
// One route for all six: POST { auditId, kind, rows, batchId?, rowOffset? }.
// Controlled upload: rows are staged on the batch; the live table changes only
// at POST /api/import-batches/<id>/commit (all or nothing).
import { NextResponse } from "next/server";
import { ingestRequest, stageRecords, stagingBatch } from "@/app/api/import-batches/batch-server";
import { makeScrubber } from "@/lib/phi-guard";
import { KIND_TABLE, type IngestKind } from "@/lib/ingest-controls";

export const maxDuration = 300;
const num = (v: any) => { if (v == null || v === "") return null; const n = parseFloat(String(v).replace(/[$,%]/g, "")); return isNaN(n) ? null : n; };
const str = (v: any) => { const s = String(v ?? "").trim(); return s === "" ? null : s; };
const bool = (v: any) => (v === true || v === false ? v : null);
const patientKey = (v: any) => (/^PK[0-9a-f]{16}$/.test(String(v ?? "")) ? String(v) : null);

type Kind = "claims_pro" | "claims_ip" | "encounters" | "pbd_sites" | "contracts" | "ccr";
const KINDS: Kind[] = ["claims_pro", "claims_ip", "encounters", "pbd_sites", "contracts", "ccr"];

/** Only these fields are stored for each kind; anything else in the payload is dropped. */
function recordFor(kind: Kind, r: any, scrub: (v: string | null) => string | null): Record<string, any> | null {
  const claimBase = () => ({
    claim_id: scrub(str(r.claim_id)), line_control: scrub(str(r.line_control)), service_date: str(r.service_date), hcpcs: str(r.hcpcs),
    mod1: str(r.mod1), mod2: str(r.mod2), mod3: str(r.mod3), mod4: str(r.mod4), rev_code: str(r.rev_code), units: num(r.units),
    dx_code: str(r.dx_code), place_of_service: str(r.place_of_service), billed_amount: num(r.billed_amount), allowed_amount: num(r.allowed_amount),
    paid_amount: num(r.paid_amount), contractual_adj: num(r.contractual_adj), patient_resp: num(r.patient_resp),
    denial_code: str(r.denial_code), rarc_code: str(r.rarc_code), cas_group: str(r.cas_group), payer: str(r.payer), patient_key: patientKey(r.patient_key),
  });
  switch (kind) {
    case "claims_pro": { const b = claimBase(); return b.claim_id || b.hcpcs ? { ...b, rendering_npi: str(r.rendering_npi), specialty: str(r.specialty), charge_entry_date: str(r.charge_entry_date) } : null; }
    case "claims_ip": { const b = claimBase(); return b.claim_id ? { ...b, admit_date: str(r.admit_date), discharge_date: str(r.discharge_date), bill_type: str(r.bill_type), bill_date: str(r.bill_date), drg: str(r.drg), secondary_dx: str(r.secondary_dx), discharge_status: str(r.discharge_status) } : null; }
    case "encounters": return str(r.encounter_id) || str(r.encounter_date) ? {
      encounter_id: scrub(str(r.encounter_id)), patient_key: patientKey(r.patient_key), record_type: str(r.record_type), encounter_date: str(r.encounter_date),
      service_line: str(r.service_line), provider_npi: str(r.provider_npi), service_documented: bool(r.service_documented), charge_posted: bool(r.charge_posted),
      charge_code: str(r.charge_code), charge_entry_date: str(r.charge_entry_date), bill_drop_date: str(r.bill_drop_date), claim_id: scrub(str(r.claim_id)), doc_source: str(r.doc_source),
    } : null;
    case "pbd_sites": return str(r.site_id) || str(r.site_name) ? { site_id: str(r.site_id), site_name: str(r.site_name), location_type: str(r.location_type), pbd_status: str(r.pbd_status), scope: str(r.scope) } : null;
    case "contracts": return str(r.payer) ? {
      payer: str(r.payer), product: str(r.product), effective_date: str(r.effective_date), term_date: str(r.term_date), applies_to: str(r.applies_to),
      methodology: str(r.methodology), rate: num(r.rate), lesser_of: bool(r.lesser_of), stop_loss: num(r.stop_loss), carve_outs: str(r.carve_outs), notes: str(r.notes),
    } : null;
    case "ccr": return str(r.cdm_department) || str(r.cost_center) ? {
      cost_center: str(r.cost_center), report_line: str(r.report_line), cdm_department: str(r.cdm_department),
      total_charges: num(r.total_charges), total_cost: num(r.total_cost), ccr: num(r.ccr), source: str(r.source),
    } : null;
  }
}

export async function POST(request: Request) {
  try {
    const { auditId, kind, rows, replace = true, batchId, rowOffset } = await request.json();
    if (!KINDS.includes(kind)) return NextResponse.json({ error: "Unknown input kind" }, { status: 400 });
    const g = await ingestRequest(auditId, { write: true });
    if (!g.ok) return g.res;
    const { db, orgId } = g;
    if (!Array.isArray(rows)) return NextResponse.json({ error: "Missing rows" }, { status: 400 });
    const scrubber = makeScrubber("REF");
    const records = rows.map((r: any) => recordFor(kind, r, (v) => scrubber.scrub(v))).filter(Boolean).map((r: any) => ({ audit_id: auditId, org_id: orgId, ...r }));
    if (!records.length) return NextResponse.json({ error: "No usable rows in this file" }, { status: 400 });
    if (typeof batchId === "string" && batchId) {
      const b = await stagingBatch(db, batchId, auditId, kind as IngestKind, orgId);
      if (!b.ok) return b.res;
      const st = await stageRecords(db, batchId, records, typeof rowOffset === "number" ? rowOffset : 0);
      if (st.error) return NextResponse.json({ error: `Rows were not accepted: ${st.error}`, staged: st.staged }, { status: 500 });
      return NextResponse.json({ success: true, staged: st.staged });
    }
    const table = KIND_TABLE[kind as IngestKind];
    if (replace) await db.from(table).delete().eq("audit_id", auditId);
    let inserted = 0;
    for (let i = 0; i < records.length; i += 1000) {
      const { error } = await db.from(table).insert(records.slice(i, i + 1000));
      if (error) return NextResponse.json({ error: error.message, insertedSoFar: inserted }, { status: 500 });
      inserted += Math.min(1000, records.length - i);
    }
    return NextResponse.json({ success: true, inserted });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
