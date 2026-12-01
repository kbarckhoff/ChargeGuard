// Multi-analyst safeguards shared by the findings2 routes, the client-settings
// route, Summary / History and the harness (scripts/verify/run-multi-analyst.ts).
// No Next.js imports here so the harness can load it.
//   - optimistic concurrency on finding edits (updated_at token, 409 when stale)
//   - owner / Admin-only client settings
//   - presence ("Also open: ...") filtering
//   - re-run comparison shaping for the Summary changes view

import { getActor } from "@/lib/roles";
import type { DiffEntry, RunDiff } from "@/lib/run-diff";
import { STATUS_LABEL, normStatus } from "./lib";

// ── Concurrency ─────────────────────────────────────────────

/**
 * Comparable key for a Postgres timestamptz string, to the microsecond.
 * JS Date drops microseconds, so the fraction is kept as text.
 * "2026-12-01T10:00:00.1234+00:00" and "2026-12-01T10:00:00.123400Z" match.
 */
export function tsKey(s: string | null | undefined): string | null {
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(String(s).trim());
  if (!m) { const t = Date.parse(String(s)); return Number.isFinite(t) ? `${Math.floor(t / 1000)}.${String(t % 1000).padStart(3, "0")}000` : String(s); }
  let tz = m[4] || "Z";
  if (/^[+-]\d{2}$/.test(tz)) tz += ":00";
  else if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  const secs = Math.floor(Date.parse(`${m[1]}T${m[2]}${tz.toUpperCase()}`) / 1000);
  const frac = (m[3] || "").slice(0, 6).padEnd(6, "0");
  return `${secs}.${frac}`;
}

/** True when the row changed since the caller loaded it. No token = no check. */
export function isStale(current: string | null | undefined, expected: string | null | undefined): boolean {
  if (!expected) return false;
  if (!current) return false;
  return tsKey(current) !== tsKey(expected);
}

/** "12/01/2026 15:42 UTC" */
export function whenLabel(at: string | null | undefined): string {
  if (!at) return "an unknown time";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return String(at);
  return d.toLocaleString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }).replace(",", "") + " UTC";
}

export function conflictMessage(name: string | null | undefined, at: string | null | undefined): string {
  return `Changed by ${name || "another analyst"} at ${whenLabel(at)}. Reload to see the latest before you change it.`;
}

export interface ConflictInfo { conflict: true; message: string; changedBy: string | null; changedAt: string | null }
export type GuardResult = { ok: true; updated_at: string | null } | ConflictInfo | { ok: false; error: string; missing?: boolean };

const isMissingCol = (e: any) => !!e && (e.code === "42703" || e.code === "PGRST204" || /column .* does not exist|could not find the .* column/i.test(e.message || ""));
export const isMissingTable = (e: any) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message || ""));

async function nameOf(db: any, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const { data } = await db.from("users").select("full_name, email").eq("id", userId).maybeSingle();
  return (data as any)?.full_name || (data as any)?.email || null;
}

/**
 * Update one finding only if it hasn't changed since `expected` (its updated_at
 * when the caller loaded it). The write itself is conditional on the current
 * updated_at, so two analysts saving at the same moment can't both win.
 * `patch` may include last_edited_by; if that column isn't there yet (migration
 * not run) the write is retried without it.
 */
export async function guardedFindingUpdate(db: any, args: { auditId: string; findingId: string; expected: string | null; patch: Record<string, any> }): Promise<GuardResult> {
  const { auditId, findingId, expected } = args;
  let patch = { ...args.patch };
  let sel = await db.from("findings").select("id, updated_at, last_edited_by").eq("id", findingId).eq("audit_id", auditId).maybeSingle();
  if (sel.error && isMissingCol(sel.error)) sel = await db.from("findings").select("id, updated_at").eq("id", findingId).eq("audit_id", auditId).maybeSingle();
  if (sel.error) return { ok: false, error: sel.error.message, missing: isMissingCol(sel.error) };
  const row = sel.data as any;
  if (!row) return { ok: false, error: "Finding not found in this engagement" };
  if (isStale(row.updated_at, expected)) {
    const who = await nameOf(db, row.last_edited_by);
    return { conflict: true, message: conflictMessage(who, row.updated_at), changedBy: who, changedAt: row.updated_at };
  }
  const write = (p: Record<string, any>) => {
    let q = db.from("findings").update(p).eq("id", findingId).eq("audit_id", auditId);
    if (expected && row.updated_at) q = q.eq("updated_at", row.updated_at);
    return q.select("id, updated_at");
  };
  let res = await write(patch);
  if (res.error && isMissingCol(res.error) && "last_edited_by" in patch) {
    const { last_edited_by: _drop, ...rest } = patch; // eslint-disable-line @typescript-eslint/no-unused-vars
    patch = rest;
    res = await write(patch);
  }
  if (res.error) return { ok: false, error: res.error.message, missing: isMissingCol(res.error) };
  const rows = (res.data || []) as any[];
  if (!rows.length) {
    // Someone saved between the read and the write.
    let again = await db.from("findings").select("updated_at, last_edited_by").eq("id", findingId).maybeSingle();
    if (again.error) again = await db.from("findings").select("updated_at").eq("id", findingId).maybeSingle();
    const cur = (again.data || {}) as any;
    const who = await nameOf(db, cur.last_edited_by);
    return { conflict: true, message: conflictMessage(who, cur.updated_at), changedBy: who, changedAt: cur.updated_at || null };
  }
  return { ok: true, updated_at: rows[0]?.updated_at ?? null };
}

