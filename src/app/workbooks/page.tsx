import { PageHead } from "@/components/layout/PageHead";
import { NoEngagement } from "@/components/engagement/common";
import { WorkbooksView, type DeptWorkbook, type OpenItemRow } from "@/components/engagement/WorkbooksView";
import { pageEngagement } from "@/lib/page-engagement";
import { clientFacing, loadFindings, openItemsFor, opportunityFor, ruleValidationOff } from "@/lib/engagement-data";
import { DEPARTMENTS, validationAckOf } from "@/lib/greg-model";
import { QUESTION_BY_ID, isAnswered } from "@/lib/setup-questions";

// Workbooks: one per owning department with at least one client-facing
// finding, plus the open items (rules blocked by setup questions).
// /workbooks?auditId=&dept=
export default async function WorkbooksPage({ searchParams }: { searchParams: Promise<{ auditId?: string; dept?: string }> }) {
  const { auditId, dept } = await searchParams;
  const { admin, ctx, orgName } = await pageEngagement(auditId);
  if (!ctx) {
    return (
      <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
        <PageHead title="Workbooks" sub={orgName} />
        <NoEngagement what="Workbooks" />
      </div>
    );
  }
  const a = ctx.audit;
  const { rows, migrationMissing } = await loadFindings(admin, a.id);
  const { data: wbRows, error: wbErr } = await admin.from("workbooks").select("*").eq("audit_id", a.id);
  const opp = opportunityFor(ctx, rows);
  const wbBy = new Map<string, any>((wbRows || []).map((w: any) => [w.department, w]));

  const depts: DeptWorkbook[] = [];
  for (const d of DEPARTMENTS) {
    const mine = rows.filter((f) => clientFacing(f) && (f.owner_dept || "Chargemaster / Finance") === d);
    if (!mine.length) continue;
    const roll = opp.byDept.find((x) => x.dept === d);
    const qs = mine.filter((f) => (f.question || "").trim());
    const lines = mine.filter((f) => !(f.question || "").trim());
    const w = wbBy.get(d);
    depts.push({
      dept: d,
      questions: qs.length,
      questionsByLevel: { gate: qs.filter((f) => (f.question_level || f.level) === "gate").length, dollars: qs.filter((f) => (f.question_level || f.level) === "$").length, compliance: qs.filter((f) => (f.question_level || f.level) === "compliance").length },
      answered: qs.filter((f) => f.client_status === "answered").length,
      lines: lines.length,
      done: lines.filter((f) => f.client_status === "done").length,
      wontChange: lines.filter((f) => f.client_status === "wont_change").length,
      recurring: roll?.recurring || 0, oneTime: roll?.oneTime || 0, exposure: roll?.exposure || 0,
      status: w?.status || "draft", contact: w?.contact_email || "", version: w?.version || 1,
      sentAt: w?.sent_at || null, returnedAt: w?.returned_at || null, importedAt: w?.imported_at || null,
    });
  }

  const facts = (a.metadata?.setup_facts || {}) as Record<string, string>;
  const openItems: OpenItemRow[] = openItemsFor(a).map((o) => {
    const q = QUESTION_BY_ID[o.question_id];
    return {
      rule: o.rule, what: o.what, qid: o.question_id, qn: q?.n ?? null, owner: o.owner || q?.owner || "",
      askedIn: o.askedIn, askedStatus: o.askedIn ? (wbBy.get(o.askedIn)?.status || "draft") : null,
      answeredNow: isAnswered(facts[o.question_id]),
    };
  });

  return (
    <WorkbooksView
      auditId={a.id}
      locked={ctx.locked}
      migrationMissing={migrationMissing || !!wbErr}
      hasFindings={rows.length > 0}
      depts={depts}
      initialDept={dept && depts.some((x) => x.dept === dept) ? dept : depts[0]?.dept || null}
      openItems={openItems}
      lastRun={a.metadata?.last_run?.at || null}
      validationOff={await ruleValidationOff(admin, ctx.orgId)}
      validationAck={validationAckOf(a)}
    />
  );
}
