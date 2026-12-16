import { readRuleSourcesForOrg } from "@/lib/rule-library";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { getActor } from "@/lib/roles";
import { normalizeFacility } from "@/lib/rule-catalog";
import { normalizeTier } from "@/lib/greg-model";
import { EmptyState } from "@/components/ui/shared";
import { ClipboardList } from "lucide-react";
import { resolveActiveEngagement } from "@/lib/active-engagement";
import { SetupFlow } from "@/components/setup/SetupFlow";
import { SETUP_STEP_KEYS, type SetupData, type SetupStepKey } from "@/components/setup/types";
import Link from "next/link";

// Setup tab: the tiered setup stepper (engagement, questions, imports, review,
// peer, run). /setup?auditId=&step=
export default async function SetupPage({ searchParams }: { searchParams: Promise<{ auditId?: string; step?: string }> }) {
  const { auditId: wantedId, step } = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createAdminClient();

  const { orgId } = await resolveActiveOrg(admin, user!.id);
  const picked = await resolveActiveEngagement(admin, orgId, wantedId);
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

  const cnt = async (t: string) => (await admin.from(t).select("id", { count: "exact", head: true }).eq("audit_id", audit.id)).count || 0;
  const [cdm, ru, formulary, claims_extract, item_master, gl, findings, claims_pro, claims_ip, encounters, pbd_sites, contracts, ccr] = await Promise.all([
    cnt("charge_items"), cnt("charge_usage"), cnt("charge_formulary"), cnt("claims_extract"), cnt("item_master"), cnt("gl_departments"), cnt("findings"),
    cnt("claims_professional"), cnt("claims_inpatient"), cnt("encounter_log"), cnt("pbd_sites"), cnt("payer_contracts"), cnt("cost_report_ccr"),
  ]);

  // Per-competitor peer price counts (loaded status in Peer Setup).
  const peerCounts: Record<string, number> = {};
  for (let off = 0; ; off += 1000) {
    const { data } = await admin.from("peer_prices").select("competitor").eq("audit_id", audit.id).range(off, off + 999);
    if (!data || data.length === 0) break;
    for (const r of data) peerCounts[r.competitor] = (peerCounts[r.competitor] || 0) + 1;
    if (data.length < 1000) break;
  }

  // Rule-to-Source map (global). null = table missing or empty, so validation
  // is not applied yet (the scan behaves the same way).
  let ruleSources: { rule_id: string; status: string }[] | null = null;
  {
    const { data, error } = await readRuleSourcesForOrg(admin, orgId, "rule_id, status");
    if (!error && data && data.length) ruleSources = data as any;
  }
  // Reference files the run uses (vintages).
  const { data: refs } = await admin.from("cms_reference_sources").select("key, vintage, last_refreshed, status");

  const actor = await getActor(admin, user!.id);
  const md = (audit.metadata || {}) as Record<string, any>;

  const data: SetupData = {
    auditId: audit.id,
    clientName: audit.hospital_name || "",
    engagementLabel: audit.engagement_label || "Phase 0",
    tier: normalizeTier(audit.tier),
    tierSaved: audit.tier != null,
    facilityType: normalizeFacility(audit.facility_type),
    periodStart: audit.data_period_start || null,
    periodEnd: audit.data_period_end || null,
    lowVolume: md.low_volume_threshold ?? null,
    disabledRules: Array.isArray(audit.disabled_rules) ? audit.disabled_rules.map(String) : [],
    facts: (md.setup_facts || {}) as Record<string, string>,
    chartSamples: Array.isArray(md.chart_samples) ? md.chart_samples : [],
    counts: { cdm, ru, formulary, claims_extract, item_master, gl, claims_pro, claims_ip, encounters, pbd_sites, contracts, ccr },
    findings,
    lastRun: md.last_run || null,
    blockedAtLastRun: Array.isArray(md.blocked_rules) ? md.blocked_rules : null,
    peerCounts,
    competitors: Array.isArray(md.competitors) ? md.competitors : null,
    canManagePeers: !!actor.canManagePeers,
    locked: audit.status === "completed",
    ruleSources,
    references: ((refs as any[]) || []).map((r) => ({ key: r.key, vintage: r.vintage || null, status: r.status || null })),
  };

  const initialStep: SetupStepKey = (SETUP_STEP_KEYS as readonly string[]).includes(step || "") ? (step as SetupStepKey) : "engagement";
  return <SetupFlow data={data} initialStep={initialStep} />;
}
