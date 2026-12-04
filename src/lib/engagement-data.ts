// Server-side loaders shared by Summary, Workbooks, Reports and their routes.
// Pass a service-role (admin) client. Everything is scoped to one engagement
// (audits row) that the caller has already checked belongs to the active org.

import { readRuleSourcesForOrg } from "./rule-library";
import { resolveActiveOrg } from "./active-org";
import { part2SafeAll } from "./part2";
import { realizationOverridesFrom, type RealizationKey } from "./greg-model";
import { DEPARTMENTS, isMissingColumnError, normWeights, codingMethodFor, gregRefFor, SECONDARY_HIM, isNotValued, notValuedReason, type Confidence } from "./greg-model";
import { QUESTION_BY_ID } from "./setup-questions";
import { buildOpportunity, actionTextFor, type ActionOverride, type NotValuedRow, type OppFinding, type Opportunity } from "./opportunity";
import { clientSafe, levelLabel, priorityFor, rowKeyFor, type WbLine, type WbOpenItem, type WbQuestion, type WbShared } from "./workbook-builder";

export const FINDING_COLS =
  "id, rule_id, category, title, client_issue, client_change, owner_dept, level, net_realizable, gross_scope, financial_impact, " +
  "confidence, cadence, client_status, line_tied, charge_item_id, charge_code, basis, question, question_level, suggested_answerer, answer, hospital_note";

/** Columns from supabase-greg-answers-migration.sql (read when present). */
export const GREG_ANSWERS_COLS = "value_note, secondary_dept";

export interface WbFinding extends OppFinding {
  secondary_dept?: string | null;
  question: string | null;
  question_level: string | null;
  suggested_answerer: string | null;
  answer: string | null;
  hospital_note: string | null;
  charge_code?: string | null;   // stable carry key parts (workbook Row Key)
  basis?: string | null;
}

export interface EngagementCtx {
  userId: string;
  orgId: string;
  isOwner: boolean;
  audit: any;                 // full audits row
  locked: boolean;
  settings: Record<string, any>;
}

/** Resolve the caller's org and check the engagement belongs to it. null = not found / not allowed. */
export async function engagementFor(admin: any, userId: string, auditId: string | null | undefined): Promise<EngagementCtx | null> {
  if (!auditId) return null;
  const { orgId, isWsAdmin } = await resolveActiveOrg(admin, userId);
  if (!orgId) return null;
  const { data: audit } = await admin.from("audits").select("*").eq("id", auditId).maybeSingle();
  if (!audit || audit.org_id !== orgId) return null;
  const { data: org } = await admin.from("organizations").select("settings").eq("id", orgId).maybeSingle();
  return { userId, orgId, isOwner: isWsAdmin, audit, locked: audit.status === "completed", settings: (org?.settings || {}) as Record<string, any> };
}

/** All findings for an engagement with the Greg-model columns. */
export async function loadFindings(admin: any, auditId: string): Promise<{ rows: WbFinding[]; migrationMissing: boolean }> {
  const rows: WbFinding[] = [];
  // part2_redacted (wave3 migration) and value_note / secondary_dept (greg-answers migration): read them when the columns exist.
  // gross_by_payer: supabase-payer-realization-migration.sql (realization by payer class).
  const tries = [`${FINDING_COLS}, part2_redacted, ${GREG_ANSWERS_COLS}, gross_by_payer`, `${FINDING_COLS}, part2_redacted, ${GREG_ANSWERS_COLS}`, `${FINDING_COLS}, part2_redacted`, FINDING_COLS];
  let ti = 0;
  let cols = tries[0];
  for (let off = 0; off < 200_000; off += 1000) {
    let { data, error } = await admin.from("findings").select(cols).eq("audit_id", auditId).order("id").range(off, off + 999);
    while (error && isMissingColumnError(error) && ti < tries.length - 1) {
      cols = tries[++ti];
      ({ data, error } = await admin.from("findings").select(cols).eq("audit_id", auditId).order("id").range(off, off + 999));
    }
    if (error) {
      if (isMissingColumnError(error)) return { rows: [], migrationMissing: true };
      throw new Error(error.message);
    }
    if (!data?.length) break;
    rows.push(...(data as WbFinding[]));
    if (data.length < 1000) break;
  }
  // 42 CFR Part 2: no claim references in any output built from these rows.
  return { rows: part2SafeAll(rows), migrationMissing: false };
}

