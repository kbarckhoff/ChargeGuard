// ─── Findings narrative (Word, docx) ─────────────────────────
// Decide output (Build Guide 6.2): leads with the net opportunity, the
// waterfall by phase and the cost of inaction; then the prioritized action
// list (rank, action, owner, phase, net, confidence; never effort or timing),
// open items, assumptions (placeholders awaiting sign-off) and method with
// reference vintages. Renders a DecideModel; computes nothing.

import {
  AlignmentType, BorderStyle, Document, Footer, Header, HeadingLevel, Packer, PageNumber, Paragraph,
  ShadingType, Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType,
} from "docx";
import { pct, usd, usdFull, type DecideModel } from "./model";

const NAVY = "1F3864", INK = "0F172A", MUTED = "64748B", RULE = "D5DBE5", HEAD = "E9EEF5", BLUE = "197FF9", BAR = "7F9CC7";
const FONT = "Calibri";
const CONTENT = 10040; // letter width minus margins, in twips
const dxa = (pct: number) => Math.round((pct / 100) * CONTENT);

const p = (text: string, opts: { bold?: boolean; color?: string; size?: number; after?: number; italic?: boolean; align?: (typeof AlignmentType)[keyof typeof AlignmentType] } = {}) =>
  new Paragraph({
    alignment: opts.align,
    spacing: { after: opts.after ?? 120, line: 276 },
    children: [new TextRun({ text, bold: opts.bold, italics: opts.italic, color: opts.color || INK, size: opts.size || 21, font: FONT })],
  });
const h1 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_1, spacing: { before: 280, after: 120 }, children: [new TextRun({ text, bold: true, color: NAVY, size: 30, font: FONT })] });
const h2 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 80 }, children: [new TextRun({ text, bold: true, color: NAVY, size: 24, font: FONT })] });
const bullet = (text: string) => new Paragraph({ bullet: { level: 0 }, spacing: { after: 60 }, children: [new TextRun({ text, size: 21, color: INK, font: FONT })] });

const border = { style: BorderStyle.SINGLE, size: 4, color: RULE };
const borders = { top: border, bottom: border, left: border, right: border };

function cell(text: string, o: { head?: boolean; right?: boolean; width?: number; fill?: string; bold?: boolean } = {}) {
  return new TableCell({
    borders,
    width: o.width ? { size: dxa(o.width), type: WidthType.DXA } : undefined,
    shading: o.head ? { type: ShadingType.CLEAR, color: "auto", fill: HEAD } : o.fill ? { type: ShadingType.CLEAR, color: "auto", fill: o.fill } : undefined,
    margins: { top: 50, bottom: 50, left: 90, right: 90 },
    children: [new Paragraph({ alignment: o.right ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [new TextRun({ text, bold: o.head || o.bold, color: o.head ? NAVY : INK, size: 19, font: FONT })] })],
  });
}

function table(headers: string[] | null, rows: string[][], widths: number[], rightCols: number[] = []) {
  return new Table({
    width: { size: CONTENT, type: WidthType.DXA },
    columnWidths: widths.map(dxa),
    layout: TableLayoutType.FIXED,
    rows: [
      ...(headers ? [new TableRow({ tableHeader: true, children: headers.map((h, i) => cell(h, { head: true, width: widths[i], right: rightCols.includes(i) })) })] : []),
      ...rows.map((r) => new TableRow({ children: r.map((v, i) => cell(v, { width: widths[i], right: rightCols.includes(i) })) })),
    ],
  });
}

