// ─── Executive deck (PowerPoint, pptxgenjs) ──────────────────
// Decide output (Build Guide 6.2): net opportunity, waterfall by phase (native
// chart: a stacked column with an invisible base series), cost of inaction,
// one prioritized action list slide (rank, action, owner, phase, net,
// confidence; never effort or timing), by department, open items, assumptions
// (placeholders awaiting sign-off), method and reference vintages.
// Renders a DecideModel; computes nothing.

import PptxGenJS from "pptxgenjs";
import { pct, usd, usdFull, type DecideModel } from "./model";

const NAVY = "1F3864", INK = "0F172A", MUTED = "64748B", RULE = "D5DBE5", HEAD = "E9EEF5", BLUE = "197FF9", LIGHT = "F4F6F9";
const FONT = "Calibri";
const W = 13.333; // 16:9 width in inches

type Slide = PptxGenJS.Slide;

function frame(pptx: PptxGenJS, title: string, m: DecideModel, n: number): Slide {
  const s = pptx.addSlide();
  s.background = { color: "FFFFFF" };
  s.addText(title, { x: 0.5, y: 0.3, w: W - 1, h: 0.6, fontFace: FONT, fontSize: 24, bold: true, color: NAVY });
  s.addShape(pptx.ShapeType.line, { x: 0.5, y: 0.95, w: 1.2, h: 0, line: { color: BLUE, width: 2 } });
  s.addText(`${m.clientName} · ${m.engagement}`, { x: 0.5, y: 7.0, w: 9, h: 0.3, fontFace: FONT, fontSize: 9, color: MUTED });
  s.addText(String(n), { x: W - 1.0, y: 7.0, w: 0.5, h: 0.3, fontFace: FONT, fontSize: 9, color: MUTED, align: "right" });
  return s;
}

const th = (t: string, right = false): PptxGenJS.TableCell => ({ text: t, options: { bold: true, color: NAVY, fill: { color: HEAD }, align: right ? "right" : "left" } });
const td = (t: string, right = false): PptxGenJS.TableCell => ({ text: t, options: { color: INK, align: right ? "right" : "left" } });

function tbl(s: Slide, headers: string[], rows: string[][], colW: number[], right: number[] = [], y = 1.3, fontSize = 11, x = 0.5) {
  s.addTable([headers.map((h, i) => th(h, right.includes(i))), ...rows.map((r) => r.map((v, i) => td(v, right.includes(i))))], {
    x, y, w: colW.reduce((a, b) => a + b, 0), colW, fontFace: FONT, fontSize, border: { type: "solid", pt: 0.5, color: RULE }, valign: "middle", autoPage: false,
  });
}

function kpi(pptx: PptxGenJS, s: Slide, x: number, y: number, label: string, value: string, sub: string) {
  s.addShape(pptx.ShapeType.rect, { x, y, w: 3.9, h: 1.9, fill: { color: LIGHT }, line: { color: RULE, width: 0.75 } });
  s.addText(label, { x: x + 0.2, y: y + 0.15, w: 3.5, h: 0.4, fontFace: FONT, fontSize: 12, color: MUTED });
  s.addText(value, { x: x + 0.2, y: y + 0.55, w: 3.5, h: 0.75, fontFace: FONT, fontSize: 32, bold: true, color: NAVY });
  s.addText(sub, { x: x + 0.2, y: y + 1.3, w: 3.5, h: 0.45, fontFace: FONT, fontSize: 11, color: INK });
}

