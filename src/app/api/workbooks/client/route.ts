import { NextResponse } from "next/server";
import { loadFindings, logEvent } from "@/lib/engagement-data";
import { buildClientFile, markLatestSent, storeDeliverable } from "@/lib/decide/deliver";
import { clientExportGate, engagementRequest, fail, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

const VERSION_KEY = "client_workbook_version";

// GET /api/workbooks/client?auditId=
// The single client workbook: Start Here + one tab per department with at least
// one qualifying finding + Open Items. Stored (deliverables) and downloaded.
export async function GET(request: Request) {
  const r = await engagementRequest(new URL(request.url).searchParams.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;
  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return fail("The database update for workbooks hasn't been run yet (supabase-greg-model-migration.sql).", 409);
  const version = Number(ctx.audit.metadata?.[VERSION_KEY]) || 1;
  const built = await buildClientFile(admin, ctx, rows, version);
  if (!built.departments.length) return fail("No department has a finding it can act on yet, so there is no client workbook.", 404);
  if (built.violations.length) {
    return fail(`Client-output check failed: ${built.violations.length} cell${built.violations.length === 1 ? "" : "s"} still mention a rule number or internal term (for example "${built.violations[0].slice(0, 80)}"). Edit the finding text and try again.`, 422);
  }
  const st = await storeDeliverable(admin, ctx, { kind: "client_workbook", fileName: built.fileName, buffer: built.buffer, version });
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Built workbook", detail: `Client workbook version ${version}: ${built.departments.length} department tabs, ${built.findings} findings` });
  return xlsxResponse(built.buffer, built.fileName, { "X-Client-Check": "passed", "X-Stored": st.stored ? "yes" : "no", "X-SHA256": st.sha256 });
}

// POST /api/workbooks/client { auditId, action: "sent" | "new_version" }
// Marks the client workbook as sent: the latest stored copy gets sent_at (built
// and stored now if none was stored), and every department tab in it moves to
// Sent on the Workbooks page. new_version bumps the version first.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId, { write: true });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const action = String(body?.action || "");
  if (action !== "sent" && action !== "new_version") return fail("Unknown action");
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;

  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return fail("The database update for workbooks hasn't been run yet (supabase-greg-model-migration.sql).", 409);
  const meta = (ctx.audit.metadata || {}) as Record<string, any>;
  let version = Number(meta[VERSION_KEY]) || 1;
  if (action === "new_version") {
    version += 1;
    await admin.from("audits").update({ metadata: { ...meta, [VERSION_KEY]: version } }).eq("id", ctx.audit.id);
    ctx.audit.metadata = { ...meta, [VERSION_KEY]: version };
  }

  // The file that goes out: the latest stored copy, or (new version / none stored) build and store it now.
  const built = await buildClientFile(admin, ctx, rows, version);
  if (built.violations.length) return fail(`Client-output check failed on "${built.violations[0].slice(0, 80)}". Edit the finding text and try again.`, 422);
  let stored: { id: string | null; missing: boolean } = { id: null, missing: false };
  if (action === "sent") stored = await markLatestSent(admin, ctx, "client_workbook", null);
  if (!stored.id && !stored.missing) {
    const st = await storeDeliverable(admin, ctx, { kind: "client_workbook", fileName: built.fileName, buffer: built.buffer, version, sent: true });
    stored = { id: st.id, missing: st.missing };
  }

  const now = new Date().toISOString();
  for (const dept of built.departments) {
    const { data: row } = await admin.from("workbooks").select("id").eq("audit_id", ctx.audit.id).eq("department", dept).maybeSingle();
    const patch = { status: "sent", sent_at: now, updated_at: now };
    if (row) await admin.from("workbooks").update(patch).eq("id", row.id);
    else await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: dept, ...patch });
  }
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: action === "sent" ? "Marked workbook sent" : "Sent updated workbook",
    detail: `Client workbook version ${version} (${built.departments.join(", ")})` });
  return NextResponse.json({ ok: true, version, departments: built.departments, storedId: stored.id, storageMissing: stored.missing });
}
