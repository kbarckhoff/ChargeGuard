// ─── Client report: correction list + report summary ─────────
// The client deliverable for a chargemaster review (format agreed Dec 2026): a Word report that
// summarizes the findings and an Excel correction list with one row per client-facing finding.
// Pure: the API route and the offline harness both build from finding rows and CDM lines.
//
// - Client findings only: internal_only and excluded findings never appear.
// - Finding group = the register rule (its topic name). Groups are numbered by priority: groups with a
//   dollar amount first, by dollars (proven + estimated); then groups with no dollar amount, by billing
//   risk (gate, then compliance level, then high severity) and number of findings.
// - Department = the Department column on the finding's CDM line (the GL charge-code prefix only when the
//   client setting is on; "Department not available" when there is neither). Findings from claims with no CDM line go to
//   their own bucket.
// - Dollar type on every row: Proven, Estimated or Count only.
// - Proposed next step: picked from the findings with thresholds the consultant sets (Client settings).

import { clientSafeText, gregRuleFor, registerIdFor, type GregCategory } from "@/lib/greg-model";
import { REGISTER_TOPICS } from "@/lib/register-topics";
import { DEFAULT_THRESHOLDS, type RuleThresholds } from "@/lib/rule-thresholds";
import { complianceTierOf } from "@/lib/compliance-tiers";

export interface ReportFinding {
  rule_id: string;
  category: string | null;
  register_id?: string | null;
  title: string;
  description: string | null;
  recommendation: string | null;
  charge_item_id: string | null;
  charge_code: string | null;
  severity: string | null;
  level: string | null;
  client_status: string | null;
  dollar_basis: string | null;
  gross_scope: number | null;
  financial_impact: number | null;
  /** The finding's evidence (claim lines it rests on), used to count each claim line's dollars once in the totals. */
  source_lines?: { refs?: { src?: string; claim_id?: string | null; line?: string | null }[]; total?: number; unit?: string; lines?: number; keys?: string[] } | null;
}

export interface ReportItem { id: string; procedure_number: string | null; hcpcs_cpt_code: string | null; department: string | null }

export type DollarType = "Proven" | "Estimated" | "Count only";
export const CLAIMS_DEPT = "Claims (no chargemaster line)";
export const NO_DEPT = "Department not available";
export const CATEGORIES: GregCategory[] = ["Pricing", "Charge capture", "Denials", "Compliance", "Leveling"];

export interface CorrectionRow {
  priority: number;
  department: string;
  chargeCode: string;
  procedureCode: string;
  group: string;
  finding: string;
  why: string;
  dollarType: DollarType;
  amount: number | null;
  action: string;
  category: GregCategory;
}

export interface GroupSummary {
  priority: number;
  key: string;
  name: string;
  category: GregCategory;
  findings: number;
  codes: number;
  proven: number;
  estimated: number;
  dollars: number;
  dollarType: DollarType;   // the larger of proven / estimated, or count only
  action: string;
  example: string;
  risk: number;
}

export interface CategorySummary { category: GregCategory | "All categories"; findings: number; codes: number; proven: number; estimated: number; groups: number; countOnly: boolean }
export interface DepartmentSummary { department: string; findings: number; codes: number; cdmLines: number; share: number | null; dollars: number }
export interface NextStepRow { key: "remediation" | "diagnostic" | "annual"; when: string; step: string; applies: boolean; proposed: boolean; because: string }

export interface ClientReport {
  clientName: string;
  date: string;
  totalFindings: number;     // every finding in the run
  internalFindings: number;  // internal_only
  excludedFindings: number;  // excluded by the analyst
  clientFindings: number;
  clientCodes: number;
  proven: number;
  estimated: number;
  rows: CorrectionRow[];
  /** Dollars counted more than once across finding groups (same claim lines), left out of the totals. */
  overlapDollars: number;
  groups: GroupSummary[];
  top: GroupSummary[];
  topDollarCount: number;
  categories: CategorySummary[];
  departments: DepartmentSummary[];
  departmentCount: number;
  claimsFindings: number;
  nextSteps: NextStepRow[];
  feeCredit: string;
  thresholds: Pick<RuleThresholds, "nextStepPricingShare" | "nextStepDenialDollarShare" | "nextStepDenialFindingShare" | "nextStepMateriality" | "nextStepProvenDenialDollars">;
  /** Open billing-rule compliance findings (rules in the billing-rule risk tier), by finding group. */
  billingRuleGroups: { key: string; name: string; findings: number }[];
}

