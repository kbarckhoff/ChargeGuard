import { NextResponse } from "next/server";
import { GREG_RULES, gregRefFor, reportTabFor, routeFinding, engineRuleRunsInTier } from "@/lib/greg-model";
import { RULE_CATALOG } from "@/lib/rule-catalog";
import { fail, ownerRequest } from "@/lib/route-helpers";

export const runtime = "nodejs";

// POST /api/rules/load  (admin only)
// Seeds the global Rule-to-Source map (rule_sources) with one row per register
// rule in Greg's list (GREG_RULES, keyed by his ref, e.g. "#20", "CC-2"), named
// from the engine rule catalog items that map to it, plus one row per engine
// catalog rule that has no register ref yet. Existing rows are left alone.
// Every new row starts as not_started.
export async function POST() {
  const r = await ownerRequest();
  if (!r.ok) return r.res;
  const { admin, userId } = r;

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

  const rows: Record<string, unknown>[] = Object.values(GREG_RULES).map((g) => ({
    rule_id: g.ref,
    name: (namesByRef.get(g.ref) || []).slice(0, 3).join("; ") || tabName(g.tab),
    report_tab: g.tab,
    tier: g.tier,
    owner_dept: routeFinding(g.ref, null),
    status: "not_started",
    updated_by: userId,
  }));
  const seen = new Set(rows.map((x) => x.rule_id));
  for (const o of orphans) {
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    rows.push({ rule_id: o.id, name: o.name, report_tab: reportTabFor(o.id, null), tier: engineRuleRunsInTier(o.id, "rapid") ? "R" : "F",
      owner_dept: routeFinding(o.id, null), status: "not_started", updated_by: userId });
  }

  const { error, count } = await admin.from("rule_sources").upsert(rows, { onConflict: "rule_id", ignoreDuplicates: true, count: "exact" });
  if (error) return fail(/relation .* does not exist|rule_sources/i.test(error.message) ? "The rule_sources table is missing. Run supabase-greg-model-migration.sql." : error.message, 500);
  return NextResponse.json({ ok: true, inserted: count ?? rows.length, total: rows.length });
}