export async function buildDeckPptx(m: DecideModel): Promise<Buffer> {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = "Converge";
  pptx.company = m.clientName;
  pptx.title = `Executive summary: ${m.clientName}`;
  const H = m.headline;
  let n = 1;

  // 1. Title
  {
    const s = pptx.addSlide();
    s.background = { color: NAVY };
    s.addText("Executive summary", { x: 0.8, y: 2.3, w: 11, h: 0.9, fontFace: FONT, fontSize: 40, bold: true, color: "FFFFFF" });
    s.addText(m.clientName, { x: 0.8, y: 3.2, w: 11, h: 0.6, fontFace: FONT, fontSize: 24, color: "FFFFFF" });
    s.addShape(pptx.ShapeType.line, { x: 0.8, y: 3.95, w: 1.5, h: 0, line: { color: BLUE, width: 3 } });
    s.addText(`${m.engagement}\nData period ${m.dataPeriod}\nPrepared ${m.preparedOn}`, { x: 0.8, y: 4.2, w: 11, h: 1.2, fontFace: FONT, fontSize: 14, color: "D9E2F1" });
    n++;
  }

  // 2. Net opportunity
  {
    const s = frame(pptx, "The net opportunity", m, n++);
    kpi(pptx, s, 0.5, 1.4, "Net recurring per year (expected)", usd(H.netRecurring), `Range ${usd(H.lowRecurring)} to ${usd(H.highRecurring)}`);
    kpi(pptx, s, 4.7, 1.4, "Net one-time", usd(H.netOneTime), H.netOneTime > 0 ? `Range ${usd(H.lowOneTime)} to ${usd(H.highOneTime)}` : "None identified");
    kpi(pptx, s, 8.9, 1.4, "Compliance exposure", usd(H.exposure), "Cost of inaction, not revenue");
    s.addText([
      { text: "Net realizable, not gross. ", options: { bold: true } },
      { text: `Each figure is the gross amount in scope (${usd(H.grossScope)}) split by payer class and multiplied by the share of charges each payer class collects. Recurring and one-time amounts are never added together. ${H.findings.toLocaleString("en-US")} findings across ${H.departments} department${H.departments === 1 ? "" : "s"}; ${H.countOnly.toLocaleString("en-US")} need judgment and carry a count, not dollars. Gross charges reviewed: ${usd(H.grossReviewed)}.` },
    ], { x: 0.5, y: 3.7, w: 12.3, h: 1.2, fontFace: FONT, fontSize: 13, color: INK, valign: "top" });
  }

  // 3. Waterfall by phase (native chart)
  {
    const s = frame(pptx, "How the opportunity builds, by phase", m, n++);
    const labels = m.waterfall.map((w) => `${w.label}\n${usd(w.value)}`);
    const base = m.waterfall.map((w) => (w.total ? 0 : w.start));
    const add = m.waterfall.map((w) => (w.total ? 0 : w.value));
    const total = m.waterfall.map((w) => (w.total ? w.value : 0));
    s.addChart(pptx.ChartType.bar, [
      { name: "Base", labels, values: base },
      { name: "Added by phase", labels, values: add },
      { name: "Net recurring per year", labels, values: total },
    ], {
      x: 0.5, y: 1.2, w: 8.2, h: 5.5, barDir: "col", barGrouping: "stacked", barGapWidthPct: 60,
      chartColors: ["FFFFFF", BLUE, NAVY], showLegend: false,
      catAxisLabelFontFace: FONT, catAxisLabelFontSize: 11, catAxisLabelColor: INK,
      valAxisLabelFontFace: FONT, valAxisLabelFontSize: 10, valAxisLabelColor: MUTED, valAxisLabelFormatCode: '"$"#,##0',
      valGridLine: { color: "E5E9F0", size: 0.5 }, catGridLine: { style: "none" },
    });
    tbl(s, ["Phase", "What it covers", "Adds per year"],
      m.waterfall.map((w) => [w.total ? "Total" : w.label, w.desc, usd(w.value)]), [0.9, 2.2, 1.1], [2], 1.3, 10, 8.9);
  }

  // 4. Cost of inaction
  {
    const s = frame(pptx, "The cost of inaction", m, n++);
    s.addText([
      { text: `${usd(m.inaction.perYear)} a year`, options: { bold: true, color: NAVY, fontSize: 22, breakLine: true } },
      { text: `of net recurring revenue stays uncollected for each year the fixes wait, about ${usd(m.inaction.perMonth)} a month.`, options: { fontSize: 14, color: INK, breakLine: true } },
      { text: " ", options: { fontSize: 8, breakLine: true } },
      { text: m.inaction.exposure > 0 ? `${usd(m.inaction.exposure)} of compliance exposure` : "No compliance exposure quantified", options: { bold: true, color: NAVY, fontSize: 22, breakLine: true } },
      { text: "Amounts at risk of repayment or denial. Shown as risk avoided, never as revenue.", options: { fontSize: 14, color: INK } },
    ], { x: 0.5, y: 1.3, w: 4.6, h: 3.5, fontFace: FONT, valign: "top" });
    if (m.inaction.rows.length) {
      tbl(s, ["Compliance item", "Owner", "Exposure"], m.inaction.rows.slice(0, 9).map((r) => [r.text, r.owner, usd(r.exposure)]), [4.3, 2.2, 1.2], [2], 1.3, 10, 5.3);
    }
  }

  // 5. Prioritized action list (one slide)
  {
    const s = frame(pptx, "Prioritized action list", m, n++);
    const top = m.actions.slice(0, 12);
    s.addTable([
      ["Rank", "Action", "Owner", "Phase", "Net", "Confidence"].map((h, i) => th(h, i === 0 || i === 4)),
      ...top.map((a) => [td(String(a.rank), true), td(a.text + (a.cadence === "One-time" ? " (one-time)" : "")), td(a.owner), td(`Phase ${a.phase}`), td(a.net > 0 ? usd(a.net) : "Not valued", true), td(a.confidence)]),
    ], { x: 0.5, y: 1.2, w: 12.3, colW: [0.6, 6.2, 2.4, 0.9, 1.1, 1.1], fontFace: FONT, fontSize: 10, border: { type: "solid", pt: 0.5, color: RULE }, valign: "middle", autoPage: false });
    if (m.actions.length > top.length) s.addText(`Top ${top.length} of ${m.actions.length} actions. The full list is in the client workbook.`, { x: 0.5, y: 6.55, w: 12, h: 0.3, fontFace: FONT, fontSize: 10, color: MUTED });
  }

  // 6. By department
  if (m.byDept.length) {
    const s = frame(pptx, "By department", m, n++);
    tbl(s, ["Department", "Net recurring", "Net one-time", "Exposure", "Findings"],
      m.byDept.map((d) => [d.dept, usd(d.recurring), usd(d.oneTime), usd(d.exposure), d.findings.toLocaleString("en-US")]), [4.5, 2, 2, 2, 1.6], [1, 2, 3, 4], 1.3, 12);
  }

  // 7. Open items
  {
    const s = frame(pptx, "Open items", m, n++);
    if (m.openItems.length) {
      s.addText("Checks waiting on a setup question. Shown as open items, never as a silent zero.", { x: 0.5, y: 1.15, w: 12, h: 0.4, fontFace: FONT, fontSize: 13, color: INK });
      tbl(s, ["Question", "Why it matters", "Asked of"], m.openItems.slice(0, 10).map((x) => [x.question, x.why, x.askedOf]), [5.2, 5.0, 2.1], [], 1.7, 10);
    } else s.addText("No checks are waiting on a setup question.", { x: 0.5, y: 1.3, w: 12, h: 0.5, fontFace: FONT, fontSize: 14, color: INK });
  }

  // 8. Assumptions
  {
    const s = frame(pptx, "Assumptions", m, n++);
    s.addText(m.assumptions.placeholderNote, { x: 0.5, y: 1.1, w: 12.3, h: 0.7, fontFace: FONT, fontSize: 12, bold: true, color: INK });
    tbl(s, ["Payer class", "Share of charges collected"], m.assumptions.rates.map((r) => [r.label, pct(r.rate) + (r.custom ? " (client)" : "")]), [4.6, 1.5], [1], 1.9, 10);
    tbl(s, ["Confidence", "Weight", "Low", "High"], m.assumptions.weights.map((w) => { const b = m.assumptions.bands.find((x) => x.label === w.label); return [w.label, String(w.weight), b ? pct(b.low) : "", b ? pct(b.high) : ""]; }), [1.5, 1, 1, 1], [1, 2, 3], 1.9, 10, 7.0);
    s.addText(m.assumptions.phases.map((p) => ({ text: `${p.label}. ${p.desc}.`, options: { bullet: true, breakLine: true } })), { x: 7.0, y: 3.6, w: 5.8, h: 2.8, fontFace: FONT, fontSize: 11, color: INK, valign: "top" });
  }

  // 9. Method and vintages
  {
    const s = frame(pptx, "Method and reference vintages", m, n++);
    s.addText(m.method.map((t) => ({ text: t, options: { bullet: true, breakLine: true } })), { x: 0.5, y: 1.2, w: 7.3, h: 5.3, fontFace: FONT, fontSize: 12, color: INK, valign: "top", paraSpaceAfter: 6 });
    if (m.references.length) tbl(s, ["Reference", "Version"], m.references.map((r) => [r.name, r.vintage]), [3.2, 1.6], [], 1.3, 10, 8.1);
    else s.addText("Reference versions were not recorded for this run.", { x: 8.1, y: 1.3, w: 4.7, h: 0.5, fontFace: FONT, fontSize: 11, color: MUTED });
  }

  const out = await pptx.write({ outputType: "nodebuffer" });
  return Buffer.from(out as Uint8Array);
}
