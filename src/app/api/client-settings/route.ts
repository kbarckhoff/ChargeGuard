import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { DEPARTMENTS, ROUTING_FAMILIES, DEFAULT_REALIZATION_RATES, DEFAULT_CONFIDENCE_WEIGHTS } from "@/lib/greg-model";
import { fail, sessionUser } from "@/lib/route-helpers";
import { clientSettingsGate } from "@/components/findings2/multi-analyst";
import { DEFAULT_THRESHOLDS, thresholdsFrom } from "@/lib/rule-thresholds";

export const runtime = "nodejs";

// POST /api/client-settings { routing, realization_rates, confidence_weights, rule_thresholds? }
// Per-client settings for the active client, in organizations.settings:
//   routing             { [RuleFamily]: Department }  (only overrides are kept)
//   realization_rates   { medicare, medicare_advantage, commercial, medicaid, self_pay: 0..1 } (share of charges collected)
//   confidence_weights  { High, Medium, Low: 0..1 } (an older Expected key is read as Medium)
// They apply on the next run (routing, rates) and immediately on Summary (weights).
// Only platform owners and Super Users (Admin role, src/lib/roles.ts) may save;
// everyone else gets 403 and sees the page read-only.
export async function POST(request: Request) {
  const user = await sessionUser();
  if (!user) return fail("Not authenticated", 401);
  const admin = createAdminClient();
  const gate = await clientSettingsGate(admin, user.id);
  if (!gate.ok) return fail(gate.error, gate.status);
  const { orgId } = await resolveActiveOrg(admin, user.id);
  if (!orgId) return fail("No client selected", 404);
  const body = await request.json().catch(() => ({}));

  const routing: Record<string, string> = {};
  for (const f of ROUTING_FAMILIES) {
    const v = body?.routing?.[f.key];
    if (typeof v === "string" && (DEPARTMENTS as readonly string[]).includes(v) && v !== f.dept) routing[f.key] = v;
  }
  const rate = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 1000) / 1000 : null; };
  const rates: Record<string, number> = {};
  for (const k of Object.keys(DEFAULT_REALIZATION_RATES)) {
    const n = rate(body?.realization_rates?.[k]);
    if (n == null) return fail("Realization rates must be between 0% and 100%.");
    rates[k] = n;
  }
  const weights: Record<string, number> = {};
  for (const k of Object.keys(DEFAULT_CONFIDENCE_WEIGHTS)) {
    const n = rate(body?.confidence_weights?.[k] ?? (k === "Medium" ? body?.confidence_weights?.Expected : undefined));
    if (n == null) return fail("Confidence weights must be between 0 and 1.");
    weights[k] = n;
  }

  // Rule thresholds (build guide 3.2): only values that differ from the default are kept, so a later
  // change to a default reaches every client that has not set its own value.
  const th = thresholdsFrom(body?.rule_thresholds);
  const thOverrides: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(th)) {
    const d = (DEFAULT_THRESHOLDS as any)[k];
    if (k === "kxThresholdByYear") { const diff = Object.fromEntries(Object.entries(v as Record<string, number>).filter(([y, n]) => d[y] !== n)); if (Object.keys(diff).length) thOverrides[k] = diff; }
    else if (JSON.stringify(v) !== JSON.stringify(d)) thOverrides[k] = v;
  }

  const { data: org } = await admin.from("organizations").select("settings").eq("id", orgId).single();
  const settings = { ...((org?.settings || {}) as Record<string, unknown>), routing, realization_rates: rates, confidence_weights: weights,
    ...(body && "rule_thresholds" in body ? { rule_thresholds: thOverrides } : {}) };
  const { error } = await admin.from("organizations").update({ settings }).eq("id", orgId);
  if (error) return fail(error.message, 500);

  // Threshold change log (build guide 3.2): one row per changed threshold, with who and when.
  if (body && "rule_thresholds" in body) {
    const before = thresholdsFrom((org?.settings as any)?.rule_thresholds);
    const rows = Object.keys(th).filter((k) => JSON.stringify((before as any)[k]) !== JSON.stringify((th as any)[k])).map((k) => ({
      organization_id: orgId, key: k, old_value: (before as any)[k], new_value: (th as any)[k], default_value: (DEFAULT_THRESHOLDS as any)[k],
      changed_by: user.id, changed_by_email: (user as any).email ?? null,
    }));
    if (rows.length) { try { await admin.from("threshold_changes").insert(rows); } catch { /* table arrives with supabase-cdm-review-migration.sql */ } }
  }

  // History on the client's newest open engagement, if any.
  const { data: a } = await admin.from("audits").select("id").eq("org_id", orgId).neq("status", "archived").order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (a?.id) {
    try {
      await admin.from("engagement_events").insert({ audit_id: a.id, org_id: orgId, actor: user.id, action: "Changed client settings",
        detail: `${Object.keys(routing).length} routing override${Object.keys(routing).length === 1 ? "" : "s"}; realization rates, confidence weights${Object.keys(thOverrides).length ? ` and ${Object.keys(thOverrides).length} threshold change${Object.keys(thOverrides).length === 1 ? "" : "s"}` : ""} saved` });
    } catch { /* best effort */ }
  }
  return NextResponse.json({ ok: true });
}
