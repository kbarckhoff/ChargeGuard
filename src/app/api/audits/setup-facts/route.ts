import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { isAuditLocked } from "@/lib/audit-lock";
import { QUESTION_BY_ID, isAnswered } from "@/lib/setup-questions";

export const runtime = "nodejs";

// Save setup-question answers onto audits.metadata.setup_facts (keys q1..q30).
// Body: { auditId, facts: { q1: "...", ... }, merge?: boolean }
//   merge true (default): only the keys sent are changed; a blank value clears one.
//   merge false: the sent object replaces every answer.
export async function POST(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const db = createAdminClient();
    const { orgId } = await resolveActiveOrg(db, user.id);

    const body = await request.json().catch(() => ({}));
    const { auditId, facts } = body || {};
    const merge = body?.merge !== false;
    if (!auditId || !facts || typeof facts !== "object") return NextResponse.json({ error: "auditId and facts are required" }, { status: 400 });

    const { data: a } = await db.from("audits").select("id, org_id, metadata").eq("id", auditId).maybeSingle();
    if (!a || (a as any).org_id !== orgId) return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });
    if (await isAuditLocked(db, auditId)) return NextResponse.json({ error: "This engagement is completed (locked)." }, { status: 409 });

    const meta = ((a as any).metadata || {}) as Record<string, any>;
    const next: Record<string, string> = merge ? { ...(meta.setup_facts || {}) } : {};
    let changed = 0;
    for (const [k, v] of Object.entries(facts as Record<string, unknown>)) {
      if (!QUESTION_BY_ID[k]) continue; // only q1..q30
      const val = String(v ?? "").trim().slice(0, 2000);
      if (val) { if (next[k] !== val) changed++; next[k] = val; }
      else if (k in next) { delete next[k]; changed++; }
    }
    const { error } = await db.from("audits").update({ metadata: { ...meta, setup_facts: next } }).eq("id", auditId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    if (changed) {
      const answered = Object.values(next).filter(isAnswered).length;
      await db.from("engagement_events").insert({
        audit_id: auditId, org_id: orgId, actor: user.id, action: "Updated setup answers",
        detail: `${changed} answer${changed === 1 ? "" : "s"} changed. ${answered} answered in total.`,
      }).then(() => {}, () => {});
    }
    return NextResponse.json({ ok: true, facts: next, changed });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
