import { GREG_RULES, RETIRED_REFS, gregRefFor, reportTabFor, routeFinding, engineRuleRunsInTier, cdmReviewFit } from "./greg-model";
import { RULE_CATALOG } from "./rule-catalog";
import { workspaceIdForOrg } from "./workspace";

// The Rule-to-Source map (rule_sources) is kept per workspace: each Converge
// customer records their own sources and validates rules for their own clients.
// Before supabase-workspaces-migration.sql there is no workspace_id column and
// the map is global; every helper here handles both.

export interface RuleMeta { rule_id: string; name: string; report_tab: string | null; tier: string | null; owner_dept: string | null; register_id?: string | null; cdm_review?: string | null }

/** One row per register rule (named from the engine checks that map to it), plus engine checks with no register ref. */
export function ruleLibraryCatalog(): RuleMeta[] {
  const namesByRef = new Map<string, string[]>();
  const orphans: { id: string; name: string }[] = [];
  for (const g of RULE_CATALOG) {
    for (const item of g.items) {
      for (const id of item.ids) {
        const ref = gregRefFor(id, null);
        if (ref) {
          const arr = namesByRef.get(ref) || [];
          if (!arr.includes(item.name)) arr.push(item.name);
          namesByRef.set(ref, arr);
        } else orphans.push({ id, name: item.name });
      }
    }
  }
  const tabName = (tab: string) => tab.replace(/^FLAG\s*[–-]\s*/, "").replace(/^\d+\s+/, "").replace(/\s*\(proposed\)$/, "");
  const rows: RuleMeta[] = Object.values(GREG_RULES).map((g) => ({
    rule_id: g.ref,
    name: (namesByRef.get(g.ref) || []).slice(0, 3).join("; ") || tabName(g.tab),
    report_tab: g.tab, tier: g.tier, owner_dept: routeFinding(g.ref, null), register_id: g.reg, cdm_review: cdmReviewFit(g.ref),
  }));
  const seen = new Set(rows.map((x) => x.rule_id));
  for (const o of orphans) {
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    rows.push({ rule_id: o.id, name: o.name, report_tab: reportTabFor(o.id, null), tier: engineRuleRunsInTier(o.id, "rapid") ? "R" : "F", owner_dept: routeFinding(o.id, null) });
  }
  return rows;
}

/**
 * Fill a stored row from the catalog: the register ID, the register's FLAG tab name and the CDM Review
 * fit always come from the register (they changed with the Dec 2026 crosswalk); name, tier and owner
 * only when the stored row leaves them empty. With `addMissing`, register rules with no stored row yet
 * (rules added after the workspace was seeded, such as XF-1 and JW-1) are listed as Not started.
 */
export function fillRuleMeta<T extends { rule_id: string; name?: string | null; report_tab?: string | null; tier?: string | null; owner_dept?: string | null; register_id?: string | null; cdm_review?: string | null }>(rows: T[], addMissing = false): T[] {
  const catalog = ruleLibraryCatalog();
  const cat = new Map(catalog.map((m) => [m.rule_id, m]));
  const out = rows.filter((r) => !RETIRED_REFS.has(r.rule_id)).map((r) => {
    const m = cat.get(r.rule_id);
    if (!m) return r;
    return { ...r, name: r.name || m.name, report_tab: m.report_tab || r.report_tab, tier: r.tier || m.tier, owner_dept: r.owner_dept || m.owner_dept, register_id: m.register_id ?? null, cdm_review: m.cdm_review ?? null };
  });
  if (addMissing) {
    const have = new Set(rows.map((r) => r.rule_id));
    for (const m of catalog) if (GREG_RULES[m.rule_id] && !have.has(m.rule_id)) out.push({ ...m, source: null, link: null, version_checked: null, checked_on: null, status: "not_started", notes: null, updated_at: null } as unknown as T);
  }
  return out;
}

/** Does rule_sources have the workspace_id column yet? */
async function hasWorkspaceColumn(db: any): Promise<boolean> {
  const { error } = await db.from("rule_sources").select("workspace_id").limit(1);
  return !error;
}

/** Read the Rule library for a workspace (the global map before the migration). */
export async function readRuleSources(db: any, workspaceId: string | null, cols = "*"): Promise<{ data: any[] | null; error: any }> {
  let q = db.from("rule_sources").select(cols).limit(5000);
  if (workspaceId) q = q.eq("workspace_id", workspaceId);
  const { data, error } = await q;
  return { data: (data as any[]) ?? null, error };
}

/** The Rule library a client's engagements use: its workspace's map. */
export async function readRuleSourcesForOrg(db: any, orgId: string | null | undefined, cols = "*") {
  return readRuleSources(db, await workspaceIdForOrg(db, orgId), cols);
}

/** Scope an update/select on one workspace's rows. */
export function inWorkspace(q: any, workspaceId: string | null) {
  return workspaceId ? q.eq("workspace_id", workspaceId) : q;
}

/** Seed a workspace's Rule library: one Not started row per rule. Existing rows are left alone. */
export async function seedRuleLibrary(db: any, workspaceId: string | null, userId: string | null): Promise<{ error?: string; total: number }> {
  const scoped = workspaceId && (await hasWorkspaceColumn(db));
  // register_id and cdm_review are derived from the register on read, not stored.
  const rows = ruleLibraryCatalog().map(({ register_id: _r, cdm_review: _c, ...m }) => ({ ...m, status: "not_started", updated_by: userId, ...(scoped ? { workspace_id: workspaceId } : {}) }));
  const { error } = await db.from("rule_sources").upsert(rows, { onConflict: scoped ? "workspace_id,rule_id" : "rule_id", ignoreDuplicates: true });
  return { error: error?.message, total: rows.length };
}
