"use client";

import { money } from "@/lib/opportunity";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { PageHead } from "@/components/layout/PageHead";
import { setCachedActiveOrg } from "@/components/layout/AppSidebar";
import type { PortfolioData, PortfolioClient, AttentionItem } from "@/lib/portfolio-data";
import { StartEngagementModal } from "./StartEngagementModal";
import { AddClientModal } from "./AddClientModal";
import { BTN_P, INPUT, Info } from "./ui";

type StartFor = { orgId: string; name: string; hasPrior: boolean; facility?: PortfolioClient["facility"] };

function Kpi({ label, value, info, band }: { label: string; value: string; info?: string; band?: string }) {
  return (
    <div className="bg-white border border-[#e5e9f0] rounded-lg px-4 py-3.5">
      <div className="text-[12px] text-[#64748b]">{label}{info && <Info text={info} />}</div>
      <div className="text-[22px] font-bold text-[#0f172a] mt-1 tabular-nums">{value}</div>
      {band && <div className="text-[11px] text-[#64748b]">{band}</div>}
    </div>
  );
}

function Progress({ c }: { c: PortfolioClient }) {
  return (
    <div className="flex flex-col gap-[5px] min-w-[160px]">
      <div className="h-1.5 bg-[#e5e9f0] rounded-[3px] overflow-hidden"><i className="block h-full bg-[#0f172a] rounded-[3px]" style={{ width: `${(c.stage / 5) * 100}%` }} /></div>
      <div className="text-[11px] text-[#64748b]">{c.stageLabel}</div>
    </div>
  );
}

