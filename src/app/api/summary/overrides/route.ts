import { NextResponse } from "next/server";
import { logEvent } from "@/lib/engagement-data";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/summary/overrides { auditId, key, effort?, days?, deps? }
// Internal scoping fields per action (never in client files), stored on
// audits.metadata.action_overrides[key]. A blank value clears the field.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId, { write: true });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const key = String(body?.key || "").slice(0, 200);
  if (!key) return fail("Missing action key");

  const { data: a } = await admin.from("audits").select("metadata").eq("id", ctx.audit.id).single();
  const meta = (a?.metadata || {}) as Record<string, any>;
  const all = { ...(meta.action_overrides || {}) } as Record<string, Record<string, string>>;
  const cur = { ...(all[key] || {}) };
  for (const f of ["effort", "days", "deps"] as const) {
    if (!(f in (body || {}))) continue;
    const v = String(body[f] ?? "").trim().slice(0, 1000);
    if (v) cur[f] = v; else delete cur[f];
  }
  if (Object.keys(cur).length) all[key] = cur; else delete all[key];
  const { error } = await admin.from("audits").update({ metadata: { ...meta, action_overrides: all } }).eq("id", ctx.audit.id);
  if (error) return fail(error.message, 500);
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Updated internal scoping fields", detail: "Effort, days to cash or dependencies on one action" });
  return NextResponse.json({ ok: true, override: all[key] || {} });
}