/** Horizontal bars drawn with shaded table cells (no image needed). */
function barTable(rows: { label: string; value: number; total?: boolean }[]) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return new Table({
    width: { size: CONTENT, type: WidthType.DXA },
    columnWidths: [dxa(22), dxa(60), dxa(18)],
    layout: TableLayoutType.FIXED,
    rows: rows.map((r) => {
      const w = Math.max(1, Math.round((r.value / max) * 60));
      const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
      const nb = { top: none, bottom: none, left: none, right: none };
      const mk = (width: number, fill: string | undefined, text = "", right = false, bold = false, children?: Paragraph[]) => new TableCell({
        borders: nb, width: { size: dxa(width), type: WidthType.DXA },
        shading: fill ? { type: ShadingType.CLEAR, color: "auto", fill } : undefined,
        margins: { top: 30, bottom: 30, left: 60, right: 60 },
        children: children || [new Paragraph({ alignment: right ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [new TextRun({ text, size: 18, color: INK, bold, font: FONT })] })],
      });
      // The bar: a nested one-row table whose first cell is shaded to the value's share.
      const bar = new Table({
        width: { size: dxa(60), type: WidthType.DXA }, columnWidths: w < 60 ? [dxa(w), dxa(60 - w)] : [dxa(60)], layout: TableLayoutType.FIXED,
        rows: [new TableRow({ children: [
          new TableCell({ borders: nb, width: { size: dxa(w), type: WidthType.DXA }, shading: { type: ShadingType.CLEAR, color: "auto", fill: r.total ? NAVY : BAR }, children: [new Paragraph({ children: [new TextRun({ text: " ", size: 14 })] })] }),
          ...(w < 60 ? [new TableCell({ borders: nb, width: { size: dxa(60 - w), type: WidthType.DXA }, children: [new Paragraph({ children: [] })] })] : []),
        ] })],
      });
      const cells = [mk(22, undefined, r.label, false, !!r.total), new TableCell({ borders: nb, width: { size: dxa(60), type: WidthType.DXA }, margins: { top: 30, bottom: 30, left: 0, right: 0 }, children: [bar, new Paragraph({ children: [] })] }), mk(18, undefined, usd(r.value), true, !!r.total)];
      return new TableRow({ children: cells });
    }),
  });
}