const SEV: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const LEVEL_RISK: Record<string, number> = { gate: 3, compliance: 2, $: 1, none: 0 };
const TOP_DOLLAR = 10;
const TOP_RISK = 4;

const CAT_FALLBACK = (c: string | null): GregCategory => {
  const s = String(c || "").toLowerCase();
  if (/pric|markup|peer/.test(s)) return "Pricing";
  if (/denial|claim/.test(s)) return "Denials";
  if (/level/.test(s)) return "Leveling";
  if (/captur|missing|revenue/.test(s)) return "Charge capture";
  return "Compliance";
};

export function isClientFinding(f: Pick<ReportFinding, "client_status">): boolean {
  return f.client_status !== "internal_only" && f.client_status !== "excluded";
}

export function dollarTypeOf(f: Pick<ReportFinding, "dollar_basis" | "gross_scope" | "financial_impact">): { type: DollarType; amount: number | null } {
  const amt = Number(f.gross_scope ?? f.financial_impact ?? 0);
  if (!(amt > 0) || f.dollar_basis === "count only") return { type: "Count only", amount: null };
  return { type: f.dollar_basis === "proven" ? "Proven" : "Estimated", amount: Math.round(amt * 100) / 100 };
}

/** The finding title without the trailing " - <charge code>" the engine adds. */
const shortTitle = (t: string, code: string | null) => {
  let s = clientSafeText(t);
  if (code) s = s.replace(new RegExp(`\\s*[-:]\\s*${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`), "");
  return s.replace(/\s*-\s*[A-Z0-9]{6,}$/, "").trim();
};

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** A register topic as the client reads it: no rule numbers, payment status codes or dashes. */
export const groupName = (t: string) => {
  const s = clientSafeText(String(t).replace(/\s*[—–]\s*/g, ": ")).replace(/\s*:\s*:/g, ":").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** The group's action: the most common recommendation; when every line has its own wording, the shortest. */
const groupAction = (xs: string[]): string => {
  const m = new Map<string, number>();
  for (const x of xs) if (x) m.set(x, (m.get(x) || 0) + 1);
  if (!m.size) return "";
  const top = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0];
  if (m.size === 1) return top[0];
  // Lines carry their own codes ("CARC 4 for 73560"); the group action reads for the whole group.
  const pick = top[1] > 1 ? top[0] : [...m.keys()].sort((a, b) => a.length - b.length)[0];
  return generalAction(pick);
};

/** A line's action with its claim-specific codes taken out, for the group row. */
export function generalAction(t: string): string {
  return t
    .replace(/\bCARC\s+[A-Z0-9]+(?:\s*(?:,|and|\/)\s*[A-Z0-9]+)*\s+(?:for|on)\s+(?:[A-Z]\d{4}|\d{4}[A-Z]|\d{5})\b/g, "each denial reason and code")
    .replace(/\bCARC\s+[A-Z0-9]+(?:\s*(?:,|and|\/)\s*[A-Z0-9]+)*/g, "the denial reason")
    .replace(/\b(?:for|on)\s+(?:code\s+)?(?:[A-Z]\d{4}|\d{4}[A-Z]|\d{5})\b/g, "for each code")
    .replace(/\s{2,}/g, " ").trim();
}

