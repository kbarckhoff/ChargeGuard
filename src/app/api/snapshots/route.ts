import { NextResponse } from "next/server";
import { engagementRequest, fail } from "@/lib/route-helpers";
import { recordEngagementSnapshot, verifySnapshot, SNAPSHOT_KINDS, type SnapshotKind } from "@/lib/engagement-snapshot";

// GET  /api/snapshots?auditId=            the engagement's snapshots (newest first, no payload)
// GET  /api/snapshots?auditId=&id=        one snapshot with its payload, re-hashed to check it is intact
// POST /api/snapshots { auditId, kind }   record the engagement's current state ("workbook_sent" or "completed";
//                                         "run" snapshots are written by the scan job)
const MIGRATION = "Snapshots need supabase-scan-infra-migration.sql. Run it, then try again.";

export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const r = await engagementRequest(sp.get("auditId"));
  if (!r.ok) return r.res;
  const auditId = r.ctx.audit.id;
  const id = sp.get("id");
  if (id) {
    const { data, error } = await r.admin.from("engagement_snapshots").select("id, audit_id, kind, created_by, created_at, payload, sha256").eq("id", id).eq("audit_id", auditId).maybeSingle();
    if (error) return fail(MIGRATION, 503);
    if (!data) return fail("Snapshot not found", 404);
    return NextResponse.json({ snapshot: data, intact: verifySnapshot(data as any) });
  }
  const { data, error } = await r.admin.from("engagement_snapshots").select("id, kind, created_by, created_at, sha256").eq("audit_id", auditId).order("created_at", { ascending: false }).limit(200);
  if (error) return NextResponse.json({ snapshots: [], error: MIGRATION });
  return NextResponse.json({ snapshots: data || [] });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const kind = body?.kind as SnapshotKind;
  if (!SNAPSHOT_KINDS.includes(kind) || kind === "run") return fail("kind must be workbook_sent or completed");
  const r = await engagementRequest(body?.auditId);
  if (!r.ok) return r.res;
  const out = await recordEngagementSnapshot(r.admin, { auditId: r.ctx.audit.id, orgId: r.ctx.orgId, kind, createdBy: r.ctx.userId });
  if (out.error) return fail(/engagement_snapshots|does not exist|schema cache/i.test(out.error) ? MIGRATION : out.error, 500);
  return NextResponse.json({ id: out.id, sha256: out.sha256 });
}