export function weightsFrom(settings: Record<string, any>): Partial<Record<Confidence, number>> | null {
  return normWeights(settings?.confidence_weights);
}

/** Per-engagement phase overrides by rule family (register ref): audits.metadata.phase_overrides. */
export function phaseOverridesFrom(audit: any): Record<string, number> {
  const o = audit?.metadata?.phase_overrides;
  const out: Record<string, number> = {};
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { const n = Number(v); if (n >= 1 && n <= 4) out[k] = Math.round(n); }
  return out;
}

/** The client's realization rate overrides by payer class (organizations.settings.realization_rates), or null for the defaults. */
export function ratesFrom(settings: Record<string, any>): Partial<Record<RealizationKey, number>> | null {
  const r = realizationOverridesFrom(settings?.realization_rates);
  return Object.keys(r).length ? r : null;
}

export function overridesFrom(audit: any): Record<string, ActionOverride> {
  const o = audit?.metadata?.action_overrides;
  return o && typeof o === "object" ? o : {};
}

export function opportunityFor(ctx: EngagementCtx, rows: OppFinding[]): Opportunity {
  return buildOpportunity(rows, { weights: weightsFrom(ctx.settings), overrides: overridesFrom(ctx.audit), phaseOverrides: phaseOverridesFrom(ctx.audit) });
}

/** Gross and MC+MA by charge code from the Revenue & Usage file. */
export async function loadUsageByCode(admin: any, auditId: string): Promise<Map<string, { gross: number; mcma: number }>> {
  const m = new Map<string, { gross: number; mcma: number }>();
  for (let off = 0; off < 500_000; off += 1000) {
    const { data, error } = await admin.from("charge_usage").select("charge_code, gross, mc_ma").eq("audit_id", auditId).range(off, off + 999);
    if (error || !data?.length) break;
    for (const u of data) {
      if (!u.charge_code) continue;
      const k = String(u.charge_code);
      const prev = m.get(k) || { gross: 0, mcma: 0 };
      prev.gross += Number(u.gross) || 0; prev.mcma += Number(u.mc_ma) || 0;
      m.set(k, prev);
    }
    if (data.length < 1000) break;
  }
  return m;
}

/** Total gross charges in the Revenue & Usage file (the analysis scope). */
export async function grossReviewed(admin: any, auditId: string): Promise<number> {
  let total = 0;
  for (const v of (await loadUsageByCode(admin, auditId)).values()) total += v.gross;
  return total;
}

export async function loadChargeItems(admin: any, ids: string[]): Promise<Map<string, { code: string; hcpcs: string; desc: string; codingMethod: string | null }>> {
  const m = new Map<string, { code: string; hcpcs: string; desc: string; codingMethod: string | null }>();
  const uniq = [...new Set(ids.filter(Boolean))];
  // coding_method: supabase-greg-answers-migration.sql (read without it before the migration runs).
  let cols = "id, procedure_number, hcpcs_cpt_code, charge_description, coding_method";
  for (let i = 0; i < uniq.length; i += 300) {
    let { data, error } = await admin.from("charge_items").select(cols).in("id", uniq.slice(i, i + 300));
    if (error && isMissingColumnError(error) && cols.includes("coding_method")) {
      cols = "id, procedure_number, hcpcs_cpt_code, charge_description";
      ({ data, error } = await admin.from("charge_items").select(cols).in("id", uniq.slice(i, i + 300)));
    }
    for (const c of data || []) m.set(c.id, { code: String(c.procedure_number ?? ""), hcpcs: String(c.hcpcs_cpt_code ?? ""), desc: String(c.charge_description ?? ""), codingMethod: c.coding_method ?? null });
  }
  return m;
}