const fmtDate = (d: string | null) => (d ? new Date(d).toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric" }) : "—");
const TH = "text-left text-[11px] font-semibold uppercase tracking-[.04em] text-[#64748b] px-3 py-2.5 border-b border-[#e5e9f0] whitespace-nowrap bg-white sticky top-0";
const TD = "px-3 py-2.5 border-b border-[#e5e9f0] text-[13px] align-middle";

export function PortfolioView({ data, openStart }: { data: PortfolioData; openStart: boolean }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const active = data.clients.find((c) => c.id === data.activeOrgId);
  const [startFor, setStartFor] = useState<StartFor | null>(
    openStart && active ? { orgId: active.id, name: active.name, hasPrior: !!active.auditId, facility: active.facility } : null,
  );

  const switchTo = async (orgId: string, name: string) => {
    await fetch("/api/orgs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ org_id: orgId }) });
    setCachedActiveOrg(orgId, name);
  };

  const open = async (c: PortfolioClient, target?: "setup" | "findings" | "summary") => {
    if (!c.auditId) { setStartFor({ orgId: c.id, name: c.name, hasPrior: false, facility: c.facility }); return; }
    setBusy(c.id);
    await switchTo(c.id, c.name);
    const dest = target || (c.setupIncomplete ? "setup" : "summary");
    router.push(`/${dest}?auditId=${c.auditId}`);
  };

  const openAttention = (a: AttentionItem) => {
    const c = data.clients.find((x) => x.id === a.orgId);
    if (!c) return;
    if (a.action === "start") setStartFor({ orgId: c.id, name: c.name, hasPrior: !!c.auditId, facility: c.facility });
    else open(c, a.action);
  };

  const shown = data.clients.filter((c) => !q.trim() || c.name.toLowerCase().includes(q.trim().toLowerCase()));

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Portfolio" sub="Every client engagement. Pick one to open its workspace."
        actions={data.isOwner ? <button className={BTN_P} onClick={() => setAddOpen(true)}>Add client</button> : null} />
      <div className="px-6 pb-6 flex flex-col gap-4">
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
          <Kpi label="Engagements in progress" value={String(data.kpis.inProgress)} />
          <Kpi label="Net recurring opportunity identified" value={data.kpis.netRecurring == null ? "—" : money(data.kpis.netRecurring)} band="per year, expected case" info="Expected case, after realization rates. Recurring and one-time are never added together." />
          <Kpi label="Open items waiting on clients" value={String(data.kpis.openItems)} info="Setup questions not answered yet. Each one blocks at least one rule." />
          <Kpi label="Workbooks out with hospitals" value={String(data.kpis.workbooksOut)} />
        </div>
        <div className="flex flex-col xl:flex-row gap-4 items-stretch xl:items-start">
          <div className="flex-1 min-w-0 bg-white border border-[#e5e9f0] rounded-lg overflow-hidden">
            <div className="flex items-center gap-2.5 px-4 py-3.5 border-b border-[#e5e9f0]">
              <div className="text-[15px] font-semibold text-[#0f172a]">Clients</div>
              <div className="flex-1" />
              <input className={`${INPUT} !w-60`} placeholder="Search clients" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <div className="overflow-x-auto">
            <table className="w-full border-collapse min-w-[860px]">
              <thead><tr>
                <th className={TH}>Client</th><th className={TH}>Engagement</th><th className={TH}>Progress</th>
                <th className={`${TH} text-right`}>Net recurring</th><th className={`${TH} text-right`}>Open items</th>
                <th className={TH}>Workbooks</th><th className={TH}>Last activity</th>
              </tr></thead>
              <tbody>
                {shown.map((c) => (
                  <tr key={c.id} onClick={() => open(c)} className={`cursor-pointer hover:bg-[#f8fafc] ${busy === c.id ? "opacity-60" : ""}`}>
                    <td className={`${TD} whitespace-nowrap`}><div className="font-semibold text-[#0f172a]">{c.name}</div><div className="text-[11px] text-[#64748b]">{c.type}</div></td>
                    <td className={`${TD} whitespace-nowrap`}>{c.tierName ? <>{c.tierName}<div className="text-[11px] text-[#64748b]">{c.engagementLabel}{c.period ? ` · ${c.period}` : ""}</div></> : <span className="text-[#64748b]">Not started</span>}</td>
                    <td className={TD}>{c.auditId ? <Progress c={c} /> : <button className="text-[12px] font-semibold text-[#197ff9] hover:underline" onClick={(e) => { e.stopPropagation(); open(c); }}>Start an engagement</button>}</td>
                    <td className={`${TD} text-right tabular-nums`}>{c.netRecurring == null ? "—" : money(c.netRecurring)}</td>
                    <td className={`${TD} text-right tabular-nums`}>{c.auditId ? c.openItems : "—"}</td>
                    <td className={`${TD} whitespace-nowrap`}>{c.auditId ? (c.workbooksOut ? `${c.workbooksOut} out` : "Not built") : "—"}</td>
                    <td className={`${TD} tabular-nums whitespace-nowrap`}>{fmtDate(c.lastActivity)}</td>
                  </tr>
                ))}
                {shown.length === 0 && <tr><td colSpan={7} className={`${TD} text-center text-[#64748b] py-8`}>{data.clients.length ? "No clients match that search." : "No clients yet."}</td></tr>}
              </tbody>
            </table>
            </div>
          </div>
          <div className="w-full xl:w-[340px] shrink-0 bg-white border border-[#e5e9f0] rounded-lg overflow-hidden">
            <div className="flex items-center gap-2.5 px-4 py-3.5 border-b border-[#e5e9f0]">
              <div className="text-[15px] font-semibold text-[#0f172a]">Needs your attention</div>
              <span className="text-[11px] text-[#64748b]">{data.attention.length}</span>
            </div>
            {data.attention.length === 0 && <div className="px-4 py-3 text-[13px] text-[#64748b]">Nothing waiting on you.</div>}
            {data.attention.map((a, i) => (
              <div key={`${a.orgId}-${i}`} onClick={() => openAttention(a)} className="px-4 py-3 border-b border-[#e5e9f0] last:border-b-0 cursor-pointer flex gap-2.5 items-center hover:bg-[#f8fafc]">
                <div className="flex-1"><div className="text-[11px] text-[#64748b]">{a.client}</div><div className="text-[13px]">{a.text}</div></div>
                <ChevronRight size={14} className="text-[#94a3b8]" />
              </div>
            ))}
          </div>
        </div>
      </div>
      {addOpen && (
        <AddClientModal analysts={data.analysts} onClose={() => setAddOpen(false)}
          onCreated={(org, startNext) => {
            setAddOpen(false);
            if (startNext) setStartFor({ orgId: org.id, name: org.name, hasPrior: false });
            router.refresh();
          }} />
      )}
      {startFor && (
        <StartEngagementModal orgId={startFor.orgId} clientName={startFor.name} hasPrior={startFor.hasPrior}
          defaultFacility={startFor.facility} onClose={() => setStartFor(null)} />
      )}
    </div>
  );
}
