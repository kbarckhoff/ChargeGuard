import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { isAuditLocked } from "@/lib/audit-lock";

export const runtime = "nodejs";

// Remediation tier: record chart samples (MAR, OR logs, notes) for flagged items.
// Upload-and-store only for now: the file names, sizes and upload time are kept
// on audits.metadata.chart_samples. Files are not parsed yet.
// POST { auditId, files: [{ name, size }] } adds; DELETE { auditId, name } removes.
async function load(request: Request) {
  const sc = await createSessionClient();
  const { data: { user } } = await sc.auth.getUser();
  if (!user) return { err: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };
  const db = createAdminClient();
  const { orgId } = await resolveActiveOrg(db, user.id);
  const b = await request.json().catch(() => ({}));
  if (!b?.auditId) return { err: NextResponse.json({ error: "auditId is required" }, { status: 400 }) };
  const { data: a } = await db.from("audits").select("id, org_id, metadata").eq("id", b.auditId).maybeSingle();
  if (!a || (a as any).org_id !== orgId) return { err: NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 }) };
  if (await isAuditLocked(db, b.auditId)) return { err: NextResponse.json({ error: "This engagement is completed (locked)." }, { status: 409 }) };
  return { db, b, a, orgId, user };
}

export async function POST(request: Request) {
  try {
    const r = await load(request);
    if ("err" in r) return r.err;
    const { db, b, a, orgId, user } = r;
    const meta = (((a as any).metadata as any) || {}) as Record<string, any>;
    const list: any[] = Array.isArray(meta.chart_samples) ? meta.chart_samples : [];
    const files: any[] = Array.isArray(b.files) ? b.files.slice(0, 50) : [];
    const now = new Date().toISOString();
    for (const f of files) {
      const name = String(f?.name || "").trim().slice(0, 200);
      if (!name) continue;
      const entry = { name, size: Number(f?.size) || null, uploaded_at: now };
      const i = list.findIndex((x) => x.name === name);
      if (i >= 0) list[i] = entry; else list.push(entry);
    }
    const { error } = await db.from("audits").update({ metadata: { ...meta, chart_samples: list } }).eq("id", b.auditId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    await db.from("engagement_events").insert({ audit_id: b.auditId, org_id: orgId, actor: user.id, action: "Added chart samples", detail: files.map((f) => f?.name).filter(Boolean).join(", ") }).then(() => {}, () => {});
    return NextResponse.json({ ok: true, chart_samples: list });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const r = await load(request);
    if ("err" in r) return r.err;
    const { db, b, a } = r;
    const meta = (((a as any).metadata as any) || {}) as Record<string, any>;
    const list: any[] = (Array.isArray(meta.chart_samples) ? meta.chart_samples : []).filter((x: any) => x.name !== b.name);
    const { error } = await db.from("audits").update({ metadata: { ...meta, chart_samples: list } }).eq("id", b.auditId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, chart_samples: list });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