/** Append an engagement event. `dept` is written as a "Dept · " prefix on the detail. Never throws. */
export async function logEvent(admin: any, e: { auditId: string; orgId: string; actor: string; action: string; detail?: string; dept?: string | null }) {
  const detail = e.dept ? `${e.dept} · ${e.detail || ""}`.trim() : e.detail || null;
  try { await admin.from("engagement_events").insert({ audit_id: e.auditId, org_id: e.orgId, actor: e.actor, action: e.action, detail }); } catch { /* best effort */ }
}

/** Split an event detail written by logEvent back into department + detail. */
export function splitEventDetail(detail: string | null): { dept: string; detail: string } {
  // Drop the machine tags ([line <uuid>], [finding <uuid>]) used to link events
  // to a CDM line or finding; they are not for display or export.
  const d = String(detail || "").replace(/\s*\[(?:line|finding) [0-9a-f-]{36}\]/gi, "").trim();
  for (const name of DEPARTMENTS) if (d.startsWith(`${name} · `)) return { dept: name, detail: d.slice(name.length + 3) };
  return { dept: "", detail: d };
}

// ── Open items (blocked rules) ──────────────────────────────
export interface OpenItem { rule: string; what: string; question_id: string; owner: string; askedIn: string | null }

export function openItemsFor(audit: any): OpenItem[] {
  const md = audit?.metadata || {};
  const asks = (md.open_item_asks || {}) as Record<string, string>;
  const list = Array.isArray(md.blocked_rules) ? md.blocked_rules : [];
  return list.map((b: any) => ({ rule: String(b.rule || ""), what: String(b.what || ""), question_id: String(b.question_id || ""), owner: String(b.owner || ""), askedIn: asks[b.question_id] || null }));
}

// ── Department workbook contents ────────────────────────────
export const clientFacing = (f: { client_status: string | null }) => !["excluded", "internal_only"].includes(f.client_status || "included");

