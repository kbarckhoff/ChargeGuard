import { NextResponse } from "next/server";
import { fail, wsAdminRequest } from "@/lib/route-helpers";
import { fillRuleMeta, inWorkspace, seedRuleLibrary } from "@/lib/rule-library";
import { refSignatures, ruleSignature, sigText } from "@/lib/rule-revalidation";

export const runtime = "nodejs";

// POST /api/rules/validate-batch  (workspace admin; the active workspace's Rule library)
// Body: { rule_ids: string[], source, link?, version_checked?, checked_on (yyyy-mm-dd) }
// Marks several rules validated at once with one public source and check date,
// for validating in batches against the sample. A rule that already records its
// own source keeps it; the batch source fills the rules that have none. Each
// rule's findings can go to clients from the next run.
export async function POST(request: Request) {
  const r = await wsAdminRequest();
  if (!r.ok) return r.res;
  const { admin, userId, workspaceId } = r;
  const b = await request.json().catch(() => ({}));
  const ids = Array.isArray(b?.rule_ids) ? [...new Set((b.rule_ids as unknown[]).map((x) => String(x ?? "").trim()).filter(Boolean))].slice(0, 500) : [];
  if (!ids.length) return fail("Select at least one rule.");
  const txt = (v: unknown, n = 2000) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
  const source = txt(b.source);
  if (!source) return fail("Record the public source before marking rules validated.");
  const link = txt(b.link, 1000);
  if (link && !/^https?:\/\//i.test(link)) return fail("The link must start with http:// or https://");
  const checkedOn = txt(b.checked_on, 10);
  if (!checkedOn || !/^\d{4}-\d{2}-\d{2}$/.test(checkedOn)) return fail("Pick the date the rules were checked.");

  // Register rules added after the workspace was seeded (XF-1, JW-1, ...) get their row first.
  await seedRuleLibrary(admin, workspaceId, userId).catch(() => null);
  const { data: cur, error: e0 } = await inWorkspace(admin.from("rule_sources").select("rule_id, source, link, version_checked").in("rule_id", ids), workspaceId);
  if (e0) return fail("The rule_sources table is missing. Run supabase-greg-model-migration.sql.", 409);
  const found = new Map(((cur || []) as any[]).map((x) => [String(x.rule_id), x]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) return fail(`Not in the rule library: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " and others" : ""}.`, 404);

  const now = new Date().toISOString();
  const updated: any[] = [];
  // Signature columns exist once supabase-rule-revalidation-migration.sql has run.
  const { error: sigErr } = await inWorkspace(admin.from("rule_sources").select("validated_sig").limit(1), workspaceId);
  const sigs = sigErr ? null : await refSignatures(admin);
  for (const id of ids) {
    const row = found.get(id);
    const patch = {
      source: row.source || source,
      link: row.link || link,
      version_checked: row.version_checked || txt(b.version_checked, 200),
      checked_on: checkedOn, status: "validated", updated_by: userId, updated_at: now,
      ...(sigs ? { validated_sig: sigText(ruleSignature(id, sigs)), recheck_reason: null } : {}),
    };
    const { data, error } = await inWorkspace(admin.from("rule_sources").update(patch).eq("rule_id", id), workspaceId).select("*").single();
    if (error) return fail(`${id}: ${error.message}`, 500);
    updated.push(data);
  }
  return NextResponse.json({ ok: true, rules: fillRuleMeta(updated), count: updated.length });
}
