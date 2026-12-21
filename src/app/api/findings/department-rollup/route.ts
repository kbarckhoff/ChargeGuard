import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { resolveActiveOrg } from "@/lib/active-org";
import { buildDepartmentRollup, type RollupFinding, type GlRow } from "@/lib/department-rollup";
import { writeWorkbook } from "@/lib/sheet";

export const runtime = "nodejs";
export const maxDuration = 300;
const MONEY = '"$"#,##0';

export async function GET(request: Request) {
  const sc = await createSessionClient();
  const { data: { user } } = await sc.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
  const { orgId } = await resolveActiveOrg(db, user.id);

  const auditId = new URL(request.url).searchParams.get("auditId");
  if (!auditId) return NextResponse.json({ error: "auditId is required" }, { status: 400 });
  const { data: audit } = await db.from("audits").select("hospital_name").eq("id", auditId).eq("org_id", orgId).maybeSingle();

  const { data: gl } = await db.from("gl_departments").select("gl_number, department_name, charge_prefix").eq("audit_id", auditId);
  const findings: RollupFinding[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await db.from("findings").select("category, financial_impact, charge_items(procedure_number)").eq("audit_id", auditId).eq("org_id", orgId).eq("ehr_lagging", false).range(off, off + 999);
    if (error || !data || data.length === 0) break;
    for (const f of data as any[]) findings.push({ charge_code: f.charge_items?.procedure_number ?? null, category: f.category, financial_impact: f.financial_impact });
    if (data.length < 1000) break;
  }

  const rollup = buildDepartmentRollup(findings, (gl || []) as GlRow[]);
  const rows = [...rollup.departments, ...(rollup.unassigned.findings ? [rollup.unassigned] : [])];

  // Summary sheet
  const sumAoa: any[][] = [["Department", "GL", "Findings", "Est. Impact", "Top issue categories"]];
  for (const d of rows) sumAoa.push([d.department, d.gl_number ?? "", d.findings, d.impact, d.topCategories.map((c) => `${c.category} (${c.count})`).join("; ")]);
  for (const r of sumAoa.slice(1)) r[3] = Number(r[3]) || 0;
  const bytes = await writeWorkbook([{ name: "By Department", header: true, cols: [30, 12, 10, 14, 60], formats: { 3: MONEY }, rows: sumAoa }], { title: "By Department" });

  const safe = String(audit?.hospital_name || "facility").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="department-rollup-${safe}.xlsx"`,
    },
  });
}
