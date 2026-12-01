import { NextResponse } from "next/server";
import { ExcelJS, applyProps, toBytes } from "@/lib/sheet";
import { engagementRequest } from "@/lib/route-helpers";
import dr from "@/lib/data-request.json";

export const runtime = "nodejs";
export const maxDuration = 30;

type Style = { fill?: string; font?: Partial<ExcelJS.Font>; align?: Partial<ExcelJS.Alignment>; border?: boolean };
const THIN = { style: "thin" as const, color: { argb: "FFBFBFBF" } };
const BORDER: Partial<ExcelJS.Borders> = { top: THIN, bottom: THIN, left: THIN, right: THIN };
const TITLE: Style = { fill: "FF1F3864", font: { bold: true, color: { argb: "FFFFFFFF" }, size: 14 }, align: { vertical: "middle" } };
const SECTION: Style = { fill: "FF44546A", font: { bold: true, color: { argb: "FFFFFFFF" }, size: 11 }, align: { vertical: "middle" } };
const HEAD: Style = { fill: "FF44546A", font: { bold: true, color: { argb: "FFFFFFFF" } }, align: { horizontal: "center", vertical: "middle", wrapText: true }, border: true };
const WHENFILL: Record<string, string> = { Kickoff: "FFC6E0B4", "Week 2": "FFBDD7EE", "Phase 2": "FFFFE699", Optional: "FFD9D9D9" };
function sty(ws: ExcelJS.Worksheet, r: number, c: number, s: Style) {
  const cell = ws.getCell(r + 1, c + 1);
  if (s.fill) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: s.fill } };
  if (s.font) cell.font = { ...(cell.font || {}), ...s.font };
  if (s.align) cell.alignment = { ...(cell.alignment || {}), ...s.align };
  if (s.border) cell.border = BORDER;
}

export async function GET(request: Request) {
  try {
    const auditId = new URL(request.url).searchParams.get("auditId");
    if (!auditId) return NextResponse.json({ error: "Missing auditId" }, { status: 400 });
    // The engagement must belong to the caller's active client.
    const r = await engagementRequest(auditId);
    if (!r.ok) return r.res;
    const audit = r.ctx.audit;
    const date = new Date().toISOString().split("T")[0];

    const items = (dr as any).items as any[];
    const sections = (dr as any).sections as any[];
    const wb = new ExcelJS.Workbook();
    applyProps(wb, { title: "Client data request" });

    // ── Sheet 1: cover + routing ──
    const cover: any[][] = [
      ["CDM REVIEW: CLIENT DATA REQUEST"],
      [`Engagement: ${audit?.hospital_name || ""}`],
      [`Prepared: ${date}`],
      ["Purpose: Charge Description Master (CDM) review and revenue optimization analysis."],
      [],
      ["TO THE PROJECT COORDINATOR"],
      ["Each lettered section is owned by a specific department. Forward each section to the named owner and collect responses by the timing shown. Sections A to H apply to all facility types; Section I has facility-specific sub-sections. Complete only the one matching your facility."],
      [],
      ["TIMING KEY"],
      ["Kickoff = needed before the engagement starts   |   Week 2 = within two weeks   |   Phase 2 = after the initial report (12-month claims, cost-report CCR, EHR implant log)   |   Optional = if available"],
      [],
      ["SECTION ROUTING"],
      ["Section", "Forward to"],
      ...sections.map((s) => [s.section, s.forward.replace(/^Forward this section to:\s*/i, "")]),
    ];
    const cws = wb.addWorksheet("Instructions");
    cover.forEach((row) => cws.addRow(row));
    cws.getColumn(1).width = 52; cws.getColumn(2).width = 70;
    sty(cws, 0, 0, TITLE); cws.mergeCells(1, 1, 1, 2);
    [5, 8, 11].forEach((r0) => { sty(cws, r0, 0, SECTION); cws.mergeCells(r0 + 1, 1, r0 + 1, 2); });
    sty(cws, 12, 0, HEAD); sty(cws, 12, 1, HEAD);
    for (let i = 0; i < sections.length; i++) { sty(cws, 13 + i, 0, { border: true, font: { bold: true } }); sty(cws, 13 + i, 1, { border: true, align: { wrapText: true } }); }

    // ── Sheet 2: data request matrix ──
    const headers = ["Item", "Data Requested", "Primary Owner", "Secondary Owner", "Facility Type", "When Needed", "Provided? (Y/N)", "Notes"];
    const mws = wb.addWorksheet("Data Request");
    mws.addRow(headers);
    for (const it of items) mws.addRow([it.item, it.desc, it.owner, it.secondary, it.scope, it.when, "", ""]);
    [9, 46, 20, 18, 14, 12, 14, 30].forEach((w, i) => { mws.getColumn(i + 1).width = w; });
    for (let c = 0; c < headers.length; c++) sty(mws, 0, c, HEAD);
    for (let i = 0; i < items.length; i++) {
      const r0 = i + 1;
      for (let c = 0; c < headers.length; c++) sty(mws, r0, c, { border: true, align: { vertical: "top", wrapText: true } });
      sty(mws, r0, 0, { border: true, font: { bold: true } });
      const w = items[i].when;
      if (WHENFILL[w]) sty(mws, r0, 5, { border: true, fill: WHENFILL[w], align: { horizontal: "center" } });
    }
    mws.autoFilter = { from: { row: 1, column: 1 }, to: { row: items.length + 1, column: headers.length } };
    mws.views = [{ state: "frozen", ySplit: 1 }];

    const buf = await toBytes(wb);
    const name = (audit?.hospital_name || "Client").replace(/[^a-zA-Z0-9]/g, "_");
    return new NextResponse(new Uint8Array(buf), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="Converge_${name}_Data_Request_${date}.xlsx"` } });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
