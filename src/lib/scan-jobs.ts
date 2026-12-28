// ─── Background scan jobs ────────────────────────────────────
// A hospital-sized run (100k-line CDM, 1M claim lines) does not fit in one
// serverless request. A scan job splits the run into stages; each call to
// stepScanJob() does one request's worth of work, saves its place (scan_jobs.
// cursor) and its intermediate output (scan_job_chunks), and returns. The Run
// step drives the job by calling POST /api/scan-jobs/<id>/step until it is done,
// and can pick an unfinished job up again after a page reload.
//
// Stages
//   load          page every input table (keyset on id) into staged chunks, so the
//                 run works on one consistent copy even if files are re-imported
//   cdm_rules     the CDM rule families, a few per request
//   claims_rules  the claims-extract rule families, a few per request
//   fields        scoping, client fields, evidence, carry-forward (finishEngine),
//                 re-run comparison; the finished rows are staged
//   write         insert the staged rows with run_id = the job id (idempotent upsert)
//   swap          only after every row saved: delete the previous run's rows
//   finish        totals, engagement metadata, history, "run" snapshot, clean-up
//
// The rule families are pure functions of the staged inputs, so running them in
// groups and concatenating in family order gives exactly the single-pass result
// (proved on the golden data in scripts/verify/run-scan-infra.ts).
//
// Reference vintages are pinned at job start (scan_jobs.config.state.ref_vintage,
// audits.metadata.ref_vintage, findings.ref_vintage). A rule step that finds the
// references were refreshed after the pin stops the job rather than mix vintages.
// Every key on cms_reference_sources is pinned, which includes the wave 4
// sources (level_benchmarks, clia_waived, lab_ncd).
//
// The scan no longer uses the legacy workflow: no finding status transitions
// (status is always 'open'), no tiers 1-4, no finding_exceptions carry, no
// cdm_change_log lagging-EHR marks, no audit_phases mapping. Those tables stay.
//
// Server only. Migration: supabase-scan-infra-migration.sql (needs
// supabase-greg-model-migration.sql first).

import { inChargeCodeOrder } from "@/lib/claim-anchor";
import { aggregateUsage, payerMixLookup } from "./payer-mix";
import { realizationOverridesFrom } from "./greg-model";
import { randomUUID } from "crypto";
import { loadReferenceFromDb } from "./cms-reference";
import { thresholdsFrom } from "./rule-thresholds";
import { loadRelevantPtp } from "./ncci";
import { loadRelevantLabNcd } from "./reference-wave4-lookup";
import { loadDeptMaps, isStructuralCategory } from "./departments";
import { normalizeTier, TIERS, gregRefFor, isMissingColumnError, type Tier } from "./greg-model";
import { CARRY_SELECT, DONE_STILL_PRESENT, indexPrevious, type CarryRow } from "./finding-carry";
import {
  RULE_FAMILIES, runFamilies, buildEvidenceCtx, finishEngine, ccItemsFor,
  type EngineInputs, type EngineFinding, type ScanResult, type FamilyStage, type RuleRunOpts,
} from "./scan-engine";
import type { PriorLevels } from "./level-distribution";
import { followOnBaselineFrom, type FollowOnBaseline } from "./converge-rules";
import {
  captureEngagementState, readRefVintage, vintageChanges, compactVintage, recordSnapshot,
  type EngagementState, type InputTable,
} from "./engagement-snapshot";
import { diffRuns, diffSummary, type DiffRow, type RunDiff } from "./run-diff";

// ── Configuration ───────────────────────────────────────────
export interface ScanConfig {
  pageRows: number;        // rows per database read (PostgREST returns at most 1000)
  chunkRows: number;       // most rows in one staged chunk
  chunkBytes: number;      // most JSON bytes in one staged chunk
  insertBatch: number;     // findings per insert
  deleteBatch: number;     // ids per delete
  budgetMs: number;        // stop starting new work in a step after this long
  leaseMs: number;         // how long a step holds the job before another request may take it
  staleMs: number;         // an active job untouched this long is treated as abandoned
}
const envNum = (k: string, d: number) => { const v = Number(typeof process !== "undefined" ? process.env?.[k] : undefined); return Number.isFinite(v) && v > 0 ? v : d; };
export function defaultScanConfig(): ScanConfig {
  return {
    pageRows: Math.min(1000, envNum("SCAN_PAGE_ROWS", 1000)),
    chunkRows: envNum("SCAN_CHUNK_ROWS", 20000),
    chunkBytes: envNum("SCAN_CHUNK_BYTES", 4_000_000),
    insertBatch: envNum("SCAN_INSERT_BATCH", 250),
    deleteBatch: envNum("SCAN_DELETE_BATCH", 300),
    budgetMs: envNum("SCAN_STEP_BUDGET_MS", 30_000),   // steps run in 60 s functions
    leaseMs: envNum("SCAN_STEP_LEASE_MS", 320_000),   // longer than the 300 s function limit
    staleMs: envNum("SCAN_JOB_STALE_MS", 30 * 60_000),
  };
}

export const SCAN_STAGES = ["load", "cdm_rules", "claims_rules", "fields", "write", "swap", "finish"] as const;
export type ScanStage = (typeof SCAN_STAGES)[number] | "done";
export const STAGE_LABEL: Record<ScanStage, string> = {
  load: "Loading the files",
  cdm_rules: "Running the CDM rules",
  claims_rules: "Running the claims rules",
  fields: "Scoping findings and filling client fields",
  write: "Saving findings",
  swap: "Replacing the previous findings",
  finish: "Wrapping up",
  done: "Done",
};
// Share of the progress bar each stage covers (sums to 100).
// Weighted by how long each stage takes on a full CDM with claims (scoping and saving are the slow ones).
const STAGE_WEIGHT: Record<string, number> = { load: 20, cdm_rules: 12, claims_rules: 13, fields: 20, write: 30, swap: 4, finish: 1 };

