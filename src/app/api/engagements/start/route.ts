import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { ACTIVE_ORG_COOKIE, resolveActiveOrg } from "@/lib/active-org";
import { getOrgSettings } from "@/lib/org-settings";
import { PRODUCT } from "@/lib/product";
import { normalizeTier, TIERS } from "@/lib/greg-model";
import { normalizeFacility } from "@/lib/rule-catalog";

export const runtime = "nodejs";

const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

// Start an engagement (an audits row) for a client. Same creation path and
// access-expiry check as /api/audits/start-quarter, without the quarterly
// one-run limit. Body: { org_id?, tier, engagement_label?, facility_type,
// data_period_start, data_period_end, carry_over?: string[] }.
export async function POST(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const db = createAdminClient();
    const body = await request.json().catch(() => ({}));

    // Which client: an explicit org_id the user may act in, else the active one.
    const { orgId: activeOrg, ownOrg, isPlatformOwner, isWsAdmin, workspaceId } = await resolveActiveOrg(db, user.id);
    let orgId = activeOrg;
    if (body.org_id && body.org_id !== activeOrg) {
      const { data: o } = await db.from("organizations").select("id, workspace_id").eq("id", body.org_id).eq("product", PRODUCT).maybeSingle();
      // Owners: any client. Workspace Admins: any client in their workspace.
      let allowed = !!o?.id && (isPlatformOwner || body.org_id === ownOrg || (isWsAdmin && !!workspaceId && (o as any).workspace_id === workspaceId));
      if (o?.id && !allowed) {
        const { data: m } = await db.from("org_members").select("org_id").eq("user_id", user.id).eq("org_id", body.org_id).maybeSingle();
        allowed = !!m?.org_id;
      }
      if (!allowed) return NextResponse.json({ error: "You don't have access to that client" }, { status: 403 });
      orgId = body.org_id;
    }
    if (!orgId) return NextResponse.json({ error: "Pick a client first" }, { status: 400 });

    const { accessExpired } = await getOrgSettings(db, orgId);
    if (accessExpired && !isPlatformOwner) {
      return NextResponse.json({ error: "This client's access period has ended. Contact Amelior to renew." }, { status: 403 });
    }

    const tier = normalizeTier(body.tier);
    const label = String(body.engagement_label || "Phase 0").trim().slice(0, 80) || "Phase 0";
    const facilityType = normalizeFacility(body.facility_type);
    const start = isDate(body.data_period_start) ? body.data_period_start : null;
    const end = isDate(body.data_period_end) ? body.data_period_end : null;
    if (start && end && start > end) return NextResponse.json({ error: "The data period ends before it starts" }, { status: 400 });
    const carryOver: string[] = Array.isArray(body.carry_over) ? body.carry_over.map(String).slice(0, 20) : [];

    const { data: org } = await db.from("organizations").select("name, settings").eq("id", orgId).single();
    const { data: prev } = await db.from("audits").select("id, metadata").eq("org_id", orgId).neq("status", "archived")
      .order("created_at", { ascending: false }).limit(1).maybeSingle();

    const { data: newId, error } = await db.rpc("create_audit_with_phases", {
      p_org_id: orgId,
      p_name: `${label} · ${TIERS[tier].name}`,
      p_hospital_name: org?.name || "Hospital",
      p_description: null,
      p_lead_auditor_id: user.id,
      p_start_date: new Date().toISOString().split("T")[0],
    });
    if (error || !newId) return NextResponse.json({ error: error?.message || "Could not start the engagement" }, { status: 500 });

    // Carry-over: setup answers copy across now; the rest is recorded for setup to pick up.
    const metadata: Record<string, any> = { carry_over: carryOver, carried_from: prev?.id || null };
    const prevFacts = (prev?.metadata as any)?.setup_facts;
    if (carryOver.includes("setup_answers") && prevFacts) metadata.setup_facts = prevFacts;

    const { error: uErr } = await db.from("audits").update({
      status: "in_progress", facility_type: facilityType, tier, engagement_label: label,
      data_period_start: start, data_period_end: end, metadata,
    }).eq("id", newId);
    if (uErr) {
      return NextResponse.json({ error: `Engagement created but its details could not be saved (${uErr.message}). Has supabase-greg-model-migration.sql been run?`, auditId: newId }, { status: 500 });
    }

    // Facility type also lives at the client level so later engagements inherit it.
    await db.from("organizations").update({ settings: { ...((org?.settings as any) || {}), facility_type: facilityType } }).eq("id", orgId);

    // History (best effort; the table exists once the migration has run).
    await db.from("engagement_events").insert({
      audit_id: newId, org_id: orgId, actor: user.id, action: "engagement_started",
      detail: `${label} · ${TIERS[tier].name}`,
    }).then(() => {}, () => {});

    (await cookies()).set(ACTIVE_ORG_COOKIE, orgId, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 90 });
    return NextResponse.json({ success: true, auditId: newId });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Something went wrong" }, { status: 500 });
  }
}
