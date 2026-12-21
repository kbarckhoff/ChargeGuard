import { NextResponse } from "next/server";
import { logEvent } from "@/lib/engagement-data";
import { buildDeckPptx } from "@/lib/decide/deck";
import { MIME, decideModelFor, fileSafe, storeDeliverable, todayIso } from "@/lib/decide/deliver";
import { clientExportGate, engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

// GET /api/decide/deck?auditId=  Executive deck (PowerPoint) from the opportunity model. Client-facing: gated, checked, stored.
export async function GET(request: Request) {
  const r = await engagementRequest(new URL(request.url).searchParams.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;
  const { model, migrationMissing, violations } = await decideModelFor(admin, ctx);
  if (migrationMissing || !model) return fail("The database update for this page hasn't been run yet (supabase-greg-model-migration.sql).", 409);
  if (!model.headline.findings) return fail("No client-facing findings yet. Run the analysis first.", 404);
  if (violations.length) return fail(`Client-output check failed on "${violations[0].slice(0, 80)}". Edit the finding text and try again.`, 422);
  const buf = await buildDeckPptx(model);
  const fileName = `Executive_Deck_${fileSafe(model.clientName)}_${todayIso()}.pptx`;
  const st = await storeDeliverable(admin, ctx, { kind: "deck", fileName, buffer: buf });
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Created executive deck", detail: fileName });
  return new NextResponse(new Uint8Array(buf), {
    headers: { "Content-Type": MIME.pptx, "Content-Disposition": `attachment; filename="${fileName}"`, "X-Client-Check": "passed", "X-Stored": st.stored ? "yes" : "no" },
  });
}
