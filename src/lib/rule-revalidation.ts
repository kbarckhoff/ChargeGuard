// ─── Rule re-validation on reference updates ─────────────────
// A validated rule stays validated through reference refreshes unless the rule
// itself changed. "Changed" means either:
//
//   1. its definition changed: the register entry (report tab, family, tier),
//      the engine checks that make it up (names, descriptions, engine ids) or its
//      logic version below (bumped when the check's code changes), or
//   2. a CMS reference it reads changed in a way the rule depends on: a new or
//      retired OPPS status indicator for the status-indicator rules, a new NCCI
//      modifier indicator for the NCCI rules. New quarterly prices, codes or
//      rates are what the rules are built to read, so they never force a re-check.
//
// When a rule is validated its signature (both parts) is stored on its Rule
// library row (rule_sources.validated_sig). After each reference load, and
// whenever the Rule library opens, every validated row is compared with the
// signature it would get today: only a mismatch moves it back to Not validated,
// with the reason in recheck_reason. Rows validated before signatures existed get
// today's signature as their baseline and stay validated.
//
// Needs supabase-rule-revalidation-migration.sql (two columns on rule_sources).

import { createHash } from "crypto";
import { GREG_RULES, gregRefFor } from "./greg-model";
import { RULE_CATALOG } from "./rule-catalog";

/** Bump a rule's number when its check's code changes, so validated workspaces re-check it. */
export const RULE_LOGIC_VERSION: Record<string, number> = {};

/** Reference structure a rule depends on (not prices or code lists, which every refresh updates). */
export type RefDep = "si" | "ncci_mod";
const SI_RULES = new Set(["#5", "#6", "#7", "#8", "#9", "#11", "#17", "#25", "#26", "#31", "#33", "#41", "#44", "MRI", "PEER"]);
const NCCI_RULES = new Set(["#35"]);
export function refDepsFor(ref: string): RefDep[] {
  const out: RefDep[] = [];
  if (SI_RULES.has(ref)) out.push("si");
  if (NCCI_RULES.has(ref)) out.push("ncci_mod");
  return out;
}
export const REF_DEP_LABEL: Record<RefDep, string> = {
  si: "the OPPS status indicators in Addendum B",
  ncci_mod: "the NCCI modifier indicators",
};

/** The reference structure values today, e.g. { si: "A,B,C,...", ncci_mod: "0,1,9" }. */
export type RefSignatures = Partial<Record<RefDep, string>>;

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The rule's definition, as text: the register entry plus every engine check that maps to it. */
export function ruleDefinition(ruleId: string): string {
  const ref = gregRefFor(ruleId, null) || ruleId;
  const reg = GREG_RULES[ref];
  const checks: string[] = [];
  for (const g of RULE_CATALOG) for (const it of g.items) {
    if (it.ids.some((id) => id === ruleId || gregRefFor(id, null) === ref)) checks.push(`${it.key}|${it.name}|${it.desc}|${[...it.ids].sort().join(",")}`);
  }
  checks.sort();
  return JSON.stringify({ ref, reg: reg ? [reg.tab, reg.family, reg.cat, reg.tier, reg.dollars] : null, checks, v: RULE_LOGIC_VERSION[ref] || 1 });
}

export interface RuleSig { def: string; refs: Partial<Record<RefDep, string>> }

/** The signature a rule has today. Stored as JSON so a later mismatch can say what changed. */
export function ruleSignature(ruleId: string, sigs: RefSignatures): RuleSig {
  const ref = gregRefFor(ruleId, null) || ruleId;
  const refs: Partial<Record<RefDep, string>> = {};
  for (const d of refDepsFor(ref)) refs[d] = sigs[d] ?? "";
  return { def: sha(ruleDefinition(ruleId)), refs };
}
export const sigText = (s: RuleSig) => JSON.stringify(s);
export function parseSig(t: string | null | undefined): RuleSig | null {
  if (!t) return null;
  try { const j = JSON.parse(t); return j && typeof j.def === "string" ? { def: j.def, refs: j.refs || {} } : null; } catch { return null; }
}

/** Why a stored signature no longer matches today's, in plain words; null when it still matches. */
export function changeReason(stored: RuleSig, now: RuleSig): string | null {
  const parts: string[] = [];
  if (stored.def !== now.def) parts.push("the rule's definition changed in Converge");
  for (const d of Object.keys(now.refs) as RefDep[]) {
    const a = stored.refs[d], b = now.refs[d];
    if (!a || !b || a === b) continue;   // not recorded (or not loaded) at validation, or not loaded now
    const was = new Set(a.split(",").filter(Boolean)), is = new Set(b.split(",").filter(Boolean));
    const added = [...is].filter((x) => !was.has(x)), removed = [...was].filter((x) => !is.has(x));
    const bits = [added.length ? `new: ${added.join(", ")}` : "", removed.length ? `retired: ${removed.join(", ")}` : ""].filter(Boolean).join("; ");
    parts.push(`${REF_DEP_LABEL[d]} changed${bits ? ` (${bits})` : ""}`);
  }
  return parts.length ? `Re-check needed: ${parts.join("; ")}.` : null;
}

// ── Reading today's reference structure ──
/**
 * Distinct values of one column. Uses the ref_distinct_values RPC (one query,
 * supabase-ref-distinct-migration.sql); without it, reads the column in pages.
 */
