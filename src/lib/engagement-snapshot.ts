// ─── Engagement snapshots ────────────────────────────────────
// A frozen copy of everything that decided an engagement's numbers at a point
// in time: tier, facility, setup answers, rule toggles, rule validation states,
// resolved department routing, realization rates, confidence weights, the input
// files (import batches when that table exists, otherwise row counts) and the
// CMS reference vintages. Stored append-only in engagement_snapshots with a
// SHA-256 of the canonical JSON so a later reader can prove it was not edited.
//
// The scan job captures the state once at job start (so every step of the run
// uses the same settings) and records a "run" snapshot when the run finishes.
// Other screens call recordEngagementSnapshot(db, { kind: "workbook_sent" | "completed", ... }).
//
// Server only (node crypto). Migration: supabase-scan-infra-migration.sql.

import { readRuleSourcesForOrg } from "./rule-library";
import { createHash } from "crypto";
import {
  ROUTING_FAMILIES, realizationRatesFrom, realizationOverridesFrom, DEFAULT_CONFIDENCE_WEIGHTS, DEPARTMENTS, normalizeTier, normWeights,
  type RuleFamily,
} from "./greg-model";
import { normalizeFacility } from "./rule-catalog";

export type SnapshotKind = "run" | "workbook_sent" | "completed";
export const SNAPSHOT_KINDS: SnapshotKind[] = ["run", "workbook_sent", "completed"];

/** Input tables a run reads, in the order the scan loads them. */
export const INPUT_TABLES = ["charge_items", "charge_usage", "charge_formulary", "claim_lines", "claims_extract", "item_master", "peer_prices",
  "claims_professional", "claims_inpatient", "encounter_log", "pbd_sites", "payer_contracts", "cost_report_ccr"] as const;
export type InputTable = (typeof INPUT_TABLES)[number];

export interface RefVintage {
  pinned_at: string;
  /** key -> { vintage, refreshed } as read from cms_reference_sources. */
  sources: Record<string, { vintage: string | null; refreshed: string | null }>;
  /** False when cms_reference_sources could not be read (vintages unknown). */
  readable: boolean;
}

export interface EngagementState {
  captured_at: string;
  audit: {
    id: string; tier: string; facility_type: string; engagement_label: string | null;
    data_period_start: string | null; data_period_end: string | null;
    review_date: string | null; low_volume_threshold: number | null; state: string | null;
  };
  setup_answers: Record<string, any>;
  rule_toggles: { disabled: string[] };
  rule_validation: { rule_id: string; status: string; source: string | null; version_checked: string | null; confidence?: string | null; cadence?: string | null }[] | null;
  routing: { overrides: Record<string, string>; resolved: Record<RuleFamily, string> };
  realization_rates: { overrides: Record<string, number>; effective: Record<string, number> };
  confidence_weights: { overrides: Record<string, number>; effective: Record<string, number> };
  /** The client's rule threshold overrides (organizations.settings.rule_thresholds; build guide 3.2). */
  rule_thresholds?: Record<string, any>;
  inputs: {
    source: "import_batches" | "row_counts";
    row_counts: Partial<Record<InputTable, number>>;
    batches: any[] | null;
  };
  ref_vintage: RefVintage;
}

// ── Canonical JSON + hash ───────────────────────────────────
/** JSON with object keys sorted at every level, so equal content always hashes the same. */
export function canonicalJson(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(",")}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}
export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
export const snapshotHash = (payload: any) => sha256Hex(canonicalJson(payload));

