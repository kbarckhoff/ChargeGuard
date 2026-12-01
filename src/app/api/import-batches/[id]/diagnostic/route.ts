import { diagnosticCsv, isMissingIngestSchema, KIND_LABEL, shortHash, type RowIssue } from "@/lib/ingest-controls";
import { fail, ingestRequest, migrationMissing } from "../../batch-server";

// Row-level diagnostic for one upload as CSV (first 20 rows with reasons, plus
// the batch-level reason). ?auditId= is required for the access check.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auditId = new URL(request.url).searchParams.get("auditId");
  const r = await ingestRequest(auditId);
  if (!r.ok) return r.res;
  const { data: b, error } = await r.db.from("import_batches").select("audit_id, kind, file_name, file_sha256, status, diagnostic").eq("id", id).maybeSingle();
  if (error) return isMissingIngestSchema(error) ? migrationMissing() : fail(error.message, 500);
  if (!b || (b as any).audit_id !== auditId) return fail("Upload not found for this engagement", 404);
  const d = ((b as any).diagnostic || {}) as any;
  const rows: RowIssue[] = Array.isArray(d.rows) ? d.rows : [];
  const why = d.halt?.message || d.message || ((b as any).status === "committed" ? "Loaded. Rows below are warnings only." : "");
  const mism = Array.isArray(d.mismatches) && d.mismatches.length
    ? " Totals: " + d.mismatches.map((m: any) => `${m.field} file ${m.file} vs loaded ${m.loaded}`).join("; ") + "." : "";
  const header = `${KIND_LABEL[(b as any).kind as keyof typeof KIND_LABEL] || "File"}: ${(b as any).file_name || ""} (${shortHash((b as any).file_sha256)}) - ${(b as any).status}. ${why}${mism}`;
  const csv = diagnosticCsv(rows, header);
  const name = `${String((b as any).file_name || "import").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "_")}_diagnostic.csv`;
  return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` } });
}
