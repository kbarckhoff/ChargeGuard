import { NextResponse } from "next/server";
import { writeWorkbook } from "@/lib/sheet";
import { engagementRequest } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// Generate the updated CDM: take the run's uploaded BASELINE charge_items and
// overlay every accepted (pending/exported) change-log entry on top, then flip
// applied pending entries to "exported". The baseline is never mutated — this is
// a recommendation file the client applies in their EHR.
const COLS = [
  "procedure_number", "charge_description", "hcpcs_cpt_code", "revenue_code",
  "department", "department_gl", "gross_charge", "unit_of_service",
  "units_billed", "ndc_code", "modifier_1", "modifier_2", "service_line", "is_active",
];

const lineKeyOf = (r: any) => (r.procedure_number || r.hcpcs_cpt_code || "").toString().trim();

export async function GET(request: Request) {
  try {
    const auditId = new URL(request.url).searchParams.get("auditId");
    if (!auditId) return NextResponse.json({ error: "Missing auditId" }, { status: 400 });

    // The engagement must belong to the caller's active client.
    const r = await engagementRequest(auditId);
    if (!r.ok) return r.res;
    const db = r.admin;
    const audit = r.ctx.audit;

    // Baseline rows.
    const rows: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await db.from("charge_items").select(COLS.join(", ")).eq("audit_id", auditId).order("procedure_number").range(off, off + 999);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!data || data.length === 0) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }

    // Accepted changes for this org that aren't already implemented/void.
    const { data: changes } = await db.from("cdm_change_log")
      .select("id, line_key, action_type, field, old_value, new_value, rationale, status, procedure_number, hcpcs, description")
      .eq("org_id", audit.org_id).in("status", ["pending", "exported", "approved_missing"]);
    const changeList = changes || [];

    const byKey: Record<string, any> = {};
    for (const r of rows) byKey[lineKeyOf(r)] = r;

    const applied: any[] = [];
    const appliedIds: string[] = [];
    for (const c of changeList) {
      const target = byKey[(c as any).line_key];
      const apply = (row: any) => {
        const v = (c as any).new_value;
        switch ((c as any).field) {
          case "price": if (v != null && v !== "") row.gross_charge = Number(String(v).replace(/[$,]/g, "")) || row.gross_charge; break;
          case "description": if (v) row.charge_description = v; break;
          case "revenue_code": if (v) row.revenue_code = v; break;
          case "modifier": if (v) row.modifier_1 = v; break;
          case "hcpcs": if (v) row.hcpcs_cpt_code = v; break;
        }
        if ((c as any).action_type === "deactivate") row.is_active = false;
      };
      if (target) { apply(target); applied.push(c); appliedIds.push((c as any).id); }
      else if ((c as any).action_type === "add") {
        const row: any = { procedure_number: (c as any).procedure_number || (c as any).line_key, charge_description: (c as any).description || "", hcpcs_cpt_code: (c as any).hcpcs || "", is_active: true };
        apply(row); rows.push(row); applied.push(c); appliedIds.push((c as any).id);
      }
    }

    // Updated CDM sheet and change summary.
    const sumHead = ["Line", "HCPCS", "Action", "Field", "Old Value", "New Value", "Rationale"];
    const gi = COLS.indexOf("gross_charge");
    const bytes = await writeWorkbook([
      { name: "Updated CDM", header: true, headerFill: "FF1F6FD4", cols: COLS.map((c) => (c === "charge_description" ? 42 : 14)), formats: { [gi]: "$#,##0.00" },
        rows: [COLS, ...rows.map((r) => COLS.map((c) => (r[c] ?? "")))] },
      { name: "Change Summary", header: true, headerFill: "FF1F6FD4", cols: [16, 12, 12, 14, 18, 18, 60],
        rows: [sumHead, ...applied.map((c: any) => [c.procedure_number || c.line_key, c.hcpcs || "", c.action_type, c.field, c.old_value ?? "", c.new_value ?? "", c.rationale ?? ""])] },
    ], { title: "Updated CDM" });

    // Flip applied pending entries to exported.
    if (appliedIds.length) {
      await db.from("cdm_change_log").update({ status: "exported", exported_at: new Date().toISOString(), updated_at: new Date().toISOString() }).in("id", appliedIds).eq("status", "pending");
    }

    const date = new Date().toISOString().split("T")[0];
    return new NextResponse(new Uint8Array(bytes), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="Updated_CDM_${date}.xlsx"` } });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
