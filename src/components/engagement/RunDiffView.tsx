"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_S, Callout, Card, Kpi, TD, TH } from "@/components/setup/ui";
import { money } from "@/lib/opportunity";
import { diffViewRows, signedMoney, whenLabel, type DiffHeadline, type DiffKind, type DiffViewRow } from "@/components/findings2/multi-analyst";

// Re-run comparison: what changed between the engagement's latest run and the
// run before it. Reads GET /api/scan-jobs/<auditId>/diff one list at a time.

const KINDS: { kind: DiffKind; title: string; cap: string }[] = [
  { kind: "new", title: "New findings", cap: "Found by this run, not by the run before it." },
  { kind: "resolved", title: "Resolved", cap: "Found by the run before, not by this run. Usually the fix landed in the CDM." },
  { kind: "changed", title: "Changed", cap: "Found by both runs, with a different status or dollar figure." },
];
const PAGE_SIZE = 50;

const cash = (n: number | null) => (n == null ? "—" : money(n));

/** "Since last run" card for Summary (and History). */
export function SinceLastRunCard({ auditId, head }: { auditId: string; head: DiffHeadline | null }) {
  const q = `auditId=${auditId}`;
  if (!head) {
    return (
      <Card title="Since last run" cap="Appears after the analysis has run twice on this engagement.">
        <div className="px-4 py-3 text-[13px] text-[#64748b]">No comparison yet.</div>
      </Card>
    );
  }
  if (head.firstRun) {
    return (
      <Card title="Since last run" cap={`Run on ${whenLabel(head.at)}`}>
        <div className="px-4 py-3 text-[13px] text-[#64748b]">This was the first run, so there is nothing to compare yet. {head.newCount.toLocaleString("en-US")} findings found.</div>
      </Card>
    );
  }
  return (
    <Card title="Since last run" cap={`Latest run ${whenLabel(head.at)} compared with the run before it`} right={<Link className="text-[12px] text-[#197ff9] hover:underline" href={`/summary?${q}&view=changes`}>See the changes</Link>}>
      <div className="grid grid-cols-4 gap-3 p-4">
        <Kpi label="New" value={head.newCount.toLocaleString("en-US")} band={head.netNew ? `${money(head.netNew)} net` : "findings"} />
        <Kpi label="Resolved" value={head.resolvedCount.toLocaleString("en-US")} band={head.netResolved ? `${money(head.netResolved)} net` : "findings"} />
        <Kpi label="Changed" value={head.changedCount.toLocaleString("en-US")} band={head.netChanged ? `${signedMoney(head.netChanged)} net` : "status or dollars"} />
        <Kpi label="Net change" value={signedMoney(head.netChange)} band="net realizable, new minus resolved plus changed" />
      </div>
      {head.truncated && <div className="px-4 pb-3 text-[11px] text-[#b45309]">Very large comparison: the dollar change counts the first 5,000 rows of each list. The counts are complete.</div>}
    </Card>
  );
}

function DiffTable({ auditId, kind, title, cap }: { auditId: string; kind: DiffKind; title: string; cap: string }) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<DiffViewRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setErr(null);
    fetch(`/api/scan-jobs/${auditId}/diff?kind=${kind}&page=${page}&pageSize=${PAGE_SIZE}`)
      .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
      .then(({ ok, j }) => {
        if (!live) return;
        if (!ok) { setErr(j?.error || "Could not load the comparison"); return; }
        setTotal(Number(j.total) || 0);
        setRows(diffViewRows(auditId, kind, j.items || []));
      })
      .catch((e) => live && setErr(e?.message || "Could not load the comparison"));
    return () => { live = false; };
  }, [auditId, kind, page]);

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return (
    <Card title={`${title} (${total.toLocaleString("en-US")})`} cap={cap} right={pages > 1 ? (
      <div className="flex items-center gap-2 text-[12px] text-[#475569]">
        <button className={BTN_S} disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
        <span>Page {page} of {pages}</span>
        <button className={BTN_S} disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    ) : undefined}>
      {err ? <div className="p-4"><Callout tone="err">{err}</Callout></div> : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr>
              <th className={TH}>Finding</th><th className={TH}>Charge code</th><th className={TH}>Owner</th>
              <th className={`${TH} text-right`}>Net before</th><th className={`${TH} text-right`}>Net after</th>
              <th className={TH}>Status before</th><th className={TH}>Status after</th>
            </tr></thead>
            <tbody>
              {(rows || []).map((r) => (
                <tr key={r.key} className="hover:bg-[#f8fafc]">
                  <td className={TD}>
                    <Link className="font-semibold text-[#0f172a] hover:text-[#197ff9]" href={r.href}>{r.finding}</Link>
                    <div className="text-[11px] text-[#64748b]">{r.what}</div>
                  </td>
                  <td className={`${TD} font-mono text-[12px]`}>{r.code || "Not tied to a line"}</td>
                  <td className={TD}>{r.owner}</td>
                  <td className={`${TD} text-right tabular-nums`}>{cash(r.netBefore)}</td>
                  <td className={`${TD} text-right tabular-nums`}>{cash(r.netAfter)}</td>
                  <td className={TD}>{r.statusBefore || "—"}</td>
                  <td className={TD}>{r.statusAfter || "—"}</td>
                </tr>
              ))}
              {rows && !rows.length && <tr><td className={TD} colSpan={7}><span className="text-[#64748b]">None.</span></td></tr>}
              {!rows && <tr><td className={TD} colSpan={7}><span className="text-[#64748b]">Loading…</span></td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** Full view at /summary?view=changes. */
export function RunDiffView({ auditId, sub, head }: { auditId: string; sub: string; head: DiffHeadline | null }) {
  const q = `auditId=${auditId}`;
  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Changes since last run" sub={sub} actions={<Link className={BTN_S} href={`/summary?${q}`}>Back to Summary</Link>} />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <SinceLastRunCard auditId={auditId} head={head} />
        {head && !head.firstRun ? KINDS.map((k) => <DiffTable key={k.kind} auditId={auditId} {...k} />) : null}
        <div className="text-[12px] text-[#64748b]">Findings are matched across runs by rule and charge code (or rule, basis and title when a finding isn&apos;t tied to one CDM line). Links open the finding in Findings, searched by its charge code.</div>
      </div>
    </div>
  );
}
