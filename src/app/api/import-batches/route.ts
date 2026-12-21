import { NextResponse } from "next/server";
import { INGEST_KINDS, INGEST_MIGRATION_MSG, isMissingIngestSchema, type IngestKind } from "@/lib/ingest-controls";
import { fail, ingestRequest, logIngestEvent, migrationMissing } from "./batch-server";

export const maxDuration = 300;

// Import batches (ingest controls).
//   GET  ?auditId=        every batch for the engagement, newest first (Review Imports history)
//   POST { auditId, kind, scope?, fileName, sha256, byteSize, headers, rowsExpected, totals, diagnostic, failed? }
//        -> { batchId } for a new staging batch, or records a failed (halted) file.
// Rows are then sent to the kind's import route with { batchId } and the batch
// is finished with POST /api/import-batches/<id>/commit.

export async function GET(request: Request) {
  const auditId = new URL(request.url).searchParams.get("auditId");
  const r = await ingestRequest(auditId);
  if (!r.ok) return r.res;
  const { data, error } = await r.db.from("import_batches")
    .select("id, kind, scope, file_name, file_sha256, byte_size, header_list, rows_expected, rows_loaded, totals, server_totals, status, diagnostic, created_by, created_at, committed_at, superseded_at")
    .eq("audit_id", auditId).order("created_at", { ascending: false }).limit(300);
  if (error) {
    if (isMissingIngestSchema(error)) return NextResponse.json({ available: false, message: INGEST_MIGRATION_MSG, batches: [] });
    return fail(error.message, 500);
  }
  // Names for "who uploaded".
  const ids = [...new Set((data || []).map((b: any) => b.created_by).filter(Boolean))];
  const names = new Map<string, string>();
  if (ids.length) {
    const { data: us } = await r.db.from("users").select("id, full_name, email").in("id", ids);
    for (const u of us || []) names.set(u.id, u.full_name || u.email || "");
  }
  return NextResponse.json({ available: true, batches: (data || []).map((b: any) => ({ ...b, created_by_name: names.get(b.created_by) || null })) });
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { auditId, kind, scope, fileName, sha256, byteSize, headers, rowsExpected, totals, diagnostic, failed } = body || {};
    if (!INGEST_KINDS.includes(kind)) return fail("Unknown file kind");
    const r = await ingestRequest(auditId, { write: true });
    if (!r.ok) return r.res;
    const { db, userId, orgId } = r;
    const k = kind as IngestKind;
    const sc = k === "peer" && scope ? String(scope).trim().replace(/\s+/g, " ").slice(0, 200) : null;

    // Fail and clear any staging batch older than an hour (any engagement).
    const { error: cErr } = await db.rpc("ingest_cleanup_abandoned", {});
    if (cErr && isMissingIngestSchema(cErr)) return migrationMissing();

    const row = {
      audit_id: auditId, org_id: orgId, kind: k, scope: sc,
      file_name: typeof fileName === "string" ? fileName.slice(0, 255) : null,
      file_sha256: typeof sha256 === "string" && /^[0-9a-f]{64}$/i.test(sha256) ? sha256.toLowerCase() : null,
      byte_size: Number.isFinite(byteSize) ? Math.round(byteSize) : null,
      header_list: Array.isArray(headers) ? headers.slice(0, 500).map((h: any) => String(h)) : [],
      rows_expected: Number.isFinite(rowsExpected) ? Math.max(0, Math.round(rowsExpected)) : 0,
      totals: totals && typeof totals === "object" ? totals : {},
      diagnostic: diagnostic && typeof diagnostic === "object" ? diagnostic : null,
      created_by: userId,
    };

    if (failed) {
      // A file that halted in the browser (missing columns, bad codes): record it, load nothing.
      const { data, error } = await db.from("import_batches").insert({ ...row, status: "failed", rows_loaded: 0 }).select("id").single();
      if (error) return isMissingIngestSchema(error) ? migrationMissing() : fail(error.message, 500);
      await logIngestEvent(db, row, userId, false, row.diagnostic?.halt?.message || row.diagnostic?.message);
      return NextResponse.json({ batchId: data.id, status: "failed" });
    }

    if (!row.rows_expected) return fail("The file has no rows to load.");

    // A newer upload of the same file slot replaces any unfinished one.
    let q = db.from("import_batches").select("id").eq("audit_id", auditId).eq("kind", k).eq("status", "staging");
    q = sc ? q.eq("scope", sc) : q.is("scope", null);
    const { data: open, error: oErr } = await q;
    if (oErr) return isMissingIngestSchema(oErr) ? migrationMissing() : fail(oErr.message, 500);
    for (const o of open || []) {
      await db.from("import_batch_rows").delete().eq("batch_id", o.id);
      await db.from("import_batches").update({ status: "failed", rows_loaded: 0, diagnostic: { reason: "replaced", message: "A newer upload of this file started before this one finished. Nothing was loaded from it." } }).eq("id", o.id);
    }

    const { data, error } = await db.from("import_batches").insert({ ...row, status: "staging" }).select("id").single();
    if (error) return isMissingIngestSchema(error) ? migrationMissing() : fail(error.message, 500);
    return NextResponse.json({ batchId: data.id, status: "staging" });
  } catch (e: any) {
    return fail(e?.message || "Could not start the upload", 500);
  }
}