// ── Reference vintages ──────────────────────────────────────
export async function readRefVintage(db: any): Promise<RefVintage> {
  const out: RefVintage = { pinned_at: new Date().toISOString(), sources: {}, readable: false };
  try {
    const { data, error } = await db.from("cms_reference_sources").select("key, vintage, last_refreshed");
    if (error) return out;
    for (const r of (data as any[]) || []) out.sources[String(r.key)] = { vintage: r.vintage ?? null, refreshed: r.last_refreshed ?? null };
    out.readable = true;
  } catch { /* unknown vintages */ }
  return out;
}
/** The compact { key: vintage } form stored on every finding. */
export function compactVintage(v: RefVintage): Record<string, any> {
  const o: Record<string, any> = { pinned_at: v.pinned_at };
  for (const [k, s] of Object.entries(v.sources)) o[k] = s.vintage;
  return o;
}
/** Keys whose vintage or refresh time differ between two readings. */
export function vintageChanges(a: RefVintage, b: RefVintage): string[] {
  if (!a.readable || !b.readable) return [];
  const keys = new Set([...Object.keys(a.sources), ...Object.keys(b.sources)]);
  const out: string[] = [];
  for (const k of keys) {
    const x = a.sources[k], y = b.sources[k];
    if (!x || !y || x.vintage !== y.vintage || x.refreshed !== y.refreshed) out.push(k);
  }
  return out.sort();
}

// ── Capture ─────────────────────────────────────────────────
async function rowCount(db: any, table: string, auditId: string): Promise<number | null> {
  try {
    const { count, error } = await db.from(table).select("id", { count: "exact", head: true }).eq("audit_id", auditId);
    return error ? null : (count ?? 0);
  } catch { return null; }
}

/** Read the engagement's current state. `audit` / `settings` may be passed when the caller already has them. */
export async function captureEngagementState(db: any, args: { auditId: string; orgId: string; audit?: any; settings?: Record<string, any> | null }): Promise<EngagementState> {
  const { auditId, orgId } = args;
  let audit = args.audit;
  if (!audit) { const { data } = await db.from("audits").select("*").eq("id", auditId).maybeSingle(); audit = data || { id: auditId }; }
  let settings = args.settings;
  if (!settings) { const { data } = await db.from("organizations").select("settings").eq("id", orgId).maybeSingle(); settings = ((data as any)?.settings || {}) as Record<string, any>; }
  const md = (audit?.metadata || {}) as Record<string, any>;

  const overrides = ((settings as any).routing || {}) as Record<string, string>;
  const resolved = Object.fromEntries(ROUTING_FAMILIES.map((f) => {
    const o = overrides[f.key];
    return [f.key, o && (DEPARTMENTS as readonly string[]).includes(o) ? o : f.dept];
  })) as Record<RuleFamily, string>;
  // Realization by payer class; older finding-type keys are dropped.
  const rr = realizationOverridesFrom((settings as any).realization_rates) as Record<string, number>;
  const cw = ((settings as any).confidence_weights || {}) as Record<string, number>;

  let ruleValidation: EngagementState["rule_validation"] = null;
  try {
    // confidence / cadence overrides: supabase-greg-answers-migration.sql (read without them before it runs).
    // Per workspace (supabase-workspaces-migration.sql): the client's workspace Rule library.
    let { data, error } = await readRuleSourcesForOrg(db, orgId, "rule_id, status, source, version_checked, confidence, cadence");
    if (error) ({ data, error } = await readRuleSourcesForOrg(db, orgId, "rule_id, status, source, version_checked"));
    if (!error) ruleValidation = ((data as any[]) || []).map((r) => ({
      rule_id: String(r.rule_id), status: String(r.status), source: r.source ?? null, version_checked: r.version_checked ?? null,
      ...(r.confidence ? { confidence: String(r.confidence) } : {}), ...(r.cadence ? { cadence: String(r.cadence) } : {}),
    })).sort((a, b) => a.rule_id.localeCompare(b.rule_id));
  } catch { /* table missing: validation not applied */ }

  const row_counts: Partial<Record<InputTable, number>> = {};
  for (const t of INPUT_TABLES) { const n = await rowCount(db, t, auditId); if (n != null) row_counts[t] = n; }
  // import_batches belongs to the ingest work (supabase-ingest-controls-migration.sql);
  // read the committed (live) uploads when the table exists: file name, SHA-256, rows, control totals.
  let batches: any[] | null = null;
  try {
    const { data, error } = await db.from("import_batches")
      .select("id, kind, scope, file_name, file_sha256, byte_size, rows_expected, rows_loaded, totals, server_totals, committed_at")
      .eq("audit_id", auditId).eq("status", "committed");
    if (!error && Array.isArray(data)) batches = [...data].sort((a: any, b: any) => `${a.kind}|${a.scope ?? ""}|${a.id}`.localeCompare(`${b.kind}|${b.scope ?? ""}|${b.id}`));
  } catch { /* table not there yet */ }

  const rp = String(md.review_period || "").trim();
  const lvt = Number(md.low_volume_threshold);
  const st = String(audit?.state || audit?.hospital_state || audit?.state_code || "").trim().toUpperCase().slice(0, 2);
  return {
    captured_at: new Date().toISOString(),
    audit: {
      id: auditId, tier: normalizeTier(audit?.tier), facility_type: normalizeFacility(audit?.facility_type),
      engagement_label: audit?.engagement_label ?? null,
      data_period_start: audit?.data_period_start ?? null, data_period_end: audit?.data_period_end ?? null,
      review_date: rp || audit?.start_date || null,
      low_volume_threshold: Number.isFinite(lvt) && lvt >= 0 ? lvt : null,
      state: st || null,
    },
    setup_answers: (md.setup_facts || {}) as Record<string, any>,
    rule_toggles: { disabled: Array.isArray(audit?.disabled_rules) ? audit.disabled_rules.map(String).sort() : [] },
    rule_validation: ruleValidation,
    routing: { overrides, resolved },
    realization_rates: { overrides: rr, effective: realizationRatesFrom(rr) },
    confidence_weights: { overrides: cw, effective: { ...DEFAULT_CONFIDENCE_WEIGHTS, ...(normWeights(cw) || {}) } },
    rule_thresholds: ((settings as any).rule_thresholds || {}) as Record<string, any>,
    inputs: { source: batches && batches.length ? "import_batches" : "row_counts", row_counts, batches: batches && batches.length ? batches : null },
    ref_vintage: await readRefVintage(db),
  };
}

