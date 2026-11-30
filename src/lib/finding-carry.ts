import { clientSafeText, clientText } from "./greg-model";

// Re-running the scan inside the same engagement deletes and re-inserts the
// findings. Client work on a finding (status, exclusion, question, answer,
// hospital note, edited wording) must survive that. These pure helpers match a
// newly produced finding to the previous run's finding and merge the work in.
//
// Match key (same engagement only):
//   line finding      same rule_id + same charge code (procedure number), so the
//                     match survives a CDM re-import that replaces charge_items rows;
//                     falls back to charge_item_id when no code is stored
//   non-line finding  same rule_id + same basis + same title (the basis text is
//                     often a constant, so the title tells the findings apart)

/** Text fields the client or analyst edits on a finding, carried as-is. */
export const CARRY_TEXT_FIELDS = [
  "question", "question_level", "suggested_answerer", "answer", "hospital_note", "client_issue", "client_change",
] as const;

/** Columns to read from the previous run (before the delete). */
export const CARRY_SELECT = [
  "id", "rule_id", "charge_item_id", "charge_code", "basis", "title", "recommendation", "client_status", "exclude_reason", "exclude_note", ...CARRY_TEXT_FIELDS,
].join(", ");

export interface CarryRow {
  rule_id?: string | null;
  charge_item_id?: string | null;
  charge_code?: string | null;
  basis?: string | null;
  title?: string | null;
  recommendation?: string | null;
  client_status?: string | null;
  exclude_reason?: string | null;
  exclude_note?: string | null;
  question?: string | null;
  question_level?: string | null;
  suggested_answerer?: string | null;
  answer?: string | null;
  hospital_note?: string | null;
  client_issue?: string | null;
  client_change?: string | null;
}

/** Match key for a finding, or null when it has no rule id. */
export function carryKey(f: { rule_id?: string | null; charge_item_id?: string | null; charge_code?: string | null; basis?: string | null; title?: string | null }): string | null {
  const rule = String(f.rule_id ?? "").trim();
  if (!rule) return null;
  const code = String(f.charge_code ?? "").trim();
  if (code) return `C|${rule}|${code}`;
  if (f.charge_item_id) return `L|${rule}|${f.charge_item_id}`;
  const title = String(f.title ?? "").trim();
  return `B|${rule}|${String(f.basis ?? "").trim()}${title ? `|${title}` : ""}`;
}

const SYSTEM_STATUSES = new Set(["included", "internal_only"]);

/**
 * Was the previous issue / change wording edited by the analyst? The scan writes
 * clientSafeText(title) / clientSafeText(recommendation) as the default (older
 * runs wrote clientText); a value equal to its own default is not an edit, so the
 * new run's wording replaces it (e.g. after the line's code changed).
 */
function editedText(p: CarryRow, k: "client_issue" | "client_change"): boolean {
  const v = p[k];
  if (v == null || String(v).trim() === "") return false;
  const src = k === "client_issue" ? p.title : p.recommendation;
  if (src === undefined) return true;   // source text not read: keep the old behavior
  return v !== clientSafeText(src) && v !== clientText(src);
}
const hasText = (v: any) => v != null && String(v).trim() !== "";

/** How much client work a previous row holds (used to pick one of several matches). */
function workScore(p: CarryRow): number {
  let s = 0;
  if (p.client_status && !SYSTEM_STATUSES.has(p.client_status)) s += 100;
  if (hasText(p.answer)) s += 10;
  if (hasText(p.question)) s += 5;
  for (const k of ["exclude_reason", "exclude_note", "hospital_note", "suggested_answerer", "question_level"] as const) if (hasText(p[k])) s += 1;
  for (const k of ["client_issue", "client_change"] as const) if (editedText(p, k)) s += 1;
  return s;
}

/** Index the previous run's rows by match key. With duplicates, the row with the most work wins. */
export function indexPrevious(rows: CarryRow[]): Map<string, CarryRow> {
  const out = new Map<string, CarryRow>();
  for (const r of rows || []) {
    const k = carryKey(r);
    if (!k) continue;
    const cur = out.get(k);
    if (!cur || workScore(r) > workScore(cur)) out.set(k, r);
  }
  return out;
}

/**
 * Merge a previous finding's client work into a newly produced finding.
 *   client_status   the previous one, unless the previous was internal_only and
 *                   the new result differs (then the new one), or the previous
 *                   was Done (the hospital said it was fixed, but this run still
 *                   finds it, so it comes back as the new result: included, or
 *                   internal_only for an unvalidated rule; see reopensDone).
 *   exclude_*       follow whichever status was kept.
 *   text fields     the previous value when it has one, else the new value.
 * Returns the fields to overlay on the new row (empty when there is no match).
 */
export function inheritFields(next: CarryRow, prev: CarryRow | null | undefined): Partial<CarryRow> {
  if (!prev) return {};
  const out: Partial<CarryRow> = {};
  const prevStatus = prev.client_status || null;
  // System statuses are recomputed: internal_only -> the new result when it differs, and
  // included -> internal_only when the rule is no longer validated (never leak it to the client).
  const nextStatus = next.client_status || null;
  const useNew = !prevStatus
    || reopensDone(prev)
    || (prevStatus === "internal_only" && nextStatus !== "internal_only")
    || (prevStatus === "included" && nextStatus === "internal_only");
  if (useNew) {
    out.client_status = next.client_status ?? null;
    out.exclude_reason = next.exclude_reason ?? null;
    out.exclude_note = next.exclude_note ?? null;
  } else {
    out.client_status = prevStatus;
    out.exclude_reason = prev.exclude_reason ?? null;
    out.exclude_note = prev.exclude_note ?? null;
  }
  for (const k of CARRY_TEXT_FIELDS) {
    if (k === "client_issue" || k === "client_change") out[k] = editedText(prev, k) ? prev[k] : (next[k] ?? null);
    else out[k] = prev[k] != null ? prev[k] : (next[k] ?? null);
  }
  return out;
}

/**
 * The hospital marked the finding Done, yet the new run still produces it: the
 * fix did not land. It reopens (status from the new run) and keeps its text
 * fields, including the hospital note; the scan logs an activity note.
 */
export const DONE_STILL_PRESENT = "Still present after the hospital marked it Done";
export function reopensDone(prev: CarryRow | null | undefined): boolean {
  return !!prev && prev.client_status === "done";
}

/**
 * True when the previous row held client work worth reporting as kept. With
 * `next`, issue/change wording identical to the newly generated text is the
 * engine's own default, not client work, so it does not count.
 */
export function hadClientWork(prev: CarryRow | null | undefined, _next?: CarryRow | null): boolean {
  return !!prev && workScore(prev) > 0;
}
