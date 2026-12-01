import { engagementPart2, scrubClaimIds } from "@/lib/part2";
import { splitEventDetail } from "@/lib/engagement-data";
import { aoaWorkbook } from "@/lib/workbook-builder";
import { engagementRequest, fail, fileSafe, today, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";

// GET /api/history/export?auditId=  The engagement's history as xlsx.
export async function GET(request: Request) {
  const r = await engagementRequest(new URL(request.url).searchParams.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const { data, error } = await admin.from("engagement_events").select("created_at, action, detail, actor")
    .eq("audit_id", ctx.audit.id).order("created_at", { ascending: false }).limit(5000);
  if (error) return fail("The history table is missing. Run supabase-greg-model-migration.sql.", 409);
  const actors = [...new Set((data || []).map((e: any) => e.actor).filter(Boolean))];
  const names = new Map<string, string>();
  if (actors.length) {
    const { data: us } = await admin.from("users").select("id, full_name, email").in("id", actors);
    for (const u of us || []) names.set(u.id, u.full_name || u.email || "");
  }
  const p2 = engagementPart2(ctx.audit).applies;   // 42 CFR Part 2: no claim references in the export
  const aoa: (string | null)[][] = [["When", "Action", "Department", "Detail", "By"]];
  for (const e of data || []) {
    const s = splitEventDetail(p2 ? scrubClaimIds(e.detail) : e.detail);
    aoa.push([new Date(e.created_at).toLocaleString("en-US", { timeZone: "UTC" }) + " UTC", e.action, s.dept, s.detail, names.get(e.actor) || ""]);
  }
  return xlsxResponse(await aoaWorkbook("History", aoa, [24, 30, 26, 70, 22]), `History_${fileSafe(ctx.audit.hospital_name || "Client")}_${today()}.xlsx`);
}
