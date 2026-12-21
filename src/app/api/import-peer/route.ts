import { NextResponse } from "next/server";
import { resolveActiveOrg } from "@/lib/active-org";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { isAuditLocked } from "@/lib/audit-lock";
import { isMissingIngestSchema, sumFields } from "@/lib/ingest-controls";
import { logIngestEvent, stageRecords, totalFieldsFor } from "@/app/api/import-batches/batch-server";

export const maxDuration = 300;

const numOrNull = (v: any) => {
  if (v == null || v === "") return null;
  const n = parseFloat(String(v).replace(/[$,]/g, ""));
  return isNaN(n) ? null : n;
};

export async function POST(request: Request) {
  try {
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

    const { orgId: __org } = await resolveActiveOrg(db, user.id);
    const userData = { org_id: __org };
    if (!userData) return NextResponse.json({ error: "User not found" }, { status: 404 });

    const { auditId, competitor, rows, fileName, sha256, byteSize, headers } = await request.json();
    if (!auditId || !competitor || !Array.isArray(rows)) {
      return NextResponse.json({ error: "Missing auditId, competitor, or rows" }, { status: 400 });
    }

    // Normalize the competitor name so "Mercy " and "Mercy" (or double spaces)
    // can't split one competitor into two and inflate the comparison.
    const name = String(competitor).trim().replace(/\s+/g, " ");
    if (!name) return NextResponse.json({ error: "Competitor name is empty" }, { status: 400 });

    if (await isAuditLocked(db, auditId)) {
      return NextResponse.json({ error: "This quarter is completed (locked)." }, { status: 409 });
    }

    const records = rows
      .map((r: any) => ({ audit_id: auditId, org_id: userData.org_id, competitor: name, hcpcs: String(r.hcpcs || "").trim(), gross_charge: numOrNull(r.gross) }))
      .filter((r: any) => r.hcpcs && r.gross_charge);

    if (records.length === 0) return NextResponse.json({ error: "No usable price rows (need HCPCS + gross charge)" }, { status: 400 });

    // Engagement must belong to the active client.
    const { data: own } = await db.from("audits").select("org_id").eq("id", auditId).maybeSingle();
    if (!own || (own as any).org_id !== userData.org_id) return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });

    // Controlled load (ingest controls): the whole competitor file arrives in
    // one request, so stage it on a batch and commit in the same request. The
    // commit swaps this competitor's prices in one transaction and checks the
    // row count and gross-charge total against what was sent.
    {
      await db.rpc("ingest_cleanup_abandoned", {});
      const totals = { loaded: sumFields("peer", records), file: sumFields("peer", records), trailer: null, rows_in_file: rows.length, skipped: rows.length - records.length };
      const { data: b, error: bErr } = await db.from("import_batches").insert({
        audit_id: auditId, org_id: userData.org_id, kind: "peer", scope: name,
        file_name: typeof fileName === "string" && fileName ? fileName.slice(0, 255) : `${name} price file`,
        file_sha256: typeof sha256 === "string" && /^[0-9a-f]{64}$/i.test(sha256) ? sha256.toLowerCase() : null,
        byte_size: Number.isFinite(byteSize) ? Math.round(byteSize) : null,
        header_list: Array.isArray(headers) ? headers.slice(0, 500).map(String) : [],
        rows_expected: records.length, totals, status: "staging", created_by: user.id,
        diagnostic: rows.length !== records.length ? { message: `${rows.length - records.length} rows had no HCPCS or gross charge and were left out.` } : null,
      }).select("*").single();
      if (!bErr && b) {
        const st = await stageRecords(db, b.id, records, 0);
        if (st.error) {
          await db.from("import_batch_rows").delete().eq("batch_id", b.id);
          await db.from("import_batches").update({ status: "failed", rows_loaded: 0, diagnostic: { reason: "load_error", message: st.error } }).eq("id", b.id);
          await logIngestEvent(db, b, user.id, false, st.error);
          return NextResponse.json({ error: `Prices not loaded: ${st.error}` }, { status: 500 });
        }
        const { data: res, error: cErr } = await db.rpc("ingest_commit_batch", { p_batch_id: b.id, p_total_fields: totalFieldsFor("peer") });
        const out = (res || {}) as any;
        if (cErr || !out.ok) {
          const why = cErr?.message || out.message || "The prices did not pass the load checks.";
          if (cErr) await db.from("import_batches").update({ status: "failed", rows_loaded: 0, diagnostic: { reason: "load_error", message: why } }).eq("id", b.id);
          await logIngestEvent(db, b, user.id, false, why);
          return NextResponse.json({ error: `Prices not loaded: ${why}` }, { status: 422 });
        }
        await logIngestEvent(db, b, user.id, true);
        return NextResponse.json({ success: true, inserted: out.rows_loaded, competitor: name, batchId: b.id });
      }
      if (bErr && !isMissingIngestSchema(bErr)) return NextResponse.json({ error: bErr.message }, { status: 500 });
      // Migration not run yet: fall through to the direct load below.
    }

    // Replace this competitor's prices for the audit
    await db.from("peer_prices").delete().eq("audit_id", auditId).eq("competitor", name);

    let inserted = 0;
    for (let i = 0; i < records.length; i += 1000) {
      const batch = records.slice(i, i + 1000);
      const { error } = await db.from("peer_prices").insert(batch);
      if (error) return NextResponse.json({ error: error.message, insertedSoFar: inserted }, { status: 500 });
      inserted += batch.length;
    }
    return NextResponse.json({ success: true, inserted, competitor: name });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}

// Remove all stored prices for one competitor (used to clear stale/orphaned
// competitor data so the peer comparison only reflects the intended files).
export async function DELETE(request: Request) {
  try {
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

    const { auditId, competitor } = await request.json();
    if (!auditId || !competitor) return NextResponse.json({ error: "Missing auditId or competitor" }, { status: 400 });
    const { orgId } = await resolveActiveOrg(db, user.id);
    const { data: own } = await db.from("audits").select("org_id").eq("id", auditId).maybeSingle();
    if (!own || !orgId || (own as any).org_id !== orgId) return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });
    if (await isAuditLocked(db, auditId)) return NextResponse.json({ error: "This quarter is completed (locked)." }, { status: 409 });

    const { error, count } = await db.from("peer_prices").delete({ count: "exact" }).eq("audit_id", auditId).eq("competitor", String(competitor));
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    // Keep the import history honest: the competitor's committed file is no longer loaded.
    await db.from("import_batches").update({ status: "superseded", superseded_at: new Date().toISOString() })
      .eq("audit_id", auditId).eq("kind", "peer").eq("scope", String(competitor)).eq("status", "committed").then(() => {}, () => {});
    return NextResponse.json({ success: true, deleted: count || 0 });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
