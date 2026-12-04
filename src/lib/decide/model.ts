// ─── Decide model ────────────────────────────────────────────
// One plain, client-safe view of the opportunity model for the Decide outputs
// (findings narrative in Word, executive deck in PowerPoint). The builders only
// render this; they compute nothing (Build Guide Part 6). Every number comes
// from buildOpportunity (src/lib/opportunity.ts), the same function the
// Summary page uses, so the documents tie to the screen.
//
// Never included: rule numbers, status indicators, APCs, effort, time to
// realize, dependency notes, internal-only or excluded findings.

import {
  DEFAULT_CONFIDENCE_WEIGHTS, DEFAULT_REALIZATION_RATES, REALIZATION_LABELS, normWeights,
  type Confidence, type RealizationKey,
} from "../greg-model";
import { BAND_FACTORS, PHASES, type Opportunity } from "../opportunity";
import { QUESTION_BY_ID } from "../setup-questions";
import { clientSafe, hasClientViolation, openItemWhy } from "../workbook-builder";

export interface DecideAction { rank: number; text: string; owner: string; phase: number; phaseName: string; net: number; low: number; high: number; cadence: "Recurring" | "One-time"; confidence: string }
export interface DecideModel {
  clientName: string;
  engagement: string;
  preparedOn: string;
  dataPeriod: string;
  headline: {
    netRecurring: number; lowRecurring: number; highRecurring: number;
    netOneTime: number; lowOneTime: number; highOneTime: number;
    exposure: number; grossScope: number; grossReviewed: number;
    findings: number; countOnly: number; actions: number; departments: number;
  };
  waterfall: { label: string; desc: string; value: number; start: number; end: number; total?: boolean }[];
  inaction: { perYear: number; perMonth: number; exposure: number; rows: { text: string; owner: string; exposure: number; findings: number }[] };
  actions: DecideAction[];
  byDept: { dept: string; recurring: number; oneTime: number; exposure: number; findings: number }[];
  openItems: { question: string; why: string; askedOf: string }[];
  assumptions: {
    rates: { label: string; rate: number; custom: boolean }[];
    weights: { label: string; weight: number }[];
    bands: { label: string; low: number; high: number }[];
    phases: { label: string; desc: string }[];
    placeholderNote: string;
  };
  method: string[];
  references: { name: string; vintage: string }[];
}

// Plain names for reference sources (the registry names mention payment status
// codes, which client files never show).
const REF_NAMES: Record<string, string> = {
  addendum_b: "Medicare outpatient payment status file",
  addendum_a: "Medicare outpatient payment rates",
  mpfs: "Medicare Physician Fee Schedule",
  clfs: "Clinical Laboratory Fee Schedule",
  asp: "Medicare Part B drug pricing (ASP)",
  ncci_ptp: "NCCI procedure-to-procedure edits",
  ncci_mue: "NCCI medically unlikely edits",
  dmepos: "DMEPOS fee schedule",
  hcpcs: "HCPCS code set",
  opps: "Medicare outpatient payment system",
};

const safe = (s: string) => { const t = clientSafe(s); return hasClientViolation(t) ? "" : t; };

