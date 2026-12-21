import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { isAuditLocked } from "@/lib/audit-lock";
import { resolveActiveOrg } from "@/lib/active-org";
import { isMissingColumnError } from "@/lib/greg-model";
import { mapCdmRow } from "@/lib/import-mappers";
import { stageRecords, stagingBatch } from "@/app/api/import-batches/batch-server";

// Vercel Hobby: API routes get 60s (vs 10s for Server Actions)
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );

    // Verify auth
    const sessionClient = await createSessionClient();
    const { data: { user } } = await sessionClient.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    // Get org_id (active client for platform owners)
    const { orgId: __org } = await resolveActiveOrg(supabaseAdmin, user.id);
    const userData = __org ? { org_id: __org } : null;
    if (!userData) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const { auditId, items, columnMappings, saveMappingAs, replace: replaceIn, fileType, fileHeaders, rowOffset, fileName, totalRows, batchId, sourceRows } = await request.json();
    // Controlled upload (ingest controls): rows are staged on the batch and only
    // reach charge_items at POST /api/import-batches/<id>/commit. The first chunk
    // still remembers the column mapping.
    const staged = typeof batchId === "string" && !!batchId;
    const firstChunk = staged ? rowOffset === 0 : !!replaceIn;
    const replace = staged ? false : replaceIn;

    if (!auditId || !items || !columnMappings) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    // Deterministic signature for a set of column headers, so the next upload
    // with the same headers can re-use this mapping automatically.
    const headerSig = (headers: string[]) =>
      headers.map((h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean).sort().join("|");

    // The engagement must belong to the user's active client.
    const { data: own } = await supabaseAdmin.from("audits").select("org_id, metadata").eq("id", auditId).maybeSingle();
    if (!own || (own as any).org_id !== userData.org_id) {
      return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });
    }

    if (await isAuditLocked(supabaseAdmin, auditId)) {
      return NextResponse.json({ error: "This quarter is completed (locked). Reopen it to import." }, { status: 409 });
    }

    let batch: { id: string } | null = null;
    if (staged) {
      const b = await stagingBatch(supabaseAdmin, batchId, auditId, "cdm", userData.org_id);
      if (!b.ok) return b.res;
      batch = b.batch;
    }

    // Replace existing charge items for this audit (first chunk of a fresh upload)
    if (replace) {
      await supabaseAdmin.from("charge_items").delete().eq("audit_id", auditId);
    }

    // Remember the uploaded file on the engagement: its name and the header list in
    // file order (raw_data is jsonb, which does not keep key order). The Findings
    // grid uses these for its columns and caption.
    if (!staged && replace && Array.isArray(fileHeaders) && fileHeaders.length) {
      const meta = (((own as any).metadata as any) || {}) as Record<string, any>;
      meta.cdm_file = {
        name: typeof fileName === "string" && fileName.trim() ? fileName.trim().slice(0, 255) : null,
        headers: (fileHeaders as unknown[]).map((h) => String(h)),
        rows: typeof totalRows === "number" && Number.isFinite(totalRows) ? totalRows : null,
        imported_at: new Date().toISOString(),
      };
      await supabaseAdmin.from("audits").update({ metadata: meta }).eq("id", auditId);
    }

    // Optionally save the column mapping under a user-supplied name.
    if (saveMappingAs && (!staged || firstChunk)) {
      const sampleHeaders = Object.values(columnMappings).filter(Boolean) as string[];
      await supabaseAdmin.from("cdm_import_configs").insert({
        org_id: userData.org_id,
        name: saveMappingAs,
        column_mappings: columnMappings,
        sample_headers: sampleHeaders,
        created_by: user.id,
      });
    }

    // Auto-remember the mapping keyed by file type + header signature (first
    // chunk only). Next time a file with the same headers is uploaded, the client
    // finds this config and applies the mapping without the user re-matching.
    if (firstChunk && Array.isArray(fileHeaders) && fileHeaders.length) {
      const sig = headerSig(fileHeaders as string[]);
      const name = `auto:${String(fileType || "cdm")}:${sig}`;
      await supabaseAdmin.from("cdm_import_configs").delete().eq("org_id", userData.org_id).eq("name", name);
      await supabaseAdmin.from("cdm_import_configs").insert({
        org_id: userData.org_id,
        name,
        column_mappings: columnMappings,
        sample_headers: fileHeaders,
        created_by: user.id,
      });
    }

    // Transform rows (mapping in src/lib/import-mappers.ts, shared with the offline harness).
    const baseRow = typeof rowOffset === "number" ? rowOffset : null;
    const chargeItems = items.map((row: Record<string, string>, idx: number) => ({
      audit_id: auditId,
      org_id: userData.org_id,
      // 1-based position in the source file (record 1 = first data row).
      ...(Array.isArray(sourceRows) && Number.isFinite(sourceRows[idx]) ? { source_row: sourceRows[idx] }
        : baseRow != null ? { source_row: baseRow + idx + 1 } : {}),
      ...mapCdmRow(row, columnMappings),
    }));

    if (staged && batch) {
      const r = await stageRecords(supabaseAdmin, batch.id, chargeItems, typeof rowOffset === "number" ? rowOffset : 0);
      if (r.error) return NextResponse.json({ error: `Rows were not accepted: ${r.error}`, staged: r.staged }, { status: 500 });
      return NextResponse.json({ success: true, staged: r.staged, total: chargeItems.length });
    }

    // Batch insert — larger batches for speed
    const BATCH_SIZE = 2000;
    let inserted = 0;
    const errors: string[] = [];
    let noRaw = false;
    const stripRaw = (r: Record<string, unknown>) => { const o = { ...r }; delete o.raw_data; return o; };

    for (let i = 0; i < chargeItems.length; i += BATCH_SIZE) {
      const batch = chargeItems.slice(i, i + BATCH_SIZE);
      let { error } = await supabaseAdmin.from("charge_items").insert(noRaw ? batch.map(stripRaw) : batch);
      if (error && !noRaw && isMissingColumnError(error) && /raw_data/.test(error.message || "")) {
        noRaw = true;
        ({ error } = await supabaseAdmin.from("charge_items").insert(batch.map(stripRaw)));
      }
      if (error) {
        console.error(`Batch error at row ${i}:`, JSON.stringify(error));
        errors.push(`Row ${i}: ${error.message}`);
        // Continue with remaining batches instead of failing entirely
      } else {
        inserted += batch.length;
      }
    }

    // Update audit total
    await supabaseAdmin
      .from("audits")
      .update({ total_charge_items: inserted })
      .eq("id", auditId);

    return NextResponse.json({
      success: true,
      inserted,
      total: chargeItems.length,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (err: any) {
    console.error("Import error:", err?.message || err);
    return NextResponse.json(
      { error: "Import failed", detail: err?.message },
      { status: 500 }
    );
  }
}
