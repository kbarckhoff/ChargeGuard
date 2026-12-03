import { PageHead } from "@/components/layout/PageHead";
import { NoEngagement } from "@/components/engagement/common";
import { ReportsView } from "@/components/engagement/ReportsView";
import { pageEngagement } from "@/lib/page-engagement";
import { clientFacing, loadFindings, ruleValidationOff } from "@/lib/engagement-data";
import { DEPARTMENTS, validationAckOf } from "@/lib/greg-model";

// Reports: Act / Decide / Explore / Internal downloads for the engagement.
// Only files that really exist are downloadable; the rest say "Not built yet".
export default async function ReportsPage({ searchParams }: { searchParams: Promise<{ auditId?: string }> }) {
  const { auditId } = await searchParams;
  const { admin, ctx, orgName } = await pageEngagement(auditId);
  if (!ctx) {
    return (
      <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
        <PageHead title="Reports" sub={orgName} />
        <NoEngagement what="Reports" />
      </div>
    );
  }
  const a = ctx.audit;
  const { rows, migrationMissing } = await loadFindings(admin, a.id);
  const depts = DEPARTMENTS.filter((d) => rows.some((f) => clientFacing(f) && (f.owner_dept || "Chargemaster / Finance") === d));

  // "Last made" from history, where the app records it.
  const last: Record<string, string> = {};
  const { data: ev } = await admin.from("engagement_events").select("action, created_at")
    .eq("audit_id", a.id).in("action", ["Built workbook", "Created SOW draft", "Downloaded scoping sheet", "Ran analysis"])
    .order("created_at", { ascending: false }).limit(200);
  for (const e of ev || []) if (!last[e.action]) last[e.action] = e.created_at;

  return (
    <ReportsView
      auditId={a.id}
      migrationMissing={migrationMissing}
      hasFindings={rows.length > 0}
      depts={depts}
      lastWorkbook={last["Built workbook"] || null}
      lastScoping={last["Downloaded scoping sheet"] || null}
      lastRun={last["Ran analysis"] || a.metadata?.last_run?.at || null}
      validationOff={await ruleValidationOff(admin, ctx.orgId)}
      validationAck={validationAckOf(a)}
    />
  );
}
