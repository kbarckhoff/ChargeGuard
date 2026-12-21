import { NextResponse } from "next/server";
import { isMissingIngestSchema, KIND_LABEL } from "@/lib/ingest-controls";
import { fail, failBatch, ingestRequest, logIngestEvent, migrationMissing, totalFieldsFor, type BatchRow } from "../../batch-server";

export const maxDuration = 300;

// Finish a controlled upload. ingest_commit_batch (supabase-ingest-controls-
// migration.sql) does the whole swap in one transaction: row count check,
// delete the previous rows for this file slot, insert the staged rows, recompute
// totals from the live rows and compare to the cent, mark superseded/committed.
// On any mismatch nothing changes in the live table and the batch is failed.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const auditId = body?.auditId;
    const r = await ingestRequest(auditId, { write: true });
    if (!r.ok) return r.res;
    const { db, userId } = r;

    const { data: bRow, error: bErr } = await db.from("import_batches").select("*").eq("id", id).maybeSingle();
    if (bErr) return isMissingIngestSchema(bErr) ? migrationMissing() : fail(bErr.message, 500);
    const b = bRow as BatchRow | null;
    if (!b || b.audit_id !== auditId) return fail("Upload not found for this engagement", 404);
    if (b.status !== "staging") return fail(`This upload is already ${b.status}.`, 409);

    const { data: res, error } = await db.rpc("ingest_commit_batch", { p_batch_id: b.id, p_total_fields: totalFieldsFor(b.kind) });
    if (error) {
      if (isMissingIngestSchema(error)) return migrationMissing();
      await failBatch(db, b, userId, { reason: "load_error", message: `The database could not finish the load: ${error.message}. Nothing was loaded.` });
      return fail(`${KIND_LABEL[b.kind]} not loaded: ${error.message}`, 500);
    }
    const out = (res || {}) as any;
    if (!out.ok) {
      await logIngestEvent(db, b, userId, false, out.message);
      return NextResponse.json({ error: out.message || "The file did not pass the load checks. Nothing was loaded.", diagnostic: out }, { status: 422 });
    }

    // Kind-specific bookkeeping that used to happen per chunk.
    if (b.kind === "cdm") {
      const { data: a } = await db.from("audits").select("metadata").eq("id", b.audit_id).maybeSingle();
      const meta = (((a as any)?.metadata as any) || {}) as Record<string, any>;
      meta.cdm_file = {
        name: b.file_name, headers: b.header_list || [], rows: out.rows_loaded,
        imported_at: new Date().toISOString(), batch_id: b.id, sha256: b.file_sha256,
      };
      await db.from("audits").update({ metadata: meta, total_charge_items: out.rows_loaded }).eq("id", b.audit_id);
    }
    await logIngestEvent(db, b, userId, true);
    return NextResponse.json({ success: true, batchId: b.id, rowsLoaded: out.rows_loaded, serverTotals: out.server_totals });
  } catch (e: any) {
    return fail(e?.message || "Could not finish the upload", 500);
  }
}
