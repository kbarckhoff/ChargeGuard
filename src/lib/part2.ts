// 42 CFR Part 2 output guard.
//
// The scan reduces findings that rest on substance-use lines to counts
// (findings.part2_redacted = true, source_lines.redacted set, claim ids scrubbed
// from the title and description). Every output that shows finding text or
// evidence passes rows through part2Safe() as well, so a finding saved before a
// fix (or edited later) never shows a claim reference once it is flagged.
//
// Pure; safe on the client and the server.

import { part2Applies, isSudProgram, type SetupFacts } from "./setup-questions";

const CLAIM_ID = /\b([Cc])laim (?!\(s\))(?!\(withheld\))(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+/g;

/** Replace "claim <id>" with "claim (withheld)". */
export function scrubClaimIds<T extends string | null | undefined>(t: T): T {
  if (typeof t !== "string") return t;
  return t.replace(CLAIM_ID, "$1laim (withheld)") as T;
}

/** Does this finding row carry the Part 2 flag (column or evidence marker)? */
export function isPart2Redacted(f: any): boolean {
  if (!f || typeof f !== "object") return false;
  if (f.part2_redacted === true) return true;
  const sl = f.source_lines;
  return !!(sl && typeof sl === "object" && sl.redacted && sl.redacted.rule === "42 CFR Part 2");
}

const TEXT_FIELDS = ["title", "description", "recommendation", "client_issue", "client_change", "basis", "question", "answer", "hospital_note", "exclude_note"] as const;

/** A copy of the finding with claim references removed when Part 2 applies to it. Unflagged rows are returned as is. */
export function part2Safe<T extends Record<string, any>>(f: T): T {
  if (!isPart2Redacted(f)) return f;
  const out: Record<string, any> = { ...f };
  for (const k of TEXT_FIELDS) if (typeof out[k] === "string") out[k] = scrubClaimIds(out[k]);
  const sl = out.source_lines;
  if (sl && typeof sl === "object" && Array.isArray(sl.refs)) {
    out.source_lines = { ...sl, refs: sl.refs.filter((r: any) => r?.src !== "claims" && r?.src !== "claim_lines") };
  }
  return out as T;
}

export const part2SafeAll = <T extends Record<string, any>>(rows: T[]): T[] => rows.map(part2Safe);

/** Engagement-level: does 42 CFR Part 2 apply (q17), and is every finding reduced (q16 program)? */
export function engagementPart2(audit: any): { applies: boolean; all: boolean } {
  const facts: SetupFacts = (audit?.metadata?.setup_facts || {}) as SetupFacts;
  const applies = part2Applies(facts) || audit?.metadata?.part2?.applies === true;
  return { applies, all: applies && isSudProgram(facts) };
}
