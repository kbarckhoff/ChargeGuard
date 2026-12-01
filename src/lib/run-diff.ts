// ─── Re-run comparison ───────────────────────────────────────
// Compares a run's findings with the previous run's findings of the same
// engagement, matched with finding-carry's key (rule + charge code, or rule +
// basis + title for findings not tied to a CDM line):
//   new       produced now, not by the previous run
//   resolved  produced by the previous run, not now
//   changed   produced by both, with a different client status or dollar figure
// Pure. The scan job stores the result on the job and a summary on
// audits.metadata.last_diff; GET /api/scan-jobs/<auditId>/diff pages through it.

import { carryKey } from "./finding-carry";

export interface DiffRow {
  rule_id?: string | null;
  charge_item_id?: string | null;
  charge_code?: string | null;
  basis?: string | null;
  title?: string | null;
  owner_dept?: string | null;
  client_status?: string | null;
  financial_impact?: number | string | null;
  gross_scope?: number | string | null;
  net_realizable?: number | string | null;
}

export interface DiffSide { client_status: string | null; financial_impact: number | null; gross_scope: number | null; net_realizable: number | null }
export interface DiffEntry {
  key: string;
  rule_id: string | null;
  charge_code: string | null;
  title: string | null;
  owner_dept: string | null;
  before?: DiffSide;
  after?: DiffSide;
  changes?: ("status" | "financial_impact" | "gross_scope" | "net_realizable")[];
}
export interface RunDiff {
  at: string;
  first_run: boolean;
  counts: { new: number; resolved: number; changed: number; unchanged: number };
  new: DiffEntry[];
  resolved: DiffEntry[];
  changed: DiffEntry[];
  /** Lists are capped (counts are not); true when a list was cut. */
  truncated: boolean;
}

/** Most entries stored per list. */
export const DIFF_LIST_CAP = 5000;

const money = (v: any): number | null => { if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : null; };
const side = (r: DiffRow): DiffSide => ({ client_status: r.client_status ?? null, financial_impact: money(r.financial_impact), gross_scope: money(r.gross_scope), net_realizable: money(r.net_realizable) });
const entry = (key: string, r: DiffRow): DiffEntry => ({ key, rule_id: r.rule_id ?? null, charge_code: r.charge_code ?? null, title: r.title ?? null, owner_dept: r.owner_dept ?? null });

export function diffRuns(prev: DiffRow[], next: DiffRow[], at = new Date().toISOString()): RunDiff {
  const prevBy = new Map<string, DiffRow>();
  for (const p of prev) { const k = carryKey(p); if (k && !prevBy.has(k)) prevBy.set(k, p); }
  const matched = new Set<string>();
  const out: RunDiff = { at, first_run: prev.length === 0, counts: { new: 0, resolved: 0, changed: 0, unchanged: 0 }, new: [], resolved: [], changed: [], truncated: false };
  const push = (list: DiffEntry[], e: DiffEntry) => { if (list.length < DIFF_LIST_CAP) list.push(e); else out.truncated = true; };
  const seenNext = new Set<string>();
  for (const n of next) {
    const k = carryKey(n);
    if (!k || seenNext.has(k)) continue;
    seenNext.add(k);
    // Same fallback as the carry: a previous row saved before charge_code existed matches by row id.
    const pk = prevBy.has(k) ? k : (() => { const alt = carryKey({ ...n, charge_code: null }); return alt && prevBy.has(alt) ? alt : null; })();
    if (!pk || matched.has(pk)) { out.counts.new++; push(out.new, { ...entry(k, n), after: side(n) }); continue; }
    matched.add(pk);
    const p = prevBy.get(pk)!;
    const a = side(p), b = side(n);
    const changes: DiffEntry["changes"] = [];
    if (a.client_status !== b.client_status) changes.push("status");
    if (a.financial_impact !== b.financial_impact) changes.push("financial_impact");
    if (a.gross_scope !== b.gross_scope) changes.push("gross_scope");
    if (a.net_realizable !== b.net_realizable) changes.push("net_realizable");
    if (changes.length) { out.counts.changed++; push(out.changed, { ...entry(k, n), before: a, after: b, changes }); }
    else out.counts.unchanged++;
  }
  for (const [k, p] of prevBy) {
    if (matched.has(k)) continue;
    out.counts.resolved++; push(out.resolved, { ...entry(k, p), before: side(p) });
  }
  return out;
}

/** The summary kept on audits.metadata.last_diff. */
export function diffSummary(d: RunDiff, jobId: string | null) {
  return { new: d.counts.new, resolved: d.counts.resolved, changed: d.counts.changed, at: d.at, first_run: d.first_run, job_id: jobId };
}

/** One page of one list. */
export function diffPage(d: RunDiff | null | undefined, kind: "new" | "resolved" | "changed", page = 1, pageSize = 100) {
  const list = (d && d[kind]) || [];
  const size = Math.max(1, Math.min(500, Math.floor(pageSize) || 100));
  const p = Math.max(1, Math.floor(page) || 1);
  return { kind, page: p, pageSize: size, total: d ? d.counts[kind] : 0, stored: list.length, truncated: !!d?.truncated, items: list.slice((p - 1) * size, p * size) };
}