export function buildClientReport(input: {
  findings: ReportFinding[];
  items: ReportItem[];               // every CDM line of the engagement (department line counts)
  thresholds?: RuleThresholds;
  clientName?: string;
  date?: string;
  claimsMissing?: boolean;           // no claims history loaded: claims rules could not be tested
  blockedForClaims?: { rule: string; what: string }[];   // rules that could not run for lack of claims history
  claimBilled?: Map<string, number>; // billed amount by "claim_id|line", to split a finding's dollars across its claim lines
  glRows?: { charge_prefix?: string | null; cdm_department?: string | null }[];   // GL file, for the prefix department (when on)
}): ClientReport {
  const th = input.thresholds || DEFAULT_THRESHOLDS;
  const items = new Map(input.items.map((i) => [String(i.id), i]));
  // Department: the Department column on the CDM line. Only when the client setting is on, the GL file's
  // department for the charge-code prefix (charge numbering differs between clients, so never by default).
  const prefixLen = th.chargePrefixLength || 4;
  const prefixDept = new Map<string, string>();
  if (th.departmentFromPrefix) for (const g of input.glRows || []) {
    const p = String(g.charge_prefix ?? "").trim().slice(0, prefixLen); const d = String(g.cdm_department ?? "").trim();
    if (p && d && !prefixDept.has(p)) prefixDept.set(p, d);
  }
  const deptOf = (i: ReportItem): string => {
    if (th.departmentFromPrefix) { const d = prefixDept.get(String(i.procedure_number ?? "").trim().slice(0, prefixLen)); if (d) return d; }
    return (i.department || "").trim() || NO_DEPT;
  };
  const deptLines = new Map<string, number>();
  for (const i of input.items) { const d = deptOf(i); deptLines.set(d, (deptLines.get(d) || 0) + 1); }

  const client = input.findings.filter(isClientFinding);
  type G = { key: string; name: string; category: GregCategory; fs: { f: ReportFinding; it: ReportItem | undefined; d: ReturnType<typeof dollarTypeOf> }[]; codes: Set<string>; proven: number; estimated: number; risk: number; sev: number };
  const groups = new Map<string, G>();
  for (const f of client) {
    const reg = f.register_id || registerIdFor(f.rule_id, f.category) || null;
    const key = reg || `rule:${f.rule_id}`;
    let g = groups.get(key);
    if (!g) {
      const cat = gregRuleFor(f.rule_id, f.category)?.cat || CAT_FALLBACK(f.category);
      const name = groupName((reg && REGISTER_TOPICS[reg]) || shortTitle(f.title, f.charge_code) || f.rule_id);
      g = { key, name, category: cat, fs: [], codes: new Set(), proven: 0, estimated: 0, risk: 0, sev: 0 };
      groups.set(key, g);
    }
    const it = f.charge_item_id ? items.get(String(f.charge_item_id)) : undefined;
    const d = dollarTypeOf(f);
    g.fs.push({ f, it, d });
    const code = it?.procedure_number || f.charge_code;
    if (code) g.codes.add(String(code));
    if (d.type === "Proven") g.proven += d.amount || 0;
    if (d.type === "Estimated") g.estimated += d.amount || 0;
    g.risk = Math.max(g.risk, LEVEL_RISK[f.level || "none"] ?? 0);
    g.sev = Math.max(g.sev, SEV[String(f.severity || "").toLowerCase()] ?? 0);
  }

  // Priority: dollar groups by dollars, then no-dollar groups by billing risk, severity and size.
  const all = [...groups.values()];
  // Billing risk: the gate / compliance level, then whether any finding is high severity or above.
  const riskKey = (g: G) => g.risk * 10 + (g.sev >= 3 ? 1 : 0);
  const dollarGroups = all.filter((g) => g.proven + g.estimated > 0).sort((a, b) => (b.proven + b.estimated) - (a.proven + a.estimated) || b.fs.length - a.fs.length);
  const riskGroups = all.filter((g) => !(g.proven + g.estimated > 0)).sort((a, b) => riskKey(b) - riskKey(a) || b.fs.length - a.fs.length || b.sev - a.sev || a.name.localeCompare(b.name));
  // The top priority table (the first dollar groups, then the highest-risk groups with no dollars) takes
  // priorities 1 to N with no gaps; the rest follow in the same order.
  const ordered = [...dollarGroups.slice(0, TOP_DOLLAR), ...riskGroups.slice(0, TOP_RISK), ...dollarGroups.slice(TOP_DOLLAR), ...riskGroups.slice(TOP_RISK)];
  const summaries: GroupSummary[] = ordered.map((g, i) => {
    const byDollar = [...g.fs].sort((a, b) => (b.d.amount || 0) - (a.d.amount || 0));
    const ex = byDollar[0];
    return {
      priority: i + 1, key: g.key, name: g.name, category: g.category, findings: g.fs.length, codes: g.codes.size,
      proven: g.proven, estimated: g.estimated, dollars: g.proven + g.estimated,
      dollarType: g.proven + g.estimated > 0 ? (g.proven >= g.estimated ? "Proven" : "Estimated") : "Count only",
      action: clientSafeText(groupAction(g.fs.map((x) => String(x.f.recommendation || "").trim()))) || "Review each line with the department and correct the chargemaster.",
      example: ex ? cap(shortTitle(ex.f.title, ex.f.charge_code)) : "",
      risk: g.risk * 10 + (g.sev >= 3 ? 1 : 0),
    };
  });
  const prio = new Map(summaries.map((s) => [s.key, s]));

  // Count each claim line's dollars once in the totals. A finding that rests on a complete list of claim
  // lines has its dollars split across them (by billed amount); when several findings flag the same line, the
  // line counts once, with the proven amount if any finding proves it, else the largest estimate. Findings
  // with no claim lines (CDM lines) or an incomplete list count in full. Group tables keep their own dollars.
  type Contrib = { cat: GregCategory; type: DollarType; amt: number };
  const perLine = new Map<string, Contrib[]>();
  const whole: Contrib[] = [];
  const claimKeysOf = (f: ReportFinding): string[] | null => {
    const sl = f.source_lines; const refs = sl?.refs || [];
    if (Array.isArray(sl?.keys) && sl!.keys!.length) return [...new Set(sl!.keys!)];   // every line the finding counted
    const claimRefs = refs.filter((r) => (r.src === "claims" || r.src === "claim_lines") && r.claim_id);
    if (!claimRefs.length) return null;
    const complete = sl?.unit === "claims" ? claimRefs.length >= (sl.lines || claimRefs.length) : refs.length >= (sl?.total || refs.length);
    return complete ? [...new Set(claimRefs.map((r) => `${String(r.claim_id).trim()}|${String(r.line ?? "").trim()}`))] : null;
  };
  const addContribution = (f: ReportFinding, type: DollarType, amt: number, cat: GregCategory) => {
    const keys = claimKeysOf(f);
    if (!keys) { whole.push({ cat, type, amt }); return; }
    const billed = keys.map((k) => Math.max(0, input.claimBilled?.get(k) ?? 0));
    const sum = billed.reduce((a, b) => a + b, 0);
    keys.forEach((k, i) => {
      const share = sum > 0 ? billed[i] / sum : 1 / keys.length;
      (perLine.get(k) || perLine.set(k, []).get(k)!).push({ cat, type, amt: amt * share });
    });
  };

  // Correction rows, ordered by priority then dollars.
  const rows: CorrectionRow[] = [];
  for (const g of ordered) {
    const s = prio.get(g.key)!;
    const fs = [...g.fs].sort((a, b) => (b.d.amount || 0) - (a.d.amount || 0) || String(a.it?.procedure_number || a.f.charge_code || "").localeCompare(String(b.it?.procedure_number || b.f.charge_code || "")));
    for (const { f, it, d } of fs) {
      if (d.amount && d.type !== "Count only") addContribution(f, d.type, d.amount, g.category);
      rows.push({
        priority: s.priority,
        department: it ? deptOf(it) : f.charge_item_id ? NO_DEPT : CLAIMS_DEPT,
        chargeCode: String(it?.procedure_number || f.charge_code || ""),
        procedureCode: String(it?.hcpcs_cpt_code || ""),
        group: g.name,
        finding: clientSafeText(f.title),
        why: clientSafeText(f.description),
        dollarType: d.type,
        amount: d.amount,
        action: clientSafeText(f.recommendation) || s.action,
        category: g.category,
      });
    }
  }

  // Category summary: findings and codes per category; dollars counted once per claim line (see above).
  const once = new Map<string, { proven: number; estimated: number }>();
  const put = (c: Contrib) => { const o = once.get(c.cat) || { proven: 0, estimated: 0 }; if (c.type === "Proven") o.proven += c.amt; else o.estimated += c.amt; once.set(c.cat, o); };
  for (const c of whole) put(c);
  for (const cs of perLine.values()) {
    const proved = cs.filter((c) => c.type === "Proven");
    const pool = proved.length ? proved : cs;
    put(pool.reduce((a, b) => (b.amt > a.amt ? b : a)));
  }
  const rawDollars = rows.reduce((n, r) => n + (r.amount || 0), 0);
  const categories: CategorySummary[] = CATEGORIES.map((c) => {
    const rs = rows.filter((r) => r.category === c);
    const o = once.get(c) || { proven: 0, estimated: 0 };
    return { category: c, findings: rs.length, codes: new Set(rs.filter((r) => r.chargeCode).map((r) => r.chargeCode)).size, proven: o.proven, estimated: o.estimated, groups: summaries.filter((s) => s.category === c).length, countOnly: !rs.some((r) => r.amount) };
  }).filter((c) => c.findings > 0);
  const proven = categories.reduce((n, c) => n + c.proven, 0);
  const estimated = categories.reduce((n, c) => n + c.estimated, 0);
  const overlapDollars = Math.max(0, rawDollars - proven - estimated);
  const clientCodes = new Set(rows.filter((r) => r.chargeCode && r.department !== CLAIMS_DEPT).map((r) => r.chargeCode)).size;
  categories.push({ category: "All categories", findings: rows.length, codes: clientCodes, proven, estimated, groups: summaries.length, countOnly: proven + estimated === 0 });

  // Department summary (CDM-line findings only).
  const dm = new Map<string, { findings: number; codes: Set<string>; dollars: number }>();
  for (const r of rows) {
    if (r.department === CLAIMS_DEPT) continue;
    let d = dm.get(r.department);
    if (!d) { d = { findings: 0, codes: new Set(), dollars: 0 }; dm.set(r.department, d); }
    d.findings++; if (r.chargeCode) d.codes.add(r.chargeCode); d.dollars += r.amount || 0;
  }
  const departments: DepartmentSummary[] = [...dm.entries()].map(([department, d]) => {
    const lines = deptLines.get(department) || 0;
    return { department, findings: d.findings, codes: d.codes.size, cdmLines: lines, share: lines ? Math.min(1, d.codes.size / lines) : null, dollars: d.dollars };
  }).sort((a, b) => b.findings - a.findings || a.department.localeCompare(b.department));
  const claimsFindings = rows.filter((r) => r.department === CLAIMS_DEPT).length;

  // Top priority table: the dollar groups (up to 10), then the highest-risk groups with no dollar amount.
  const nTop = Math.min(TOP_DOLLAR, dollarGroups.length) + Math.min(TOP_RISK, riskGroups.length);
  const top = summaries.slice(0, nTop);
  const topDollar = top.filter((s) => s.dollars > 0);

  // Proposed next step (thresholds are client settings; Dec 29 2026 rules).
  const total = proven + estimated;
  const catDollars = (c: GregCategory) => { const o = once.get(c); return o ? o.proven + o.estimated : 0; };
  const pricingDollars = catDollars("Pricing") + catDollars("Charge capture");
  const pricingShare = total > 0 ? pricingDollars / total : 0;
  const mat = th.nextStepMateriality;
  // Denials' share of the counted dollars and of the findings, and the proven denial dollars.
  const denialRows = rows.filter((r) => r.category === "Denials");
  const denialDollarShare = total > 0 ? catDollars("Denials") / total : 0;
  const denialFindingShare = rows.length ? denialRows.length / rows.length : 0;
  const provenDenials = once.get("Denials")?.proven || 0;
  const denialShareHit = th.nextStepDenialDollarShare > 0 && denialDollarShare >= th.nextStepDenialDollarShare;
  const denialFindHit = th.nextStepDenialFindingShare > 0 && denialFindingShare >= th.nextStepDenialFindingShare;
  const provenDenialHit = th.nextStepProvenDenialDollars > 0 && provenDenials >= th.nextStepProvenDenialDollars;
  // Rules that could not run for lack of claims history (no claims, or no earlier-period baseline).
  const blockedHist = (input.blockedForClaims || []).filter((b) => /claim|baseline|history|earlier.period|prior.period/i.test(b.what));
  const blocked = !!input.claimsMissing || blockedHist.length > 0;
  // Open billing-rule compliance findings: any one makes remediation apply, whatever the dollars.
  const billingRuleGroups = summaries.filter((g) => complianceTierOf(g.key.startsWith("rule:") ? null : g.key, th.complianceTiers) === "billing")
    .map((g) => ({ key: g.key, name: g.name, findings: g.findings }));
  const billingOpen = billingRuleGroups.length > 0;
  const pricingHit = total > 0 && pricingShare >= th.nextStepPricingShare && pricingDollars >= mat;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const money = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
  const billingText = () => {
    const n = billingRuleGroups.reduce((a, g) => a + g.findings, 0);
    const names = billingRuleGroups.slice(0, 3).map((g) => g.key).join(", ") + (billingRuleGroups.length > 3 ? ` and ${billingRuleGroups.length - 3} more` : "");
    return `${n.toLocaleString("en-US")} billing-rule compliance finding${n === 1 ? " is" : "s are"} open (${names}).`;
  };
  const remBecause = [
    `${pct(pricingShare)} of the counted dollars (${money(pricingDollars)}) are in pricing and charge capture (thresholds ${pct(th.nextStepPricingShare)} and ${money(mat)}).`,
    billingOpen ? billingText() : "No billing-rule compliance finding is open.",
  ].join(" ");
  const diagReasons: string[] = [];
  if (denialShareHit || denialFindHit) diagReasons.push(`Denials hold ${pct(denialDollarShare)} of the counted dollars (threshold ${pct(th.nextStepDenialDollarShare)})${th.nextStepDenialFindingShare > 0 ? ` and ${pct(denialFindingShare)} of the findings (threshold ${pct(th.nextStepDenialFindingShare)})` : ""}.`);
  if (provenDenialHit) diagReasons.push(`Proven denial dollars are ${money(provenDenials)} (threshold ${money(th.nextStepProvenDenialDollars)}).`);
  if (input.claimsMissing) diagReasons.push("Claims history was not loaded, so the claims checks could not be tested.");
  else if (blockedHist.length) diagReasons.push(`${blockedHist.map((b) => b.rule).join(", ")} could not run for lack of claims history.`);
  const annualBlocks: string[] = [];
  if (total >= mat) annualBlocks.push(`counted dollars are ${money(total)}, at or above ${money(mat)}`);
  if (blocked) annualBlocks.push("a check could not run");
  if (billingOpen) annualBlocks.push("billing-rule compliance findings are open");
  const nextSteps: NextStepRow[] = [
    { key: "remediation", when: `Pricing and charge capture hold most of the counted dollars (and at least ${money(mat)}), or a billing-rule compliance finding is open`, step: "Chargemaster remediation: carry out the corrections in the priority table, with monthly progress reviews.",
      applies: pricingHit || billingOpen, proposed: false,
      because: remBecause },
    { key: "diagnostic", when: "Denials hold a large share of the counted dollars, proven denial dollars are material, or a check could not run for lack of claims history", step: "Full diagnostic: extend the review to claims, denials and the departments that create charges.",
      applies: diagReasons.length > 0, proposed: false,
      because: diagReasons.length ? diagReasons.join(" ")
        : `Denials hold ${pct(denialDollarShare)} of the counted dollars (threshold ${pct(th.nextStepDenialDollarShare)}) and proven denial dollars are ${money(provenDenials)} (threshold ${money(th.nextStepProvenDenialDollars)}).` },
    { key: "annual", when: `Counted dollars under ${money(mat)}, no check blocked and no billing-rule compliance finding open`, step: "Annual chargemaster review: repeat the review each year and after major code or fee schedule updates.",
      applies: annualBlocks.length === 0, proposed: false,
      because: annualBlocks.length ? `Does not apply: ${annualBlocks.join("; ")}.` : `Counted dollars are ${money(total)} (under ${money(mat)}), no check was blocked and no billing-rule compliance finding is open.` },
  ];
  const first = nextSteps.find((n) => n.applies) || nextSteps[0];
  first.proposed = true;

  const sharePct = Math.round((th.feeCreditShare ?? 0.5) * 100);
  const months = th.feeCreditMonths ?? 12;
  return {
    clientName: input.clientName || "the client",
    date: input.date || new Date().toISOString().slice(0, 10),
    totalFindings: input.findings.length,
    internalFindings: input.findings.filter((f) => f.client_status === "internal_only").length,
    excludedFindings: input.findings.filter((f) => f.client_status === "excluded").length,
    clientFindings: rows.length, clientCodes, proven, estimated, overlapDollars,
    rows, groups: summaries, top, topDollarCount: topDollar.length, categories, departments, departmentCount: departments.length, claimsFindings,
    nextSteps,
    feeCredit: `Review fee credit. ${sharePct}% of the chargemaster review fee already paid is credited toward any follow-on engagement that starts within ${months} months of the date this report is delivered. The credit is used once and does not combine with other discounts.`,
    thresholds: { nextStepPricingShare: th.nextStepPricingShare, nextStepDenialDollarShare: th.nextStepDenialDollarShare, nextStepDenialFindingShare: th.nextStepDenialFindingShare, nextStepMateriality: th.nextStepMateriality, nextStepProvenDenialDollars: th.nextStepProvenDenialDollars },
    billingRuleGroups,
  };
}

