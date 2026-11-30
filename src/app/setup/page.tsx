import { createClient } from "@/lib/supabase/server";
import { createClient as createAdminClientLib } from "@supabase/supabase-js";
import { resolveActiveOrg } from "@/lib/active-org";
import { getActor } from "@/lib/roles";
import { AssessmentFlow } from "@/components/assessment/AssessmentFlow";
import { normalizeFacility } from "@/lib/rule-catalog";
import { EmptyState } from "@/components/ui/shared";
import { ClipboardList } from "lucide-react";
import { resolveActiveEngagement } from "@/lib/active-engagement";
import Link from "next/link";

// Setup tab: for now this is the existing assessment flow (intake, imports,
// review, peer, run). Phase 2 replaces it with the tiered setup stepper.
export default async function SetupPage({ searchParams }: { searchParams: Promise<{ auditId?: string }> }) {
  const { auditId: wantedId } = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  const admin = createAdminClientLib(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  const { orgId: __org } = await resolveActiveOrg(admin, user!.id);
  const profile = { org_id: __org };
  // The engagement from ?auditId (when it belongs to this client), else the newest active one.
  const picked = await resolveActiveEngagement(admin, profile?.org_id, wantedId);
  let audit: any = null;
  if (picked) {
    const { data } = await admin.from("audits").select("*").eq("id", picked.id).maybeSingle();
    audit = data;
  }

  if (!audit) {
    return (
      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-xl mx-auto">
          <EmptyState icon={ClipboardList} title="No engagement yet" description="Start an engagement for this client to begin setup, imports and the run." action={<Link href="/portfolio?start=1" className="inline-flex px-3.5 py-2 rounded-md bg-[#197ff9] text-white text-[13px] font-semibold hover:bg-[#0a6cff]">Start an engagement</Link>} />
        </div>
      </div>
    );
  }

  // findings stats (paginated)
  const findings: { severity: string; status: string; financial_impact: number | null }[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await admin.from("findings").select("severity, status, financial_impact").eq("audit_id", audit.id).range(off, off + 999);
    if (error || !data || data.length === 0) break;
    findings.push(...data);
    if (data.length < 1000) break;
  }
  const cnt = async (t: string) => (await admin.from(t).select("id", { count: "exact", head: true }).eq("audit_id", audit.id)).count || 0;
  const chargeItems = await cnt("charge_items");
  const counts = { ru: await cnt("charge_usage"), formulary: await cnt("charge_formulary"), claims: await cnt("claim_lines"), claims_extract: await cnt("claims_extract"), item_master: await cnt("item_master"), gl: await cnt("gl_departments") };
  // Per-competitor peer price counts (for loaded status + per-row lock)
  const peerCounts: Record<string, number> = {};
  for (let off = 0; ; off += 1000) {
    const { data } = await admin.from("peer_prices").select("competitor").eq("audit_id", audit.id).range(off, off + 999);
    if (!data || data.length === 0) break;
    for (const r of data) peerCounts[r.competitor] = (peerCounts[r.competitor] || 0) + 1;
    if (data.length < 1000) break;
  }

  // Peer Setup (adding competitor price-transparency files) is permissioned: super
  // users and analysts can always, plus any user the admin granted the peer flag.
  const actor = await getActor(admin, user!.id);
  const isOwner = actor.canManagePeers;

  const stats = {
    critical: findings.filter((f) => f.severity === "critical").length,
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
    low: findings.filter((f) => f.severity === "low").length,
    total: findings.length,
    open: findings.filter((f) => f.status === "open").length,
    impact: findings.reduce((s, f) => s + (f.financial_impact || 0), 0),
  };

  return (
    <AssessmentFlow
      auditId={audit.id}
      hospitalName={audit.hospital_name || "Sample Hospital"}
      auditName={audit.name || "CDM Review"}
      chargeItems={chargeItems}
      counts={counts}
      stats={stats}
      peerCounts={peerCounts}
      isOwner={isOwner}
      disabledRules={Array.isArray(audit.disabled_rules) ? audit.disabled_rules : []}
      status={audit.status || "in_progress"}
      intakeLocked={!!(audit.metadata as any)?.intake_locked}
      reviewPeriod={(audit.metadata as any)?.review_period || ""}
      lowVolume={(audit.metadata as any)?.low_volume_threshold ?? null}
      initialComps={Array.isArray((audit.metadata as any)?.competitors) ? (audit.metadata as any).competitors : null}
      facilityType={normalizeFacility(audit.facility_type as any)}
    />
  );
}
