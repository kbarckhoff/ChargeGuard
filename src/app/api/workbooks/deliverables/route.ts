import { NextResponse } from "next/server";
import { logEvent } from "@/lib/engagement-data";
import { KIND_LABEL, MIME, isMissingTable, listDeliverables, sha256, type DeliverableKind } from "@/lib/decide/deliver";
import { engagementRequest, fail } from "@/lib/route-helpers";

export const runtime = "nodejs";

const MISSING = "Stored files aren't available until supabase-deliverables-migration.sql is run.";

// GET /api/workbooks/deliverables?auditId=          list stored files (no bytes)
// GET /api/workbooks/deliverables?auditId=&id=      download the exact stored file
export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const r = await engagementRequest(sp.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const id = sp.get("id");
  if (!id) {
    const { rows, missing } = await listDeliverables(admin, ctx.audit.id);
    return NextResponse.json({ ok: true, missing, note: missing ? MISSING : null, rows: rows.map((x) => ({ ...x, label: KIND_LABEL[x.kind as DeliverableKind] || x.kind })) });
  }
  const { data, error } = await admin.from("deliverables").select("id, audit_id, file_name, content_b64, sha256").eq("id", id).eq("audit_id", ctx.audit.id).maybeSingle();
  if (error) return fail(isMissingTable(error) ? MISSING : error.message, isMissingTable(error) ? 409 : 500);
  if (!data) return fail("That file isn't stored for this engagement.", 404);
  const bytes = Buffer.from(data.content_b64, "base64");
  if (sha256(bytes) !== data.sha256) return fail("The stored file doesn't match its fingerprint. It was not downloaded.", 500);
  const ext = (/\.([a-z]+)$/i.exec(data.file_name)?.[1] || "xlsx").toLowerCase();
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${data.file_name.replace(/[^A-Za-z0-9._ -]/g, "_")}"`,
      "X-SHA256": data.sha256,
    },
  });
}

// POST /api/workbooks/deliverables { auditId, id, action: "sent" }
// Marks a stored file (narrative, deck, SOW draft...) as sent.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const r = await engagementRequest(body?.auditId, { write: true });
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  if (body?.action !== "sent") return fail("Unknown action");
  const { data, error } = await admin.from("deliverables").select("id, kind, department, file_name, sent_at").eq("id", String(body?.id || "")).eq("audit_id", ctx.audit.id).maybeSingle();
  if (error) return fail(isMissingTable(error) ? MISSING : error.message, isMissingTable(error) ? 409 : 500);
  if (!data) return fail("That file isn't stored for this engagement.", 404);
  if (data.kind === "internal_report") return fail("The internal report is never sent to the client.");
  if (!data.sent_at) {
    const { error: e2 } = await admin.from("deliverables").update({ sent_at: new Date().toISOString() }).eq("id", data.id);
    if (e2) return fail(e2.message, 500);
  }
  await logEvent(admin, { auditId: ctx.audit.id, orgId: ctx.orgId, actor: ctx.userId, action: "Marked file sent", dept: data.department, detail: `${KIND_LABEL[data.kind as DeliverableKind] || data.kind}: ${data.file_name}` });
  return NextResponse.json({ ok: true });
}
