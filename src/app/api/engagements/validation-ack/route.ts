import { NextResponse } from "next/server";
import { logEvent, ruleValidationOff } from "@/lib/engagement-data";
import { VALIDATION_ACK_LABEL, VALIDATION_OFF_TEXT, validationAckOf } from "@/lib/greg-model";
import { engagementRequest, fail, sessionUser } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/engagements/validation-ack { auditId }
// One-time "I understand, export anyway" for an engagement while rule
// validation is off (the Rule library is empty). Stored in
// audits.metadata.validation_ack { user_id, user_email, at } and logged to
// history. Allowed on a locked engagement too, since downloads still work there.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId);
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const existing = validationAckOf(ctx.audit);
  if (existing) return NextResponse.json({ ok: true, ack: existing });
  if (!(await ruleValidationOff(admin, ctx.orgId))) return fail("Rule validation is on, so there is nothing to acknowledge.");

  const user = await sessionUser();
  const ack = { user_id: ctx.userId, user_email: user?.email || null, at: new Date().toISOString() };
  const { data: a, error: readErr } = await admin.from("audits").select("metadata").eq("id", ctx.audit.id).single();
  if (readErr) return fail(readErr.message, 500);
  const meta = ((a?.metadata as any) || {}) as Record<string, any>;
  const { error } = await admin.from("audits").update({ metadata: { ...meta, validation_ack: ack } }).eq("id", ctx.audit.id);
  if (error) return fail(error.message, 500);
  await logEvent(admin, {
    auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Acknowledged rule validation is off",
    detail: `"${VALIDATION_ACK_LABEL}" ticked${ack.user_email ? ` by ${ack.user_email}` : ""}. ${VALIDATION_OFF_TEXT} Client downloads are allowed for this engagement.`,
  });
  return NextResponse.json({ ok: true, ack });
}
