import { DEPARTMENTS } from "@/lib/greg-model";
import { loadFindings, logEvent } from "@/lib/engagement-data";
import { buildDeptFile, storeDeliverable } from "@/lib/decide/deliver";
import { clientExportGate, engagementRequest, fail, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// GET /api/workbooks/build?auditId=&department=
// Builds one department's workbook (Start Here, <Department>, Open Items) for
// sending to that department alone, stores a copy (deliverables) and downloads
// it. Creates the workbooks row as a draft the first time. The single client
// workbook with every department is /api/workbooks/client.
export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const r = await engagementRequest(sp.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const dept = sp.get("department") || "";
  if (!(DEPARTMENTS as readonly string[]).includes(dept)) return fail("Unknown department");
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;

  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return fail("The database update for workbooks hasn't been run yet (supabase-greg-model-migration.sql).", 409);

  const { data: wbRow, error: wbErr } = await admin.from("workbooks").select("id, version").eq("audit_id", ctx.audit.id).eq("department", dept).maybeSingle();
  if (wbErr) return fail("The workbooks table is missing. Run supabase-greg-model-migration.sql.", 409);
  const version = wbRow?.version || 1;

  const built = await buildDeptFile(admin, ctx, rows, dept, version);
  if (!built.contents.findings.length) return fail("This department has no findings it can act on, so it gets no workbook.", 404);
  if (built.violations.length) {
    return fail(`Client-output check failed: ${built.violations.length} cell${built.violations.length === 1 ? "" : "s"} still mention a rule number or internal term (for example "${built.violations[0].slice(0, 80)}"). Edit the finding text and try again.`, 422);
  }
  if (!wbRow && !ctx.locked) await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: dept, status: "draft" });
  const st = await storeDeliverable(admin, ctx, { kind: "dept_workbook", department: dept, fileName: built.fileName, buffer: built.buffer, version });
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Built workbook", dept, detail: `Version ${version}: ${built.contents.questions.length} questions, ${built.contents.lines.length} lines` });
  return xlsxResponse(built.buffer, built.fileName, { "X-Client-Check": "passed", "X-Stored": st.stored ? "yes" : "no", "X-SHA256": st.sha256 });
}
