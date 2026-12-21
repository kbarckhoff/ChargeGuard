// Shared, side-effect-free helpers for the Findings page (Greg's model).
// Used by the server page, the /api/findings2 routes and the client UI.

import {
  GREG_RULES, NOT_TIED, gregRefFor, registerIdFor, reportTabFor, REALIZATION_LABELS, PAYER_CLASSES, netOfSplit, realizationRatesFrom, type GrossByPayer,
  DEFAULT_REALIZATION_RATES, type RealizationKey,
} from "@/lib/greg-model";

export { NOT_TIED };

export const PAGE_SIZE = 50;

// ── Client status ──────────────────────────────────────────
export type ClientStatus = "included" | "question_sent" | "answered" | "done" | "wont_change" | "excluded" | "internal_only";
export const CLIENT_STATUSES: ClientStatus[] = ["answered", "question_sent", "included", "done", "wont_change", "excluded", "internal_only"];

export const STATUS_LABEL: Record<ClientStatus, string> = {
  included: "Included",
  question_sent: "Question sent",
  answered: "Answered",
  done: "Done",
  wont_change: "Won't change",
  excluded: "Excluded",
  internal_only: "Internal only",
};
/** Labels for the Status filter (a little more descriptive). */
export const STATUS_FILTER_LABEL: Record<ClientStatus, string> = {
  answered: "Answered (needs your review)",
  question_sent: "Question sent",
  included: "Included",
  done: "Done by hospital",
  wont_change: "Won't change",
  excluded: "Excluded",
  internal_only: "Internal only",
};
/** Status chip dot: prog (brand), wait (gray), att (amber), done (green), closed, open. */
export const STATUS_DOT: Record<ClientStatus, "prog" | "wait" | "att" | "done" | "closed" | "open"> = {
  included: "prog", question_sent: "wait", answered: "att", done: "done", wont_change: "att", excluded: "closed", internal_only: "open",
};
/** Which status represents a line when it has several findings (first match wins). */
export const LINE_STATUS_ORDER: ClientStatus[] = ["answered", "wont_change", "question_sent", "included", "done", "excluded", "internal_only"];
export const OPEN_STATUSES: ClientStatus[] = ["included", "question_sent", "answered", "wont_change"];

export function normStatus(s: string | null | undefined): ClientStatus {
  return (CLIENT_STATUSES as string[]).includes(s || "") ? (s as ClientStatus) : "included";
}

// ── Levels ─────────────────────────────────────────────────
export const LEVEL_FILTERS: { value: string; label: string }[] = [
  { value: "$", label: "Dollars" },
  { value: "gate", label: "Gate (blocks billing)" },
  { value: "compliance", label: "Compliance" },
  { value: "none", label: "Count and reason only" },
];
export const ASK_LEVELS: { value: string; label: string }[] = [
  { value: "$", label: "Dollars" },
  { value: "gate", label: "Gate" },
  { value: "compliance", label: "Compliance" },
];

// ── Exclude reasons and answerers ──────────────────────────
export const EXCLUDE_REASONS = [
  "Intentional (pricing strategy, contract)",
  "Not a real issue (false flag)",
  "Doesn't apply to this hospital",
  "Real, but no dollar target established yet",
] as const;

export const DEFAULT_ANSWERER: Record<string, string> = {
  "Chargemaster / Finance": "CDM coordinator",
  "Pharmacy": "Pharmacy director",
  "Laboratory": "Lab manager",
  "Emergency / Outpatient": "ED nurse manager",
  "Surgery / OR / Endoscopy": "Perioperative services director",
  "Radiology / Imaging": "Imaging director",
  "PFS / HIM": "HIM director",
  "Compliance": "Compliance officer",
};
export const answererFor = (dept: string | null | undefined) => DEFAULT_ANSWERER[dept || ""] || "Department head";

export function defaultQuestion(f: { client_issue?: string | null; title?: string | null }): string {
  const base = (f.client_issue || f.title || "This line was flagged.").trim().replace(/\s*$/, "");
  const withStop = /[.?!]$/.test(base) ? base : base + ".";
  return `${withStop} Can you confirm, and tell us if anything should change?`;
}

