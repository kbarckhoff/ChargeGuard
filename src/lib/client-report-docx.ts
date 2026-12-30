// ─── Client report (Word) ────────────────────────────────────
// The chargemaster review report the client receives with the correction list. Layout agreed Dec 2026:
// about this report, executive summary, top priority corrections, findings by department, findings by
// category, the correction list, proposed next steps and the review fee credit.

import {
  AlignmentType, BorderStyle, Document, Footer, HeadingLevel, LevelFormat, Packer, PageNumber, Paragraph,
  ShadingType, Table, TableCell, TableRow, TextRun, WidthType,
} from "docx";
import { CLAIMS_DEPT, fmtDate, type ClientReport, type GroupSummary } from "@/lib/client-report";

const NAVY = "1F3864";
const GREY = "D9DEE7";
const FONT = "Calibri";
const PAGE_W = 9360; // 8.5in less 1in margins, in DXA

const n = (v: number) => v.toLocaleString("en-US");
const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
const big = (v: number) => (v >= 1_000_000 ? `$${(v / 1_000_000).toFixed(1)} million` : v >= 1000 ? `$${Math.round(v / 1000).toLocaleString("en-US")} thousand` : usd(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;
const topShare = (part: number, total: number) => (total <= 0 ? "" : part / total >= 0.99 ? `${big(part)}, nearly all of` : `${big(part)} (${pct(part / total)}) of`);
/** Lower-case a group name inside a sentence, unless it starts with an acronym (ED, CPT, NCCI). */
const inSentence = (t: string) => (/^[A-Z]{2}/.test(t) ? t : t.charAt(0).toLowerCase() + t.slice(1));

const p = (text: string | TextRun[], opts: { bold?: boolean; after?: number; size?: number; color?: string; italics?: boolean } = {}) =>
  new Paragraph({
    spacing: { after: opts.after ?? 120, line: 276 },
    children: typeof text === "string" ? [new TextRun({ text, bold: opts.bold, size: opts.size, color: opts.color, italics: opts.italics })] : text,
  });
const lead = (label: string, text: string) => p([new TextRun({ text: `${label} `, bold: true }), new TextRun(text)]);
const bullet = (label: string, text: string) => new Paragraph({ numbering: { reference: "bullets", level: 0 }, spacing: { after: 80, line: 276 }, children: [new TextRun({ text: `${label} `, bold: true }), new TextRun(text)] });
const h1 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(text)] });
const h2 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun(text)] });

const border = { style: BorderStyle.SINGLE, size: 4, color: GREY };
const borders = { top: border, bottom: border, left: border, right: border };

/** A table with a navy header row. widths in DXA, summing to PAGE_W. right = right-aligned columns. */
function table(header: string[], rows: (string | number)[][], widths: number[], right: number[] = [], boldLast = false): Table {
  const cell = (v: string | number, w: number, i: number, head: boolean, bold: boolean, mark?: boolean) => new TableCell({
    borders, width: { size: w, type: WidthType.DXA },
    shading: head ? { fill: NAVY, type: ShadingType.CLEAR, color: "auto" } : mark ? { fill: "EAF1FB", type: ShadingType.CLEAR, color: "auto" } : undefined,
    margins: { top: 60, bottom: 60, left: 100, right: 100 },
    children: [new Paragraph({ alignment: right.includes(i) && !head ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [new TextRun({ text: String(v), bold: head || bold, color: head ? "FFFFFF" : undefined, size: 19 })] })],
  });
  return new Table({
    width: { size: PAGE_W, type: WidthType.DXA }, columnWidths: widths,
    rows: [
      new TableRow({ tableHeader: true, children: header.map((h, i) => cell(h, widths[i], i, true, false)) }),
      ...rows.map((r, ri) => new TableRow({ children: r.map((v, i) => cell(v, widths[i], i, false, boldLast && ri === rows.length - 1)) })),
    ],
  });
}
const gap = () => new Paragraph({ spacing: { after: 120 }, children: [] });

const groupDollars = (g: GroupSummary) => (g.dollars > 0 ? `${usd(g.dollars)} ${g.dollarType === "Proven" ? "proven" : "estimated"}` : "count only");
const groupFindings = (g: GroupSummary) => (g.findings > g.codes * 3 && g.codes > 0 ? `${n(g.findings)} on ${n(g.codes)} code${g.codes === 1 ? "" : "s"}` : n(g.findings));

