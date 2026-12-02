import { NextResponse } from "next/server";
import { GREG_RULES, ruleDefaultsFor } from "@/lib/greg-model";
import { logEvent } from "@/lib/engagement-data";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/summary/phases { auditId, ref, phase: 1..4 | null }
// Per-engagement phase override for one rule family (register ref, e.g. "#20",
// "CC-2"), stored on audits.metadata.phase_overrides[ref]. null (or the default
// phase) clears the override. The default map is in greg-model RULE_DEFAULTS.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId, { write: true });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const ref = String(body?.ref || "").trim();
  if (!ref || !GREG_RULES[ref]) return fail("Unknown rule family");
  const raw = body?.phase;
  const phase = raw == null || raw === "" ? null : Number(raw);
  if (phase != null && ![1, 2, 3, 4].includes(phase)) return fail("Pick a phase from 1 to 4.");

  const { data: a } = await admin.from("audits").select("metadata").eq("id", ctx.audit.id).single();
  const meta = (a?.metadata || {}) as Record<string, any>;
  const all = { ...(meta.phase_overrides || {}) } as Record<string, number>;
  const def = ruleDefaultsFor(ref, null).phase;
  if (phase == null || phase === def) delete all[ref]; else all[ref] = phase;
  const { error } = await admin.from("audits").update({ metadata: { ...meta, phase_overrides: all } }).eq("id", ctx.audit.id);
  if (error) return fail(error.message, 500);
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Changed phase assignment",
    detail: phase == null || phase === def ? `${GREG_RULES[ref].tab.replace(/^FLAG\s*[–-]\s*/, "")}: back to the default (phase ${def})` : `${GREG_RULES[ref].tab.replace(/^FLAG\s*[–-]\s*/, "")}: phase ${phase} (default ${def})` });
  return NextResponse.json({ ok: true, phase_overrides: all });
}
