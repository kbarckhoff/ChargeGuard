import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { isAuditLocked } from "@/lib/audit-lock";
import { normalizeTier, periodLabel, TIERS, TIER_KEYS } from "@/lib/greg-model";
import { FACILITY_TYPES, normalizeFacility } from "@/lib/rule-catalog";
import { FACILITY_PROFILE_LABEL, isAnswered } from "@/lib/setup-questions";

export const runtime = "nodejs";

const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

// Update an engagement's setup fields (Setup > Engagement).
// Body: { auditId, tier?, facilityType?, dataPeriodStart?, dataPeriodEnd?,
//         lowVolumeThreshold?, engagementLabel? }. Only the keys sent change.
// The facility profile and data period also fill setup questions 16 and 3 when
// those are still blank, so the analyst doesn't answer them twice.
export async function POST(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const db = createAdminClient();
    const { orgId } = await resolveActiveOrg(db, user.id);

    const b = await request.json().catch(() => ({}));
    const auditId = b?.auditId;
    if (!auditId) return NextResponse.json({ error: "auditId is required" }, { status: 400 });

    const { data: a } = await db.from("audits").select("*").eq("id", auditId).maybeSingle();
    if (!a || (a as any).org_id !== orgId) return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });
    if (await isAuditLocked(db, auditId)) return NextResponse.json({ error: "This engagement is completed (locked)." }, { status: 409 });

    const meta: Record<string, any> = { ...(((a as any).metadata as any) || {}) };
    const facts: Record<string, string> = { ...(meta.setup_facts || {}) };
    const cols: Record<string, any> = {};
    const notes: string[] = [];

    if (b.tier !== undefined) {
      if (!(TIER_KEYS as string[]).includes(b.tier)) return NextResponse.json({ error: "Unknown tier" }, { status: 400 });
      const t = normalizeTier(b.tier);
      cols.tier = t;
      notes.push(`Tier set to ${TIERS[t].name}`);
    }
    if (b.facilityType !== undefined) {
      if (!FACILITY_TYPES.some((f) => f.value === b.facilityType)) return NextResponse.json({ error: "Unknown facility profile" }, { status: 400 });
      const ft = normalizeFacility(b.facilityType);
      cols.facility_type = ft;
      if (!isAnswered(facts.q16) && FACILITY_PROFILE_LABEL[ft]) facts.q16 = FACILITY_PROFILE_LABEL[ft];
      notes.push(`Facility profile set to ${FACILITY_PROFILE_LABEL[ft] || ft}`);
    }
    if (b.dataPeriodStart !== undefined || b.dataPeriodEnd !== undefined) {
      const s = b.dataPeriodStart === undefined ? (a as any).data_period_start : (isDate(b.dataPeriodStart) ? b.dataPeriodStart : null);
      const e = b.dataPeriodEnd === undefined ? (a as any).data_period_end : (isDate(b.dataPeriodEnd) ? b.dataPeriodEnd : null);
      if (s && e && s > e) return NextResponse.json({ error: "The data period ends before it starts" }, { status: 400 });
      cols.data_period_start = s || null;
      cols.data_period_end = e || null;
      if (s && e && !isAnswered(facts.q3)) facts.q3 = periodLabel(s, e);
      notes.push(`Data period set to ${periodLabel(s, e)}`);
    }
    if (b.engagementLabel !== undefined) {
      const label = String(b.engagementLabel || "").trim().slice(0, 80) || "Phase 0";
      cols.engagement_label = label;
      notes.push(`Engagement renamed to ${label}`);
    }
    if (b.lowVolumeThreshold !== undefined) {
      const n = Number(b.lowVolumeThreshold);
      meta.low_volume_threshold = b.lowVolumeThreshold === null || b.lowVolumeThreshold === "" || !Number.isFinite(n) || n < 0 ? null : n;
      notes.push(`Low-volume threshold set to ${meta.low_volume_threshold ?? "default"}`);
    }
    meta.setup_facts = facts;

    const { error } = await db.from("audits").update({ ...cols, metadata: meta }).eq("id", auditId);
    if (error) {
      const missingCol = /column|schema cache/i.test(error.message || "");
      return NextResponse.json({
        error: missingCol
          ? `Could not save (${error.message}). Run supabase-greg-model-migration.sql in Supabase, then try again.`
          : error.message,
      }, { status: 500 });
    }

    if (cols.facility_type) {
      const { data: org } = await db.from("organizations").select("settings").eq("id", orgId).maybeSingle();
      await db.from("organizations").update({ settings: { ...(((org as any)?.settings as any) || {}), facility_type: cols.facility_type } }).eq("id", orgId);
    }
    if (notes.length) {
      await db.from("engagement_events").insert({ audit_id: auditId, org_id: orgId, actor: user.id, action: "Updated engagement", detail: notes.join(". ") + "." }).then(() => {}, () => {});
    }
    return NextResponse.json({ ok: true, setup_facts: facts });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
