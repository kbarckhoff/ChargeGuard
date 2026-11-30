import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { isAuditLocked } from "@/lib/audit-lock";
import { resolveActiveOrg } from "@/lib/active-org";
import { isMissingColumnError } from "@/lib/greg-model";

// Vercel Hobby: API routes get 60s (vs 10s for Server Actions)
export const maxDuration = 60;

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

    const { auditId, items, columnMappings, saveMappingAs, replace, fileType, fileHeaders, rowOffset, fileName, totalRows } = await request.json();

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

    // Replace existing charge items for this audit (first chunk of a fresh upload)
    if (replace) {
      await supabaseAdmin.from("charge_items").delete().eq("audit_id", auditId);
    }

    // Remember the uploaded file on the engagement: its name and the header list in
    // file order (raw_data is jsonb, which does not keep key order). The Findings
    // grid uses these for its columns and caption.
    if (replace && Array.isArray(fileHeaders) && fileHeaders.length) {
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
    if (saveMappingAs) {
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
    if (replace && Array.isArray(fileHeaders) && fileHeaders.length) {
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

    // Real, insertable columns on charge_items. Any mapped target outside this
    // set is ignored so a bad/stale mapping can never fail the entire import.
    const KNOWN_CDM_COLUMNS = new Set([
      "procedure_number", "charge_description", "hcpcs_cpt_code", "revenue_code",
      "department", "department_gl", "gross_charge", "unit_of_service", "units_billed",
      "ndc_code", "modifier_1", "modifier_2", "modifier_3", "service_line",
    ]);

    // Transform rows
    const baseRow = typeof rowOffset === "number" ? rowOffset : null;
    const chargeItems = items.map((row: Record<string, string>, idx: number) => {
      // The original row, header -> value, all as text (codes keep leading zeros).
      const raw: Record<string, string> = {};
      for (const [k, v] of Object.entries(row || {})) raw[String(k)] = v == null ? "" : String(v);
      const mapped: Record<string, unknown> = {
        audit_id: auditId,
        org_id: userData.org_id,
        raw_data: raw,
        // 1-based position in the source file (record 1 = first data row).
        ...(baseRow != null ? { source_row: baseRow + idx + 1 } : {}),
      };

      Object.entries(columnMappings).forEach(([targetCol, sourceCol]) => {
        // Only map to real charge_items columns. An unknown target (e.g. a stale
        // saved mapping or a future field) is skipped rather than failing the
        // whole insert with a "column not in schema cache" error.
        if (!KNOWN_CDM_COLUMNS.has(targetCol)) return;
        if (sourceCol && row[sourceCol as string] !== undefined) {
          const val = String(row[sourceCol as string] || "");
          if (targetCol === "gross_charge") {
            // "$1,234.00" and accounting negatives "(1,234.00)" both parse.
            const t = val.replace(/[,$\s]/g, "");
            const neg = /^\(.*\)$/.test(t);
            const n = parseFloat(neg ? t.slice(1, -1) : t);
            mapped[targetCol] = Number.isFinite(n) && n !== 0 ? (neg ? -n : n) : null;
          } else if (targetCol === "units_billed") {
            mapped[targetCol] = parseInt(val.replace(/[,\s]/g, "")) || 1;
          } else {
            mapped[targetCol] = val || null;
          }
        }
      });

      if (!mapped.charge_description) {
        mapped.charge_description = "UNMAPPED";
      }

      return mapped;
    });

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