// ── Findings ───────────────────────────────────────────────
export interface LightFinding {
  id: string;
  charge_item_id: string | null;
  rule_id: string | null;
  category: string | null;
  title: string | null;
  severity: string | null;
  report_tab: string | null;
  client_status: string | null;
  owner_dept: string | null;
  level: string | null;
  net_realizable: number | null;
  client_issue: string | null;
  client_change: string | null;
  line_tied: boolean | null;
  basis: string | null;
}
export const LIGHT_COLS =
  "id, charge_item_id, rule_id, category, title, severity, report_tab, client_status, owner_dept, level, net_realizable, client_issue, client_change, line_tied, basis";

export interface FullFinding extends LightFinding {
  authority?: string | null;
  ref_vintage?: Record<string, any> | null;
  source_lines?: any;
  threshold_used?: string | null;
  dollar_basis?: string | null;
  description: string | null;
  recommendation: string | null;
  financial_impact: number | null;
  exclude_reason: string | null;
  exclude_note: string | null;
  question: string | null;
  question_level: string | null;
  suggested_answerer: string | null;
  answer: string | null;
  hospital_note: string | null;
  gross_scope: number | null;
  confidence: string | null;
  cadence: string | null;
  created_at: string | null;
  updated_at: string | null;
  // Multi-analyst (merged in by the routes; absent before supabase-multi-analyst-migration.sql).
  assigned_to?: string | null;
  assigned_name?: string | null;
  last_edited_by?: string | null;
  last_edited_name?: string | null;
}
export const FULL_COLS = LIGHT_COLS +
  ", description, recommendation, financial_impact, exclude_reason, exclude_note, question, question_level, suggested_answerer, answer, hospital_note, gross_scope, confidence, cadence, created_at, updated_at" +
  // Evidence (build guide standard): source, reference vintage, triggering lines, threshold and dollar basis.
  ", authority, ref_vintage, source_lines, threshold_used, dollar_basis";

export const isTied = (f: { charge_item_id: string | null; line_tied?: boolean | null }) => !!f.charge_item_id && f.line_tied !== false;
export const tabOf = (f: LightFinding) => f.report_tab || reportTabFor(f.rule_id, f.category, isTied(f));
export const refOf = (f: { rule_id: string | null; category: string | null }) => gregRefFor(f.rule_id, f.category) || f.rule_id || "";
/** The register ID shown to users (the engine ref stays the key for rule-library lookups). */
export const regOf = (f: { rule_id: string | null; category: string | null }) => registerIdFor(f.rule_id, f.category) || f.rule_id || "";
export const typeKeyOf = (f: { rule_id: string | null; category: string | null }) => `${f.rule_id || ""}::${f.category || ""}`;

export interface FindingFilters {
  report: string;      // "All" | a report tab | NOT_TIED
  keys: string[];      // finding type keys (empty = all)
  status: string;      // "" = all
  dept: string;
  level: string;
  q: string;
  mine?: boolean;      // only findings assigned to the signed-in analyst
  unvalidated?: boolean; // internal: only findings whose rule is not validated in the Rule library
}
export const EMPTY_FILTERS: FindingFilters = { report: "All", keys: [], status: "", dept: "", level: "", q: "", mine: false, unvalidated: false };

export function hasFindingFilter(f: FindingFilters): boolean {
  return f.report !== "All" || f.keys.length > 0 || !!f.status || !!f.dept || !!f.level || !!f.mine || !!f.unvalidated;
}

export function matchFinding(f: LightFinding, flt: FindingFilters): boolean {
  if (flt.report !== "All") {
    if (flt.report === NOT_TIED) { if (isTied(f)) return false; }
    else if (tabOf(f) !== flt.report) return false;
  }
  if (flt.keys.length && !flt.keys.includes(typeKeyOf(f))) return false;
  if (flt.status && normStatus(f.client_status) !== flt.status) return false;
  if (flt.dept && (f.owner_dept || "") !== flt.dept) return false;
  if (flt.level && (f.level || "none") !== flt.level) return false;
  return true;
}

export function lineStatus(fs: { client_status: string | null }[]): ClientStatus | null {
  if (!fs.length) return null;
  const sts = fs.map((f) => normStatus(f.client_status));
  for (const s of LINE_STATUS_ORDER) if (sts.includes(s)) return s;
  return sts[0];
}

export function priorityOf(sev: string | null | undefined): "High" | "Medium" | "Low" {
  const s = (sev || "").toLowerCase();
  if (s === "critical" || s === "high") return "High";
  if (s === "medium") return "Medium";
  return "Low";
}