export async function buildClientReportDocx(rep: ClientReport): Promise<Uint8Array> {
  const cats = rep.categories.filter((c) => c.category !== "All categories");
  const total = rep.proven + rep.estimated;
  const topEst = [...rep.groups].filter((g) => g.estimated > 0).sort((a, b) => b.estimated - a.estimated).slice(0, 4);
  const topEstSum = topEst.reduce((s, g) => s + g.estimated, 0);
  const shownDepts = rep.departments.slice(0, 11);
  const byShare = [...rep.departments].filter((d) => d.share != null && d.cdmLines >= 20).sort((a, b) => (b.share || 0) - (a.share || 0)).slice(0, 4);
  const byDollar = [...rep.departments].filter((d) => d.dollars > 0).sort((a, b) => b.dollars - a.dollars).slice(0, 2);
  const proposed = rep.nextSteps.find((s) => s.proposed);
  const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

  const body: (Paragraph | Table)[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun("Chargemaster Review Report")] }),
    p(`${rep.clientName} · ${fmtDate(rep.date)}`, { color: "475569", after: 240 }),

    h1("About this report"),
    p("This report summarizes the chargemaster review. The correction list delivered with it has one row per finding, so the chargemaster team can assign and track each correction."),
    bullet("What is reported.", `Only findings marked for the client are included: ${n(rep.clientFindings)} findings on ${n(rep.clientCodes)} charge codes.${rep.internalFindings ? ` Another ${n(rep.internalFindings)} findings are internal checks that stay with the review team.` : ""}${rep.excludedFindings ? ` ${n(rep.excludedFindings)} findings were removed by the review team.` : ""}`),
    bullet("Dollars.", "A dollar amount is shown only when one can be computed. Proven means it comes straight from your own claim or payment data. Estimated means it is calculated from a fee schedule or rate and still needs a person to confirm it. Most coding and compliance findings are counts with no dollar amount."),
    bullet("Priority.", "Each finding group is ranked first by dollar amount, then by billing risk and number of lines for groups with no dollar amount. The ranking is a proposal; the review team and your team decide the final order."),
    bullet("Review.", "Our analysts review every finding before the report goes out, and can remove a finding from the report."),

    h1("Executive summary"),
    p(`The review found ${n(rep.clientFindings)} items to look at on ${n(rep.clientCodes)} charge codes. About ${big(rep.proven)} of dollar value is proven from claims and payments, and about ${big(rep.estimated)} is estimated and needs confirming.${topEst.length ? ` ${topEst.length === 1 ? "One group carries" : `${["", "", "Two", "Three", "Four"][topEst.length]} groups carry`} ${rep.estimated > 0 && topEstSum / rep.estimated > 0.5 ? "most of" : "the largest part of"} that estimate: ${list(topEst.map((g) => inSentence(g.name)))}.` : ""}`),
    table(["Category", "Findings", "Charge codes affected", "Proven dollars", "Estimated dollars"],
      rep.categories.map((c) => [c.category, n(c.findings), n(c.codes), c.countOnly ? "count only" : usd(c.proven), c.countOnly ? "count only" : usd(c.estimated)]),
      [2200, 1500, 1900, 1880, 1880], [1, 2, 3, 4], true),
    gap(),
    p(`A charge code can appear in more than one category, so the category counts of codes add up to more than ${n(rep.clientCodes)}.${rep.claimsFindings ? ` ${n(rep.claimsFindings)} findings come from claims with no chargemaster line and are not counted as charge codes.` : ""} Dollars count each claim line once: when more than one finding group flags the same claim line, the line counts once, as proven if any finding proves it${rep.overlapDollars > 0 ? `, which keeps ${big(rep.overlapDollars)} of overlap out of the totals` : ""}.`),
    lead("How to read the dollars.", "Estimated dollars are not a forecast of recovered revenue. They show where to look first. Compliance and most coding findings carry no dollar amount because the risk is a rule being broken, not a price being low. Those still belong near the top of the list when they involve billing requirements."),

    h1("Top priority corrections"),
    p(rep.topDollarCount ? `Fix these first: the first ${rep.topDollarCount === 1 ? "row holds" : `${rep.topDollarCount} rows hold`} ${topShare(rep.top.slice(0, rep.topDollarCount).reduce((s, g) => s + g.dollars, 0), total)} the dollars found${rep.top.length > rep.topDollarCount ? ", and the groups below them are the ones most likely to cause claim rejections or audit findings" : ""}.` : "None of the findings carry a dollar amount, so the groups are ranked by billing risk."),
    table(["Priority", "Finding group", "Findings", "Dollars", "Recommended action"],
      rep.top.map((g) => [g.priority, g.name, groupFindings(g), groupDollars(g), g.action]),
      [900, 2600, 1100, 1500, 3260], [0, 2, 3]),
    gap(),
    p(rep.topDollarCount && rep.top.length > rep.topDollarCount
      ? `The first ${rep.topDollarCount} rows are ranked by dollar amount, whether proven or estimated, and each row says which it is. Rows ${rep.topDollarCount + 1} to ${rep.top.length} have no dollar amount and are ranked by billing risk. Every other finding group has a priority number in the correction list.${rep.overlapDollars > 0 ? " Each group shows its own dollars, and groups can overlap (the same claim line flagged by two groups), so the group dollars can add up to more than the totals." : ""}`
      : `Every other finding group has a priority number in the correction list.${rep.overlapDollars > 0 ? " Each group shows its own dollars, and groups can overlap, so the group dollars can add up to more than the totals." : ""}`),

    h1("Findings by department"),
    p(`${list(rep.departments.slice(0, 3).map((d) => d.department))} have the most findings${byDollar.length ? `, and ${list(byDollar.map((d) => d.department))} ${byDollar.length === 1 ? "holds" : "hold"} the most dollars` : ""}.${byShare.length ? ` ${list(byShare.map((d) => d.department))} have the highest share of their lines flagged.` : ""} A department's share is its flagged charge codes divided by its chargemaster lines.${rep.claimsFindings ? ` Findings that come from claims and not from a chargemaster line (${n(rep.claimsFindings)}) are listed under "${CLAIMS_DEPT}" in the correction list and are not in this table.` : ""}`),
    table(["Department", "Findings", "Charge codes flagged", "Share of department lines", "Dollars (proven and estimated)"],
      shownDepts.map((d) => [d.department, n(d.findings), n(d.codes), d.share == null ? "n/a" : pct(d.share), d.dollars > 0 ? usd(d.dollars) : "none"]),
      [2400, 1300, 1700, 1800, 2160], [1, 2, 3, 4]),
    gap(),
    p(rep.departmentCount > shownDepts.length ? `The table lists the ${shownDepts.length} departments with the most findings out of ${rep.departmentCount}. The correction list has every department.` : `The table lists all ${rep.departmentCount} departments with findings.`),

    h1("Findings by category"),
    p("Each table shows the five largest finding groups in the category. The full list is in the correction list."),
  ];
  for (const c of cats) {
    const gs = rep.groups.filter((g) => g.category === c.category).sort((a, b) => b.findings - a.findings).slice(0, 5);
    body.push(h2(`${c.category} (${c.groups} finding group${c.groups === 1 ? "" : "s"})`));
    body.push(table(["Finding group", "Findings", "Charge codes", "Example"], gs.map((g) => [g.name, n(g.findings), n(g.codes), g.example]), [3000, 1200, 1300, 3860], [1, 2]));
    body.push(gap());
  }

  body.push(
    h1("Correction list"),
    p("The report is the summary. The work list is a spreadsheet delivered with it, one row per finding, so your chargemaster team can assign and track each correction."),
    table(["Column", "What it holds"], [
      ["Priority", "The rank of the finding group (the top priority table above shows the first ones)"],
      ["Department", `The department that owns the charge code; "${CLAIMS_DEPT}" for findings from claims`],
      ["Charge code, procedure code", "The chargemaster line and its CPT or HCPCS code"],
      ["Finding group, finding, why it was flagged", "The rule that fired and the plain-language finding"],
      ["Dollar type and amount", "Proven, estimated or count only, with the amount"],
      ["Recommended action", "What to change"],
      ["Owner, status, notes", "Left blank for your team to fill in"],
    ], [3200, 6160]),
    gap(),
    p("After delivery we walk your team through the report and the list, and answer questions on any finding."),

    h1("Proposed next steps"),
    p("This section recommends what to do after the review, based on what was found. The consultant confirms it before the report goes to you. Dollars here are the counted dollars, with each claim line counted once. Compliance risk is not a dollar question: any open billing-rule compliance finding (a claim could be wrong or paid in error, or a regulatory requirement is missed) calls for remediation whatever the dollars. Housekeeping findings are corrected but do not change the next step."),
    table(["If the review shows", "Proposed next step", "This review"],
      rep.nextSteps.map((s) => [s.when, s.step, s.proposed ? `Proposed. ${s.because}` : s.applies ? `Also applies. ${s.because}` : s.because]),
      [2900, 3460, 3000]),
    gap(),
    p(proposed ? `Proposed: ${proposed.step}` : "", { bold: true }),
    p("Fees for any follow-on work are quoted separately."),
    lead("Review fee credit.", rep.feeCredit.replace(/^Review fee credit\.\s*/, "")),
  );

  const doc = new Document({
    creator: "Converge", title: "Chargemaster Review Report",
    styles: {
      default: { document: { run: { font: FONT, size: 21 } } },
      paragraphStyles: [
        { id: "Title", name: "Title", basedOn: "Normal", run: { size: 40, bold: true, color: NAVY, font: FONT }, paragraph: { spacing: { after: 80 } } },
        { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 28, bold: true, color: NAVY, font: FONT }, paragraph: { spacing: { before: 320, after: 120 }, outlineLevel: 0 } },
        { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 23, bold: true, color: "334155", font: FONT }, paragraph: { spacing: { before: 200, after: 100 }, outlineLevel: 1 } },
      ],
    },
    numbering: { config: [{ reference: "bullets", levels: [{ level: 0, format: LevelFormat.BULLET, text: "•", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 540, hanging: 270 } } } }] }] },
    sections: [{
      properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `${rep.clientName} · Chargemaster Review Report · `, size: 16, color: "64748B" }), new TextRun({ children: [PageNumber.CURRENT], size: 16, color: "64748B" })] })] }) },
      children: body,
    }],
  });
  const buf = await Packer.toBuffer(doc);
  return new Uint8Array(buf);
}
