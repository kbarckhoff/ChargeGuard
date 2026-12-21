import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { resolveActiveEngagement } from "@/lib/active-engagement";
import { DEPARTMENTS, normalizeTier, TIERS } from "@/lib/greg-model";
import { loadAllFindings, loadRuleSources, resolveColumns, summarize } from "@/components/findings2/server";
import { FindingsApp, type FindingsMeta } from "@/components/findings2/FindingsApp";

// Findings: the uploaded CDM as a spreadsheet (the file's own columns), a left
// filter pane, a bottom pane per line and a finding drawer. Rapid tier and the
// "Not tied to a CDM line" report list one finding per row. /findings?auditId=
export default async function FindingsPage({ searchParams }: { searchParams: Promise<{ auditId?: string; report?: string; rule?: string; q?: string }> }) {
  const sp = await searchParams;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const admin = createAdminClient();
  const { orgId } = await resolveActiveOrg(admin, user!.id);
  const picked = await resolveActiveEngagement(admin, orgId, sp.auditId);

  const Box = ({ title, children }: { title: string; children: React.ReactNode }) => (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="max-w-xl mx-auto mt-10 rounded-lg border border-[#e5e9f0] bg-[#f8fafc] p-5">
        <div className="text-[15px] font-semibold text-[#0f172a]">{title}</div>
        <div className="mt-2 text-[13px] text-[#475569] leading-relaxed">{children}</div>
      </div>
    </div>
  );

  if (!picked || !orgId) {
    return (
      <Box title="No engagement yet">
        Start an engagement for this client, load the files and run the analysis to see findings.{" "}
        <Link href="/portfolio?start=1" className="text-[#197ff9] font-semibold">Start an engagement</Link>
      </Box>
    );
  }

  const { data: audit } = await admin.from("audits").select("*").eq("id", picked.id).maybeSingle();
  const a = (audit || {}) as any;

  const all = await loadAllFindings(admin, picked.id);
  if (all.missing) {
    return (
      <Box title="One database update is needed">
        The Findings page uses the client-facing finding fields (status, owner, report tab, net realizable).
        Run <span className="font-mono text-[12px]">supabase-greg-model-migration.sql</span> in the Supabase SQL editor,
        then run the analysis again from Setup so each finding gets those fields.
      </Box>
    );
  }
  if (all.error) return <Box title="Findings could not load">{all.error}</Box>;

  const [{ count: lineCount }, cols, ruleSources, { data: org }, { count: earlierCount }] = await Promise.all([
    admin.from("charge_items").select("id", { count: "exact", head: true }).eq("audit_id", picked.id),
    resolveColumns(admin, orgId, picked.id),
    loadRuleSources(admin, orgId),
    admin.from("organizations").select("settings").eq("id", orgId).maybeSingle(),
    admin.from("audits").select("id", { count: "exact", head: true }).eq("org_id", orgId).neq("id", picked.id).lt("created_at", a.created_at || new Date().toISOString()),
  ]);
  const sum = summarize(all.rows);
  const tier = normalizeTier(a.tier);

  const meta: FindingsMeta = {
    auditId: picked.id,
    userId: user!.id,
    tier,
    tierName: TIERS[tier].name,
    locked: a.status === "completed",
    totalLines: lineCount || 0,
    totalFindings: all.rows.length,
    internalOnlyCount: all.rows.filter((f: any) => f.client_status === "internal_only").length,
    notTiedCount: sum.notTied,
    columns: cols.columns,
    columnsSource: cols.source,
    fileColumns: cols.fileColumns,
    fileName: cols.fileName,
    tabCounts: sum.tabCounts,
    sections: sum.sections,
    findingTypes: sum.findingTypes,
    ruleSources,
    rates: (((org as any)?.settings || {}).realization_rates || null) as Record<string, number> | null,
    hasEarlier: (earlierCount || 0) > 0,
    departments: [...DEPARTMENTS],
    initialReport: sp.report || null,
    initialQ: sp.q ? String(sp.q).slice(0, 80) : null,
    // Summary action links pass ?rule=<action key> (rule id, else category; "|one_time" suffix).
    initialKeys: sp.rule
      ? (() => { const r = sp.rule.replace(/\|one_time$/, ""); return sum.findingTypes.map((t) => t.key).filter((k) => k.startsWith(`${r}::`) || k === `::${r}`); })()
      : [],
  };

  return <FindingsApp meta={meta} />;
}
