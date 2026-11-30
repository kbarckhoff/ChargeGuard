import { NextResponse } from "next/server";
import { DEPARTMENTS } from "@/lib/greg-model";
import { logEvent } from "@/lib/engagement-data";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/workbooks/update
// Body: { auditId, department, action: "contact" | "sent" | "new_version", email? }
//   contact      save the department contact email
//   sent         mark the workbook as sent
//   new_version  version + 1 and sent again (the caller downloads the new file)
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId, { write: true });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const dept = String(body?.department || "");
  if (!(DEPARTMENTS as readonly string[]).includes(dept)) return fail("Unknown department");
  const action = String(body?.action || "");

  const { data: row, error } = await admin.from("workbooks").select("*").eq("audit_id", ctx.audit.id).eq("department", dept).maybeSingle();
  if (error) return fail("The workbooks table is missing. Run supabase-greg-model-migration.sql.", 409);
  const now = new Date().toISOString();
  let patch: Record<string, unknown> = {};
  let event = "", detail = "";

  if (action === "contact") {
    const email = String(body?.email || "").trim();
    if (email && !/.+@.+\..+/.test(email)) return fail("Enter a valid email address.");
    patch = { contact_email: email || null };
    event = "Updated workbook contact"; detail = email || "Contact removed";
  } else if (action === "sent") {
    patch = { status: "sent", sent_at: now };
    event = "Marked workbook sent"; detail = `Version ${row?.version || 1}${row?.contact_email ? ` to ${row.contact_email}` : ""}`;
  } else if (action === "new_version") {
    const v = (row?.version || 1) + 1;
    patch = { status: "sent", sent_at: now, version: v };
    event = "Sent updated workbook"; detail = `Version ${v}`;
  } else return fail("Unknown action");

  patch.updated_at = now;
  const res = row
    ? await admin.from("workbooks").update(patch).eq("id", row.id).select("*").single()
    : await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: dept, ...patch }).select("*").single();
  if (res.error) return fail(res.error.message, 500);
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: event, dept, detail });
  return NextResponse.json({ ok: true, workbook: res.data });
}
