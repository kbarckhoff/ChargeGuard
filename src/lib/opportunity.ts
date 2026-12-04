// ─── Opportunity model (Summary, Start Here, workbooks) ─────
// Pure functions that turn client-facing findings into Greg's output contract:
// net on the headline, recurring and one-time never blended, compliance shown
// as exposure, count-only (judgment) findings never summed.
//
// Inputs are findings rows with the Greg-model columns (see
// supabase-greg-model-migration.sql). Findings whose client_status is
// excluded or internal_only never count.

import {
  DEFAULT_CONFIDENCE_WEIGHTS, gregRefFor, normConfidence, normWeights, phaseForRule, notValuedReason, addSplit,
  type Confidence, type GrossByPayer,
} from "./greg-model";

export interface OppFinding {
  id: string;
  rule_id: string | null;
  category: string | null;
  title: string | null;
  client_issue: string | null;
  client_change: string | null;
  owner_dept: string | null;
  level: string | null;            // '$' | 'gate' | 'compliance' | 'none'
  net_realizable: number | null;
  gross_scope: number | null;
  financial_impact: number | null;
  confidence: string | null;       // High | Medium | Low (old rows: Expected = Medium)
  cadence: string | null;          // recurring | one_time
  client_status: string | null;
  line_tied?: boolean | null;
  charge_item_id?: string | null;
  value_note?: string | null;      // why a count-only finding carries no dollar figure
  gross_by_payer?: GrossByPayer | null; // gross split by payer class (charges) or payment dollars
}

/**
 * A finding's gross by payer class. Rows saved before realization by payer class
 * carry no split: their net counts as-is (payment bucket), so totals don't move.
 */
export function splitOf(f: OppFinding): GrossByPayer {
  const s = f.gross_by_payer;
  if (s && typeof s === "object" && Object.values(s).some((v) => Number(v) > 0)) return s;
  return { payment: Math.max(0, Number(f.net_realizable) || 0) };
}

export const NON_CLIENT_STATUSES = ["excluded", "internal_only"];
export const isClientFacing = (f: { client_status?: string | null }) => !NON_CLIENT_STATUSES.includes(f.client_status || "included");

// ── Phases (by test, not by rule number) ────────────────────
// The default phase of each register rule is in greg-model RULE_DEFAULTS:
//   1 CDM correction, high confidence, little approval
//   2 a department must confirm or change a workflow (charge capture, companions, coding edits)
//   3 a price change through the pricing and approval cycle (CLFS, ASP, peer, underpriced)
//   4 structural or ongoing monitoring (compliance, leveling, price transparency)
// An engagement can move a rule family (register ref) to another phase:
// audits.metadata.phase_overrides { "#20": 2, ... }, edited on the Summary phases card.
export interface PhaseInfo { p: 1 | 2 | 3 | 4; name: string; desc: string; when: string }
export const PHASES: PhaseInfo[] = [
  { p: 1, name: "CDM corrections", desc: "CDM fixes the data proves, with little approval needed", when: "0 to 60 days" },
  { p: 2, name: "Department workflow", desc: "A department confirms or changes a workflow: charge capture, companion charges, coding edits", when: "30 to 120 days" },
  { p: 3, name: "Pricing changes", desc: "Price changes through the pricing and approval cycle", when: "60 to 180 days" },
  { p: 4, name: "Structural and monitoring", desc: "Compliance, leveling and price transparency: structural fixes and ongoing monitoring", when: "90 days and ongoing" },
];

/** Phase for a finding: the engagement's override for its rule family, else the default map. */
export function phaseFor(ruleId?: string | null, category?: string | null, overrides?: Record<string, number> | null): 1 | 2 | 3 | 4 {
  return phaseForRule(ruleId, category, overrides);
}

// ── Band (low to high) ──────────────────────────────────────
// PLACEHOLDER until the band method is set: the expected case is the net
// itself; the low and high cases scale it by how sure the finding is.
export const BAND_FACTORS: Record<Confidence, [number, number]> = {
  High: [0.9, 1.1],
  Medium: [0.75, 1.2],
  Low: [0.5, 1.3],
};

export { normConfidence };

// ── Actions ─────────────────────────────────────────────────
export interface ActionOverride { effort?: string; days?: string; deps?: string }