// ── Correction list (Excel) ─────────────────────────────────
export const CORRECTION_HEADER = ["Priority", "Department", "Charge code", "Procedure code", "Finding group", "Finding", "Why it was flagged", "Dollar type", "Dollar amount", "Recommended action", "Owner", "Status", "Notes"];

export async function buildCorrectionListXlsx(rep: ClientReport): Promise<Uint8Array> {
  const { writeWorkbook } = await import("@/lib/sheet");
  const about: (string | null)[][] = [
    [`Correction list: ${rep.clientName}`],
    [`Prepared ${fmtDate(rep.date)}. One row per client-facing finding (${rep.clientFindings.toLocaleString("en-US")}). Rows are ordered by priority, then by dollar amount.`],
    [`Priority numbers rank the finding groups. Priorities 1 to ${rep.top.length} match the top priority table in the report.`],
    ["Dollar type: Proven comes from claim or payment data. Estimated comes from a fee schedule or rate and needs confirming. Count only has no dollar amount."],
    [`Findings from claims with no chargemaster line are listed under "${CLAIMS_DEPT}".`],
    ["Dollar amounts can overlap: when more than one finding flags the same claim line, each row keeps its own dollars, so this column can add up to more than the report. The report totals count each claim line once."],
    ["Owner, Status and Notes are left blank for the client team."],
  ];
  const rows = rep.rows.map((r) => [r.priority, r.department, r.chargeCode, r.procedureCode, r.group, r.finding, r.why, r.dollarType, r.amount, r.action, null, null, null]);
  return writeWorkbook([
    { name: "About this list", rows: about, cols: [120] },
    { name: "Correction list", header: true, rows: [CORRECTION_HEADER, ...rows], cols: [9, 22, 14, 12, 40, 50, 80, 12, 14, 60, 18, 12, 30], formats: { 8: '"$"#,##0.00' } },
  ], { title: "Correction list", subject: "Chargemaster review" });
}

export const fmtDate = (d: string) => {
  const dt = new Date(`${d.slice(0, 10)}T12:00:00Z`);
  return isNaN(dt.getTime()) ? d : dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};