// ── Money ──────────────────────────────────────────────────
export const fmt$ = (n: number | null | undefined) => "$" + Math.round(Number(n) || 0).toLocaleString("en-US");
export const fmtPrice = (n: number | null | undefined) =>
  n == null || n === ("" as any) ? "" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Short money label for tables: dollars, or what kind of finding it is. */
export function moneyLabel(f: { level: string | null; net_realizable: number | null }): string {
  const net = Number(f.net_realizable) || 0;
  if (f.level === "$" && net > 0) return fmt$(net);
  if (f.level === "gate") return "Blocks billing";
  if (f.level === "compliance") return "Exposure";
  if (f.level === "$") return "Dollars pending";
  return "Count and reason";
}

/** Band around net realizable. Placeholder: plus or minus 25%. */
export const BAND_PCT = 0.25;
export function bandFor(net: number): [number, number] {
  return [net * (1 - BAND_PCT), net * (1 + BAND_PCT)];
}

/**
 * How a finding's gross became its net: payment dollars count at 100%; charge
 * dollars are split by payer class and each class collects its realization rate.
 */
export function realizationFor(f: { gross_by_payer?: GrossByPayer | null; gross_scope?: number | null; net_realizable?: number | null }, rates?: Record<string, number> | null): { rate: number | null; label: string; parts: string[] } {
  const split = f.gross_by_payer;
  const r = realizationRatesFrom(rates);
  if (!split || !Object.values(split).some((v) => Number(v) > 0)) return { rate: null, label: "set when the engagement was run", parts: [] };
  const gross = (Object.values(split) as number[]).reduce((s, v) => s + (Number(v) || 0), 0);
  const net = netOfSplit(split, r);
  const parts: string[] = [];
  for (const k of PAYER_CLASSES) {
    const v = Number(split[k]) || 0;
    if (v > 0) parts.push(`${REALIZATION_LABELS[k]} ${Math.round((v / gross) * 100)}% of charges at ${Math.round(r[k] * 100)}%`);
  }
  if (Number(split.payment) > 0) parts.push(`${fmtMoney(Number(split.payment))} already in payment dollars, counted at 100%`);
  const label = parts.length === 1 && Number(split.payment) > 0 ? "payment dollars, counted in full" : "blended by payer mix";
  return { rate: gross > 0 ? net / gross : null, label, parts };
}
const fmtMoney = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

// ── Report tabs grouped into sections (the Report filter) ──
const SECTION_ORDER = [
  "Modifiers, coding edits and claim logic",
  "Status indicators and packaging",
  "Pricing",
  "Devices and drugs",
  "Retired codes and coverage",
  "Transparency, denials and process",
  "CDM hygiene and flags",
  "Level distribution",
  "Companion charges",
  "Other",
];

const tabNum = (t: string) => { const m = /^(\d+)\s/.exec(t); return m ? Number(m[1]) : null; };

export function sectionOf(tab: string): string {
  if (tab === NOT_TIED) return "Other";
  if (/^FLAG/.test(tab)) {
    if (/Level Distribution/i.test(tab)) return "Level distribution";
    if (/Companion|Pair Checks|Follow-On|Administration Family|Payer-Specific|Room and Board/i.test(tab)) return "Companion charges";
    return "CDM hygiene and flags";
  }
  const n = tabNum(tab);
  if (n == null) return "Other";
  if (n >= 6 && n <= 11) return "Modifiers, coding edits and claim logic";
  if (n >= 12 && n <= 17) return "Status indicators and packaging";
  if ((n >= 18 && n <= 22) || n === 4) return "Pricing";
  if (n >= 23 && n <= 33) return "Devices and drugs";
  if (n >= 34 && n <= 39) return "Retired codes and coverage";
  if (n >= 40 && n <= 48) return "Transparency, denials and process";
  return "Other";
}

export const KNOWN_TABS: string[] = [...new Set([...Object.values(GREG_RULES).map((r) => r.tab), "Hospital CDM + All Flags"])];

