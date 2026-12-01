import { NextResponse } from "next/server";
import { auditContext } from "@/components/findings2/server";
import { PRESENCE_WINDOW_MS, isMissingTable, othersPresent, type PresenceRow } from "@/components/findings2/multi-analyst";

export const runtime = "nodejs";

// POST /api/findings2/presence { auditId, page }
// Heartbeat for the signed-in analyst on an engagement (upsert into
// engagement_presence), then the other analysts seen in the last 2 minutes.
// Pages poll this every 60 seconds. Before supabase-multi-analyst-migration.sql
// runs it answers { others: [], missing: true }.
export async function POST(request: Request) {
  try {
    const b = await request.json().catch(() => ({}));
    const ctx = await auditContext(b?.auditId);
    if ("error" in ctx) return NextResponse.json({ error: ctx.error }, { status: ctx.status });
    const { db, audit, orgId, userId } = ctx;
    const page = String(b?.page || "").slice(0, 40) || null;
    const now = new Date();

    const up = await db.from("engagement_presence").upsert(
      { audit_id: audit.id, user_id: userId, org_id: orgId, page, seen_at: now.toISOString() },
      { onConflict: "audit_id,user_id" },
    );
    if (up.error) {
      if (isMissingTable(up.error)) return NextResponse.json({ others: [], missing: true });
      return NextResponse.json({ others: [], error: up.error.message });
    }

    const since = new Date(now.getTime() - PRESENCE_WINDOW_MS).toISOString();
    const { data } = await db.from("engagement_presence").select("user_id, seen_at, page")
      .eq("audit_id", audit.id).gte("seen_at", since).neq("user_id", userId).limit(50);
    const rows = othersPresent((data || []) as PresenceRow[], userId, now.getTime());
    if (rows.length) {
      const { data: us } = await db.from("users").select("id, full_name, email").in("id", rows.map((r) => r.user_id));
      const names = new Map(((us || []) as any[]).map((u) => [u.id, u.full_name || u.email || "Another analyst"]));
      for (const r of rows) r.name = names.get(r.user_id) || "Another analyst";
    }
    return NextResponse.json({ others: rows.map((r) => ({ name: r.name, page: r.page || null, seen_at: r.seen_at })) });
  } catch (e: any) {
    return NextResponse.json({ others: [], error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
