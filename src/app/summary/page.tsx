import { PageHead } from "@/components/layout/PageHead";
import { NoEngagement } from "@/components/engagement/common";
import { SummaryView } from "@/components/engagement/SummaryView";
import { pageEngagement } from "@/lib/page-engagement";
import { grossReviewed, loadFindings, openItemsFor, opportunityFor, phaseOverridesFrom, ruleValidationOff } from "@/lib/engagement-data";
import { TIERS, normalizeTier, periodLabel } from "@/lib/greg-model";
import { latestDiffFor } from "@/lib/scan-jobs";
import { diffHeadline } from "@/components/findings2/multi-analyst";
import { cleanLogo } from "@/lib/client-logo";
import { RunDiffView } from "@/components/engagement/RunDiffView";

// Summary (opportunity): net recurring / one-time with bands, cost of inaction,
// open items, waterfall by phase, phases and SOWs, the ranked action list,
// compliance exposure and the by-department roll-up. /summary?auditId=
// ?view=changes shows the re-run comparison (new / resolved / changed).
export default async function SummaryPage({ searchParams }: { searchParams: Promise<{ auditId?: string; view?: string }> }) {
  const { auditId, view } = await searchParams;
  const { admin, ctx, orgName } = await pageEngagement(auditId);
  if (!ctx) {
    return (
      <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
        <PageHead title="Summary" sub={orgName} />
        <NoEngagement what="Summary" />
      </div>
    );
  }
  const a = ctx.audit;
  const tier0 = normalizeTier(a.tier);
  const sub0 = `${a.hospital_name || orgName} · ${TIERS[tier0].name} · ${periodLabel(a.data_period_start, a.data_period_end)}`;
  const head = diffHeadline((await latestDiffFor(admin, a.id).catch(() => null))?.diff);
  if (view === "changes") return <RunDiffView auditId={a.id} sub={sub0} head={head} />;
  const { rows, migrationMissing } = await loadFindings(admin, a.id);
  const opp = opportunityFor(ctx, rows);
  const gross = migrationMissing || !rows.length ? 0 : await grossReviewed(admin, a.id);
  const { data: wbs, error: wbErr } = await admin.from("workbooks").select("department, status").eq("audit_id", a.id);
  const tier = normalizeTier(a.tier);

  return (
    <SummaryView
      auditId={a.id}
      clientName={a.hospital_name || orgName}
      sub={`${a.hospital_name || orgName} · ${TIERS[tier].name} · ${periodLabel(a.data_period_start, a.data_period_end)}${a.data_period_start ? ", annualized" : ""}`}
      rapid={tier === "rapid"}
      locked={ctx.locked}
      migrationMissing={migrationMissing}
      totalFindings={rows.length}
      opp={opp}
      openItems={openItemsFor(a).length}
      grossReviewed={gross}
      workbooksNotBack={wbErr ? 0 : (wbs || []).filter((w: any) => w.status === "sent").length}
      validationOff={await ruleValidationOff(admin, ctx.orgId)}
      diffHead={head}
      phaseOverrides={phaseOverridesFrom(a)}
      logo={cleanLogo(ctx.settings?.logo)}
    />
  );
}