async function distinctValues(db: any, table: string, col: string, max = 600_000): Promise<string[] | null> {
  try {
    const { data, error } = await db.rpc("ref_distinct_values", { tbl: table, col });
    if (!error && Array.isArray(data)) {
      const vals = data.map((r: any) => String(typeof r === "string" ? r : r?.ref_distinct_values ?? Object.values(r || {})[0] ?? "").trim().toUpperCase()).filter(Boolean);
      return [...new Set<string>(vals)].sort();
    }
  } catch { /* fall back to paging */ }
  const seen = new Set<string>();
  for (let off = 0; off < max; off += 1000) {
    const { data, error } = await db.from(table).select(col).not(col, "is", null).order(col).range(off, off + 999);
    if (error) return null;
    for (const r of data || []) { const v = String((r as any)[col] ?? "").trim().toUpperCase(); if (v) seen.add(v); }
    if (!data || data.length < 1000) break;
  }
  return [...seen].sort();
}

const SIG_KEY = "rule_ref_signatures";

/** Compute today's reference signatures from the loaded tables and cache them. */
export async function computeRefSignatures(db: any): Promise<RefSignatures> {
  const out: RefSignatures = {};
  const si = await distinctValues(db, "cms_reference", "si");
  if (si && si.length) out.si = si.join(",");
  const mod = await distinctValues(db, "ncci_ptp", "modifier_indicator");
  if (mod && mod.length) out.ncci_mod = mod.join(",");
  await db.from("reference_load_jobs").upsert({ key: SIG_KEY, state: { sigs: out, at: new Date().toISOString() }, updated_at: new Date().toISOString() }, { onConflict: "key" }).then(() => null, () => null);
  return out;
}

/**
 * The cached signatures. Recomputed when missing, or when Addendum B or NCCI PTP was
 * loaded after the cache was made (any loader: the daily refresh, a manual load or
 * the GitHub Action), so a changed status-indicator set is never missed.
 */
export async function refSignatures(db: any): Promise<RefSignatures> {
  const { data } = await db.from("reference_load_jobs").select("state").eq("key", SIG_KEY).maybeSingle().then((r: any) => r, () => ({ data: null }));
  const sigs = (data as any)?.state?.sigs;
  const at = Date.parse((data as any)?.state?.at || "");
  if (!sigs || typeof sigs !== "object" || !Number.isFinite(at)) return computeRefSignatures(db);
  const { data: srcs } = await db.from("cms_reference_sources").select("key, last_refreshed").in("key", ["addendum_b", "ncci_ptp"]).then((r: any) => r, () => ({ data: null }));
  const newer = ((srcs || []) as any[]).some((r) => { const t = Date.parse(r?.last_refreshed || ""); return Number.isFinite(t) && t > at; });
  return newer ? computeRefSignatures(db) : sigs;
}

export interface RecheckResult { checked: number; baselined: number; reopened: { rule_id: string; reason: string }[]; available: boolean }

/**
 * Compare every validated rule with its signature today (all workspaces, or one).
 * Only rules whose definition or relied-on reference structure changed go back to
 * Not validated. Rows validated before signatures existed get today's as a baseline.
 */
export async function recheckRuleValidations(db: any, opts: { workspaceId?: string | null; sigs?: RefSignatures } = {}): Promise<RecheckResult> {
  const sigs = opts.sigs || await refSignatures(db);
  let q = db.from("rule_sources").select("rule_id, workspace_id, status, validated_sig, notes").eq("status", "validated").limit(10000);
  if (opts.workspaceId) q = q.eq("workspace_id", opts.workspaceId);
  const { data, error } = await q;
  if (error) return { checked: 0, baselined: 0, reopened: [], available: false };   // migration not run
  const res: RecheckResult = { checked: 0, baselined: 0, reopened: [], available: true };
  const now = new Date().toISOString();
  for (const row of (data || []) as any[]) {
    res.checked++;
    const cur = ruleSignature(String(row.rule_id), sigs);
    const stored = parseSig(row.validated_sig);
    // Only this row: a row with no workspace must not touch other workspaces' rows.
    const scope = (qq: any) => (row.workspace_id ? qq.eq("workspace_id", row.workspace_id) : qq.is("workspace_id", null));
    if (!stored) {
      await scope(db.from("rule_sources").update({ validated_sig: sigText(cur) }).eq("rule_id", row.rule_id));
      res.baselined++;
      continue;
    }
    const reason = changeReason(stored, cur);
    if (!reason) {
      // Fill a relied-on reference that wasn't loaded when the rule was validated.
      if (sigText(stored) !== sigText({ def: stored.def, refs: { ...cur.refs, ...Object.fromEntries(Object.entries(stored.refs).filter(([, v]) => v)) } })) {
        await scope(db.from("rule_sources").update({ validated_sig: sigText({ def: stored.def, refs: { ...cur.refs, ...Object.fromEntries(Object.entries(stored.refs).filter(([, v]) => v)) } }) }).eq("rule_id", row.rule_id));
      }
      continue;
    }
    await scope(db.from("rule_sources").update({ status: "not_validated", recheck_reason: reason, updated_at: now }).eq("rule_id", row.rule_id));
    res.reopened.push({ rule_id: String(row.rule_id), reason });
  }
  return res;
}

/** The signature to store when a rule is validated now. */
export async function signatureForValidation(db: any, ruleId: string): Promise<string> {
  return sigText(ruleSignature(ruleId, await refSignatures(db)));
}

export const REVALIDATION_MIGRATION = "supabase-rule-revalidation-migration.sql";
