import { NextResponse } from "next/server";
import { writeWorkbook } from "@/lib/sheet";
import { engagementRequest } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// Export the current chargemaster as Excel. Because resolved findings write their
// fix straight to charge_items, this download reflects every applied correction,
// so it is the "corrected CDM" the client can load back into their system.
const COLS = [
  "procedure_number", "charge_description", "hcpcs_cpt_code", "revenue_code",
  "department", "department_gl", "gross_charge", "unit_of_service",
  "units_billed", "ndc_code", "modifier_1", "modifier_2", "service_line",
];

export async function GET(request: Request) {
  try {
    const auditId = new URL(request.url).searchParams.get("auditId");
    if (!auditId) return NextResponse.json({ error: "Missing auditId" }, { status: 400 });

    // The engagement must belong to the caller's active client.
    const r = await engagementRequest(auditId);
    if (!r.ok) return r.res;
    const db = r.admin;

    const rows: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await db.from("charge_items").select(COLS.join(", ")).eq("audit_id", auditId).order("procedure_number").range(off, off + 999);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      if (!data || data.length === 0) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }

    const gi = COLS.indexOf("gross_charge");
    const bytes = await writeWorkbook([{
      name: "Corrected CDM", header: true, headerFill: "FF0F3A4A", cols: COLS.map((c) => (c === "charge_description" ? 42 : 15)), formats: { [gi]: "$#,##0.00" },
      rows: [COLS, ...rows.map((r) => COLS.map((c) => r[c] ?? ""))],
    }], { title: "Corrected CDM" });
    const date = new Date().toISOString().split("T")[0];
    return new NextResponse(new Uint8Array(bytes), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="Corrected_CDM_${date}.xlsx"` } });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
