import { NextResponse } from "next/server";
import { isMissingIngestSchema } from "@/lib/ingest-controls";
import { fail, failBatch, ingestRequest, migrationMissing, type BatchRow } from "../../batch-server";

// Stop an upload that broke part-way (a chunk was rejected, the browser hit an
// error). Staged rows are deleted; the live table was never touched.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const r = await ingestRequest(body?.auditId);
    if (!r.ok) return r.res;
    const { data, error } = await r.db.from("import_batches").select("*").eq("id", id).maybeSingle();
    if (error) return isMissingIngestSchema(error) ? migrationMissing() : fail(error.message, 500);
    const b = data as BatchRow | null;
    if (!b || b.audit_id !== body?.auditId) return fail("Upload not found for this engagement", 404);
    if (b.status !== "staging") return NextResponse.json({ success: true, status: b.status });
    const message = typeof body?.message === "string" && body.message.trim() ? body.message.trim().slice(0, 500) : "The upload stopped before it finished.";
    await failBatch(r.db, b, r.userId, { reason: "aborted", message: `${message} Nothing was loaded.` });
    return NextResponse.json({ success: true, status: "failed" });
  } catch (e: any) {
    return fail(e?.message || "Could not stop the upload", 500);
  }
}
