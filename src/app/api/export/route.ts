import { part2SafeAll } from "@/lib/part2";
import { NextResponse } from "next/server";
import { grossReviewed, logEvent, openItemsFor, opportunityFor, phaseOverridesFrom, ratesFrom } from "@/lib/engagement-data";
import { buildInternalReport, type IrFinding, type IrItem, type IrUsage } from "@/lib/decide/internal-report";
import { buildCdmAnalysisReport, type CarItem, type CarRef, type CarUsage } from "@/lib/decide/cdm-analysis-report";
import { fileSafe, metaFor, storeDeliverable, todayIso } from "@/lib/decide/deliver";
import { engagementRequest, xlsxResponse } from "@/lib/route-helpers";

export const runtime = "nodejs";
export const maxDuration = 300;

const num = (v: any) => { const n = parseFloat(String(v ?? "").replace(/[$,]/g, "")); return isNaN(n) ? 0 : n; };

async function pageAll(qFactory: (from: number, to: number) => any) {
  const out: any[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await qFactory(off, off + 999);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

// GET /api/export?auditId=&format=report|internal|csv
//   report         the CDM Analysis Report (src/lib/decide/cdm-analysis-report.ts)
//   internal / xlsx  the internal report (never sent to the client):
//                  Executive Summary (same opportunity model as the Summary page,
//                  with a reconciliation check), one sheet per report tab, and
//                  Hospital CDM + All Flags. See src/lib/decide/internal-report.ts.
//   csv            every finding as CSV
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const r = await engagementRequest(searchParams.get("auditId"));
    if (!r.ok) return r.res;
    const { admin, ctx } = r;
    const format = searchParams.get("format") || "csv";
    const auditId = ctx.audit.id;

    if (format === "report") {
      // CDM Analysis Report (the analyst's end-of-engagement workbook, v9 layout).
      const findings = part2SafeAll(await pageAll((from, to) => admin.from("findings").select("*").eq("audit_id", auditId).order("id").range(from, to)));
      const itemsRaw = await pageAll((from, to) => admin.from("charge_items")
        .select("id, procedure_number, charge_description, hcpcs_cpt_code, revenue_code, gross_charge, department, modifier_1")
        .eq("audit_id", auditId).order("procedure_number").range(from, to));
      const items: CarItem[] = itemsRaw.map((i: any) => ({ id: i.id, code: String(i.procedure_number ?? ""), desc: String(i.charge_description ?? ""), hcpcs: String(i.hcpcs_cpt_code ?? "").trim().toUpperCase(), rev: String(i.revenue_code ?? ""), dept: String(i.department ?? ""), price: i.gross_charge == null || i.gross_charge === "" ? null : num(i.gross_charge), modifier: i.modifier_1 ? String(i.modifier_1) : "" }));
      // R&U: the payer columns exist after supabase-payer-realization-migration.sql.
      let usage: any[] = await pageAll((from, to) => admin.from("charge_usage").select("charge_code, hcpcs, department, units, gross, visits, medicare, mc_adv, mc_ma, payer_name, financial_class").eq("audit_id", auditId).range(from, to)).catch(() => null as any);
      if (!usage) usage = await pageAll((from, to) => admin.from("charge_usage").select("charge_code, hcpcs, department, units, gross, visits, medicare, mc_adv, mc_ma").eq("audit_id", auditId).range(from, to)).catch(() => []);
      const ru: CarUsage[] = usage.map((u: any) => ({ charge_code: String(u.charge_code ?? "").trim(), hcpcs: u.hcpcs, department: u.department, units: num(u.units), gross: num(u.gross), visits: num(u.visits), medicare: num(u.medicare), mc_adv: num(u.mc_adv), mc_ma: num(u.mc_ma), payer_name: u.payer_name ?? null, financial_class: u.financial_class ?? null }));
      // CMS reference values for the CDM's codes.
      const codes = [...new Set(items.map((i) => i.hcpcs).filter(Boolean))];
      const refByHcpcs = new Map<string, CarRef>();
      for (let i = 0; i < codes.length; i += 300) {
        const { data } = await admin.from("cms_reference").select("hcpcs, si, apc_payment, mc_fee, clfs, asp, retired, short_desc").in("hcpcs", codes.slice(i, i + 300));
        for (const r of data || []) refByHcpcs.set(String((r as any).hcpcs).toUpperCase(), { si: (r as any).si, apc_payment: num((r as any).apc_payment) || null, mc_fee: num((r as any).mc_fee) || null, clfs: num((r as any).clfs) || null, asp: num((r as any).asp) || null, retired: (r as any).retired, short_desc: (r as any).short_desc });
      }
      const { count: activeFormulary, error: fErr } = await admin.from("charge_formulary").select("id", { count: "exact", head: true }).eq("audit_id", auditId).ilike("status", "active%");
      const opp = opportunityFor(ctx, findings as any);
      const meta = metaFor(ctx);
      const rep = await buildCdmAnalysisReport({
        clientName: meta.clientName, engagement: meta.engagement || "", preparedOn: meta.preparedOn || todayIso(), dataPeriod: meta.dataPeriod || "Not set", logo: meta.logo,
        opp, findings, items, usage: ru, refByHcpcs, activeFormulary: fErr ? null : activeFormulary ?? null,
        references: ctx.audit.metadata?.last_run?.references || null,
      });
      const fileName = `CDM_Analysis_Report_${fileSafe(meta.clientName)}_${todayIso()}.xlsx`;
      await storeDeliverable(admin, ctx, { kind: "internal_report", fileName, buffer: rep.buffer });
      await logEvent(admin, { auditId, orgId: ctx.orgId, actor: ctx.userId, action: "Downloaded CDM Analysis Report", detail: `${rep.flags.length} flag tabs; ${rep.tieOut.ok ? "ties to the Summary page" : "DOES NOT tie to the Summary page"}` });
      return xlsxResponse(rep.buffer, fileName, { "X-Reconciles": rep.tieOut.ok ? "yes" : "no" });
    }

    if (format === "xlsx" || format === "internal") {
      // 42 CFR Part 2: flagged findings lose their claim references before they reach the report.
      const findings: IrFinding[] = part2SafeAll(await pageAll((from, to) => admin.from("findings").select("*").eq("audit_id", auditId).order("id").range(from, to)));
      const itemsRaw = await pageAll((from, to) => admin.from("charge_items")
        .select("id, procedure_number, charge_description, hcpcs_cpt_code, revenue_code, gross_charge, department")
        .eq("audit_id", auditId).order("procedure_number").range(from, to));
      const items: IrItem[] = itemsRaw.map((i: any) => ({ id: i.id, code: String(i.procedure_number ?? ""), desc: String(i.charge_description ?? ""), hcpcs: String(i.hcpcs_cpt_code ?? ""), rev: String(i.revenue_code ?? ""), dept: String(i.department ?? ""), price: i.gross_charge == null ? null : num(i.gross_charge) }));
      const usage = await pageAll((from, to) => admin.from("charge_usage").select("charge_code, units, gross, mc_ma").eq("audit_id", auditId).range(from, to)).catch(() => []);
      const usageByCode = new Map<string, IrUsage>();
      for (const u of usage) {
        if (!u.charge_code) continue;
        const k = String(u.charge_code);
        const p = usageByCode.get(k) || { gross: 0, mcma: 0, units: 0 };
        p.gross += num(u.gross); p.mcma += num(u.mc_ma); p.units = (p.units || 0) + num(u.units);
        usageByCode.set(k, p);
      }
      const opp = opportunityFor(ctx, findings as any);
      const meta = metaFor(ctx);
      const { buffer, recon } = await buildInternalReport({
        clientName: meta.clientName, engagement: meta.engagement || "", preparedOn: meta.preparedOn || todayIso(), dataPeriod: meta.dataPeriod || "Not set",
        opp, findings, items, usageByCode, openItems: openItemsFor(ctx.audit), grossReviewed: findings.length ? await grossReviewed(admin, auditId) : 0,
        references: ctx.audit.metadata?.last_run?.references || null,
        rates: ratesFrom(ctx.settings), phaseOverrides: phaseOverridesFrom(ctx.audit),
      });
      const fileName = `Internal_Report_${fileSafe(meta.clientName)}_${todayIso()}.xlsx`;
      await storeDeliverable(admin, ctx, { kind: "internal_report", fileName, buffer });
      await logEvent(admin, { auditId, orgId: ctx.orgId, actor: ctx.userId, action: "Downloaded internal report", detail: `${recon.tabs.length} report tabs; ${recon.ok ? "reconciles to the headline" : "DOES NOT reconcile to the headline"}` });
      return xlsxResponse(buffer, fileName, { "X-Reconciles": recon.ok ? "yes" : "no" });
    }

    // ── CSV ──
    const findings = part2SafeAll(await pageAll((from, to) => admin.from("findings")
      .select("*, charge_items(procedure_number, charge_description, hcpcs_cpt_code, revenue_code, gross_charge, department)")
      .eq("audit_id", auditId).order("severity").range(from, to)));
    const q = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const headers = ["Severity", "Status", "Category", "Finding", "Description", "Recommendation", "Est. Financial Impact", "Procedure #", "Charge Description", "HCPCS/CPT", "Revenue Code", "Gross Charge", "Department"];
    const rows = findings.map((f: any) => [f.severity, f.status, f.category || "", f.title, f.description || "", f.recommendation || "", f.financial_impact ?? "", f.charge_items?.procedure_number || "", f.charge_items?.charge_description || "", f.charge_items?.hcpcs_cpt_code || "", f.charge_items?.revenue_code || "", f.charge_items?.gross_charge ?? "", f.charge_items?.department || ""]);
    const csv = [headers.map(q).join(","), ...rows.map((row) => row.map(q).join(","))].join("\n");
    return new NextResponse(csv, { headers: { "Content-Type": "text/csv", "Content-Disposition": `attachment; filename="Converge_${fileSafe(ctx.audit.hospital_name || "audit")}_Findings_${todayIso()}.csv"` } });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Export failed" }, { status: 500 });
  }
}