export function buildDecideModel(args: {
  clientName: string;
  engagement: string;
  preparedOn: string;
  dataPeriod: string;
  opp: Opportunity;
  grossReviewed: number;
  openItems: { question_id: string; owner: string; askedIn?: string | null }[];
  realizationRates?: Partial<Record<RealizationKey, number>> | null;
  confidenceWeights?: Partial<Record<Confidence, number>> | null;
  references?: Record<string, string | null> | null;
}): DecideModel {
  const o = args.opp;
  const phaseName = (p: number) => PHASES.find((x) => x.p === p)?.name || "";

  // Waterfall: each phase's recurring net builds to the total.
  let run = 0;
  const waterfall: DecideModel["waterfall"] = o.phases.map((p) => {
    const start = run; run += p.net;
    return { label: `Phase ${p.p}`, desc: p.name, value: p.net, start, end: run };
  });
  waterfall.push({ label: "Total", desc: "Net recurring per year", value: run, start: 0, end: run, total: true });

  const actions: DecideAction[] = o.actions.map((a, i) => ({
    rank: i + 1, text: safe(a.text) || "Review the flagged lines", owner: a.owner, phase: a.phase, phaseName: phaseName(a.phase),
    net: a.net, low: a.low, high: a.high, cadence: a.cadence === "one_time" ? "One-time" : "Recurring", confidence: a.confidence,
  }));

  const seen = new Set<string>();
  const openItems = args.openItems.filter((x) => QUESTION_BY_ID[x.question_id] && !seen.has(x.question_id) && seen.add(x.question_id)).map((x) => ({
    question: safe(QUESTION_BY_ID[x.question_id].question), why: openItemWhy(QUESTION_BY_ID[x.question_id].why), askedOf: x.askedIn || safe(x.owner),
  }));

  const rates = (Object.keys(REALIZATION_LABELS) as RealizationKey[]).map((k) => {
    const custom = args.realizationRates?.[k];
    const has = typeof custom === "number" && Number.isFinite(custom);
    return { label: REALIZATION_LABELS[k], rate: has ? (custom as number) : DEFAULT_REALIZATION_RATES[k], custom: has && custom !== DEFAULT_REALIZATION_RATES[k] };
  });
  const cw = normWeights(args.confidenceWeights as any);
  const weights = (Object.keys(DEFAULT_CONFIDENCE_WEIGHTS) as Confidence[]).map((k) => ({ label: k, weight: cw?.[k] ?? DEFAULT_CONFIDENCE_WEIGHTS[k] }));
  const bands = (Object.keys(BAND_FACTORS) as Confidence[]).map((k) => ({ label: k, low: BAND_FACTORS[k][0], high: BAND_FACTORS[k][1] }));

  const references = Object.entries(args.references || {})
    .map(([k, v]) => ({ name: REF_NAMES[k] || safe(k.replace(/_/g, " ")), vintage: v ? safe(String(v)) : "Not recorded" }))
    .filter((r) => r.name);

  return {
    clientName: args.clientName, engagement: safe(args.engagement), preparedOn: args.preparedOn, dataPeriod: args.dataPeriod,
    headline: {
      netRecurring: o.netRecurring, lowRecurring: o.lowRecurring, highRecurring: o.highRecurring,
      netOneTime: o.netOneTime, lowOneTime: o.lowOneTime, highOneTime: o.highOneTime,
      exposure: o.exposureTotal, grossScope: o.grossScope, grossReviewed: args.grossReviewed,
      findings: o.counted, countOnly: o.judgment, actions: o.actions.length, departments: o.byDept.length,
    },
    waterfall,
    inaction: {
      perYear: o.netRecurring, perMonth: o.netRecurring / 12, exposure: o.exposureTotal,
      rows: o.exposure.map((e) => ({ text: safe(e.text) || "Compliance review", owner: e.owner, exposure: e.exposure, findings: e.findings })),
    },
    actions,
    byDept: o.byDept.map((d) => ({ ...d })),
    openItems,
    assumptions: {
      rates, weights, bands,
      phases: PHASES.map((p) => ({ label: `Phase ${p.p}: ${p.name}`, desc: p.desc })),
      placeholderNote: "The realization rates by payer class (planning assumptions from general experience, not client actuals), confidence weights, low and high band factors and the phase assignments shown here are working defaults. They are placeholders awaiting sign-off and may change the figures in this document when they are confirmed.",
    },
    method: [
      "We compared the chargemaster, the revenue and usage file and the claims data with current Medicare reference files and with each other.",
      "Each finding is a prompt for review, not a verdict. Only findings a department can act on, and that carry dollars, block billing or raise a compliance question, are included.",
      "Net realizable is the gross charges in scope, split by payer class, times the share of charges each payer class collects. Amounts already measured in payment dollars count in full. Gross amounts are shown only as analysis scope.",
      "Recurring and one-time amounts are never added together. Compliance findings are shown as exposure, not revenue. Findings that need judgment carry a count and a reason, never a dollar figure.",
      "Actions are ranked by net realizable weighted by confidence, and grouped into phases by how quickly the fix turns into cash.",
    ],
    references,
  };
}

/** Every text string in the model, for the client-output check. */
export function modelTexts(m: DecideModel): string[] {
  return [
    m.engagement,
    ...m.waterfall.map((w) => w.desc),
    ...m.inaction.rows.map((r) => r.text),
    ...m.actions.map((a) => a.text),
    ...m.openItems.flatMap((x) => [x.question, x.why, x.askedOf]),
    ...m.method,
    ...m.references.flatMap((r) => [r.name, r.vintage]),
  ];
}

/** $1.18M / $412K / $950 */
export function usd(n: number): string {
  const v = Number(n) || 0, a = Math.abs(v);
  if (a >= 1_000_000) return `$${(v / 1_000_000).toFixed(a >= 10_000_000 ? 1 : 2)}M`;
  if (a >= 1_000) return `$${Math.round(v / 1_000).toLocaleString("en-US")}K`;
  return `$${Math.round(v).toLocaleString("en-US")}`;
}
/** $1,234,567 */
export const usdFull = (n: number) => `$${Math.round(Number(n) || 0).toLocaleString("en-US")}`;
export const pct = (n: number) => `${Math.round((Number(n) || 0) * 100)}%`;
