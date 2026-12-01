import { engagementPart2, scrubClaimIds } from "@/lib/part2";
import { Lock } from "lucide-react";
import { PageHead } from "@/components/layout/PageHead";
import { MigrationNote, NoEngagement } from "@/components/engagement/common";
import { DownloadButton } from "@/components/engagement/DownloadButton";
import { TD, TH } from "@/components/setup/ui";
import { pageEngagement } from "@/lib/page-engagement";
import { splitEventDetail } from "@/lib/engagement-data";
import { latestDiffFor } from "@/lib/scan-jobs";
import { diffHeadline } from "@/components/findings2/multi-analyst";
import { SinceLastRunCard } from "@/components/engagement/RunDiffView";

// History: the append-only engagement_events log for the active engagement.
export default async function HistoryPage({ searchParams }: { searchParams: Promise<{ auditId?: string }> }) {
  const { auditId } = await searchParams;
  const { admin, ctx, orgName } = await pageEngagement(auditId);
  if (!ctx) {
    return (
      <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
        <PageHead title="History" sub={orgName} />
        <NoEngagement what="History" />
      </div>
    );
  }
  const { data, error } = await admin.from("engagement_events").select("id, created_at, action, detail, actor")
    .eq("audit_id", ctx.audit.id).order("created_at", { ascending: false }).limit(1000);
  const rows = data || [];
  const p2 = engagementPart2(ctx.audit).applies;   // 42 CFR Part 2: no claim references in the history
  const head = diffHeadline((await latestDiffFor(admin, ctx.audit.id).catch(() => null))?.diff);
  const actors = [...new Set(rows.map((e: any) => e.actor).filter(Boolean))] as string[];
  const names = new Map<string, string>();
  if (actors.length) {
    const { data: us } = await admin.from("users").select("id, full_name, email").in("id", actors);
    for (const u of us || []) names.set(u.id, u.full_name || u.email || "");
  }
  const when = (d: string) => new Date(d).toLocaleString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }).replace(",", "");

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="History" sub="Every import, run, exclusion and workbook for this engagement." actions={
        <div className="flex items-center gap-2">
          <span className="inline-block border border-[#e5e9f0] bg-[#f8fafc] text-[#475569] rounded px-2 py-1 text-[12px]"><Lock size={12} strokeWidth={1.75} className="inline-block align-[-1px] mr-1" aria-hidden />Locked: entries can&apos;t be edited or deleted</span>
          <DownloadButton url={`/api/history/export?auditId=${ctx.audit.id}`} label="Export" disabled={!!error || !rows.length} />
        </div>
      } />
      <div className="px-6 pb-8 flex flex-col gap-3">
        {error && <MigrationNote />}
        {head && <SinceLastRunCard auditId={ctx.audit.id} head={head} />}
        <div className="bg-white border border-[#e5e9f0] rounded-lg overflow-hidden">
          <table className="w-full">
            <thead><tr><th className={TH}>When (UTC)</th><th className={TH}>Action</th><th className={TH}>Department</th><th className={TH}>Detail</th><th className={TH}>By</th></tr></thead>
            <tbody>
              {rows.map((e: any) => {
                const s = splitEventDetail(p2 ? scrubClaimIds(e.detail) : e.detail);
                return (
                  <tr key={e.id}>
                    <td className={`${TD} tabular-nums whitespace-nowrap`}>{when(e.created_at)}</td>
                    <td className={`${TD} font-semibold text-[#0f172a]`}>{e.action}</td>
                    <td className={TD}>{s.dept || "—"}</td>
                    <td className={`${TD} text-[#64748b]`}>{s.detail || "—"}</td>
                    <td className={TD}>{names.get(e.actor) || "—"}</td>
                  </tr>
                );
              })}
              {!rows.length && !error && <tr><td className={TD} colSpan={5}><span className="text-[#64748b]">Nothing recorded yet.</span></td></tr>}
            </tbody>
          </table>
        </div>
        <div className="text-[12px] text-[#64748b]">History is append-only. A mistake is fixed with a new entry; the original stays visible.</div>
      </div>
    </div>
  );
}
