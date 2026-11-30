import { loadFindings, opportunityFor } from "@/lib/engagement-data";
import { buildStartHereWorkbook } from "@/lib/workbook-builder";
import { clientExportGate, engagementRequest, fail, fileSafe, today, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";

// GET /api/workbooks/start-here?auditId=  Start Here sheet (ranked actions), client-safe.
export async function GET(request: Request) {
  const r = await engagementRequest(new URL(request.url).searchParams.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;
  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return fail("The database update for this page hasn't been run yet (supabase-greg-model-migration.sql).", 409);
  const opp = opportunityFor(ctx, rows);
  const clientName = ctx.audit.hospital_name || "Client";
  const { buffer, violations } = buildStartHereWorkbook(clientName, opp.actions);
  if (violations.length) return fail(`Client-output check failed on "${violations[0].slice(0, 80)}". Edit the finding text and try again.`, 422);
  return xlsxResponse(buffer, `Start_Here_${fileSafe(clientName)}_${today()}.xlsx`, { "X-Client-Check": "passed" });
}
