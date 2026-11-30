import { DEPARTMENTS } from "@/lib/greg-model";
import { departmentContents, loadFindings, logEvent, opportunityFor } from "@/lib/engagement-data";
import { buildDepartmentWorkbook, sheetName } from "@/lib/workbook-builder";
import { clientExportGate, engagementRequest, fail, fileSafe, today, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";

// GET /api/workbooks/build?auditId=&department=
// Builds the department workbook (Start Here, <Department>, Open Items) and
// downloads it. Creates the workbooks row as a draft the first time.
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
  const c = await departmentContents(admin, ctx, rows, dept);
  if (!c.findings.length) return fail("This department has no findings it can act on, so it gets no workbook.", 404);

  const { data: wbRow, error: wbErr } = await admin.from("workbooks").select("id, version").eq("audit_id", ctx.audit.id).eq("department", dept).maybeSingle();
  if (wbErr) return fail("The workbooks table is missing. Run supabase-greg-model-migration.sql.", 409);
  if (!wbRow && !ctx.locked) await admin.from("workbooks").insert({ audit_id: ctx.audit.id, org_id: ctx.orgId, department: dept, status: "draft" });
  const version = wbRow?.version || 1;

  const opp = opportunityFor(ctx, rows);
  const clientName = ctx.audit.hospital_name || "Client";
  const { buffer, violations } = buildDepartmentWorkbook({
    clientName, department: dept, version, marker: `${ctx.audit.id}|${dept}`,
    actions: opp.actions, questions: c.questions, lines: c.lines, openItems: c.openItems,
  });
  if (violations.length) {
    return fail(`Client-output check failed: ${violations.length} cell${violations.length === 1 ? "" : "s"} still mention a rule number or internal term (for example "${violations[0].slice(0, 80)}"). Edit the finding text and try again.`, 422);
  }
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Built workbook", dept, detail: `Version ${version}: ${c.questions.length} questions, ${c.lines.length} lines` });
  return xlsxResponse(buffer, `${fileSafe(sheetName(dept))}_Workbook_${fileSafe(clientName)}_v${version}_${today()}.xlsx`, { "X-Client-Check": "passed" });
}