export async function departmentContents(admin: any, ctx: EngagementCtx, rows: WbFinding[], dept: string) {
  const mine = rows.filter((f) => clientFacing(f) && (f.owner_dept || "Chargemaster / Finance") === dept);
  // Lines another department owns where this one is the secondary owner (HIM on soft-coded retired codes).
  const sharedRows = rows.filter((f) => clientFacing(f) && (f.owner_dept || "Chargemaster / Finance") !== dept && (f.secondary_dept || "") === dept);
  const items = await loadChargeItems(admin, [...mine, ...sharedRows].map((f) => f.charge_item_id || "").filter(Boolean));
  const q31 = ctx.audit.metadata?.setup_facts?.q31;
  const usage = mine.some((f) => !f.question) ? await loadUsageByCode(admin, ctx.audit.id) : new Map();

  const questions: WbQuestion[] = mine.filter((f) => (f.question || "").trim()).map((f) => {
    const lvl = f.question_level || f.level;
    return {
      id: f.id,
      priority: priorityFor(lvl, Number(f.net_realizable) || 0),
      level: levelLabel(lvl),
      question: f.question || "",
      topic: clientSafe(f.client_issue || f.title || "").replace(/\s+-\s+[A-Za-z0-9._-]+$/, ""),
      why: clientSafe(f.client_change || f.client_issue || ""),
      answerer: f.suggested_answerer || "",
      answer: f.answer || "",
      status: (f.answer || "").trim() ? "Answered" : "",
      key: rowKeyFor(f),
    };
  }).sort((a, b) => ["High", "Medium", "Low"].indexOf(a.priority) - ["High", "Medium", "Low"].indexOf(b.priority));

  const lines: WbLine[] = mine.filter((f) => !(f.question || "").trim()).map((f) => {
    const it = f.charge_item_id ? items.get(f.charge_item_id) : undefined;
    const u = it?.code ? usage.get(it.code) : undefined;
    return {
      id: f.id,
      cdmCode: it?.code || "",
      hcpcs: it?.hcpcs || "",
      description: it?.desc || "",
      issue: f.client_issue || f.title || "",
      change: f.client_change || "",
      gross: u ? Math.round(u.gross) : null,
      mcma: u ? Math.round(u.mcma) : null,
      status: f.client_status === "done" ? "Done" : f.client_status === "wont_change" ? `Won't change${f.hospital_note ? `: ${f.hospital_note}` : ""}` : "",
      key: rowKeyFor(f),
      // The hospital's answer if it gave one, else the default (surgical range = Soft-coded); blank when unknown.
      codingMethod: it ? (codingMethodFor({ coding_method: it.codingMethod, hcpcs_cpt_code: it.hcpcs }, q31) || "") : "",
      alsoNotify: f.secondary_dept && f.secondary_dept !== dept ? `${f.secondary_dept} (soft-coded line: update the coding tools too)` : "",
    };
  }).sort((a, b) => a.cdmCode.localeCompare(b.cdmCode));

  // Not valued: count-only findings grouped by issue, with the reason. Never any dollars.
  const nvGroups = new Map<string, WbFinding[]>();
  for (const f of mine) {
    if (!isNotValued(f)) continue;
    const k = f.rule_id || f.category || "other";
    const arr = nvGroups.get(k) || []; arr.push(f); nvGroups.set(k, arr);
  }
  const notValued: NotValuedRow[] = [...nvGroups.entries()].map(([key, g]) => {
    const notes = g.map((f) => (f.value_note || "").trim()).filter(Boolean);
    const common = notes.length ? notes.sort((a, b) => notes.filter((x) => x === b).length - notes.filter((x) => x === a).length)[0] : "";
    return { key, text: actionTextFor(g), owner: dept, reason: common || notValuedReason(g[0].rule_id, g[0].category, g[0].level), findings: g.length };
  }).sort((a, b) => b.findings - a.findings || a.text.localeCompare(b.text));

  const shared: WbShared[] = sharedRows.map((f) => {
    const it = f.charge_item_id ? items.get(f.charge_item_id) : undefined;
    return {
      cdmCode: it?.code || "", hcpcs: it?.hcpcs || "", description: it?.desc || "",
      issue: f.client_issue || f.title || "", owner: f.owner_dept || "Chargemaster / Finance",
      why: gregRefFor(f.rule_id, f.category) === "#20" && dept === SECONDARY_HIM ? "Soft-coded line with a retired code: update the code in the coding tools as well as the CDM." : "Your team is a secondary owner of this line.",
    };
  }).sort((a, b) => a.cdmCode.localeCompare(b.cdmCode));

  const facts = (ctx.audit.metadata?.setup_facts || {}) as Record<string, string>;
  const openItems: WbOpenItem[] = openItemsFor(ctx.audit)
    .filter((o) => o.askedIn === dept && QUESTION_BY_ID[o.question_id])
    .filter((o, i, arr) => arr.findIndex((x) => x.question_id === o.question_id) === i)
    .map((o) => ({ qid: o.question_id, question: QUESTION_BY_ID[o.question_id].question, why: QUESTION_BY_ID[o.question_id].why, answer: facts[o.question_id] || "" }));

  return { findings: mine, questions, lines, openItems, notValued, shared, extras: { notValued, shared } };
}

/**
 * Is rule validation off? True when the Rule library (rule_sources) is empty or
 * can't be read: the scan then applies no validation (scan-route-v2), so every
 * rule's findings are client-facing.
 */
export async function ruleValidationOff(admin: any, orgId: string | null | undefined): Promise<boolean> {
  const { data, error } = await readRuleSourcesForOrg(admin, orgId, "rule_id");
  return !!error || !data?.length;
}
