import { NextResponse } from "next/server";
import { fail, wsAdminRequest } from "@/lib/route-helpers";
import { seedRuleLibrary } from "@/lib/rule-library";

export const runtime = "nodejs";

// POST /api/rules/load  (workspace admin)
// Seeds the active workspace's Rule-to-Source map (rule_sources) with one row
// per register rule plus one per engine check that has no register ref yet
// (see ruleLibraryCatalog). Existing rows are left alone. New rows start as
// not_started.
export async function POST() {
  const r = await wsAdminRequest();
  if (!r.ok) return r.res;
  const { admin, userId, workspaceId } = r;
  const { error, total } = await seedRuleLibrary(admin, workspaceId, userId);
  if (error) return fail(/relation .* does not exist|rule_sources/i.test(error) ? "The rule_sources table is missing. Run supabase-greg-model-migration.sql." : error, 500);
  return NextResponse.json({ ok: true, total });
}
