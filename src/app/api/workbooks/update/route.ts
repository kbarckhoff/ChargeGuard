import { NextResponse } from "next/server";
import { DEPARTMENTS } from "@/lib/greg-model";
import { loadFindings, logEvent } from "@/lib/engagement-data";
import { buildDeptFile, markLatestSent, storeDeliverable } from "@/lib/decide/deliver";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// POST /api/workbooks/update
// Body: { auditId, department, action: "contact" | "sent" | "new_version", email? }
//   contact      save the department contact email
//   sent         mark the workbook as sent; the latest stored copy is stamped
//                as the file that went out (built and stored now if none)
//   new_version  version + 1 and sent again; the new file is stored as sent
//                (the caller then downloads the same version)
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
  let version = row?.version || 1;

  if (action === "contact") {
    const email = String(body?.email || "").trim();
    if (email && !/.+@.+\..+/.test(email)) return fail("Enter a valid email address.");
    patch = { contact_email: email || null };
    event = "Updated workbook contact"; detail = email || "Contact removed";
  } else if (action === "sent") {
    patch = { status: "sent", sent_at: now };
    event = "Marked workbook sent"; detail = `Version ${version}${row?.contact_email ? ` to ${row.contact_email}` : ""}`;
  } else if (action === "new_version") {
    version += 1;
    patch = { status: "sent", sent_at: now, version };
    event = "Sent updated workbook"; detail = `Version ${version}`;
  } else return fail("Unknown action");

  // Keep the exact file that goes out.
  let storageNote: string | null = null;
  if (action === "sent" || action === "new_version") {
    let id: string | null = null, missing = false;
    if (action === "sent") ({ id, missing } = await markLatestSent(admin, ctx, "dept_workbook", dept));
    if (!id && !missing) {
      const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
      if (!migrationMissing) {
        const built = await buildDeptFile(admin, ctx, rows, dept, version);
        if (built.violations.length) return fail(`Client-output check failed on "${built.violations[0].slice(0, 80)}". Edit the finding text and try again.`, 422);
        const st = await storeDeliverable(admin, ctx, { kind: "dept_workbook", department: dept, fileName: built.fileName, buffer: built.buffer, version, sent: true });
        missing = st.missing;
      }
    }
    if (missing) storageNote = "Sent copies aren't kept until supabase-deliverables-migration.sql is run.";
  }

  patch.updated_at = now;
  const res = row
    ? await admin.from("workbooks").update(patch).eq("id", row.id).select("*").single()
    : await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: dept, ...patch }).select("*").single();
  if (res.error) return fail(res.error.message, 500);
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: event, dept, detail });
  return NextResponse.json({ ok: true, workbook: res.data, storageNote });
}
