import { NextResponse } from "next/server";
import { resolveActiveOrg } from "@/lib/active-org";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { isAuditLocked } from "@/lib/audit-lock";
import { mapFormularyRow } from "@/lib/import-mappers";

export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const { orgId: __org } = await resolveActiveOrg(db, user.id);
    const userData = { org_id: __org };
    if (!userData) return NextResponse.json({ error: "User not found" }, { status: 404 });

    const { auditId, rows, replace = true } = await request.json();
    if (auditId && await isAuditLocked(db, auditId)) {
      return NextResponse.json({ error: "This quarter is completed (locked)." }, { status: 409 });
    }
    if (!auditId || !Array.isArray(rows)) return NextResponse.json({ error: "Missing auditId or rows" }, { status: 400 });

    const records = rows.map((r: Record<string, any>) => ({
      audit_id: auditId, org_id: userData.org_id, ...mapFormularyRow(r),
    })).filter((r) => r.charge_code);

    if (records.length === 0) return NextResponse.json({ error: "No usable formulary rows (need a Charge Code column)" }, { status: 400 });

    if (replace) await db.from("charge_formulary").delete().eq("audit_id", auditId);
    let inserted = 0;
    for (let i = 0; i < records.length; i += 1000) {
      const batch = records.slice(i, i + 1000);
      const { error } = await db.from("charge_formulary").insert(batch);
      if (error) return NextResponse.json({ error: error.message, insertedSoFar: inserted }, { status: 500 });
      inserted += batch.length;
    }
    return NextResponse.json({ success: true, inserted });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