/** Where each input table goes, and the columns the rules read. */
// `opt` columns come from later migrations; when they are not there yet the table is read without them.
//   charge_items.coding_method   supabase-greg-answers-migration.sql (Soft-coded / Hard-coded from the workbooks)
//   charge_usage.medicare, ...   supabase-ru-migration.sql (Medicare share for lab below CLFS, L3.low)
//   charge_usage.payer_name, financial_class   supabase-payer-realization-migration.sql (R&U one row per payer)
export const SOURCES: { table: InputTable; cols: string; required?: boolean; opt?: string }[] = [
  { table: "charge_items", cols: "id, procedure_number, charge_description, hcpcs_cpt_code, revenue_code, gross_charge, department, modifier_1, modifier_2, modifier_3, is_active, ndc_code, raw_data", required: true, opt: "units_billed | coding_method" },
  { table: "charge_usage", cols: "id, charge_code, units, gross, modifier", opt: "medicare, mc_adv, mc_ma | payer_name, financial_class" },
  { table: "charge_formulary", cols: "id, charge_code, status, ndc, drug_name, pkg_amt, pkg_unit", opt: "acq_cost_pkg" },
  { table: "claim_lines", cols: "id, claim_id, rev_code, hcpcs, mod1, mod2, mod3, mod4, units, line_charge, service_date, dx_primary" },
  // service_date and place_of_service feed the date- and setting-based rules (CC-9 room and board,
  // #39 administration order by date, #23 same-day mammography, #25 inpatient-only).
  { table: "claims_extract", cols: "id, claim_id, line_control, service_date, place_of_service, hcpcs, rev_code, units, mod1, mod2, mod3, mod4, dx_code, billed_amount, allowed_amount, paid_amount, denial_code, payer", opt: "rarc_code, patient_key, clinic_department" },
  { table: "item_master", cols: "id, item_number, description, hcpcs, rev_code, c_code, is_device, charge_code, is_active", opt: "unit_cost" },
  { table: "peer_prices", cols: "id, hcpcs, gross_charge, competitor" },
  // Build guide inputs (supabase-greg-inputs-migration.sql); a table that is not there yet counts as not loaded.
  { table: "claims_professional", cols: "id, claim_id, service_date, hcpcs, mod1, mod2, mod3, mod4, units, dx_code, place_of_service, billed_amount, allowed_amount, paid_amount, denial_code, rarc_code, payer, patient_key, rendering_npi, specialty, charge_entry_date" },
  { table: "claims_inpatient", cols: "id, claim_id, service_date, hcpcs, mod1, mod2, rev_code, units, dx_code, place_of_service, billed_amount, allowed_amount, paid_amount, denial_code, rarc_code, payer, patient_key, admit_date, discharge_date, bill_type, bill_date, drg, secondary_dx, discharge_status" },
  { table: "encounter_log", cols: "id, encounter_id, patient_key, record_type, encounter_date, service_line, provider_npi, service_documented, charge_posted, charge_code, charge_entry_date, bill_drop_date, claim_id, doc_source" },
  { table: "pbd_sites", cols: "id, site_id, site_name, location_type, pbd_status, scope" },
  { table: "payer_contracts", cols: "id, payer, product, effective_date, term_date, applies_to, methodology, rate, lesser_of, stop_loss, carve_outs" },
  { table: "cost_report_ccr", cols: "id, cost_center, report_line, cdm_department, total_charges, total_cost, ccr" },
];
/** Every tier reads every file it has (Rapid needs the CDM too); the tier decides which rules run. */
const sourcesFor = (_tier: Tier) => SOURCES;

// ── Job row ─────────────────────────────────────────────────
export interface ScanJob {
  id: string;
  audit_id: string;
  org_id: string;
  status: "queued" | "running" | "done" | "failed";
  stage: ScanStage;
  progress: Record<string, any>;
  cursor: Record<string, any>;
  config: { scan: ScanConfig; state: EngagementState };
  diff?: RunDiff | null;
  error: string | null;
  started_by: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at?: string | null;
  lease_until?: string | null;
  step_count?: number;
}
const JOB_COLS = "id, audit_id, org_id, status, stage, progress, cursor, config, error, started_by, started_at, finished_at, updated_at, lease_until, step_count";

/** The job as the browser sees it (no config, no diff lists). */
export function publicJob(j: ScanJob | null | undefined) {
  if (!j) return null;
  const p = j.progress || {};
  return {
    id: j.id, audit_id: j.audit_id, status: j.status, stage: j.stage, stage_label: STAGE_LABEL[j.stage] || j.stage,
    pct: j.status === "done" ? 100 : Math.max(0, Math.min(99, Math.round(Number(p.pct) || 0))),
    rows_processed: Number(p.rows_processed) || 0, rows_total: Number(p.rows_total) || 0,
    progress: p, error: j.error, started_at: j.started_at, finished_at: j.finished_at, updated_at: j.updated_at ?? null,
  };
}
export type PublicJob = ReturnType<typeof publicJob>;

const ACTIVE = ["queued", "running"];
const nowIso = () => new Date().toISOString();

export async function getJob(db: any, jobId: string): Promise<ScanJob | null> {
  const { data } = await db.from("scan_jobs").select(JOB_COLS).eq("id", jobId).maybeSingle();
  return (data as ScanJob) || null;
}
/** The engagement's unfinished job, if any. */
export async function activeJobFor(db: any, auditId: string): Promise<ScanJob | null> {
  const { data } = await db.from("scan_jobs").select(JOB_COLS).eq("audit_id", auditId).in("status", ACTIVE).order("started_at", { ascending: false }).limit(1);
  return ((data as ScanJob[]) || [])[0] || null;
}
/** The engagement's most recent job (any status). */
export async function latestJobFor(db: any, auditId: string): Promise<ScanJob | null> {
  const { data } = await db.from("scan_jobs").select(JOB_COLS).eq("audit_id", auditId).order("started_at", { ascending: false }).limit(1);
  return ((data as ScanJob[]) || [])[0] || null;
}
/** The most recent finished job's re-run comparison. */
export async function latestDiffFor(db: any, auditId: string): Promise<{ jobId: string; diff: RunDiff } | null> {
  const { data } = await db.from("scan_jobs").select("id, diff, finished_at").eq("audit_id", auditId).eq("status", "done").order("finished_at", { ascending: false }).limit(1);
  const row = ((data as any[]) || [])[0];
  return row?.diff ? { jobId: String(row.id), diff: row.diff as RunDiff } : null;
}

// ── Staging (scan_job_chunks) ───────────────────────────────
interface Packed { cols: string[]; rows: any[][] }
const pack = (rows: any[]): Packed => {
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  return { cols, rows: rows.map((r) => cols.map((c) => (r[c] === undefined ? null : r[c]))) };
};
const unpack = (p: Packed): any[] => (p?.rows || []).map((a) => { const o: any = {}; p.cols.forEach((c, i) => { o[c] = a[i]; }); return o; });