// ── Record ──────────────────────────────────────────────────
export interface SnapshotCtx { db: any; auditId: string; orgId: string; createdBy?: string | null }

/**
 * Append one snapshot. Returns its id and hash, or an error message (for
 * example when supabase-scan-infra-migration.sql has not been run).
 */
export async function recordSnapshot(kind: SnapshotKind, payload: any, ctx: SnapshotCtx): Promise<{ id: string | null; sha256: string; error: string | null }> {
  if (!SNAPSHOT_KINDS.includes(kind)) return { id: null, sha256: "", error: `Unknown snapshot kind "${kind}"` };
  const sha256 = snapshotHash(payload);
  const { data, error } = await ctx.db.from("engagement_snapshots")
    .insert({ audit_id: ctx.auditId, org_id: ctx.orgId, kind, created_by: ctx.createdBy ?? null, payload, sha256 })
    .select("id");
  if (error) return { id: null, sha256, error: error.message || "The snapshot could not be saved" };
  return { id: String(((data as any[]) || [])[0]?.id ?? ""), sha256, error: null };
}

/** Capture the current state and record it (for "workbook sent" and "completed"). */
export async function recordEngagementSnapshot(db: any, args: { auditId: string; orgId: string; kind: SnapshotKind; createdBy?: string | null; extra?: Record<string, any> }) {
  const state = await captureEngagementState(db, { auditId: args.auditId, orgId: args.orgId });
  return recordSnapshot(args.kind, { ...state, ...(args.extra || {}) }, { db, auditId: args.auditId, orgId: args.orgId, createdBy: args.createdBy });
}

/** Re-hash a stored snapshot; false means the payload no longer matches its hash. */
export function verifySnapshot(row: { payload: any; sha256: string }): boolean {
  return snapshotHash(row.payload) === row.sha256;
}