export interface OppAction {
  key: string;             // rule_id (or category when no rule id); "|one_time" suffix for one-time groups
  text: string;            // plain-language action
  owner: string;
  phase: 1 | 2 | 3 | 4;
  cadence: "recurring" | "one_time";
  net: number;             // sum of net_realizable on dollar findings
  low: number;
  high: number;
  confidence: Confidence;
  weighted: number;        // net × confidence weight (rank key)
  findings: number;
  dollarFindings: number;  // findings that carry a net
  lines: number;           // distinct CDM lines
  override: ActionOverride;
  ref: string | null;      // register ref (the rule family the phase override applies to)
  gross: number;           // gross scope behind the net (dollar findings)
  /** Gross behind the net by payer class (charges) plus payment dollars; net = Σ class × rate + payment. */
  grossByPayer: GrossByPayer;
}

/** A count-only group of findings for one department: count and reason, never dollars. */
export interface NotValuedRow { key: string; text: string; owner: string; reason: string; findings: number }

export interface ExposureRow { key: string; text: string; owner: string; exposure: number; findings: number }
export interface DeptRow { dept: string; recurring: number; oneTime: number; exposure: number; findings: number; notValued: number }

export interface Opportunity {
  actions: OppAction[];          // dollar + gate + judgment actions, ranked
  exposure: ExposureRow[];       // compliance findings, ranked by exposure
  byDept: DeptRow[];
  phases: (PhaseInfo & { net: number; actions: number })[];
  netRecurring: number; lowRecurring: number; highRecurring: number;
  netOneTime: number; lowOneTime: number; highOneTime: number;
  exposureTotal: number;
  grossScope: number;            // sum of gross_scope on counted dollar findings
  counted: number;               // client-facing findings
  judgment: number;              // count-only findings (never summed)
  notValued: NotValuedRow[];     // count-only groups by department (labelled "Not valued")
}

const mode = <T extends string>(vals: T[], fallback: T): T => {
  const c = new Map<T, number>();
  for (const v of vals) if (v) c.set(v, (c.get(v) || 0) + 1);
  let best = fallback, n = 0;
  for (const [k, v] of c) if (v > n) { best = k; n = v; }
  return best;
};

// Line-specific tails the engine appends to titles ("... - 25001877").
const stripTail = (s: string) => s.replace(/\s+-\s+[A-Za-z0-9._-]+$/, "").trim();

/** Plain-language action text for a group: the most common change, else the most common issue. */
export function actionTextFor(group: { client_change: string | null; client_issue: string | null; title: string | null }[]): string {
  const change = mode(group.map((f) => (f.client_change || "").trim()).filter(Boolean), "");
  if (change) return change;
  const issue = mode(group.map((f) => stripTail((f.client_issue || f.title || "").trim())).filter(Boolean), "");
  return issue || "Review the flagged lines";
}