/** Does the findings table have the multi-analyst columns yet? */
export async function hasEditColumns(db: any): Promise<boolean> {
  const { error } = await db.from("findings").select("last_edited_by").limit(1);
  return !error;
}

/** assigned_to / last_edited_by (+ names) for a set of findings. Empty when the columns aren't there. */
export async function editMetaFor(db: any, ids: string[]): Promise<Map<string, { assigned_to: string | null; assigned_name: string | null; last_edited_by: string | null; last_edited_name: string | null }>> {
  const out = new Map<string, { assigned_to: string | null; assigned_name: string | null; last_edited_by: string | null; last_edited_name: string | null }>();
  if (!ids.length) return out;
  const rows: any[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    let { data, error } = await db.from("findings").select("id, assigned_to, last_edited_by").in("id", ids.slice(i, i + 200));
    if (error && isMissingCol(error)) ({ data, error } = await db.from("findings").select("id, assigned_to").in("id", ids.slice(i, i + 200)));
    if (error) return out;
    rows.push(...(data || []));
  }
  const users = [...new Set(rows.flatMap((r) => [r.assigned_to, r.last_edited_by]).filter(Boolean))] as string[];
  const names = new Map<string, string>();
  if (users.length) {
    const { data } = await db.from("users").select("id, full_name, email").in("id", users);
    for (const u of (data || []) as any[]) names.set(u.id, u.full_name || u.email || "");
  }
  for (const r of rows) {
    out.set(r.id, {
      assigned_to: r.assigned_to || null, assigned_name: r.assigned_to ? names.get(r.assigned_to) || "another analyst" : null,
      last_edited_by: r.last_edited_by || null, last_edited_name: r.last_edited_by ? names.get(r.last_edited_by) || "another analyst" : null,
    });
  }
  return out;
}

/** Ids of the engagement's findings assigned to a user (null when the column is missing). */
export async function assignedIds(db: any, auditId: string, userId: string): Promise<Set<string> | null> {
  const out = new Set<string>();
  for (let off = 0; ; off += 1000) {
    const { data, error } = await db.from("findings").select("id").eq("audit_id", auditId).eq("assigned_to", userId).order("id").range(off, off + 999);
    if (error) return null;
    for (const r of (data || []) as any[]) out.add(r.id);
    if (!data || data.length < 1000) break;
  }
  return out;
}

// ── Client settings: owner / Admin only ─────────────────────

export const SETTINGS_READ_ONLY_NOTE = "Only an admin can change client settings. You can see them here; ask an admin if something needs to change.";

export function canEditClientSettings(actor: { isSuper: boolean } | null | undefined): boolean {
  return !!actor?.isSuper;
}

/** Server check for the client-settings write. Pass a service-role client. */
export async function clientSettingsGate(admin: any, userId: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const actor = await getActor(admin, userId);
  if (!canEditClientSettings(actor)) return { ok: false, status: 403, error: SETTINGS_READ_ONLY_NOTE };
  return { ok: true };
}

// ── Presence ────────────────────────────────────────────────

export const PRESENCE_WINDOW_MS = 2 * 60 * 1000;
export const PRESENCE_POLL_MS = 60 * 1000;

export interface PresenceRow { user_id: string; seen_at: string; page?: string | null; name?: string | null }

