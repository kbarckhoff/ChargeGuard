import { loadFindings, logEvent, opportunityFor } from "@/lib/engagement-data";
import { buildScopingWorkbook, buildSowWorkbook, clientSafe, hasClientViolation } from "@/lib/workbook-builder";
import { clientExportGate, engagementRequest, fail, fileSafe, today, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";

// GET /api/summary/phase-export?auditId=&phase=1..4&kind=sow|scoping
//   sow      SOW draft (client-safe: actions, owners, dollars, confidence, timeline)
//   scoping  internal scoping sheet (adds effort, days to cash, dependencies)
export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const r = await engagementRequest(sp.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const phase = Number(sp.get("phase"));
  const kind = sp.get("kind") === "scoping" ? "scoping" : "sow";
  if (![1, 2, 3, 4].includes(phase)) return fail("Pick a phase (1 to 4).");

  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return fail("The database update for this page hasn't been run yet (supabase-greg-model-migration.sql).", 409);
  const actions = opportunityFor(ctx, rows).actions.filter((a) => a.phase === phase);
  const clientName = ctx.audit.hospital_name || "Client";

  if (kind === "sow") {
    const gate = await clientExportGate(admin, ctx);
    if (gate) return gate;
    const bad = actions.map((a) => clientSafe(a.text)).find(hasClientViolation);
    if (bad) return fail(`Client-output check failed on "${bad.slice(0, 80)}". Edit the finding text and try again.`, 422);
  }
  const buf = kind === "sow" ? buildSowWorkbook(clientName, phase, actions) : buildScopingWorkbook(clientName, phase, actions);
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId,
    action: kind === "sow" ? "Created SOW draft" : "Downloaded scoping sheet", detail: `Phase ${phase}: ${actions.length} actions` });
  return xlsxResponse(buf, `${kind === "sow" ? "SOW_Draft" : "Scoping_Sheet_INTERNAL"}_Phase${phase}_${fileSafe(clientName)}_${today()}.xlsx`);
}
