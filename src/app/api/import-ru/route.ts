import { NextResponse } from "next/server";
import { resolveActiveOrg } from "@/lib/active-org";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { isAuditLocked } from "@/lib/audit-lock";
import { stageRecords, stagingBatch } from "@/app/api/import-batches/batch-server";
import { mapRuRow } from "@/lib/import-mappers";

export const maxDuration = 300;

// Header mapping lives in src/lib/import-mappers.ts (shared with the offline harness).

export async function POST(request: Request) {
  try {
    const supabaseAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    const sessionClient = await createSessionClient();
    const { data: { user } } = await sessionClient.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

    const { orgId: __org } = await resolveActiveOrg(supabaseAdmin, user.id);
    const userData = { org_id: __org };
    if (!userData) return NextResponse.json({ error: "User not found" }, { status: 404 });

    const { auditId, rows, replace = true, batchId, rowOffset } = await request.json();
    if (auditId && await isAuditLocked(supabaseAdmin, auditId)) {
      return NextResponse.json({ error: "This quarter is completed (locked)." }, { status: 409 });
    }
    if (!auditId || !Array.isArray(rows)) {
      return NextResponse.json({ error: "Missing auditId or rows" }, { status: 400 });
    }

    const records = rows
      .map((r: Record<string, any>) => ({ audit_id: auditId, org_id: userData.org_id, ...mapRuRow(r) }))
      .filter((r) => r.charge_code);

    if (records.length === 0) {
      return NextResponse.json({ error: "No usable R&U rows (need a Charge Code column)" }, { status: 400 });
    }

    // Controlled upload: stage on the batch; the live table changes only at
    // POST /api/import-batches/<id>/commit (all or nothing).
    if (typeof batchId === "string" && batchId) {
      const b = await stagingBatch(supabaseAdmin, batchId, auditId, "ru", userData.org_id);
      if (!b.ok) return b.res;
      const st = await stageRecords(supabaseAdmin, batchId, records, typeof rowOffset === "number" ? rowOffset : 0);
      if (st.error) return NextResponse.json({ error: `Rows were not accepted: ${st.error}`, staged: st.staged }, { status: 500 });
      return NextResponse.json({ success: true, staged: st.staged });
    }
    // Replace any existing R&U for this audit (only on the first chunk)
    if (replace) await supabaseAdmin.from("charge_usage").delete().eq("audit_id", auditId);

    let inserted = 0;
    for (let i = 0; i < records.length; i += 1000) {
      const batch = records.slice(i, i + 1000);
      const { error } = await supabaseAdmin.from("charge_usage").insert(batch);
      if (error) {
        return NextResponse.json({ error: error.message, insertedSoFar: inserted }, { status: 500 });
      }
      inserted += batch.length;
    }

    return NextResponse.json({ success: true, inserted });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