/** Split rows into chunks of at most `maxRows` rows and about `maxBytes` JSON bytes. */
export function splitRows(rows: any[], maxRows: number, maxBytes: number): any[][] {
  const out: any[][] = [];
  let cur: any[] = [], bytes = 0;
  for (const r of rows) {
    const b = JSON.stringify(r).length;
    if (cur.length && (cur.length >= maxRows || bytes + b > maxBytes)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(r); bytes += b;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function putChunk(db: any, jobId: string, kind: string, seq: number, rows: any[], extra: Record<string, any> = {}) {
  const { error } = await db.from("scan_job_chunks").upsert(
    { job_id: jobId, kind, seq, row_count: rows.length, payload: { ...extra, ...pack(rows) } },
    { onConflict: "job_id,kind,seq" },
  );
  if (error) throw new Error(`Could not save the run's working data (${error.message})`);
}
/** Every staged row of a kind, in seq order. */
async function readChunks(db: any, jobId: string, kind: string, onChunk?: (rows: any[], seq: number, payload: any) => void): Promise<any[]> {
  const out: any[] = [];
  let last = -1;
  for (;;) {
    const { data, error } = await db.from("scan_job_chunks").select("seq, payload").eq("job_id", jobId).eq("kind", kind).gt("seq", last).order("seq").limit(2);
    if (error) throw new Error(`Could not read the run's working data (${error.message})`);
    const rows = (data as any[]) || [];
    if (!rows.length) break;
    for (const c of rows) {
      const r = unpack(c.payload);
      if (onChunk) onChunk(r, Number(c.seq), c.payload); else out.push(...r);
      last = Number(c.seq);
    }
  }
  return out;
}
async function clearChunks(db: any, jobId: string) {
  const { error } = await db.from("scan_job_chunks").delete().eq("job_id", jobId);
  if (error) console.warn("[scan-job] working data not cleared:", error.message);
}

/** Keyset-paged read of one table for the engagement (ordered by id). */
async function readPage(db: any, table: string, cols: string, auditId: string, after: string | null, n: number) {
  let q = db.from(table).select(cols).eq("audit_id", auditId);
  if (after) q = q.gt("id", after);
  return q.order("id").limit(n);
}

// ── Start ───────────────────────────────────────────────────
export type StartResult =
  | { ok: true; job: ScanJob }
  | { ok: false; status: number; error: string; job?: ScanJob | null };

export const MIGRATION_MISSING = "The background scan tables are missing. Run supabase-scan-infra-migration.sql (after supabase-greg-model-migration.sql), then run the analysis again.";

/** Check the tables and columns the scan writes exist; returns a clear message when they don't. */
export async function schemaProblem(db: any): Promise<string | null> {
  const a = await db.from("scan_jobs").select("id").limit(1);
  if (a.error) return MIGRATION_MISSING;
  const b = await db.from("findings").select("id, rule_id, charge_code, client_status, line_tied, run_id, source_lines, authority, ref_vintage, part2_redacted").limit(1);
  if (b.error) return isMissingColumnError(b.error)
    ? "The findings table is missing columns the scan writes. Run supabase-greg-model-migration.sql, supabase-scan-infra-migration.sql and supabase-wave3-migration.sql, then run the analysis again."
    : `Could not read the findings table (${b.error.message}).`;
  return null;
}

export async function startScanJob(db: any, args: { auditId: string; orgId: string; userId: string; audit?: any; settings?: Record<string, any>; config?: Partial<ScanConfig> }): Promise<StartResult> {
  const cfg: ScanConfig = { ...defaultScanConfig(), ...(args.config || {}) };
  const problem = await schemaProblem(db);
  if (problem) return { ok: false, status: 503, error: problem };

  // One unfinished job per engagement. An abandoned one (no step for a long time) is closed first.
  const cur = await activeJobFor(db, args.auditId);
  if (cur) {
    const touched = Date.parse(cur.updated_at || cur.started_at || "") || 0;
    if (Date.now() - touched < cfg.staleMs) return { ok: false, status: 409, error: "An analysis is already running for this engagement.", job: cur };
    await failJob(db, cur, "Stopped: the run made no progress for a long time. A new run was started.", { rollback: cur.stage === "write" });
  }

  const state = await captureEngagementState(db, { auditId: args.auditId, orgId: args.orgId, audit: args.audit, settings: args.settings });
  const tier = normalizeTier(state.audit.tier);
  const counts = state.inputs.row_counts;
  if (!(counts.charge_items ?? 0)) return { ok: false, status: 404, error: `No CDM loaded. ${TIERS[tier].name} needs the CDM; load it on the Imports step.` };
  if (tier === "rapid" && !(counts.claims_extract ?? 0)) return { ok: false, status: 404, error: "No claims extract loaded. Rapid Assessment needs the claims extract; load it on the Imports step." };

  const rowsTotal = sourcesFor(tier).reduce((s, x) => s + (counts[x.table] ?? 0), 0);
  const row = {
    audit_id: args.auditId, org_id: args.orgId, status: "running", stage: "load",
    progress: { pct: 0, rows_total: rowsTotal, rows_processed: 0, loaded: {} },
    cursor: { t: 0, last: null, seq: 0 },
    config: { scan: cfg, state },
    started_by: args.userId, started_at: nowIso(), updated_at: nowIso(), step_count: 0,
  };
  const { data, error } = await db.from("scan_jobs").insert(row).select(JOB_COLS);
  if (error) {
    if (error.code === "23505") return { ok: false, status: 409, error: "An analysis is already running for this engagement.", job: await activeJobFor(db, args.auditId) };
    return { ok: false, status: 500, error: `The run could not start (${error.message}).` };
  }
  const job = ((data as ScanJob[]) || [])[0];
  // Pin the reference vintages on the engagement before any rule runs.
  await patchAuditMeta(db, args.auditId, (m) => { m.ref_vintage = state.ref_vintage; m.scan_job_id = job.id; });
  return { ok: true, job };
}

async function patchAuditMeta(db: any, auditId: string, f: (m: Record<string, any>) => void, extra: Record<string, any> = {}) {
  const { data } = await db.from("audits").select("metadata").eq("id", auditId).maybeSingle();
  const m = { ...(((data as any)?.metadata) || {}) } as Record<string, any>;
  f(m);
  const { error } = await db.from("audits").update({ metadata: m, ...extra }).eq("id", auditId);
  if (error) console.warn("[scan-job] engagement metadata not saved:", error.message);
}

// ── Step ────────────────────────────────────────────────────
export interface StepResult { job: ScanJob | null; busy?: boolean; done: boolean; failed: boolean }

interface StepCtx {
  db: any;
  job: ScanJob;
  cfg: ScanConfig;
  state: EngagementState;
  tier: Tier;
  deadline: number;
  progress: Record<string, any>;
}
interface StageOut { stage: ScanStage; cursor: Record<string, any>; diff?: RunDiff }

/** Run one request's worth of the job. Safe to call from several tabs: only one step holds the job at a time. */
export async function stepScanJob(db: any, jobId: string, opts: { budgetMs?: number } = {}): Promise<StepResult> {
  const job0 = await getJob(db, jobId);
  if (!job0) return { job: null, done: false, failed: true };
  if (!ACTIVE.includes(job0.status)) return { job: job0, done: job0.status === "done", failed: job0.status === "failed" };
  const cfg: ScanConfig = { ...defaultScanConfig(), ...(job0.config?.scan || {}) };

  // Take the lease (compare-and-set on step_count and an expired lease).
  const t0 = Date.now();
  const mine = (job0.step_count || 0) + 1;
  const { data: claimed, error: claimErr } = await db.from("scan_jobs")
    .update({ lease_until: new Date(t0 + cfg.leaseMs).toISOString(), step_count: mine, status: "running", updated_at: nowIso() })
    .eq("id", jobId).eq("step_count", job0.step_count || 0).in("status", ACTIVE)
    .or(`lease_until.is.null,lease_until.lt.${new Date(t0).toISOString()}`)
    .select(JOB_COLS);
  if (claimErr) throw new Error(`The run could not continue (${claimErr.message})`);
  const job = ((claimed as ScanJob[]) || [])[0];
  if (!job) return { job: (await getJob(db, jobId)) || job0, busy: true, done: false, failed: false };

  const state = job.config.state;
  const ctx: StepCtx = { db, job, cfg, state, tier: normalizeTier(state.audit.tier), deadline: t0 + (opts.budgetMs ?? cfg.budgetMs), progress: { ...(job.progress || {}) } };
  let out: StageOut;
  try {
    out = await runStage(ctx);
  } catch (e: any) {
    const why = e?.message || String(e);
    const failed = await failJob(db, job, stageFailureText(job.stage, why), { rollback: job.stage === "write" || job.stage === "fields" });
    return { job: failed, done: false, failed: true };
  }

  const done = out.stage === "done";
  ctx.progress.pct = done ? 100 : pctFor(out.stage, ctx.progress, out.cursor);
  ctx.progress.stage_label = STAGE_LABEL[out.stage];
  const patch: Record<string, any> = { stage: out.stage, cursor: out.cursor, progress: ctx.progress, lease_until: null, updated_at: nowIso() };
  if (out.diff) patch.diff = out.diff;
  if (done) { patch.status = "done"; patch.finished_at = nowIso(); }
  const { data: saved, error: saveErr } = await db.from("scan_jobs").update(patch).eq("id", jobId).eq("step_count", mine).select(JOB_COLS);
  if (saveErr) throw new Error(`The run's progress could not be saved (${saveErr.message})`);
  const after = ((saved as ScanJob[]) || [])[0] || (await getJob(db, jobId));
  return { job: after, done, failed: after?.status === "failed" };
}

function stageFailureText(stage: string, why: string): string {
  if (stage === "write") return `The analysis could not save its findings: ${why}. The partly saved rows were removed; the previous findings are still in place. Run the analysis again.`;
  if (stage === "swap") return `The analysis saved its new findings but could not remove all of the previous ones (${why}). The findings list may show both runs until the next run. Run the analysis again.`;
  if (stage === "finish") return `The analysis saved its findings, but the wrap-up did not finish (${why}). Run the analysis again to refresh the totals.`;
  return `The analysis stopped while ${STAGE_LABEL[stage as ScanStage]?.toLowerCase() || stage}: ${why}. Nothing was changed; the previous findings are still in place. Run the analysis again.`;
}

function pctFor(stage: ScanStage, p: Record<string, any>, cursor: Record<string, any>): number {
  let base = 0;
  for (const s of SCAN_STAGES) { if (s === stage) break; base += STAGE_WEIGHT[s]; }
  const w = STAGE_WEIGHT[stage] || 0;
  let frac = 0;
  if (stage === "load") frac = p.rows_total ? Math.min(1, (p.rows_processed || 0) / p.rows_total) : 0;
  else if (stage === "cdm_rules" || stage === "claims_rules") { const f = p.families?.[stage]; frac = f?.total ? (cursor.next || 0) / f.total : 0; }
  else if (stage === "write") frac = p.findings?.total ? (p.findings.written || 0) / p.findings.total : 0;
  // Scoping: reading the previous findings is the first part, then one long step scores the new ones.
  else if (stage === "fields") frac = cursor.prevDone ? 0.35 : 0.1;
  return base + w * frac;
}

async function runStage(ctx: StepCtx): Promise<StageOut> {
  switch (ctx.job.stage) {
    case "load": return stageLoad(ctx);
    case "cdm_rules": return stageRules(ctx, "cdm");
    case "claims_rules": return stageRules(ctx, "claims");
    case "fields": return stageFields(ctx);
    case "write": return stageWrite(ctx);
    case "swap": return stageSwap(ctx);
    case "finish": return stageFinish(ctx);
    default: return { stage: "done", cursor: {} };
  }
}
const timeLeft = (ctx: StepCtx) => Date.now() < ctx.deadline;

// ── load ──
async function stageLoad(ctx: StepCtx): Promise<StageOut> {
  const { db, job, cfg } = ctx;
  const srcs = sourcesFor(ctx.tier);
  let { t = 0, last = null, seq = 0 } = job.cursor as any;
  const loaded: Record<string, number> = { ...(ctx.progress.loaded || {}) };
  let buf: any[] = [], bytes = 0;
  const flush = async (table: string) => {
    if (!buf.length) return;
    await putChunk(db, job.id, `in:${table}`, seq, buf);
    seq++; buf = []; bytes = 0;
  };
  while (t < srcs.length) {
    const s = srcs[t];
    // opt tiers ("a, b | c"): read with every tier, then drop the newest tier while a column is missing.
    const tiers = s.opt ? s.opt.split("|").map((x) => x.trim()).filter(Boolean) : [];
    let { data, error } = await readPage(db, s.table, [s.cols, ...tiers].join(", "), job.audit_id, last, cfg.pageRows);
    for (let k = tiers.length - 1; k >= 0 && error && isMissingColumnError(error); k--) {
      ({ data, error } = await readPage(db, s.table, [s.cols, ...tiers.slice(0, k)].join(", "), job.audit_id, last, cfg.pageRows));
    }
    if (error) {
      if (s.required) throw new Error(`could not read ${s.table} (${error.message})`);
      // An optional side file whose table is not there yet counts as not loaded.
      ctx.progress.warnings = [...new Set([...(ctx.progress.warnings || []), `${s.table} could not be read; treated as not loaded`])];
      t++; last = null; seq = 0; continue;
    }
    const rows = (data as any[]) || [];
    for (const r of rows) { buf.push(r); bytes += JSON.stringify(r).length; }
    loaded[s.table] = (loaded[s.table] || 0) + rows.length;
    ctx.progress.rows_processed = (ctx.progress.rows_processed || 0) + rows.length;
    if (rows.length) last = String(rows[rows.length - 1].id);
    const exhausted = rows.length < cfg.pageRows;
    if (buf.length >= cfg.chunkRows || bytes >= cfg.chunkBytes || exhausted) await flush(s.table);
    if (exhausted) { t++; last = null; seq = 0; }
    if (!timeLeft(ctx)) { await flush(s.table); break; }
  }
  ctx.progress.loaded = loaded;
  if (t < srcs.length) return { stage: "load", cursor: { t, last, seq } };
  // Both stages run for every tier; engineRuleRunsInTier keeps each tier to its rules.
  const fams = (st: FamilyStage) => RULE_FAMILIES.filter((f) => f.stage === st).length;
  ctx.progress.families = { cdm_rules: { total: fams("cdm"), done: 0 }, claims_rules: { total: fams("claims"), done: 0 } };
  return { stage: "cdm_rules", cursor: { next: 0 } };
}

/** Rebuild the engine inputs from the staged chunks (only the tables asked for). */
async function stagedInputs(ctx: StepCtx, tables: InputTable[]): Promise<EngineInputs> {
  const get = async (t: InputTable) => (tables.includes(t) ? readChunks(ctx.db, ctx.job.id, `in:${t}`) : []);
  const byCode = (rows: any[]) => { const m = new Map<string, any>(); for (const r of rows) if (r.charge_code) m.set(String(r.charge_code), r); return m; };
  return {
    // Charge-code order, not database id order: rules that pick one of several lines for a code break ties the same way every run.
    items: inChargeCodeOrder(await get("charge_items")),
    // One row per charge code with its gross by payer class (R&U one row per code, or one row per code per payer).
    usageByCode: aggregateUsage(await get("charge_usage")),
    formularyByCode: byCode(await get("charge_formulary")),
    claimLines: await get("claim_lines"),
    claimsExtract: await get("claims_extract"),
    itemMaster: await get("item_master"),
    peerRows: await get("peer_prices"),
    ptpMap: new Map(),
    proClaims: await get("claims_professional"),
    ipClaims: await get("claims_inpatient"),
    encounters: await get("encounter_log"),
    pbdSites: await get("pbd_sites"),
    contracts: await get("payer_contracts"),
    ccr: await get("cost_report_ccr"),
  };
}

const reviewDateOf = (s: EngagementState) => { const rd = s.audit.review_date ? new Date(s.audit.review_date) : null; return rd && !isNaN(rd.getTime()) ? rd : new Date(s.captured_at); };
const ruleOpts = (s: EngagementState): RuleRunOpts => ({
  auditState: s.audit.state, lowVolumeThreshold: s.audit.low_volume_threshold ?? undefined,
  thresholds: thresholdsFrom(s.rule_thresholds), extractDate: reviewDateOf(s),
});
/** The engagement's GL / cost-center rows (cdm_department needs supabase-greg-meditech-migration.sql). */
async function loadGlRows(db: any, auditId: string): Promise<any[]> {
  for (const cols of ["gl_number, department_name, charge_prefix, cost_center, cdm_department", "gl_number, department_name, charge_prefix, cost_center"]) {
    const { data, error } = await db.from("gl_departments").select(cols).eq("audit_id", auditId).limit(5000);
    if (!error) return (data as any[]) || [];
  }
  return [];
}

// ── cdm_rules / claims_rules ──
const RES_SEQ = 1_000_000;  // results seq = family index * RES_SEQ + part, so they read back in family order
async function stageRules(ctx: StepCtx, st: FamilyStage): Promise<StageOut> {
  const { db, job, cfg, state } = ctx;
  const stageName = st === "cdm" ? "cdm_rules" : "claims_rules";
  // Every tier runs both stages; engineRuleRunsInTier keeps each tier to its rules.
  const fams = RULE_FAMILIES.filter((f) => f.stage === st);
  let next = Number((job.cursor as any).next) || 0;
  if (next < fams.length) {
    // The references must still be the ones pinned at the start of the run.
    const nowV = await readRefVintage(db);
    const changed = vintageChanges(state.ref_vintage, nowV);
    if (changed.length) throw new Error(`the CMS references were refreshed after this run started (${changed.join(", ")}), so the run was stopped to avoid mixing reference versions`);
    await loadReferenceFromDb(db);
    const inputs = await stagedInputs(ctx, st === "cdm"
      ? ["charge_items", "charge_usage", "charge_formulary", "item_master", "peer_prices"]
      : ["charge_items", "charge_usage", "charge_formulary", "claims_extract", "claim_lines", "claims_professional", "claims_inpatient", "encounter_log", "pbd_sites", "payer_contracts", "cost_report_ccr"]);  // R&U for NT-1 Part B
    if (st === "claims" && inputs.claimsExtract.length) {
      const codes = new Set<string>();
      for (const r of inputs.claimsExtract) if (r.hcpcs) codes.add(String(r.hcpcs));
      inputs.ptpMap = await loadRelevantPtp(db, codes);
      // Lab NCDs (medical necessity) for the billed lab codes; empty table keeps the illustrative list.
      await loadRelevantLabNcd(db, codes);
    }
    const ccItems = ccItemsFor(inputs);
    const evCtx = buildEvidenceCtx(inputs, fams.slice(next));
    const o = ruleOpts(state);
    if (st === "cdm") o.glDepartments = await loadGlRows(db, job.audit_id);
    while (next < fams.length) {
      const f = fams[next];
      const res = runFamilies([f.id], inputs, ccItems, o, evCtx);
      const gi = RULE_FAMILIES.indexOf(f);
      const parts = splitRows(res, cfg.chunkRows, cfg.chunkBytes);
      for (let i = 0; i < parts.length; i++) await putChunk(db, job.id, "res", gi * RES_SEQ + i, parts[i]);
      ctx.progress.results = (ctx.progress.results || 0) + res.length;
      ctx.progress.rows_processed = (ctx.progress.rows_processed || 0);
      next++;
      ctx.progress.families = { ...(ctx.progress.families || {}), [stageName]: { total: fams.length, done: next } };
      if (!timeLeft(ctx)) break;
    }
  }
  if (next < fams.length) return { stage: stageName, cursor: { next } };
  return st === "cdm" ? { stage: "claims_rules", cursor: { next: 0 } } : { stage: "fields", cursor: {} };
}

// ── fields ──
const PREV_COLS = `${CARRY_SELECT}, owner_dept, financial_impact, gross_scope, net_realizable`;


/** Exclusions from the client's other engagements, keyed rule + charge code, with the line as it was. */
async function priorExclusions(ctx: StepCtx) {
  const { db, job } = ctx;
  const normRev = (v: any) => { const d = String(v ?? "").replace(/\D/g, ""); return d ? d.padStart(4, "0") : ""; };
  const normCode = (v: any) => String(v ?? "").trim().toUpperCase();
  const priorExcl = new Map<string, { reason: string | null; note: string | null; price: number | null; hcpcs: string; rev: string; at: string }>();
  try {
    const prior: any[] = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await db.from("findings")
        .select("audit_id, rule_id, charge_item_id, exclude_reason, exclude_note, created_at")
        .eq("org_id", job.org_id).eq("client_status", "excluded").neq("audit_id", job.audit_id)
        .order("id").range(off, off + 999);
      if (error) { console.warn("[scan-job] prior exclusions not read:", error.message); break; }
      if (!data || !data.length) break;
      prior.push(...data);
      if (data.length < 1000) break;
    }
    const ids = [...new Set(prior.map((p) => p.charge_item_id).filter(Boolean))];
    const lines = new Map<string, any>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await db.from("charge_items").select("id, procedure_number, hcpcs_cpt_code, revenue_code, gross_charge").in("id", ids.slice(i, i + 200));
      for (const l of (data as any[]) || []) lines.set(l.id, l);
    }
    for (const p of prior) {
      const l = lines.get(p.charge_item_id);
      const code = String(l?.procedure_number ?? "").trim();
      if (!l || !code || !p.rule_id) continue;
      const key = `${p.rule_id}||${code}`;
      const prev = priorExcl.get(key);
      if (prev && prev.at >= (p.created_at || "")) continue;
      priorExcl.set(key, { reason: p.exclude_reason || null, note: p.exclude_note || null, price: l.gross_charge == null ? null : Number(l.gross_charge), hcpcs: normCode(l.hcpcs_cpt_code), rev: normRev(l.revenue_code), at: p.created_at || "" });
    }
  } catch (e: any) { console.warn("[scan-job] prior exclusions skipped:", e?.message || e); }
  return (r: { rule_id: string }, it: any) => {
    const code = String(it?.procedure_number ?? "").trim();
    if (!it || !code) return null;
    const p = priorExcl.get(`${r.rule_id}||${code}`);
    if (!p) return null;
    const price = it.gross_charge == null ? null : Number(it.gross_charge);
    const samePrice = (p.price == null && price == null) || (p.price != null && price != null && Math.abs(p.price - price) < 0.005);
    if (!samePrice || p.hcpcs !== normCode(it.hcpcs_cpt_code) || p.rev !== normRev(it.revenue_code)) return null;
    return p;
  };
}

/** Rule validation and authority from the Rule library rows pinned at job start. */
export function libraryLookups(state: EngagementState) {
  const rows = state.rule_validation || [];
  const st = new Map(rows.map((x) => [x.rule_id, x.status]));
  const src = new Map(rows.filter((x) => x.source).map((x) => [x.rule_id, x.version_checked ? `${x.source} (${x.version_checked})` : String(x.source)]));
  const validatedFor = rows.length ? (id: string) => {
    if (st.get(id) === "validated") return true;
    const ref = gregRefFor(id, null);
    return !!ref && st.get(ref) === "validated";
  } : null;
  const authorityFor = (id: string) => src.get(id) ?? (() => { const ref = gregRefFor(id, null); return ref ? src.get(ref) ?? null : null; })();
  // Per-rule confidence / cadence overrides (rule_sources.confidence, .cadence): exact engine id first, then its register ref.
  const metaRows = new Map(rows.filter((x) => x.confidence || x.cadence).map((x) => [x.rule_id, { confidence: x.confidence ?? null, cadence: x.cadence ?? null }]));
  const ruleMeta = metaRows.size ? (id: string) => {
    const own = metaRows.get(id);
    const ref = gregRefFor(id, null);
    const viaRef = ref ? metaRows.get(ref) : undefined;
    if (!own && !viaRef) return null;
    return { confidence: own?.confidence || viaRef?.confidence || null, cadence: own?.cadence || viaRef?.cadence || null };
  } : null;
  return { validatedFor, authorityFor, ruleMeta };
}

/** Engine options from the pinned engagement state (shared by the job and the harness). */
export function engineOptionsFrom(state: EngagementState) {
  const { validatedFor, authorityFor, ruleMeta } = libraryLookups(state);
  const rd = state.audit.review_date ? new Date(state.audit.review_date) : null;
  return {
    tier: normalizeTier(state.audit.tier),
    setupFacts: state.setup_answers,
    disabledRules: state.rule_toggles.disabled,
    facilityType: state.audit.facility_type,
    auditState: state.audit.state,
    reviewDate: rd && !isNaN(rd.getTime()) ? rd : new Date(state.captured_at),
    thresholds: thresholdsFrom(state.rule_thresholds),
    lowVolumeThreshold: state.audit.low_volume_threshold ?? undefined,
    routing: state.routing.overrides as any,
    rates: realizationOverridesFrom(state.realization_rates.overrides) as any,
    validatedFor,
    authorityFor,
    ruleMeta,
    refVintage: compactVintage(state.ref_vintage),
  };
}

/** One findings row for the database. */
export function findingRow(f: EngineFinding, ctx: { jobId: string; auditId: string; orgId: string; userId: string | null; ownerDepartmentId?: string | null }) {
  const r = f.result;
  return {
    id: randomUUID(),
    run_id: ctx.jobId,
    audit_id: ctx.auditId,
    org_id: ctx.orgId,
    charge_item_id: f.charge_item_id,
    title: r.title,
    description: r.description || "",
    severity: r.severity,
    status: "open",
    category: r.category,
    financial_impact: r.financial_impact || null,
    recommendation: r.recommendation,
    owner_department_id: ctx.ownerDepartmentId ?? null,
    created_by: ctx.userId,
    rule_id: f.rule_id, charge_code: f.charge_code, report_tab: f.report_tab, owner_dept: f.owner_dept, level: f.level,
    client_status: f.client_status, exclude_reason: f.exclude_reason, exclude_note: f.exclude_note,
    gross_scope: f.gross_scope, net_realizable: f.net_realizable, gross_by_payer: f.gross_by_payer ?? null, confidence: f.confidence, cadence: f.cadence,
    line_tied: f.line_tied, basis: f.basis, client_issue: f.client_issue, client_change: f.client_change,
    question: f.question ?? null, question_level: f.question_level ?? null, suggested_answerer: f.suggested_answerer ?? null,
    answer: f.answer ?? null, hospital_note: f.hospital_note ?? null,
    source_lines: f.source_lines, authority: f.authority, ref_vintage: f.ref_vintage,
    part2_redacted: !!f.part2_redacted,
    // supabase-greg-answers-migration.sql; stripped on write when the columns are not there yet (stageWrite).
    value_note: f.value_note ?? null, secondary_dept: f.secondary_dept ?? null,
    // supabase-cdm-review-migration.sql; stripped on write when the columns are not there yet.
    register_id: f.register_id ?? null, threshold_used: f.threshold_used ?? null, dollar_basis: f.dollar_basis ?? null,
  };
}

/** findings columns added by supabase-greg-answers-migration.sql (optional on write). */
export const GREG_ANSWERS_FINDING_COLS = ["value_note", "secondary_dept", "gross_by_payer", "register_id", "threshold_used", "dollar_basis"] as const;

/**
 * CC-10 baseline from the client's earlier engagements (audits.metadata.follow_on_counts),
 * pooled when at least two earlier periods have counts. Null = baseline needed.
 */
export async function followOnBaselineFor(db: any, auditId: string, orgId: string): Promise<FollowOnBaseline | null> {
  try {
    const { data: me } = await db.from("audits").select("id, created_at").eq("id", auditId).maybeSingle();
    const myAt = String((me as any)?.created_at || "");
    const { data, error } = await db.from("audits").select("id, metadata, created_at").eq("org_id", orgId).neq("id", auditId).order("created_at", { ascending: false }).limit(50);
    if (error) return null;
    const periods: Record<string, { n: number; hit: number }>[] = [];
    for (const a of (data as any[]) || []) {
      if (myAt && a.created_at && String(a.created_at) > myAt) continue;
      const c = a?.metadata?.follow_on_counts;
      if (c && typeof c === "object" && Object.keys(c).length) periods.push(c);
    }
    return followOnBaselineFrom(periods);
  } catch (e: any) { console.warn("[scan-job] follow-on baseline not read:", e?.message || e); return null; }
}

/**
 * Level counts from the client's previous engagement (audits.metadata.level_counts),
 * used as the "prior" side of the level-distribution comparison. The engagement this
 * one was started from (metadata.carried_from) wins; otherwise the most recent other
 * engagement of the client that has level counts. Null when there is none.
 */
export async function priorLevelsFor(db: any, auditId: string, orgId: string): Promise<{ levels: PriorLevels; from: string } | null> {
  try {
    const { data: me } = await db.from("audits").select("id, metadata, created_at").eq("id", auditId).maybeSingle();
    const usable = (m: any) => m && typeof m.level_counts === "object" && m.level_counts && Object.keys(m.level_counts).length > 0;
    const from = (me as any)?.metadata?.carried_from;
    if (from && from !== auditId) {
      const { data: p } = await db.from("audits").select("id, metadata").eq("id", from).eq("org_id", orgId).maybeSingle();
      if (usable((p as any)?.metadata)) return { levels: (p as any).metadata.level_counts as PriorLevels, from: String((p as any).id) };
    }
    const { data, error } = await db.from("audits").select("id, metadata, created_at").eq("org_id", orgId).neq("id", auditId).order("created_at", { ascending: false }).limit(50);
    if (error) return null;
    const myAt = String((me as any)?.created_at || "");
    for (const a of (data as any[]) || []) {
      if (myAt && a.created_at && String(a.created_at) > myAt) continue;   // only engagements before this one
      if (usable(a.metadata)) return { levels: a.metadata.level_counts as PriorLevels, from: String(a.id) };
    }
  } catch (e: any) { console.warn("[scan-job] prior level counts not read:", e?.message || e); }
  return null;
}

async function stageFields(ctx: StepCtx): Promise<StageOut> {
  const { db, job, cfg, state } = ctx;
  // Part 1 (its own steps): copy the engagement's current findings into working chunks, a page at a
  // time, so a re-run of a large engagement (tens of thousands of findings) never has to read them all
  // inside the one step that also scopes the new findings.
  const cur = (job.cursor || {}) as any;
  if (!cur.prevDone) {
    let last: string | null = cur.last ?? null, seq = Number(cur.seq ?? 0);
    for (;;) {
      let q = db.from("findings").select(PREV_COLS).eq("audit_id", job.audit_id).or(`run_id.is.null,run_id.neq.${job.id}`);
      if (last) q = q.gt("id", last);
      const { data, error } = await q.order("id").limit(1000);
      // Never replace client work we could not read.
      if (error) throw new Error(`could not read the current findings, so the run was stopped to keep the client's work (${error.message})`);
      const rows = (data as any[]) || [];
      if (rows.length) { await putChunk(db, job.id, "prev", seq++, rows); last = String(rows[rows.length - 1].id); }
      ctx.progress.previous_read = (ctx.progress.previous_read || 0) + rows.length;
      if (rows.length < 1000) return { stage: "fields", cursor: { prevDone: true } };
      if (!timeLeft(ctx)) return { stage: "fields", cursor: { last, seq } };
    }
  }
  // Part 2: scope the new findings against the copied previous ones.
  const inputs = await stagedInputs(ctx, ["charge_items", "charge_usage", "claims_extract"]);
  const payerMixFor = payerMixLookup(inputs.usageByCode, inputs.claimsExtract);
  const results: ScanResult[] = await readChunks(db, job.id, "res");
  const prevRows = (await readChunks(db, job.id, "prev")) as (CarryRow & DiffRow & { id: string })[];
  const priorExclusionFor = await priorExclusions(ctx);
  const prior = await priorLevelsFor(db, job.audit_id, job.org_id);
  // GL / department list for cost-center routing of dual-assigned items (q10). Optional: an error or no table means default routing.
  const glDepartments: any[] = await loadGlRows(db, job.audit_id).catch(() => []);
  const followOnBaseline = await followOnBaselineFor(db, job.audit_id, job.org_id);
  const eng = finishEngine({ items: inputs.items, ccItems: [] }, results, { ...engineOptionsFrom(state), payerMixFor, priorExclusionFor, prevByKey: indexPrevious(prevRows), priorLevels: prior?.levels ?? null, glDepartments, followOnBaseline });

  // Legacy department ids (owner_department_id) are still filled for the older pages.
  let deptFor: (category: string, chargeItemId: string | null) => string | null = () => null;
  try {
    const { idByCode, deptIdByPrefix } = await loadDeptMaps(db, job.org_id);
    const revByItem = new Map<string, string>(inputs.items.map((it: any) => [it.id, it.revenue_code || ""]));
    deptFor = (category, id) => {
      if (isStructuralCategory(category)) return idByCode["revenue_cycle"] || idByCode["unassigned"] || null;
      const d = (id ? revByItem.get(id) || "" : "").replace(/\D/g, "");
      const r4 = d ? (d.length >= 4 ? d.slice(0, 4) : d.padStart(4, "0")) : "";
      return (r4 && deptIdByPrefix[r4.slice(0, 3)]) || idByCode["unassigned"] || null;
    };
  } catch { /* no legacy departments */ }

  const rows = eng.findings.map((f) => findingRow(f, { jobId: job.id, auditId: job.audit_id, orgId: job.org_id, userId: job.started_by, ownerDepartmentId: deptFor(f.result.category, f.charge_item_id) }));
  const parts = splitRows(rows, cfg.chunkRows, cfg.chunkBytes);
  for (let i = 0; i < parts.length; i++) await putChunk(db, job.id, "final", i, parts[i]);

  const diff = diffRuns(prevRows, rows.map((r) => ({ ...r })));
  const summary: Record<string, number> = {};
  for (const f of eng.findings) summary[f.rule_id] = (summary[f.rule_id] || 0) + 1;
  ctx.progress.findings = { total: rows.length, written: 0 };
  ctx.progress.result = {
    findings: rows.length, tally: eng.tally, keptWork: eng.keptWork, reopenedDone: eng.reopenedDone,
    blocked: eng.blockedRules.map((b) => ({ rule: b.rule, what: b.what, question_id: b.question_id, owner: b.owner })),
    reopened: eng.findings.filter((f) => f.reopenedDone).slice(0, 2000).map((f) => `${f.owner_dept} · ${f.client_issue || f.result.title}${f.charge_code ? ` (CDM ${f.charge_code})` : ""}`),
    summary, previous: prevRows.length,
    diff: diffSummary(diff, job.id),
    level_counts: eng.levels,
    follow_on_counts: eng.followOn,
    prior_levels_from: prior?.from ?? null,
    part2: eng.part2,
  };
  return { stage: "write", cursor: { seq: -1 }, diff };
}

// ── write ──
async function stageWrite(ctx: StepCtx): Promise<StageOut> {
  const { db, job, cfg } = ctx;
  let seq = Number((job.cursor as any).seq ?? -1);
  for (;;) {
    const { data, error } = await db.from("scan_job_chunks").select("seq, payload").eq("job_id", job.id).eq("kind", "final").gt("seq", seq).order("seq").limit(1);
    if (error) throw new Error(error.message);
    const c = ((data as any[]) || [])[0];
    if (!c) break;
    const rows = unpack(c.payload);
    // Upsert on the id generated in the fields stage: a retried step does not duplicate rows.
    // A batch the database cancels on its statement timeout (large evidence payloads, a busy table)
    // is split in half and retried, down to small batches, before the run gives up.
    const save = async (batch0: any[], label: string): Promise<void> => {
      let batch = batch0;
      let { error: insErr } = await db.from("findings").upsert(batch, { onConflict: "id", ignoreDuplicates: true });
      if (insErr && isMissingColumnError(insErr)) {
        // supabase-greg-answers-migration.sql not run yet: save without its columns.
        batch = batch.map((r: any) => { const o = { ...r }; for (const c of GREG_ANSWERS_FINDING_COLS) delete o[c]; return o; });
        ({ error: insErr } = await db.from("findings").upsert(batch, { onConflict: "id", ignoreDuplicates: true }));
        if (!insErr) ctx.progress.warnings = [...new Set([...(ctx.progress.warnings || []), "Run supabase-greg-answers-migration.sql: the not-valued reasons and the HIM secondary owner were not saved"])];
      }
      if (insErr && /statement timeout|canceling statement/i.test(insErr.message || "") && batch0.length > 20) {
        const half = Math.ceil(batch0.length / 2);
        await save(batch0.slice(0, half), label);
        await save(batch0.slice(half), label);
        return;
      }
      if (insErr) throw new Error(`${label} did not save (${insErr.message})`);
    };
    for (let i = 0; i < rows.length; i += cfg.insertBatch) {
      await save(rows.slice(i, i + cfg.insertBatch), `batch ${Math.floor(i / cfg.insertBatch) + 1} of chunk ${Number(c.seq) + 1}`);
    }
    seq = Number(c.seq);
    ctx.progress.findings = { ...(ctx.progress.findings || {}), written: (ctx.progress.findings?.written || 0) + rows.length };
    if (!timeLeft(ctx)) return { stage: "write", cursor: { seq } };
  }
  return { stage: "swap", cursor: {} };
}

// ── swap ──
async function stageSwap(ctx: StepCtx): Promise<StageOut> {
  const { db, job, cfg } = ctx;
  for (;;) {
    const { data, error } = await db.from("findings").select("id").eq("audit_id", job.audit_id).or(`run_id.is.null,run_id.neq.${job.id}`).order("id").limit(1000);
    if (error) throw new Error(error.message);
    const ids = ((data as any[]) || []).map((r) => String(r.id));
    if (!ids.length) return { stage: "finish", cursor: {} };
    for (let i = 0; i < ids.length; i += cfg.deleteBatch) {
      const { error: delErr } = await db.from("findings").delete().in("id", ids.slice(i, i + cfg.deleteBatch));
      if (delErr) throw new Error(delErr.message);
      ctx.progress.deleted = (ctx.progress.deleted || 0) + Math.min(cfg.deleteBatch, ids.length - i);
    }
    if (!timeLeft(ctx)) return { stage: "swap", cursor: {} };
  }
}

// ── finish ──
async function stageFinish(ctx: StepCtx): Promise<StageOut> {
  const { db, job, state } = ctx;
  const res = ctx.progress.result || {};
  const tier = ctx.tier;
  const { count } = await db.from("findings").select("id", { count: "exact", head: true }).eq("audit_id", job.audit_id);
  const total = count || 0;
  const lastRun = {
    at: nowIso(), tier, findings: res.findings ?? total, job_id: job.id, run_id: job.id,
    included: res.tally?.included ?? null, internal_only: res.tally?.internal_only ?? null, excluded: res.tally?.excluded ?? null,
    blocked: (res.blocked || []).length, references: compactVintage(state.ref_vintage),
  };
  await patchAuditMeta(db, job.audit_id, (m) => {
    delete m.scan_started_at;
    delete m.scan_job_id;
    m.blocked_rules = res.blocked || [];
    m.last_run = lastRun;
    m.ref_vintage = state.ref_vintage;
    m.last_diff = res.diff || null;
    m.current_run_id = job.id;
    // Level counts (the next engagement compares against them) and the 42 CFR Part 2 result.
    m.level_counts = res.level_counts || {};
    // CC-10 follow-on counts: two or more earlier periods make the baseline for the next engagement.
    m.follow_on_counts = res.follow_on_counts || {};
    m.level_counts_prior_from = res.prior_levels_from ?? null;
    m.part2 = res.part2 ? { ...res.part2, at: lastRun.at } : { applies: false, redacted: 0, at: lastRun.at };
  }, { total_findings: total });

  // History (append-only).
  {
    const t = res.tally || { included: 0, internal_only: 0, excluded: 0 };
    const blocked: any[] = res.blocked || [];
    const d = res.diff;
    const parts = [`${Number(res.findings || 0).toLocaleString("en-US")} findings: ${t.included.toLocaleString("en-US")} for the client, ${t.internal_only.toLocaleString("en-US")} internal only${t.excluded ? `, ${t.excluded.toLocaleString("en-US")} excluded` : ""}${res.keptWork ? `, ${Number(res.keptWork).toLocaleString("en-US")} kept their status, questions and answers from the previous run` : ""}`];
    if (d && !d.first_run) parts.push(`Compared with the previous run: ${d.new} new, ${d.resolved} resolved, ${d.changed} changed`);
    const detail = `${TIERS[tier].name}. ${parts.join(". ")}. ${blocked.length ? `${blocked.length} rule${blocked.length === 1 ? "" : "s"} blocked, each waiting on a setup answer or a missing file or field (${blocked.map((b) => b.rule).join(", ")}).` : "No rules blocked."}`;
    const { error: evErr } = await db.from("engagement_events").insert({ audit_id: job.audit_id, org_id: job.org_id, actor: job.started_by, action: "Ran analysis", detail });
    if (evErr) console.warn("[scan-job] engagement_events not written:", evErr.message);
    const evs = ((res.reopened || []) as string[]).map((detail) => ({ audit_id: job.audit_id, org_id: job.org_id, actor: job.started_by, action: DONE_STILL_PRESENT, detail }));
    for (let i = 0; i < evs.length; i += 500) {
      const { error: e2 } = await db.from("engagement_events").insert(evs.slice(i, i + 500));
      if (e2) { console.warn("[scan-job] reopened-Done events not written:", e2.message); break; }
    }
  }

  // The "run" snapshot: the state the run was pinned to, plus what it produced.
  const snap = await recordSnapshot("run", { ...state, run: { job_id: job.id, finished_at: lastRun.at, findings: lastRun.findings, tally: res.tally || null, blocked: res.blocked || [], diff: res.diff || null } },
    { db, auditId: job.audit_id, orgId: job.org_id, createdBy: job.started_by });
  if (snap.error) console.warn("[scan-job] run snapshot not saved:", snap.error);
  ctx.progress.snapshot = snap.error ? { error: snap.error } : { id: snap.id, sha256: snap.sha256 };

  await clearChunks(db, job.id);
  return { stage: "done", cursor: {} };
}

// ── Failure ─────────────────────────────────────────────────
/** Delete every finding this job inserted (batched by id). Returns an error message or null. */
export async function rollbackRun(db: any, auditId: string, jobId: string): Promise<string | null> {
  for (let guard = 0; guard < 100_000; guard++) {
    const { data, error } = await db.from("findings").select("id").eq("audit_id", auditId).eq("run_id", jobId).limit(1000);
    if (error) return error.message;
    const ids = ((data as any[]) || []).map((r) => String(r.id));
    if (!ids.length) return null;
    for (let i = 0; i < ids.length; i += 300) {
      const { error: e } = await db.from("findings").delete().in("id", ids.slice(i, i + 300));
      if (e) return e.message;
    }
  }
  return null;
}

export async function failJob(db: any, job: ScanJob, why: string, o: { rollback?: boolean } = {}): Promise<ScanJob | null> {
  let msg = why;
  if (o.rollback) {
    const rb = await rollbackRun(db, job.audit_id, job.id);
    if (rb) msg = `${why} Removing the partly saved rows also failed (${rb}), so the findings list may show duplicates until the next run.`;
  }
  await clearChunks(db, job.id);
  const { data } = await db.from("scan_jobs").update({ status: "failed", error: msg, finished_at: nowIso(), lease_until: null, updated_at: nowIso() }).eq("id", job.id).select(JOB_COLS);
  await patchAuditMeta(db, job.audit_id, (m) => { delete m.scan_job_id; delete m.scan_started_at; });
  const { error: evErr } = await db.from("engagement_events").insert({ audit_id: job.audit_id, org_id: job.org_id, actor: job.started_by, action: "Analysis failed", detail: msg });
  if (evErr) console.warn("[scan-job] engagement_events not written:", evErr.message);
  return ((data as ScanJob[]) || [])[0] || null;
}

// ── Drive in-process ────────────────────────────────────────
/**
 * Step the job until it is done, failed, or `untilMs` has passed (used by
 * POST /api/scan for small inputs and by the harness). Returns the last state.
 */
export async function driveScanJob(db: any, jobId: string, untilMs: number, opts: { budgetMs?: number; maxSteps?: number; onStep?: (r: StepResult) => void } = {}): Promise<StepResult & { steps: number }> {
  let steps = 0;
  let last: StepResult = { job: await getJob(db, jobId), done: false, failed: false };
  while (Date.now() < untilMs && steps < (opts.maxSteps ?? 100_000)) {
    const left = untilMs - Date.now();
    last = await stepScanJob(db, jobId, { budgetMs: Math.max(0, Math.min(opts.budgetMs ?? defaultScanConfig().budgetMs, left - 5_000)) });
    steps++;
    opts.onStep?.(last);
    if (last.done || last.failed || !last.job) break;
    if (last.busy) await new Promise((r) => setTimeout(r, 1000));
  }
  return { ...last, steps };
}

/** The response body the Run step shows when a job finishes. */
export function runResultOf(job: ScanJob | null) {
  const r = job?.progress?.result || {};
  return {
    success: job?.status === "done",
    jobId: job?.id ?? null,
    findingsGenerated: r.findings ?? 0,
    tier: job?.config?.state?.audit?.tier ?? null,
    included: r.tally?.included ?? null,
    internal_only: r.tally?.internal_only ?? null,
    excluded: r.tally?.excluded ?? null,
    blocked: (r.blocked || []).length,
    blockedRules: r.blocked || [],
    keptWork: r.keptWork ?? 0,
    reopenedDone: r.reopenedDone ?? 0,
    diff: r.diff ?? null,
    summary: r.summary ?? {},
  };
}
