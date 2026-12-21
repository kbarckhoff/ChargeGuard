import { NextResponse } from "next/server";
import { engagementRequest } from "@/lib/route-helpers";
import { bucketForCategory, BUCKET_LABELS, BUCKET_ORDER, type FindingBucket } from "@/lib/finding-buckets";
import { TAB_REASONING } from "@/lib/tab-reasoning";
import { toRegisterRefs } from "@/lib/greg-model";
import { classForCategory, CLASS_LABELS } from "@/lib/finding-class";
import { writeWorkbook, type SimpleSheet } from "@/lib/sheet";

export const runtime = "nodejs";
export const maxDuration = 300;

// Export findings as an Excel workbook. bucket=all builds one sheet per findings-
// page tab (CDM, RVU, Formulary, Peer Review); a single bucket builds that one
// sheet. Mirrors the tabs the reviewer sees on the Findings page.

const STATUS: Record<string, string> = { open: "Open", in_review: "Under Review", accepted: "Accepted", rejected: "Denied", na: "N/A", resolved: "Accepted" };
const TIER: Record<number, string> = { 1: "1 - New", 2: "2 - Accepted before", 3: "3 - Denied before", 4: "4 - N/A before" };

const HEADERS = ["Work type", "Tier", "Status", "Severity", "Category", "Finding", "Charge Code", "HCPCS/CPT", "Rev Code", "Description", "Price", "Est. Impact", "Detail", "Recommendation", "Reviewer Note"];
const COLS = [14, 18, 12, 9, 26, 40, 12, 11, 9, 34, 11, 12, 50, 48, 28];

function rowFor(r: any): any[] {
  const ci = r.charge_items || {};
  return [
    CLASS_LABELS[classForCategory(r.category)],
    TIER[r.tier] || (r.tier ?? ""),
    STATUS[r.status] || r.status,
    r.severity,
    r.category,
    r.title,
    ci.procedure_number ?? "",
    ci.hcpcs_cpt_code ?? "",
    ci.revenue_code ?? "",
    ci.charge_description ?? "",
    ci.gross_charge ?? "",
    r.financial_impact ?? "",
    r.description ?? "",
    r.recommendation ?? "",
    r.resolution_note ?? "",
  ];
}

function buildSheet(rows: any[], name: string): SimpleSheet {
  const money = (v: any) => (v === "" || v == null || isNaN(Number(v)) ? v : Number(v));
  return {
    name: name.slice(0, 31), header: true, cols: COLS, money: [10, 11],
    rows: [HEADERS, ...rows.map(rowFor).map((r) => { r[10] = money(r[10]); r[11] = money(r[11]); return r; })],
  };
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const r = await engagementRequest(searchParams.get("auditId"));
    if (!r.ok) return r.res;
    const db = r.admin;
    const auditId = r.ctx.audit.id;
    const bucketParam = searchParams.get("bucket") || "all";
    const isAll = bucketParam === "all";

    // Page through all findings for the audit (Supabase caps at 1000/response).
    const rows: any[] = [];
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await db
        .from("findings")
        .select("tier, status, severity, category, title, description, recommendation, financial_impact, resolution_note, charge_items(procedure_number, hcpcs_cpt_code, revenue_code, charge_description, gross_charge)")
        .eq("audit_id", auditId)
        .eq("org_id", r.ctx.orgId)
        .eq("ehr_lagging", false)
        .order("id", { ascending: true })
        .range(offset, offset + 999);
      if (error || !data || data.length === 0) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }

    const sheets: SimpleSheet[] = [];
    const buckets = isAll ? BUCKET_ORDER : [bucketParam as FindingBucket];
    let sheetsAdded = 0;
    for (const b of buckets) {
      const subset = rows.filter((r) => bucketForCategory(r.category) === b);
      if (isAll && subset.length === 0) continue; // skip empty tabs when exporting all
      const label = BUCKET_LABELS[b] || "Findings";
      sheets.push(buildSheet(subset, label));
      sheetsAdded++;
    }
    // Rules and reasoning: every exported tab with its rules and why (full export only).
    if (isAll) {
      const rr: any[][] = [["Tab", "Rule", "Name", "What it tests", "Why it is in the report", "Tier", "Source validation"]];
      for (const b of BUCKET_ORDER) for (const x of TAB_REASONING[b].rules) rr.push([BUCKET_LABELS[b], toRegisterRefs(x.ref), x.name, x.tests, x.why, x.tier, x.validated === false ? "Pending" : ""]);
      sheets.push({ name: "Rules and Reasoning", header: true, rows: rr, cols: [22, 12, 38, 80, 80, 8, 16] });
    }
    if (sheetsAdded === 0) {
      // Nothing matched — still return a (possibly empty) sheet so the file opens.
      const b = (isAll ? "cdm" : bucketParam) as FindingBucket;
      sheets.push(buildSheet([], BUCKET_LABELS[b] || "Findings"));
    }

    const buf = await writeWorkbook(sheets, { title: "Findings export" });
    const fname = isAll ? "all-findings.xlsx" : `${BUCKET_LABELS[bucketParam as FindingBucket]?.replace(/\s+/g, "-").toLowerCase() || "findings"}.xlsx`;
    return new NextResponse(buf as BodyInit, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fname}"`,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