/** [section, [tab, count][]][] for every known tab plus any tab present in the data. NOT_TIED goes last. */
export function reportSections(counts: Record<string, number>): [string, [string, number][]][] {
  const tabs = new Set<string>([...KNOWN_TABS, ...Object.keys(counts).filter((t) => t !== NOT_TIED)]);
  const by = new Map<string, [string, number][]>();
  for (const t of tabs) {
    const s = sectionOf(t);
    if (!by.has(s)) by.set(s, []);
    by.get(s)!.push([t, counts[t] || 0]);
  }
  const sortTabs = (a: [string, number], b: [string, number]) => {
    const na = tabNum(a[0]), nb = tabNum(b[0]);
    if (na != null && nb != null && na !== nb) return na - nb;
    if (na != null && nb == null) return -1;
    if (na == null && nb != null) return 1;
    return a[0].localeCompare(b[0]);
  };
  const out: [string, [string, number][]][] = [];
  for (const s of SECTION_ORDER) {
    const list = (by.get(s) || []).sort(sortTabs);
    if (s === "Other") list.push([NOT_TIED, counts[NOT_TIED] || 0]);
    if (list.length) out.push([s, list]);
  }
  return out;
}

// ── CDM columns ────────────────────────────────────────────
/** charge_items fields the import can fill, with a fallback label and display kind. */
export const CDM_FIELDS: { field: string; label: string; kind?: "code" | "mono" | "r" }[] = [
  { field: "procedure_number", label: "Charge code", kind: "code" },
  { field: "charge_description", label: "Description" },
  { field: "hcpcs_cpt_code", label: "HCPCS / CPT", kind: "mono" },
  { field: "modifier_1", label: "Modifier 1", kind: "mono" },
  { field: "modifier_2", label: "Modifier 2", kind: "mono" },
  { field: "modifier_3", label: "Modifier 3", kind: "mono" },
  { field: "revenue_code", label: "Revenue code", kind: "mono" },
  { field: "gross_charge", label: "Price", kind: "r" },
  { field: "department", label: "Department" },
  { field: "department_gl", label: "GL / department #", kind: "mono" },
  { field: "unit_of_service", label: "Unit of service" },
  { field: "units_billed", label: "Units", kind: "r" },
  { field: "ndc_code", label: "NDC", kind: "mono" },
  { field: "service_line", label: "Service line" },
];
export const CDM_FIELD_SET = new Set(CDM_FIELDS.map((f) => f.field));
export const fieldInfo = (field: string) => CDM_FIELDS.find((f) => f.field === field);

export interface CdmColumn {
  key: string;            // unique key ("f:gross_charge" or "r:<header>")
  label: string;          // the file's header name when known
  field?: string;         // charge_items column (sortable / filterable)
  raw?: string;           // raw_data key
  kind?: "code" | "mono" | "r";
}
export type ColumnsSource = "raw" | "mapped" | "default";

/** Converge columns that can be added to the grid. */
export const XCOLS: { key: string; label: string; r?: boolean }[] = [
  { key: "issues", label: "Findings" },
  { key: "action", label: "Recommended action" },
  { key: "owner", label: "Owner" },
  { key: "net", label: "Net", r: true },
  { key: "status", label: "Status" },
  { key: "units", label: "R&U units", r: true },
  { key: "grossc", label: "Gross charges", r: true },
];

/** Value of a CDM column for a charge_items row. */
export function cellValue(row: Record<string, any>, c: CdmColumn): string {
  let v: any;
  if (c.raw != null) v = (row.raw_data || {})[c.raw];
  if ((v == null || v === "") && c.field) v = row[c.field];
  if (v == null) return "";
  if (c.field === "gross_charge" && c.raw == null) return fmtPrice(Number(v));
  return String(v);
}

export interface RuleSourceInfo { rule_id: string; name: string | null; status: string; source: string | null; link: string | null; version_checked: string | null; checked_on: string | null }
export interface FindingType {
  key: string; label: string; tab: string; ref: string; count: number; tied: boolean;
  /** By-finding view: CDM lines with it, open (not resolved) findings, owning department, net ($ level). */
  lines?: number; open?: number; owner?: string | null; net?: number;
  untied?: number;   // findings of this type not tied to a CDM line
}

// ── Event detail tags (engagement_events.detail) ───────────
export const lineTag = (id: string) => `[line ${id}]`;
export const findingTag = (id: string) => `[finding ${id}]`;
export const LINE_TAG_RE = /\[line ([0-9a-f-]{36})\]/gi;
/** Detail text without the machine tags, for display. */
export const stripTags = (s: string | null | undefined) => String(s || "").replace(/\s*\[(?:line|finding) [0-9a-f-]{36}\]/gi, "").trim();

/** Sanitize a search term for a PostgREST or() / ilike filter. */
export const safeTerm = (s: string) => String(s || "").replace(/[%*,()\\"']/g, " ").trim().slice(0, 80);
