import { NextResponse } from "next/server";
import { logEvent } from "@/lib/engagement-data";
import { buildClientReport, buildCorrectionListXlsx, type ReportFinding, type ReportItem } from "@/lib/client-report";
import { buildClientReportDocx } from "@/lib/client-report-docx";
import { MIME, fileSafe, metaFor, todayIso } from "@/lib/decide/deliver";
import { isMissingColumnError } from "@/lib/greg-model";
import { part2SafeAll } from "@/lib/part2";
import { clientExportGate, engagementRequest, fail } from "@/lib/route-helpers";
import { thresholdsFrom } from "@/lib/rule-thresholds";

export const runtime = "nodejs";
export const maxDuration = 300;

const BASE_COLS = "id, rule_id, category, title, description, recommendation, charge_item_id, charge_code, severity, level, client_status, gross_scope, financial_impact";
const OPT_COLS = ", register_id, dollar_basis, source_lines";

/** Read every row in keyset pages (id after the last one read), so large engagements stay under the statement timeout. */
async function keyset(q: (last: string | null) => any): Promise<{ rows: any[]; error?: any }> {
  const rows: any[] = [];
  let last: string | null = null;
  for (;;) {
    const { data, error } = await q(last);
    if (error) return { rows, error };
    if (!data?.length) break;
    rows.push(...data);
    if (data.length < 1000) break;
    last = String(data[data.length - 1].id);
  }
  return { rows };
}

// GET /api/reports/client-report?auditId=&format=docx|xlsx
//   docx  the Chargemaster Review Report (Word): summary, top priorities, departments, categories, next steps
//   xlsx  the Correction list (Excel): one row per client-facing finding, numbered by priority
// Client findings only (internal and excluded findings never appear). Client-facing: gated like the deck.
export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const r = await engagementRequest(sp.get("auditId"));
  if (!r.ok) return r.res;
  const { admin, ctx } = r;
  const format = sp.get("format") === "xlsx" ? "xlsx" : "docx";
  const gate = await clientExportGate(admin, ctx);
  if (gate) return gate;
  const auditId = ctx.audit.id;

  const page = (cols: string) => (last: string | null) => { let q = admin.from("findings").select(cols).eq("audit_id", auditId); if (last) q = q.gt("id", last); return q.order("id").limit(1000); };
  let res = await keyset(page(BASE_COLS + OPT_COLS));
  if (res.error && isMissingColumnError(res.error)) res = await keyset(page(BASE_COLS));
  if (res.error) return fail(res.error.message || "Findings couldn't be read.", 500);
  const findings = part2SafeAll(res.rows) as ReportFinding[];
  if (!findings.length) return fail("No findings yet. Run the analysis first.", 404);
  if (!findings.some((f) => f.client_status !== "internal_only" && f.client_status !== "excluded")) {
    return fail(`All ${findings.length.toLocaleString("en-US")} findings are internal-only, so there is nothing for the client report. Findings from rules that are not validated in the Rule library stay internal: validate the rules, then run the analysis again.`, 409);
  }

  const it = await keyset((last) => { let q = admin.from("charge_items").select("id, procedure_number, hcpcs_cpt_code, department").eq("audit_id", auditId); if (last) q = q.gt("id", last); return q.order("id").limit(1000); });
  if (it.error) return fail(it.error.message || "CDM lines couldn't be read.", 500);
  const { count: claims } = await admin.from("claims_extract").select("id", { count: "exact", head: true }).eq("audit_id", auditId);
  // GL file (charge-code prefix to department), used only when the client turns the prefix department on.
  const { data: glRows } = await admin.from("gl_departments").select("charge_prefix, cdm_department").eq("audit_id", auditId).limit(5000);

  // Billed amount for the claim lines the dollar findings rest on (to count each line's dollars once).
  const claimIds = [...new Set(findings.filter((f) => Number(f.gross_scope ?? f.financial_impact) > 0)
    .flatMap((f) => [
      ...(f.source_lines?.keys || []).map((k) => k.split("|")[0]),
      ...(f.source_lines?.refs || []).filter((x) => (x.src === "claims" || x.src === "claim_lines") && x.claim_id).map((x) => String(x.claim_id)),
    ]).filter(Boolean))];
  const claimBilled = new Map<string, number>();
  for (let i = 0; i < claimIds.length; i += 300) {
    const { data } = await admin.from("claims_extract").select("claim_id, line_control, billed_amount").eq("audit_id", auditId).in("claim_id", claimIds.slice(i, i + 300));
    for (const c of (data as any[]) || []) claimBilled.set(`${String(c.claim_id).trim()}|${String(c.line_control ?? "").trim()}`, Number(c.billed_amount) || 0);
  }
  const blocked = Array.isArray(ctx.audit?.metadata?.blocked_rules) ? (ctx.audit.metadata.blocked_rules as any[]).map((b) => ({ rule: String(b.rule || ""), what: String(b.what || "") })) : [];
  const meta = metaFor(ctx);
  const rep = buildClientReport({
    findings, items: it.rows as ReportItem[], thresholds: thresholdsFrom(ctx.settings?.rule_thresholds),
    clientName: meta.clientName, date: todayIso(), claimsMissing: !claims, glRows: (glRows as any[]) || [], claimBilled, blockedForClaims: blocked,
  });

  const bytes = format === "xlsx" ? await buildCorrectionListXlsx(rep) : await buildClientReportDocx(rep);
  const fileName = `${format === "xlsx" ? "Correction_List" : "Chargemaster_Review_Report"}_${fileSafe(meta.clientName)}_${todayIso()}.${format}`;
  await logEvent(admin, { auditId, orgId: ctx.orgId, actor: ctx.userId, action: format === "xlsx" ? "Created correction list" : "Created client report", detail: fileName });
  return new NextResponse(Buffer.from(bytes), { headers: { "Content-Type": MIME[format], "Content-Disposition": `attachment; filename="${fileName}"` } });
}