export async function buildNarrativeDocx(m: DecideModel): Promise<Buffer> {
  const H = m.headline;
  const children: (Paragraph | Table)[] = [];

  // Cover block
  children.push(
    new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text: "Findings summary", bold: true, size: 44, color: NAVY, font: FONT })] }),
    new Paragraph({ spacing: { after: 240 }, border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: BLUE, space: 4 } }, children: [new TextRun({ text: m.clientName, size: 28, color: INK, font: FONT })] }),
    table(null, [["Engagement", m.engagement], ["Data period", m.dataPeriod], ["Prepared", m.preparedOn]], [30, 70]),
  );

  // 1. Net opportunity
  children.push(h1("1. The net opportunity"));
  children.push(p(`The review points to ${usd(H.netRecurring)} a year in net realizable recurring revenue (expected case; range ${usd(H.lowRecurring)} to ${usd(H.highRecurring)})${H.netOneTime > 0 ? `, plus ${usd(H.netOneTime)} one-time (range ${usd(H.lowOneTime)} to ${usd(H.highOneTime)})` : ""}. Recurring and one-time amounts are kept separate and never added together.`));
  children.push(table(["Measure", "Expected", "Low", "High"], [
    ["Net recurring per year", usdFull(H.netRecurring), usdFull(H.lowRecurring), usdFull(H.highRecurring)],
    ["Net one-time", usdFull(H.netOneTime), usdFull(H.lowOneTime), usdFull(H.highOneTime)],
    ["Compliance exposure (cost of inaction)", usdFull(H.exposure), "", ""],
    ["Gross amount in scope behind the net (analysis scope)", usdFull(H.grossScope), "", ""],
  ], [46, 18, 18, 18], [1, 2, 3]));
  children.push(p(`Every dollar figure is net realizable: the gross charges in scope, split by payer class, times the share of charges each payer class collects (planning assumptions, not client actuals). Amounts already measured in payment dollars count in full. The gross charges reviewed were ${usdFull(H.grossReviewed)}. ${H.findings.toLocaleString("en-US")} findings are included across ${H.departments} department${H.departments === 1 ? "" : "s"}; ${H.countOnly.toLocaleString("en-US")} of them need judgment and carry a count and a reason, not a dollar figure.`, { color: MUTED, size: 19 }));

  // 2. Waterfall
  children.push(h1("2. How the opportunity builds, by phase"));
  children.push(p("Phases are ordered by how quickly each fix turns into cash. The bars show net recurring revenue per year added by each phase, building to the total."));
  children.push(table(["Phase", "What it covers", "Adds per year", "Running total"],
    m.waterfall.filter((w) => !w.total).map((w) => [w.label, w.desc, usdFull(w.value), usdFull(w.end)]), [16, 48, 18, 18], [2, 3]));
  children.push(p("", { after: 60 }));
  children.push(barTable(m.waterfall.map((w) => ({ label: w.total ? "Total" : `${w.label}`, value: w.value, total: w.total }))));

  // 3. Cost of inaction
  children.push(h1("3. The cost of inaction"));
  children.push(p(`Each year without these fixes leaves about ${usd(m.inaction.perYear)} of net recurring revenue uncollected, roughly ${usd(m.inaction.perMonth)} a month.${m.inaction.exposure > 0 ? ` Compliance findings add ${usd(m.inaction.exposure)} of exposure: amounts at risk of repayment or denial, shown as risk avoided, not as revenue.` : " No compliance exposure was quantified."}`));
  if (m.inaction.rows.length) {
    children.push(table(["Compliance item", "Owner", "Exposure", "Findings"],
      m.inaction.rows.slice(0, 12).map((r) => [r.text, r.owner, usdFull(r.exposure), String(r.findings)]), [50, 24, 14, 12], [2, 3]));
  }

  // 4. Prioritized action list
  children.push(h1("4. Prioritized action list"));
  children.push(p("Ranked by net realizable revenue weighted by confidence. Each action has one owning department."));
  children.push(table(["Rank", "Action", "Owner", "Phase", "Net", "Confidence"],
    m.actions.slice(0, 40).map((a) => [String(a.rank), a.text + (a.cadence === "One-time" ? " (one-time)" : ""), a.owner, `Phase ${a.phase}`, a.net > 0 ? usdFull(a.net) : "Not valued", a.confidence]),
    [7, 42, 18, 9, 12, 12], [0, 4]));
  if (m.actions.length > 40) children.push(p(`${m.actions.length - 40} further actions are listed in the client workbook.`, { color: MUTED, size: 19 }));

  // 5. By department
  if (m.byDept.length) {
    children.push(h2("By department"));
    children.push(table(["Department", "Net recurring", "Net one-time", "Exposure", "Findings"],
      m.byDept.map((d) => [d.dept, usdFull(d.recurring), usdFull(d.oneTime), usdFull(d.exposure), String(d.findings)]), [34, 17, 17, 17, 15], [1, 2, 3, 4]));
  }

  // 6. Open items
  children.push(h1("5. Open items"));
  if (m.openItems.length) {
    children.push(p("These checks could not run until a setup question is answered. They are shown as open items, never as a silent zero."));
    children.push(table(["Question", "Why it matters", "Asked of"], m.openItems.map((x) => [x.question, x.why, x.askedOf]), [42, 40, 18]));
  } else children.push(p("No checks are waiting on a setup question."));

  // 7. Assumptions
  children.push(h1("6. Assumptions"));
  children.push(p(m.assumptions.placeholderNote, { bold: true }));
  children.push(h2("Realization rates"));
  children.push(table(["Kind of fix", "Share of gross counted as net"], m.assumptions.rates.map((r) => [r.label, pct(r.rate) + (r.custom ? " (set for this client)" : "")]), [70, 30], [1]));
  children.push(h2("Confidence"));
  children.push(table(["Confidence", "Ranking weight", "Low case", "High case"],
    m.assumptions.weights.map((w) => { const b = m.assumptions.bands.find((x) => x.label === w.label); return [w.label, String(w.weight), b ? `${Math.round(b.low * 100)}% of net` : "", b ? `${Math.round(b.high * 100)}% of net` : ""]; }),
    [28, 24, 24, 24], [1, 2, 3]));
  children.push(h2("Phases"));
  for (const ph of m.assumptions.phases) children.push(bullet(`${ph.label}. ${ph.desc}.`));

  // 8. Method and vintages
  children.push(h1("7. Method and reference vintages"));
  for (const t of m.method) children.push(bullet(t));
  if (m.references.length) {
    children.push(h2("Reference files used"));
    children.push(table(["Reference", "Version"], m.references.map((r) => [r.name, r.vintage]), [65, 35]));
  } else children.push(p("Reference versions were not recorded for this run.", { color: MUTED }));

  const doc = new Document({
    creator: "Converge",
    title: `Findings summary: ${m.clientName}`,
    styles: { default: { document: { run: { font: FONT, size: 21, color: INK } } } },
    sections: [{
      properties: { page: { margin: { top: 1000, bottom: 1000, left: 1100, right: 1100 } } },
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: `${m.clientName} · Findings summary`, size: 16, color: MUTED, font: FONT })] })] }) },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ children: ["Page ", PageNumber.CURRENT], size: 16, color: MUTED, font: FONT })] })] }) },
      children,
    }],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}
