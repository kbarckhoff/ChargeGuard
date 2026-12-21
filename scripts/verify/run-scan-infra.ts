/* Scan infrastructure harness (background scan jobs, evidence, reference pinning,
 * engagement snapshots, re-run comparison, legacy clean-up).
 *
 * Runs the REAL job runner (src/lib/scan-jobs.ts) against an in-memory stand-in
 * for the Supabase query builder, loaded with the golden test files, and proves:
 *   - a heavily chunked run (tiny pages / chunks / batches, one unit of work per
 *     step) writes exactly the findings of a single-pass runEngine() run, and of
 *     a one-step job run
 *   - evidence, authority and pinned reference vintages on every finding
 *   - a reference refresh mid-run stops the job and leaves the previous findings
 *   - an insert failure rolls back and leaves the previous findings
 *   - the re-run comparison (new / resolved / changed) on the "after fixes" CDM
 *   - one active job per engagement; one step at a time
 *   - snapshots hash and verify; the scan no longer writes legacy fields
 *
 * Compile: node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 * Run:     cd .verify-dist && node -r ./_alias.js scripts/verify/run-scan-infra.js
 */
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { runEngine, RULE_FAMILIES, EVIDENCE_MAX_REFS, type EngineInputs } from "@/lib/scan-engine";
import { startScanJob, stepScanJob, driveScanJob, engineOptionsFrom, getJob, runResultOf, SOURCES, type ScanConfig } from "@/lib/scan-jobs";
import { captureEngagementState, snapshotHash, verifySnapshot, canonicalJson, compactVintage } from "@/lib/engagement-snapshot";
import { diffRuns, diffPage } from "@/lib/run-diff";
import { indexPrevious, carryKey } from "@/lib/finding-carry";
import { loadRelevantPtp } from "@/lib/ncci";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { gregRefFor, engineRuleRunsInTier } from "@/lib/greg-model";
import { GOLDEN, loadInputs, papaRows } from "./golden-load";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => {
  if (cond) { pass++; if (process.env.VERBOSE) console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 700) : ""}`); }
};

// ── In-memory stand-in for the supabase-js query builder ─────────────────────
type Row = Record<string, any>;
interface Fault { table: string; op: string; when: (rows: Row[], n: number) => boolean; message: string }
class FakeDb {
  tables: Record<string, Row[]> = {};
  faults: Fault[] = [];
  calls: Record<string, number> = {};
  known: Set<string>;
  constructor(known: string[]) { this.known = new Set(known); for (const t of known) this.tables[t] = []; }
  from(table: string) { return new Q(this, table); }
}
const cmp = (a: any, b: any) => (a == null && b == null ? 0 : a == null ? -1 : b == null ? 1 : a < b ? -1 : a > b ? 1 : 0);
class Q {
  private mode: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  private returning = false;
  private head = false; private count = false;
  private filters: ((r: Row) => boolean)[] = [];
  private orders: [string, boolean][] = [];
  private lim: number | null = null; private rng: [number, number] | null = null;
  private payload: any; private upOpts: any;
  private single: "one" | "maybe" | null = null;
  constructor(private db: FakeDb, private table: string) {}
  select(_cols?: string, o?: { count?: string; head?: boolean }) { if (this.mode === "select") { if (o?.count) this.count = true; if (o?.head) this.head = true; } else this.returning = true; return this; }
  insert(rows: any) { this.mode = "insert"; this.payload = Array.isArray(rows) ? rows : [rows]; return this; }
  upsert(rows: any, o?: any) { this.mode = "upsert"; this.payload = Array.isArray(rows) ? rows : [rows]; this.upOpts = o || {}; return this; }
  update(patch: any) { this.mode = "update"; this.payload = patch; return this; }
  delete() { this.mode = "delete"; return this; }
  eq(c: string, v: any) { this.filters.push((r) => r[c] === v); return this; }
  neq(c: string, v: any) { this.filters.push((r) => r[c] != null && r[c] !== v); return this; }
  gt(c: string, v: any) { this.filters.push((r) => r[c] != null && r[c] > v); return this; }
  lt(c: string, v: any) { this.filters.push((r) => r[c] != null && r[c] < v); return this; }
  in(c: string, vs: any[]) { const s = new Set(vs); this.filters.push((r) => s.has(r[c])); return this; }
  is(c: string, v: any) { this.filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return this; }
  or(expr: string) {
    const parts = expr.split(",").map((p) => { const [c, op, ...rest] = p.split("."); return { c, op, v: rest.join(".") }; });
    this.filters.push((r) => parts.some(({ c, op, v }) => op === "is" ? (v === "null" ? r[c] == null : String(r[c]) === v)
      : op === "neq" ? r[c] != null && String(r[c]) !== v : op === "eq" ? String(r[c]) === v
      : op === "lt" ? r[c] != null && String(r[c]) < v : op === "gt" ? r[c] != null && String(r[c]) > v : false));
    return this;
  }
  order(c: string, o?: { ascending?: boolean }) { this.orders.push([c, o?.ascending !== false]); return this; }
  limit(n: number) { this.lim = n; return this; }
  range(a: number, b: number) { this.rng = [a, b]; return this; }
  maybeSingle() { this.single = "maybe"; return this.exec(); }
  then(res: any, rej: any) { return this.exec().then(res, rej); }
  private fault(op: string, rows: Row[]) {
    const k = `${this.table}:${op}`; this.db.calls[k] = (this.db.calls[k] || 0) + 1;
    const f = this.db.faults.find((x) => x.table === this.table && x.op === op && x.when(rows, this.db.calls[k]));
    return f ? { data: null, error: { message: f.message, code: "XX000" } } : null;
  }
  private async exec(): Promise<any> {
    if (!this.db.known.has(this.table)) return { data: null, error: { code: "42P01", message: `relation "${this.table}" does not exist` }, count: null };
    const T = this.db.tables[this.table];
    const match = (r: Row) => this.filters.every((f) => f(r));
    const clone = (x: any) => JSON.parse(JSON.stringify(x));
    if (this.mode === "select") {
      let rows = T.filter(match);
      if (this.orders.length) rows = [...rows].sort((a, b) => { for (const [c, asc] of this.orders) { const d = cmp(a[c], b[c]); if (d) return asc ? d : -d; } return 0; });
      if (this.rng) rows = rows.slice(this.rng[0], this.rng[1] + 1);
      if (this.lim != null) rows = rows.slice(0, this.lim);
      if (this.head) return { data: null, error: null, count: T.filter(match).length };
      const data = clone(rows);
      if (this.single) return { data: data[0] ?? null, error: null };
      return { data, error: null, count: this.count ? T.filter(match).length : null };
    }
    if (this.mode === "insert" || this.mode === "upsert") {
      const f = this.fault(this.mode, this.payload); if (f) return f;
      const out: Row[] = [];
      for (const r0 of this.payload) {
        const r = { ...clone(r0) };
        if (!r.id && this.table !== "scan_job_chunks") r.id = randomUUID();
        if (this.table === "scan_jobs") {
          r.status = r.status || "queued"; r.step_count = r.step_count ?? 0; r.lease_until = r.lease_until ?? null; r.finished_at = r.finished_at ?? null; r.error = r.error ?? null; r.diff = r.diff ?? null;
          if (["queued", "running"].includes(r.status) && T.some((x) => x.audit_id === r.audit_id && ["queued", "running"].includes(x.status)))
            return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint uq_scan_jobs_one_active" } };
        }
        if (this.table === "engagement_snapshots") r.created_at = r.created_at || new Date().toISOString();
        const keyCols = this.mode === "upsert" ? String(this.upOpts.onConflict || "id").split(",").map((s) => s.trim()) : ["id"];
        const i = T.findIndex((x) => keyCols.every((c) => x[c] === r[c]) && keyCols.every((c) => r[c] != null));
        if (i >= 0) {
          if (this.mode === "insert") return { data: null, error: { code: "23505", message: "duplicate key" } };
          if (this.upOpts.ignoreDuplicates) continue;
          T[i] = { ...T[i], ...r }; out.push(T[i]); continue;
        }
        T.push(r); out.push(r);
      }
      return { data: this.returning ? clone(out) : null, error: null };
    }
    if (this.mode === "update") {
      if (this.table === "engagement_snapshots") return { data: null, error: { message: "engagement_snapshots is append-only" } };
      const rows = T.filter(match);
      const f = this.fault("update", rows); if (f) return f;
      for (const r of rows) Object.assign(r, clone(this.payload));
      return { data: this.returning ? clone(rows) : null, error: null };
    }
    // delete
    if (this.table === "engagement_snapshots") return { data: null, error: { message: "engagement_snapshots is append-only" } };
    const rows = T.filter(match);
    const f = this.fault("delete", rows); if (f) return f;
    this.db.tables[this.table] = T.filter((r) => !match(r));
    return { data: null, error: null };
  }
}

const TABLES = ["audits", "organizations", "charge_items", "charge_usage", "charge_formulary", "claim_lines", "claims_extract", "item_master", "peer_prices",
  "ncci_ptp", "cms_reference_sources", "rule_sources", "findings", "scan_jobs", "scan_job_chunks", "engagement_events", "engagement_snapshots", "departments", "revenue_code_departments"];
const AUDIT = "00000000-0000-4000-8000-0000000000a1", ORG = "00000000-0000-4000-8000-0000000000o1", USER = "00000000-0000-4000-8000-0000000000u1";
const ALL_FACTS = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the golden test"]));
const pad = (n: number, w = 6) => String(n).padStart(w, "0");

/** Put the golden inputs in the fake database, with ids that sort in file order. */
function seed(db: FakeDb, inputs: EngineInputs, tier: string, prefix = "") {
  const T = db.tables;
  T.audits = [{ id: AUDIT, org_id: ORG, status: "in_progress", tier, facility_type: "short_term_acute", engagement_label: "Phase 0", disabled_rules: [], metadata: { setup_facts: ALL_FACTS, review_period: "2026-10-01" } }];
  T.organizations = [{ id: ORG, settings: {} }];
  const withIds = (rows: any[], p: string) => rows.map((r, i) => ({ ...r, id: r.id && !prefix ? r.id : `${prefix}${p}_${pad(i + 1)}`, audit_id: AUDIT, org_id: ORG }));
  T.charge_items = withIds(inputs.items, "cdm");
  T.charge_usage = withIds([...inputs.usageByCode.values()], "ru");
  T.charge_formulary = withIds([...inputs.formularyByCode.values()], "fm");
  T.claims_extract = withIds(inputs.claimsExtract, "cl");
  T.claim_lines = [];
  T.item_master = withIds(inputs.itemMaster, "im");
  T.peer_prices = withIds(inputs.peerRows, "pp");
  const ptp = fs.existsSync(path.join(GOLDEN, "reference_fixtures/ncci_ptp_fixture.csv")) ? papaRows(fs.readFileSync(path.join(GOLDEN, "reference_fixtures/ncci_ptp_fixture.csv"), "utf8")) : [];
  T.ncci_ptp = ptp;
  T.cms_reference_sources = [{ key: "addendum_b", vintage: "2026 October", last_refreshed: "2026-10-02T00:00:00Z" }, { key: "ncci_ptp", vintage: "2026 Q4", last_refreshed: "2026-10-03T00:00:00Z" }];
}

/** Single-pass inputs read back from the fake tables (same rows, same ids, same order). */
async function inputsFromDb(db: FakeDb): Promise<EngineInputs> {
  const T = db.tables;
  const byCode = (rows: any[]) => { const m = new Map<string, any>(); for (const r of rows) if (r.charge_code) m.set(String(r.charge_code), r); return m; };
  const sorted = (rows: any[]) => [...rows].sort((a, b) => cmp(a.id, b.id));
  const claims = sorted(T.claims_extract);
  const codes = new Set<string>(); for (const r of claims) if (r.hcpcs) codes.add(String(r.hcpcs));
  return {
    items: sorted(T.charge_items), usageByCode: byCode(sorted(T.charge_usage)), formularyByCode: byCode(sorted(T.charge_formulary)),
    claimLines: sorted(T.claim_lines), claimsExtract: claims, itemMaster: sorted(T.item_master), peerRows: sorted(T.peer_prices),
    ptpMap: claims.length ? await loadRelevantPtp(db, codes) : new Map(),
  };
}

// Compare on everything except the ids the run generates.
const SKIP = new Set(["id", "run_id", "created_by", "owner_department_id", "audit_id", "org_id"]);
// (pinned_at differs between two separate captures; the vintages themselves are compared)
const proj = (r: Row) => { const o: Row = {}; for (const k of Object.keys(r).sort()) if (!SKIP.has(k)) o[k] = k === "ref_vintage" && r[k] ? { ...r[k], pinned_at: null } : r[k]; return canonicalJson(o); };
const rowsOfEngine = (out: ReturnType<typeof runEngine>) => out.findings.map((f) => proj({
  charge_item_id: f.charge_item_id, title: f.result.title, description: f.result.description || "", severity: f.result.severity, status: "open", category: f.result.category,
  financial_impact: f.result.financial_impact || null, recommendation: f.result.recommendation,
  rule_id: f.rule_id, charge_code: f.charge_code, report_tab: f.report_tab, owner_dept: f.owner_dept, level: f.level, client_status: f.client_status,
  exclude_reason: f.exclude_reason, exclude_note: f.exclude_note, gross_scope: f.gross_scope, net_realizable: f.net_realizable, confidence: f.confidence, cadence: f.cadence,
  line_tied: f.line_tied, basis: f.basis, client_issue: f.client_issue, client_change: f.client_change, question: f.question ?? null, question_level: f.question_level ?? null,
  suggested_answerer: f.suggested_answerer ?? null, answer: f.answer ?? null, hospital_note: f.hospital_note ?? null,
  source_lines: f.source_lines, authority: f.authority, ref_vintage: f.ref_vintage, part2_redacted: f.part2_redacted,
  value_note: f.value_note ?? null, secondary_dept: f.secondary_dept ?? null, gross_by_payer: f.gross_by_payer ?? null, register_id: f.register_id ?? null, threshold_used: f.threshold_used ?? null, dollar_basis: f.dollar_basis ?? null,
})).sort();
const rowsOfDb = (db: FakeDb) => db.tables.findings.map(proj).sort();
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const firstDiff = (a: string[], b: string[]) => {
  const sb = new Set(b); const sa = new Set(a);
  const oa = a.filter((x) => !sb.has(x)), ob = b.filter((x) => !sa.has(x));
  if (!oa.length || !ob.length) return { onlyA: oa.length, onlyB: ob.length, sizes: [a.length, b.length] };
  const x = JSON.parse(oa[0]); const y = JSON.parse(ob.find((r) => JSON.parse(r).title === x.title) || ob[0]);
  const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => canonicalJson(x[k]) !== canonicalJson(y[k]));
  return { onlyA: oa.length, onlyB: ob.length, title: x.title, differ: keys.map((k) => [k, x[k], y[k]]) };
};

const CHUNKY: Partial<ScanConfig> = { pageRows: 97, chunkRows: 250, chunkBytes: 60_000, insertBatch: 37, deleteBatch: 23, budgetMs: 0 };
const ONE_STEP: Partial<ScanConfig> = { pageRows: 1000, chunkRows: 1_000_000, chunkBytes: 1e12, insertBatch: 5000, deleteBatch: 5000, budgetMs: 1e9 };

async function runJob(db: FakeDb, cfg: Partial<ScanConfig>) {
  const s = await startScanJob(db, { auditId: AUDIT, orgId: ORG, userId: USER, config: cfg });
  if (!s.ok) throw new Error(`start failed: ${(s as any).error}`);
  const stages = new Set<string>();
  const chunkCounts: Record<string, number> = {};
  const out = await driveScanJob(db, s.job.id, Date.now() + 600_000, {
    budgetMs: cfg.budgetMs, onStep: (r) => {
      if (r.job) stages.add(r.job.stage);
      for (const c of db.tables.scan_job_chunks) chunkCounts[c.kind] = Math.max(chunkCounts[c.kind] || 0, db.tables.scan_job_chunks.filter((x) => x.kind === c.kind).length);
    },
  });
  return { ...out, jobId: s.job.id, stages, chunkCounts };
}

(async () => {
  const golden = await loadInputs({ cdm: "01_charge_master.csv" });
  const EXP = JSON.parse(fs.readFileSync(path.join(GOLDEN, "expected.json"), "utf8"));

  // ── (1) Chunked job == single pass ──
  console.log("\n(1) Chunked background job vs single pass (golden full / short-term acute / answered)");
  const db = new FakeDb(TABLES);
  seed(db, golden, "full");
  const state = await captureEngagementState(db, { auditId: AUDIT, orgId: ORG });
  const single = runEngine(await inputsFromDb(db), engineOptionsFrom(state));
  const chunked = await runJob(db, CHUNKY);
  check("chunked job finished", chunked.done && !chunked.failed, chunked.job?.error);
  console.log(`  chunked job: ${chunked.steps} steps, staged chunks ${JSON.stringify(chunked.chunkCounts)}`);
  check("chunked job took many steps (one unit of work per step)", chunked.steps > 40, chunked.steps);
  check("every stage ran", ["load", "cdm_rules", "claims_rules", "fields", "write", "swap", "finish"].every((s) => chunked.stages.has(s) || s === "load"), [...chunked.stages]);
  check("inputs were staged in several chunks", (chunked.chunkCounts["in:claims_extract"] || 0) >= 4 && (chunked.chunkCounts["final"] || 0) >= 3, chunked.chunkCounts);
  const a = rowsOfEngine(single), b = rowsOfDb(db);
  check(`chunked findings identical to single pass (${a.length} findings, every column)`, sameSet(a, b), firstDiff(a, b));
  const byRule: Record<string, number> = {};
  for (const f of db.tables.findings) byRule[f.rule_id] = (byRule[f.rule_id] || 0) + 1;
  const expCounts = Object.fromEntries(Object.entries(EXP.full_baseline).map(([k, v]: any) => [k, v.count]));
  check("rule counts match the reviewed golden baseline (expected.json)", canonicalJson(byRule) === canonicalJson(expCounts), Object.keys({ ...byRule, ...expCounts }).filter((k) => byRule[k] !== expCounts[k]));
  check("staging cleared when the job finished", db.tables.scan_job_chunks.length === 0, db.tables.scan_job_chunks.length);
  const job1 = (await getJob(db, chunked.jobId))!;
  check("job is done at 100%", job1.status === "done" && job1.progress.pct === 100 && !!job1.finished_at);
  const run1Rows = db.tables.findings.map((r) => ({ ...r }));

  // the same job in one step gives the same rows
  {
    const db2 = new FakeDb(TABLES); seed(db2, golden, "full");
    const one = await runJob(db2, ONE_STEP);
    check("one-step job finished in very few steps", one.done && one.steps <= 8, one.steps);
    check("one-step job == chunked job (every column)", sameSet(rowsOfDb(db2), b), firstDiff(rowsOfDb(db2), b));
  }

  // ── (2) Evidence, authority, pinned vintages ──
  console.log("\n(2) Evidence, authority and reference vintages");
  {
    const F = db.tables.findings;
    const pinned = compactVintage(job1.config.state.ref_vintage);
    check("every finding has source_lines with refs <= 25 and total >= refs", F.every((f) => f.source_lines && f.source_lines.refs.length <= EVIDENCE_MAX_REFS && f.source_lines.total >= f.source_lines.refs.length));
    // Claims rules that report the claim lines that failed carry those lines only (no CDM ref).
    check("line-tied findings point at their CDM line first", F.filter((f) => f.line_tied && !/failed the check/.test(f.source_lines?.basis || "")).every((f) => f.source_lines.refs[0]?.src === "cdm" && f.source_lines.refs[0]?.id === f.charge_item_id && f.source_lines.refs[0]?.charge_code === f.charge_code));
    const den = F.filter((f) => /^DEN\./.test(f.rule_id));
    const claimsById = new Map(db.tables.claims_extract.map((c) => [c.id, c]));
    check("denial evidence = claim lines with that CARC on the anchor code", den.length > 0 && den.every((f) => { const carc = f.rule_id.slice(4); const refs = f.source_lines.refs.filter((r: any) => r.src === "claims"); return refs.length > 0 && refs.every((r: any) => String(claimsById.get(r.id)?.denial_code || "").replace(/\D/g, "").replace(/^0+/, "") === carc); }), den.slice(0, 2).map((f) => f.source_lines));
    const denCount = den.every((f) => { const m = /on (\d+) claim/.exec(f.description || ""); return !m || Number(m[1]) === f.source_lines.total - 1; });
    check("denial evidence count matches the rule's own claim count", denCount, den.map((f) => [f.rule_id, f.description.slice(0, 60), f.source_lines.total]).slice(0, 3));
    check("claims-rule findings carry claim-line refs", F.filter((f) => /^(CC|CC\d+|NCCI)\./.test(f.rule_id) && f.line_tied).every((f) => f.source_lines.refs.some((r: any) => r.src === "claims")));
    check("R&U evidence on reference-rule findings when the charge code has usage", F.filter((f) => f.rule_id === "12").every((f) => f.source_lines.refs.some((r: any) => r.src === "ru")));
    check("big claim sets are capped at 25 refs with the full total kept", F.some((f) => f.source_lines.total > EVIDENCE_MAX_REFS) ? F.filter((f) => f.source_lines.total > EVIDENCE_MAX_REFS).every((f) => f.source_lines.refs.length === EVIDENCE_MAX_REFS) : true);
    check("authority set for NCCI, denial, price transparency and deleted-code rules", F.filter((f) => /^(NCCI\.|DEN\.|PT\.|12$)/.test(f.rule_id)).every((f) => !!f.authority));
    check("every finding stores the vintages pinned at job start", F.every((f) => canonicalJson(f.ref_vintage) === canonicalJson(pinned)) && pinned.addendum_b === "2026 October");
    check("engagement metadata holds the pinned vintages", canonicalJson(db.tables.audits[0].metadata.ref_vintage) === canonicalJson(job1.config.state.ref_vintage));
    check("last_run on the engagement points at the job", db.tables.audits[0].metadata.last_run?.job_id === chunked.jobId && db.tables.audits[0].total_findings === F.length);
    // Wave 3: level counts and the 42 CFR Part 2 result are kept on the engagement.
    const md = db.tables.audits[0].metadata;
    check("audits.metadata.level_counts = the engine's level counts", canonicalJson(md.level_counts) === canonicalJson(single.levels) && Object.keys(md.level_counts || {}).length > 0, md.level_counts);
    check("audits.metadata.part2 = the engine's Part 2 result", md.part2?.applies === single.part2.applies && md.part2?.redacted === single.part2.redacted && !!md.part2?.at, md.part2);
    check("every saved finding carries part2_redacted", F.every((f) => typeof f.part2_redacted === "boolean") && F.filter((f) => f.part2_redacted).length === single.part2.redacted);
    // The next engagement compares its levels against these counts (carried_from wins).
    {
      const PRIOR = "00000000-0000-4000-8000-0000000000a0";
      const prior: Record<string, Record<string, number>> = JSON.parse(JSON.stringify(single.levels));
      for (const k of Object.keys(prior)) for (const c of Object.keys(prior[k])) prior[k][c] = prior[k][c] * 3 + 7;   // a different mix
      const db4 = new FakeDb(TABLES); seed(db4, golden, "full");
      db4.tables.audits[0].metadata.carried_from = PRIOR;
      db4.tables.audits[0].created_at = "2026-11-01T00:00:00Z";
      db4.tables.audits.push({ id: PRIOR, org_id: ORG, status: "completed", tier: "full", created_at: "2026-08-01T00:00:00Z", metadata: { level_counts: prior } });
      const st4 = await captureEngagementState(db4, { auditId: AUDIT, orgId: ORG });
      const withPrior = runEngine(await inputsFromDb(db4), { ...engineOptionsFrom(st4), priorLevels: prior });
      const r4 = await runJob(db4, ONE_STEP);
      const j4 = (await getJob(db4, r4.jobId))!;
      check("prior engagement's level counts passed to the engine (carried_from)", r4.done && j4.progress.result?.prior_levels_from === PRIOR && db4.tables.audits[0].metadata.level_counts_prior_from === PRIOR, j4.progress.result?.prior_levels_from);
      check("job with prior levels == single pass with the same prior levels", sameSet(rowsOfEngine(withPrior), rowsOfDb(db4)), firstDiff(rowsOfEngine(withPrior), rowsOfDb(db4)));
      check("prior levels change the level findings (the comparison is live)", canonicalJson(withPrior.findings.filter((f) => /^X\d/.test(f.rule_id)).map((f) => f.result.description)) !== canonicalJson(single.findings.filter((f) => /^X\d/.test(f.rule_id)).map((f) => f.result.description)));
      // Without carried_from: the most recent earlier engagement with counts; later ones are ignored.
      const db5 = new FakeDb(TABLES); seed(db5, golden, "full");
      db5.tables.audits[0].created_at = "2026-11-01T00:00:00Z";
      db5.tables.audits.push({ id: PRIOR, org_id: ORG, created_at: "2026-08-01T00:00:00Z", metadata: { level_counts: prior } });
      db5.tables.audits.push({ id: "00000000-0000-4000-8000-0000000000a9", org_id: ORG, created_at: "2026-12-01T00:00:00Z", metadata: { level_counts: prior } });
      db5.tables.audits.push({ id: "00000000-0000-4000-8000-0000000000a8", org_id: "other-org", created_at: "2026-10-01T00:00:00Z", metadata: { level_counts: prior } });
      const r5 = await runJob(db5, ONE_STEP);
      check("no carried_from: newest earlier engagement of the same client", (await getJob(db5, r5.jobId))!.progress.result?.prior_levels_from === PRIOR);
      const db6 = new FakeDb(TABLES); seed(db6, golden, "full");
      const r6 = await runJob(db6, ONE_STEP);
      check("first engagement: no prior levels", (await getJob(db6, r6.jobId))!.progress.result?.prior_levels_from === null && sameSet(rowsOfDb(db6), a));
    }
    // Rule library source wins over the default authority
    const db3 = new FakeDb(TABLES); seed(db3, golden, "full");
    db3.tables.rule_sources = [{ rule_id: "NCCI.mue", status: "validated", source: "CMS NCCI MUE file", version_checked: "2026 Q4" }];
    await runJob(db3, ONE_STEP);
    const mue = db3.tables.findings.filter((f) => f.rule_id === "NCCI.mue");
    check("Rule library source (with version) is the authority when recorded", mue.length > 0 && mue.every((f) => f.authority === "CMS NCCI MUE file (2026 Q4)"), mue.map((f) => f.authority));
    check("Rule library present: unvalidated rules become internal only", db3.tables.findings.filter((f) => f.rule_id !== "NCCI.mue").every((f) => f.client_status === "internal_only" || f.client_status === "excluded"));

    // Expert answers (Dec 2026). CC-10: counts kept on the engagement; two earlier periods make the baseline.
    check("audits.metadata.follow_on_counts = the engine's CC-10 counts", canonicalJson(md.follow_on_counts) === canonicalJson(single.followOn) && Object.keys(md.follow_on_counts || {}).length > 0, md.follow_on_counts);
    check("no baseline: CC-10 is on the engagement's blocked rules (baseline needed), no CC-10 finding saved", (md.blocked_rules || []).some((x: any) => x.rule === "CC-10" && /baseline needed/.test(x.what)) && !db.tables.findings.some((f) => /^CC10\./.test(f.rule_id)));
    {
      const db7 = new FakeDb(TABLES); seed(db7, golden, "full");
      db7.tables.audits[0].created_at = "2026-11-01T00:00:00Z";
      db7.tables.audits.push({ id: "00000000-0000-4000-8000-0000000000b1", org_id: ORG, created_at: "2026-05-01T00:00:00Z", metadata: { follow_on_counts: { fluid: { n: 10, hit: 9 } } } });
      db7.tables.audits.push({ id: "00000000-0000-4000-8000-0000000000b2", org_id: ORG, created_at: "2026-08-01T00:00:00Z", metadata: { follow_on_counts: { fluid: { n: 10, hit: 8 } } } });
      db7.tables.audits.push({ id: "00000000-0000-4000-8000-0000000000b3", org_id: "other-org", created_at: "2026-08-01T00:00:00Z", metadata: { follow_on_counts: { fluid: { n: 10, hit: 0 } } } });
      await runJob(db7, ONE_STEP);
      const cc = db7.tables.findings.filter((f) => f.rule_id === "CC10.fluid");
      check("two earlier periods of the same client: the job builds the baseline (85%) and CC-10 fires as a rate gap", cc.length === 1 && /Expected rate 85%/.test(cc[0].description) && cc[0].level === "none", cc.map((f) => f.description));
      const db7b = new FakeDb(TABLES); seed(db7b, golden, "full");
      db7b.tables.audits[0].created_at = "2026-11-01T00:00:00Z";
      db7b.tables.audits.push({ id: "00000000-0000-4000-8000-0000000000b1", org_id: ORG, created_at: "2026-05-01T00:00:00Z", metadata: { follow_on_counts: { fluid: { n: 10, hit: 9 } } } });
      await runJob(db7b, ONE_STEP);
      check("one earlier period is not a baseline: CC-10 stays blocked", !db7b.tables.findings.some((f) => /^CC10\./.test(f.rule_id)) && (db7b.tables.audits[0].metadata.blocked_rules || []).some((x: any) => x.rule === "CC-10"));
    }
    // Rule library confidence / cadence overrides reach the saved findings (override > default).
    {
      const db8 = new FakeDb(TABLES); seed(db8, golden, "full");
      db8.tables.rule_sources = [{ rule_id: "#22", status: "validated", source: "CMS", version_checked: null, confidence: "Low", cadence: "recurring" }];
      const r8 = await runJob(db8, ONE_STEP);
      const zp = db8.tables.findings.filter((f) => f.rule_id === "6.5");
      check("Rule library override: zero price saved as Low / recurring (default High / one-time), validated so client-facing", zp.length > 0 && zp.every((f) => f.confidence === "Low" && f.cadence === "recurring" && f.client_status === "included" && !!f.value_note), zp.map((f) => [f.confidence, f.cadence, f.client_status]));
      const j8 = (await getJob(db8, r8.jobId))!;
      check("the run snapshot pins the override", (j8.config.state.rule_validation || []).some((x: any) => x.rule_id === "#22" && x.confidence === "Low" && x.cadence === "recurring"));
      check("other rules keep their defaults", db8.tables.findings.filter((f) => f.rule_id === "12").every((f) => f.confidence === "High" && f.cadence === "one_time"));
    }
  }

  // ── (3) Legacy workflow removed from the scan ──
  console.log("\n(3) Legacy clean-up");
  {
    const F = db.tables.findings;
    check("status is always 'open'", F.every((f) => f.status === "open"));
    check("no tier / phase / exception carry / lagging-EHR fields written", F.every((f) => !("tier" in f) && !("phase_id" in f) && !("is_carried" in f) && !("ehr_lagging" in f) && !("resolution_note" in f)));
    const src = ["src/lib/scan-jobs.ts", "src/lib/scan-engine.ts", "src/app/api/scan/route.ts"].map((p) => fs.readFileSync(path.join(__dirname, "../../../", p), "utf8").replace(/^\s*\/\/.*$/gm, "")).join("\n");
    check("scan code reads no finding_exceptions / cdm_change_log / audit_phases and has no tierFor / ruleToPhase", !/finding_exceptions|cdm_change_log|audit_phases|tierFor|ruleToPhase|legacyInsert/.test(src));
    check("the pre-job scan route (with the pre-migration insert fallback) is gone", !fs.existsSync(path.join(__dirname, "../../../src/app/api/scan/scan-route-v2.ts")));
    const dbm = new FakeDb(TABLES.filter((t) => t !== "scan_jobs")); seed(dbm, golden, "full");
    const s = await startScanJob(dbm, { auditId: AUDIT, orgId: ORG, userId: USER });
    check("missing migration fails clearly (no fallback insert)", !s.ok && (s as any).status === 503 && /supabase-scan-infra-migration\.sql/.test((s as any).error), s);
  }

  // ── (4) Re-run on the after-fixes CDM: carry, swap, comparison ──
  console.log("\n(4) Re-run comparison (after-fixes CDM)");
  {
    // client work on run 1
    const setWork = (rule: string, code: string | null, w: Row) => { const f = db.tables.findings.find((x) => x.rule_id === rule && (code === null ? !x.charge_code : x.charge_code === code)); if (f) Object.assign(f, w); return !!f; };
    check("run-1 findings to work on exist", setWork("DEN.97", "26096375", { client_status: "answered", question: "Why denied?", answer: "Payer bundles it" })
      && setWork("637", "63700200", { client_status: "wont_change", hospital_note: "Policy keeps this line" }) && setWork("INF", "63602250", { client_status: "done" }));
    const prevDb = db.tables.findings.map((r) => ({ ...r }));
    const after = await loadInputs({ cdm: "01b_charge_master_after_fixes.csv" });
    db.tables.charge_items = after.items.map((r, i) => ({ ...r, id: `re_cdm_${pad(i + 1)}`, audit_id: AUDIT, org_id: ORG }));   // re-import: new row ids
    const st2 = await captureEngagementState(db, { auditId: AUDIT, orgId: ORG });
    const exp2 = runEngine(await inputsFromDb(db), { ...engineOptionsFrom(st2), prevByKey: indexPrevious(prevDb as any) });
    const r2 = await runJob(db, CHUNKY);
    check("re-run finished", r2.done, r2.job?.error);
    const a2 = rowsOfEngine(exp2), b2 = rowsOfDb(db);
    check(`re-run (chunked) identical to single pass with carry (${a2.length} findings)`, sameSet(a2, b2), firstDiff(a2, b2));
    check("swap removed every previous row (all rows from the new run)", db.tables.findings.every((f) => f.run_id === r2.jobId));
    const g = (rule: string, code: string) => db.tables.findings.find((f) => f.rule_id === rule && f.charge_code === code);
    check("carry: answered + answer kept", g("DEN.97", "26096375")?.client_status === "answered" && g("DEN.97", "26096375")?.answer === "Payer bundles it");
    check("carry: Done finding still found comes back included", g("INF", "63602250")?.client_status === "included");
    const job2 = (await getJob(db, r2.jobId))!;
    const d = job2.diff!;
    const ref = diffRuns(prevDb, db.tables.findings);
    check("job diff counts = independent diff of the two runs", canonicalJson(d.counts) === canonicalJson(ref.counts), [d.counts, ref.counts]);
    for (const fx of EXP.after_fixes.fixed as { code: string; rule: string }[]) check(`fixed ${fx.rule} on ${fx.code} is listed as resolved`, d.resolved.some((e) => e.rule_id === fx.rule && e.charge_code === fx.code));
    check("reopened Done finding is listed as changed (status)", d.changed.some((e) => e.rule_id === "INF" && e.charge_code === "63602250" && e.changes!.includes("status")));
    check("unchanged findings are neither new nor changed", d.counts.unchanged > 0 && d.counts.new + d.counts.changed + d.counts.unchanged === new Set(db.tables.findings.map((f) => carryKey(f))).size);
    const meta = db.tables.audits[0].metadata.last_diff;
    check("audits.metadata.last_diff = {new, resolved, changed, at}", meta && meta.new === d.counts.new && meta.resolved === d.counts.resolved && meta.changed === d.counts.changed && !!meta.at && meta.job_id === r2.jobId, meta);
    const pg = diffPage(d, "resolved", 2, 2);
    check("diff pages", pg.items.length === Math.min(2, Math.max(0, d.resolved.length - 2)) && pg.total === d.counts.resolved);
    check("first run reports first_run (no comparison)", job1.diff!.first_run === true);
    check("history: 'Ran analysis' notes the comparison", db.tables.engagement_events.some((e) => e.action === "Ran analysis" && /Compared with the previous run/.test(e.detail)));
    check("history: reopened Done finding noted", db.tables.engagement_events.some((e) => /Still present after the hospital marked it Done/.test(e.action)));
  }

  // ── (5) Failures leave the previous findings in place ──
  console.log("\n(5) Failure paths");
  {
    const before = rowsOfDb(db);
    db.faults.push({ table: "findings", op: "upsert", when: (_r, n) => n === 3, message: "simulated insert failure" });
    db.calls = {};
    const r3 = await runJob(db, CHUNKY);
    db.faults = [];
    check("insert failure fails the job with a clear message", r3.failed && /could not save its findings/.test(r3.job?.error || "") && /previous findings are still in place/.test(r3.job?.error || ""), r3.job?.error);
    check("insert failure: partly saved rows rolled back, previous findings unchanged", sameSet(rowsOfDb(db), before) && !db.tables.findings.some((f) => f.run_id === r3.jobId));
    check("insert failure: staging cleared, history notes it", !db.tables.scan_job_chunks.some((c) => c.job_id === r3.jobId) && db.tables.engagement_events.some((e) => e.action === "Analysis failed"));

    // reference refresh mid-run
    const s = await startScanJob(db, { auditId: AUDIT, orgId: ORG, userId: USER, config: CHUNKY });
    if (!s.ok) throw new Error((s as any).error);
    let st: any = null;
    for (let i = 0; i < 500; i++) { st = await stepScanJob(db, s.job.id, { budgetMs: 0 }); if (st.job?.stage !== "load") break; }
    db.tables.cms_reference_sources[0] = { ...db.tables.cms_reference_sources[0], vintage: "2027 January", last_refreshed: "2027-01-02T00:00:00Z" };
    st = await stepScanJob(db, s.job.id, { budgetMs: 0 });
    check("reference refresh after the pin stops the run", st.failed && /references were refreshed after this run started \(addendum_b\)/.test(st.job?.error || ""), st.job?.error);
    check("reference refresh: previous findings unchanged", sameSet(rowsOfDb(db), before));
    db.tables.cms_reference_sources[0] = { ...db.tables.cms_reference_sources[0], vintage: "2026 October", last_refreshed: "2026-10-02T00:00:00Z" };
  }

  // ── (6) One job per engagement, one step at a time ──
  console.log("\n(6) Concurrency");
  {
    const s1 = await startScanJob(db, { auditId: AUDIT, orgId: ORG, userId: USER, config: CHUNKY });
    const s2 = await startScanJob(db, { auditId: AUDIT, orgId: ORG, userId: USER, config: CHUNKY });
    check("second start while running is refused with the running job", s1.ok && !s2.ok && (s2 as any).status === 409 && (s2 as any).job?.id === (s1 as any).job.id);
    const id = (s1 as any).job.id;
    const [x, y] = await Promise.all([stepScanJob(db, id, { budgetMs: 0 }), stepScanJob(db, id, { budgetMs: 0 })]);
    check("two simultaneous steps: one works, one is told the job is busy", [x.busy, y.busy].filter(Boolean).length === 1);
    // resume after a "reload": a fresh driver picks the job up from its cursor
    const rest = await driveScanJob(db, id, Date.now() + 600_000, { budgetMs: 0 });
    check("an interrupted job resumes from its cursor and finishes", rest.done, rest.job?.error);
    const res = runResultOf(rest.job);
    check("run result for the Run step", res.success && res.findingsGenerated === db.tables.findings.length && res.diff?.first_run === false);
    // an abandoned job is closed when a new run starts
    const s3 = await startScanJob(db, { auditId: AUDIT, orgId: ORG, userId: USER, config: CHUNKY });
    const j3 = db.tables.scan_jobs.find((j) => j.id === (s3 as any).job.id)!;
    j3.updated_at = "2020-01-01T00:00:00Z";
    const s4 = await startScanJob(db, { auditId: AUDIT, orgId: ORG, userId: USER, config: { ...CHUNKY, staleMs: 60_000 } });
    check("an abandoned job is closed and a new one starts", s4.ok && db.tables.scan_jobs.find((j) => j.id === j3.id)?.status === "failed");
    await driveScanJob(db, (s4 as any).job.id, Date.now() + 600_000, { budgetMs: 1e9 });
  }

  // ── (7) Snapshots ──
  console.log("\n(7) Engagement snapshots");
  {
    const snaps = db.tables.engagement_snapshots;
    check("a 'run' snapshot per finished run", snaps.filter((s) => s.kind === "run").length === db.tables.scan_jobs.filter((j) => j.status === "done").length, [snaps.length]);
    const s: any = snaps[0];
    check("snapshot hash verifies", verifySnapshot(s));
    check("tampered snapshot fails verification", !verifySnapshot({ ...s, payload: { ...s.payload, tier: "rapid", audit: { ...s.payload.audit, tier: "rapid" } } }));
    check("hash ignores key order", snapshotHash({ b: 1, a: { d: 2, c: [1, { f: 1, e: 2 }] } }) === snapshotHash({ a: { c: [1, { e: 2, f: 1 }], d: 2 }, b: 1 }));
    const p = s.payload;
    check("snapshot holds rates, weights, resolved routing, tier, facility, answers, toggles, validation, inputs, vintages",
      !!p.realization_rates?.effective && !!p.confidence_weights?.effective && Object.keys(p.routing?.resolved || {}).length === 8 && p.audit?.tier === "full" && p.audit?.facility_type === "short_term_acute"
      && Object.keys(p.setup_answers || {}).length === SETUP_QUESTIONS.length && Array.isArray(p.rule_toggles?.disabled) && "rule_validation" in p
      && p.inputs?.source === "row_counts" && p.inputs.row_counts.charge_items > 0 && p.inputs.row_counts.claims_extract > 0 && !!p.ref_vintage?.sources?.addendum_b && !!p.run?.job_id, Object.keys(p));
    check("snapshots are append-only (update and delete refused)", !!((await (db.from("engagement_snapshots").update({ kind: "completed" }).eq("id", s.id) as any)) as any).error && !!((await (db.from("engagement_snapshots").delete().eq("id", s.id) as any)) as any).error);
    // import_batches fingerprints when that table exists
    const dbi = new FakeDb([...TABLES, "import_batches"]); seed(dbi, golden, "full");
    dbi.tables.import_batches = [{ id: "b1", audit_id: AUDIT, kind: "cdm", file_name: "cdm.csv", file_sha256: "abc", rows_loaded: 10, status: "committed" }, { id: "b0", audit_id: AUDIT, kind: "cdm", file_name: "old.csv", file_sha256: "old", status: "superseded" }];
    const sti = await captureEngagementState(dbi, { auditId: AUDIT, orgId: ORG });
    check("input fingerprints come from committed import batches when the table exists", sti.inputs.source === "import_batches" && sti.inputs.batches!.length === 1 && sti.inputs.batches![0].file_sha256 === "abc");
  }

  // ── (8) Rapid tier ──
  console.log("\n(8) Rapid tier (CDM + claims extract)");
  {
    const rapid = await loadInputs({ cdm: "rapid_bundle/01_charge_master.csv", claims: "rapid_bundle/04_claims_extract.csv", withOptional: false, ru: false });
    const dbr = new FakeDb(TABLES); seed(dbr, rapid, "rapid");
    const str = await captureEngagementState(dbr, { auditId: AUDIT, orgId: ORG });
    const sp = runEngine(await inputsFromDb(dbr), engineOptionsFrom(str));
    const rj = await runJob(dbr, CHUNKY);
    check("rapid chunked job == single pass", rj.done && sameSet(rowsOfEngine(sp), rowsOfDb(dbr)), firstDiff(rowsOfEngine(sp), rowsOfDb(dbr)));
    check("rapid runs both rule stages on the CDM (the tier picks the rules)", rj.stages.has("cdm_rules") && rj.stages.has("claims_rules"));
    check("rapid findings only from rules marked Rapid or Rapid and Full", dbr.tables.findings.every((f) => engineRuleRunsInTier(f.rule_id, "rapid")));
    const rb = Object.fromEntries(Object.entries(EXP.rapid_baseline).map(([k, v]: any) => [k, v.count]));
    const got: Record<string, number> = {}; for (const f of dbr.tables.findings) got[f.rule_id] = (got[f.rule_id] || 0) + 1;
    check("rapid rule counts match expected.json", canonicalJson(got) === canonicalJson(rb), { got, rb });
    // No CDM: Rapid won't start.
    const dbn = new FakeDb(TABLES); seed(dbn, await loadInputs({ cdm: null, claims: "rapid_bundle/04_claims_extract.csv" }), "rapid");
    let err = "";
    try { await runJob(dbn, CHUNKY); } catch (e: any) { err = e?.message || String(e); }
    check("rapid with no CDM does not start and says the CDM is needed", /No CDM loaded\. Rapid Assessment needs the CDM/.test(err), err);
  }

  // The fake DB in this harness returns whole rows, so a column missing from the
  // live select list would not show here. Pin the claim fields the rules read.
  {
    const cols = (SOURCES.find((s) => s.table === "claims_extract")?.cols || "").split(",").map((c) => c.trim());
    const need = ["claim_id", "line_control", "service_date", "place_of_service", "hcpcs", "rev_code", "units", "mod1", "mod2", "dx_code", "billed_amount", "allowed_amount", "paid_amount", "denial_code", "payer"];
    const missing = need.filter((c) => !cols.includes(c));
    check("live claims select reads every field the rules use", missing.length === 0, missing);
  }
  // Validation looks rules up by id alone (no category), so every engine rule id
  // must resolve to a register ref, or turning validation on hides its findings.
  {
    const ids = new Set<string>([...Object.keys(EXP.full_baseline), ...Object.keys(EXP.rapid_baseline)]);
    const unmapped = [...ids].filter((id) => !gregRefFor(id, null));
    check("every engine rule id maps to a register ref without a category", unmapped.length === 0, unmapped);
  }
  check("every rule family has a stage and runs once", new Set(RULE_FAMILIES.map((f) => f.id)).size === RULE_FAMILIES.length);
  console.log("\n--------------------------------------------------------");
  console.log(`PASS ${pass}   FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