export function buildOpportunity(
  rows: OppFinding[],
  opts: { weights?: Record<string, number> | null; overrides?: Record<string, ActionOverride> | null; phaseOverrides?: Record<string, number> | null } = {},
): Opportunity {
  const W = { ...DEFAULT_CONFIDENCE_WEIGHTS, ...(normWeights(opts.weights) || {}) };
  const findings = rows.filter(isClientFacing);

  const groups = new Map<string, OppFinding[]>();
  const comp = new Map<string, OppFinding[]>();
  const dept = new Map<string, DeptRow>();
  const d = (name: string) => {
    let r = dept.get(name);
    if (!r) { r = { dept: name, recurring: 0, oneTime: 0, exposure: 0, findings: 0, notValued: 0 }; dept.set(name, r); }
    return r;
  };

  const notValued = new Map<string, OppFinding[]>();
  let judgment = 0, grossScope = 0, exposureTotal = 0;
  for (const f of findings) {
    const key = f.rule_id || f.category || "other";
    const owner = f.owner_dept || "Chargemaster / Finance";
    d(owner).findings++;
    if (f.level === "compliance") {
      const arr = comp.get(key) || []; arr.push(f); comp.set(key, arr);
      const ex = Math.max(0, Number(f.financial_impact) || 0);
      d(owner).exposure += ex; exposureTotal += ex;
      continue;
    }
    // Recurring and one-time never share an action (their nets are never added together).
    const gkey = f.cadence === "one_time" ? `${key}|one_time` : key;
    const arr = groups.get(gkey) || []; arr.push(f); groups.set(gkey, arr);
    const net = f.level === "$" ? Math.max(0, Number(f.net_realizable) || 0) : 0;
    if (f.level === "$" && net > 0) {
      grossScope += Math.max(0, Number(f.gross_scope) || 0);
      if (f.cadence === "one_time") d(owner).oneTime += net; else d(owner).recurring += net;
    } else {
      judgment++;
      d(owner).notValued++;
      const nk = `${owner}|${key}`;
      const nv = notValued.get(nk) || []; nv.push(f); notValued.set(nk, nv);
    }
  }

  const actions: OppAction[] = [];
  for (const [key, g] of groups) {
    const cadence: "recurring" | "one_time" = g[0].cadence === "one_time" ? "one_time" : "recurring";
    const confidence = mode(g.map((f) => normConfidence(f.confidence)), "Medium" as Confidence);
    let net = 0, low = 0, high = 0, dollarFindings = 0, gross = 0;
    const grossByPayer: GrossByPayer = {};
    for (const f of g) {
      const n = f.level === "$" ? Math.max(0, Number(f.net_realizable) || 0) : 0;
      if (n <= 0) continue;
      addSplit(grossByPayer, splitOf(f));
      const [lf, hf] = BAND_FACTORS[normConfidence(f.confidence)];
      net += n; low += n * lf; high += n * hf; dollarFindings++;
      gross += Math.max(0, Number(f.gross_scope) || 0);
    }
    const lines = new Set(g.map((f) => f.charge_item_id).filter(Boolean)).size;
    actions.push({
      key, text: actionTextFor(g), owner: mode(g.map((f) => f.owner_dept || ""), "Chargemaster / Finance"),
      phase: phaseFor(g[0].rule_id, g[0].category, opts.phaseOverrides), cadence, net, low, high, confidence,
      weighted: net * (W[confidence] ?? 0.75), findings: g.length, dollarFindings, lines,
      override: opts.overrides?.[key] || {},
      ref: gregRefFor(g[0].rule_id, g[0].category), gross, grossByPayer,
    });
  }
  // Rank: confidence-weighted net, then finding count (judgment items last).
  actions.sort((a, b) => b.weighted - a.weighted || b.findings - a.findings);

  const exposure: ExposureRow[] = [...comp.entries()].map(([key, g]) => ({
    key, text: actionTextFor(g), owner: mode(g.map((f) => f.owner_dept || ""), "Compliance"),
    exposure: g.reduce((s, f) => s + Math.max(0, Number(f.financial_impact) || 0), 0), findings: g.length,
  })).sort((a, b) => b.exposure - a.exposure || b.findings - a.findings);

  const rec = actions.filter((a) => a.cadence === "recurring");
  const one = actions.filter((a) => a.cadence === "one_time");
  const sum = (xs: OppAction[], k: "net" | "low" | "high") => xs.reduce((s, a) => s + a[k], 0);

  const phases = PHASES.map((p) => ({
    ...p,
    net: rec.filter((a) => a.phase === p.p).reduce((s, a) => s + a.net, 0),
    actions: actions.filter((a) => a.phase === p.p).length,
  }));

  const byDept = [...dept.values()].sort((a, b) => (b.recurring + b.oneTime) - (a.recurring + a.oneTime) || b.exposure - a.exposure);

  const notValuedRows: NotValuedRow[] = [...notValued.entries()].map(([nk, g]) => ({
    key: nk.slice(nk.indexOf("|") + 1), text: actionTextFor(g), owner: g[0].owner_dept || "Chargemaster / Finance",
    reason: mode(g.map((f) => (f.value_note || "").trim()).filter(Boolean), "") || notValuedReason(g[0].rule_id, g[0].category, g[0].level),
    findings: g.length,
  })).sort((a, b) => a.owner.localeCompare(b.owner) || b.findings - a.findings);

  return {
    actions, exposure, byDept, phases, notValued: notValuedRows,
    netRecurring: sum(rec, "net"), lowRecurring: sum(rec, "low"), highRecurring: sum(rec, "high"),
    netOneTime: sum(one, "net"), lowOneTime: sum(one, "low"), highOneTime: sum(one, "high"),
    exposureTotal, grossScope, counted: findings.length, judgment,
  };
}

// ── Formatting ──────────────────────────────────────────────
/** $1.18M / $412K / $950 style. */
export function money(n: number | null | undefined): string {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  if (a >= 1_000_000) return `$${(v / 1_000_000).toFixed(a >= 10_000_000 ? 1 : 2)}M`;
  if (a >= 1_000) return `$${Math.round(v / 1_000).toLocaleString("en-US")}K`;
  return `$${Math.round(v).toLocaleString("en-US")}`;
}

export const CADENCE_LABEL: Record<string, string> = { recurring: "Recurring", one_time: "One-time" };