/** Other analysts seen on the engagement in the last 2 minutes, newest first, one per person. */
export function othersPresent(rows: PresenceRow[], me: string, now = Date.now(), windowMs = PRESENCE_WINDOW_MS): PresenceRow[] {
  const by = new Map<string, PresenceRow>();
  for (const r of rows) {
    if (!r.user_id || r.user_id === me) continue;
    const t = Date.parse(r.seen_at);
    if (!Number.isFinite(t) || now - t > windowMs) continue;
    const cur = by.get(r.user_id);
    if (!cur || Date.parse(cur.seen_at) < t) by.set(r.user_id, r);
  }
  return [...by.values()].sort((a, b) => Date.parse(b.seen_at) - Date.parse(a.seen_at));
}

export function presenceText(names: string[]): string {
  if (!names.length) return "";
  if (names.length <= 3) return `Also open: ${names.join(", ")}`;
  return `Also open: ${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
}

// ── Re-run comparison shaping ───────────────────────────────

export type DiffKind = "new" | "resolved" | "changed";

export interface DiffViewRow {
  key: string;
  finding: string;
  code: string | null;
  rule: string | null;
  owner: string;
  netBefore: number | null;
  netAfter: number | null;
  statusBefore: string | null;
  statusAfter: string | null;
  what: string;
  href: string;
}

const CHANGE_LABEL: Record<string, string> = { status: "status", financial_impact: "engine impact", gross_scope: "analysis scope", net_realizable: "net" };
const statusText = (s: string | null | undefined) => (s == null ? null : STATUS_LABEL[normStatus(s)]);

/** Link to the finding in Findings: filtered to the rule, searched by charge code. */
export function findingHref(auditId: string, e: { rule_id: string | null; charge_code: string | null }, kind: DiffKind): string {
  const p = new URLSearchParams({ auditId });
  if (e.rule_id && kind !== "resolved") p.set("rule", e.rule_id);
  if (e.charge_code) p.set("q", e.charge_code);
  return `/findings?${p.toString()}`;
}

export function diffViewRows(auditId: string, kind: DiffKind, items: DiffEntry[]): DiffViewRow[] {
  return (items || []).map((e) => ({
    key: e.key,
    finding: e.title || e.rule_id || "Finding",
    code: e.charge_code,
    rule: e.rule_id,
    owner: e.owner_dept || "Not routed",
    netBefore: e.before ? e.before.net_realizable : null,
    netAfter: e.after ? e.after.net_realizable : null,
    statusBefore: e.before ? statusText(e.before.client_status) : null,
    statusAfter: e.after ? statusText(e.after.client_status) : null,
    what: kind === "new" ? "Found this run" : kind === "resolved" ? "No longer found" : `Changed: ${(e.changes || []).map((c) => CHANGE_LABEL[c] || c).join(", ")}`,
    href: findingHref(auditId, e, kind),
  }));
}

export interface DiffHeadline {
  at: string;
  firstRun: boolean;
  newCount: number;
  resolvedCount: number;
  changedCount: number;
  unchangedCount: number;
  /** Net realizable added by new findings, removed by resolved ones, and moved by changed ones. */
  netNew: number;
  netResolved: number;
  netChanged: number;
  netChange: number;
  truncated: boolean;
}

const n0 = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Counts and the net change in dollars for the "Since last run" card. Stored lists are capped; see `truncated`. */
export function diffHeadline(d: RunDiff | null | undefined): DiffHeadline | null {
  if (!d) return null;
  const netNew = d.new.reduce((s, e) => s + n0(e.after?.net_realizable), 0);
  const netResolved = d.resolved.reduce((s, e) => s + n0(e.before?.net_realizable), 0);
  const netChanged = d.changed.reduce((s, e) => s + n0(e.after?.net_realizable) - n0(e.before?.net_realizable), 0);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    at: d.at, firstRun: d.first_run,
    newCount: d.counts.new, resolvedCount: d.counts.resolved, changedCount: d.counts.changed, unchangedCount: d.counts.unchanged,
    netNew: r2(netNew), netResolved: r2(netResolved), netChanged: r2(netChanged), netChange: r2(netNew - netResolved + netChanged),
    truncated: !!d.truncated,
  };
}

export function signedMoney(n: number): string {
  const abs = "$" + Math.round(Math.abs(n)).toLocaleString("en-US");
  return n > 0 ? `+${abs}` : n < 0 ? `-${abs}` : "$0";
}
