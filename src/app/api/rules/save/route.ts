import { NextResponse } from "next/server";
import { fail, wsAdminRequest } from "@/lib/route-helpers";
import { fillRuleMeta, inWorkspace, seedRuleLibrary } from "@/lib/rule-library";
import { CONFIDENCES } from "@/lib/greg-model";
import { signatureForValidation } from "@/lib/rule-revalidation";

export const runtime = "nodejs";

// POST /api/rules/save  (workspace admin; edits the active workspace's Rule library)
// Body: { rule_id, source, link, version_checked, checked_on (yyyy-mm-dd), notes, validate?: boolean, unvalidate?: boolean,
//         confidence?: "High" | "Medium" | "Low" | "" , cadence?: "recurring" | "one_time" | "" }
// confidence / cadence override the rule's default on the next run ("" = use the
// default); they need supabase-greg-answers-migration.sql.
// Saving a source on a not-started rule moves it to not_validated. validate
// marks it validated (needs a source); its findings can then go to clients on
// the next run.
export async function POST(request: Request) {
  const r = await wsAdminRequest();
  if (!r.ok) return r.res;
  const { admin, userId, workspaceId } = r;
  const b = await request.json().catch(() => ({}));
  const ruleId = String(b?.rule_id || "");
  if (!ruleId) return fail("Missing rule");

  // Register rules added after the workspace was seeded (XF-1, JW-1, ...) get their row first.
  await seedRuleLibrary(admin, workspaceId, userId).catch(() => null);
  const { data: cur, error: e0 } = await inWorkspace(admin.from("rule_sources").select("*").eq("rule_id", ruleId), workspaceId).maybeSingle();
  if (e0) return fail("The rule_sources table is missing. Run supabase-greg-model-migration.sql.", 409);
  if (!cur) return fail("Rule not found", 404);

  const txt = (v: unknown, n = 2000) => { const s = String(v ?? "").trim(); return s ? s.slice(0, n) : null; };
  const source = txt(b.source);
  const link = txt(b.link, 1000);
  if (link && !/^https?:\/\//i.test(link)) return fail("The link must start with http:// or https://");
  const checkedOn = txt(b.checked_on, 10);
  if (checkedOn && !/^\d{4}-\d{2}-\d{2}$/.test(checkedOn)) return fail("Checked on must be a date.");

  let status: string = cur.status;
  if (b.validate) {
    if (!source) return fail("Record the public source before marking the rule validated.");
    status = "validated";
  } else if (b.unvalidate) status = "not_validated";
  else if (status === "not_started" && source) status = "not_validated";

  const patch: Record<string, any> = {
    source, link, version_checked: txt(b.version_checked, 200), notes: txt(b.notes, 4000),
    checked_on: checkedOn || (b.validate ? new Date().toISOString().slice(0, 10) : null),
    status, updated_by: userId, updated_at: new Date().toISOString(),
  };
  // Validating records the rule's signature (definition + the reference structure it relies on),
  // so a later reference refresh only re-opens it if the rule itself changed.
  if ("validated_sig" in cur) {
    if (b.validate) { patch.validated_sig = await signatureForValidation(admin, ruleId); patch.recheck_reason = null; }
    else if (b.unvalidate) { patch.validated_sig = null; patch.recheck_reason = null; }
  }
  const wantsMeta = "confidence" in (b || {}) || "cadence" in (b || {});
  if (wantsMeta) {
    if (!("confidence" in cur) || !("cadence" in cur)) return fail("Confidence and cadence per rule need supabase-greg-answers-migration.sql. Run it in Supabase, then save again.", 409);
    const conf = String(b.confidence ?? "").trim();
    const cad = String(b.cadence ?? "").trim();
    if (conf && !(CONFIDENCES as string[]).includes(conf)) return fail("Confidence must be High, Medium or Low.");
    if (cad && !["recurring", "one_time"].includes(cad)) return fail("Cadence must be Recurring or One-time.");
    patch.confidence = conf || null;
    patch.cadence = cad || null;
  }
  const { data, error } = await inWorkspace(admin.from("rule_sources").update(patch).eq("rule_id", ruleId), workspaceId).select("*").single();
  if (error) return fail(error.message, 500);
  return NextResponse.json({ ok: true, rule: fillRuleMeta([data as any])[0] });
}
