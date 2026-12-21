import { NextResponse } from "next/server";
import { writeWorkbook } from "@/lib/sheet";
import { engagementRequest } from "@/lib/route-helpers";
import { clientSafeText, registerIdFor } from "@/lib/greg-model";

export const runtime = "nodejs";
export const maxDuration = 300;

// GET /api/workbooks/approved-changes?auditId=
// One file of the approved changes for the client IT team to load, built after the departments
// confirm findings in their workbooks: every finding tied to a CDM line whose status is Done
// (the department confirmed the change), one row per CDM line and change, with the line as it
// stands today and the change to make. Internal-only and excluded findings never appear.
export async function GET(request: Request) {
  const auditId = new URL(request.url).searchParams.get("auditId");
  if (!auditId) return NextResponse.json({ error: "Missing auditId" }, { status: 400 });
  const r = await engagementRequest(auditId);
  if (!r.ok) return r.res;
  const db = r.admin;

  const fs: any[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await db.from("findings")
      .select("id, rule_id, category, charge_item_id, charge_code, owner_dept, client_change, client_issue, hospital_note, client_status, report_tab")
      .eq("audit_id", auditId).eq("client_status", "done").not("charge_item_id", "is", null).range(off, off + 999);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    fs.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const ids = [...new Set(fs.map((f) => f.charge_item_id))];
  const items = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await db.from("charge_items").select("id, procedure_number, charge_description, hcpcs_cpt_code, revenue_code, modifier_1, modifier_2, gross_charge, units_billed, department").in("id", ids.slice(i, i + 500));
    for (const it of data || []) items.set(String(it.id), it);
  }
  const header = ["Charge code", "Description", "HCPCS/CPT", "Modifier 1", "Modifier 2", "Revenue code", "Price", "Multiplier", "Department", "Change to make", "Why", "Department note", "Confirmed by", "Rule"];
  const rows = fs
    .map((f) => ({ f, it: items.get(String(f.charge_item_id)) }))
    .filter((x) => x.it)
    .sort((a, b) => String(a.it.procedure_number).localeCompare(String(b.it.procedure_number)))
    .map(({ f, it }) => [it.procedure_number, it.charge_description, it.hcpcs_cpt_code, it.modifier_1, it.modifier_2, it.revenue_code, it.gross_charge, it.units_billed, it.department,
      clientSafeText(f.client_change) || "", clientSafeText(f.client_issue) || "", f.hospital_note || "", f.owner_dept || "", registerIdFor(f.rule_id, f.category) || ""]);
  const bytes = await writeWorkbook([
    { name: "Approved changes", header: true, rows: [header, ...rows], cols: [14, 40, 11, 9, 9, 11, 10, 10, 18, 60, 50, 40, 22, 9] },
    { name: "Read me", rows: [["Approved changes for the IT load"], [`${rows.length} change${rows.length === 1 ? "" : "s"} on ${new Set(rows.map((x) => x[0])).size} CDM line(s) the departments marked Done in their workbooks.`], ["Each row shows the line as it stands today and the change to make. Load the changes, then re-upload the CDM: the next run checks every change made it in."]], cols: [100] },
  ]);
  return new NextResponse(Buffer.from(bytes), { headers: {
    "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": `attachment; filename="Approved_changes_IT_load.xlsx"`,
  } });
}
