import { loadFindings, opportunityFor, ratesFrom } from "@/lib/engagement-data";
import { buildStartHereWorkbook } from "@/lib/workbook-builder";
import { fileSafe, metaFor, storeDeliverable, todayIso } from "@/lib/decide/deliver";
import { clientExportGate, engagementRequest, fail, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";

// GET /api/workbooks/start-here?auditId=  Start Here sheet (ranked actions + realization-rate assumptions), client-safe. Stored.
export async function GET(request: Request) {
  const r = await engagementRequest(new URL(request.url).searchParams.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;
  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return fail("The database update for this page hasn't been run yet (supabase-greg-model-migration.sql).", 409);
  const opp = opportunityFor(ctx, rows);
  const meta = metaFor(ctx);
  const { buffer, violations } = await buildStartHereWorkbook(meta.clientName, opp.actions, meta, ratesFrom(ctx.settings) as any);
  if (violations.length) return fail(`Client-output check failed on "${violations[0].slice(0, 80)}". Edit the finding text and try again.`, 422);
  const fileName = `Start_Here_${fileSafe(meta.clientName)}_${todayIso()}.xlsx`;
  await storeDeliverable(admin, ctx, { kind: "start_here", fileName, buffer });
  return xlsxResponse(buffer, fileName, { "X-Client-Check": "passed" });
}
