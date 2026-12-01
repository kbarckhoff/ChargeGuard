"use client";

import Link from "next/link";
import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChevronDown, Check, Settings } from "lucide-react";
import { pickEngagement } from "@/lib/active-engagement";
import { engagementTitle, periodLabel } from "@/lib/greg-model";
import { PresenceHint } from "@/components/layout/PresenceHint";

export interface ShellEngagement {
  id: string;
  status: string | null;
  tier: string | null;
  label: string | null;
  start: string | null;
  end: string | null;
  created_at: string;
}

const TABS: [string, string][] = [
  ["/setup", "Setup"], ["/summary", "Summary"], ["/findings", "Findings"], ["/workbooks", "Workbooks"], ["/reports", "Reports"],
];
// Pages that show "Also open: <names>" for other analysts on the engagement.
const PRESENCE_PAGES = ["/findings", "/summary", "/workbooks"];
const GEAR: [string, string, string][] = [
  ["/history", "History", "Every import, run, exclusion and workbook"],
  ["/client-settings", "Client settings", "Routing, realization rates, confidence (admins edit)"],
];

function useCurrent(engagements: ShellEngagement[]) {
  const sp = useSearchParams();
  return pickEngagement(engagements, sp.get("auditId"));
}
const withAudit = (href: string, id?: string) => (id ? `${href}?auditId=${id}` : href);

const Chev = () => <ChevronDown size={14} className="text-[#64748b]" strokeWidth={2.2} />;
const SWITCH = "flex items-center gap-2 border border-[#cbd5e1] hover:border-[#94a3b8] bg-white rounded-md pl-3 pr-2.5 py-1.5 text-[13px] font-semibold text-[#0f172a]";
const MENU = "absolute z-40 bg-white border border-[#e5e9f0] rounded-lg shadow-[0_16px_40px_rgba(15,23,42,.16)] p-1.5";

function statusLine(e: ShellEngagement): string {
  const d = new Date(e.created_at).toLocaleDateString("en-US");
  if (e.status === "completed") return `Completed. Started ${d}`;
  if (e.status === "archived") return `Archived. Started ${d}`;
  if (e.status === "on_hold") return `On hold. Started ${d}`;
  return `In progress. Started ${d}`;
}

function EngagementSwitcher({ engagements }: { engagements: ShellEngagement[] }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const pathname = usePathname() || "/summary";
  const cur = useCurrent(engagements);

  const pick = (id: string) => { setOpen(false); router.push(withAudit(pathname, id)); };

  return (
    <div className="relative">
      <button className={SWITCH} onClick={() => setOpen((v) => !v)} title="Switch engagement">
        <span className="font-normal text-[11px] text-[#64748b] mr-0.5">Engagement</span>
        {cur ? engagementTitle(cur.label, cur.tier) : "None yet"} <Chev />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className={`${MENU} top-10 left-0 w-[320px]`}>
            {engagements.map((e) => {
              const on = e.id === cur?.id;
              return (
                <button key={e.id} onClick={() => pick(e.id)} className={`w-full text-left flex items-center gap-2.5 px-2.5 py-2 rounded-md hover:bg-[#f8fafc] ${on ? "bg-[#eef5ff]" : ""}`}>
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold text-[13px] text-[#0f172a] truncate">{engagementTitle(e.label, e.tier)}</div>
                    <div className="text-[11px] text-[#64748b]">{statusLine(e)}</div>
                  </div>
                  {on && <Check size={14} className="text-[#0f172a]" />}
                </button>
              );
            })}
            <div className="border-t border-[#e5e9f0] my-1.5" />
            <Link href="/portfolio?start=1" onClick={() => setOpen(false)} className="block px-2.5 py-2 rounded-md text-[13px] font-semibold text-[#197ff9] hover:bg-[#f8fafc]">+ Start an engagement</Link>
            <div className="px-2.5 pb-1.5 text-[11px] text-[#64748b]">Completed engagements open read-only.</div>
          </div>
        </>
      )}
    </div>
  );
}

export function ClientTopBar({ clientName, engagements, initials, userName }: { clientName: string; engagements: ShellEngagement[]; initials: string; userName: string }) {
  const cur = useCurrent(engagements);
  return (
    <div className="h-14 bg-white border-b border-[#e5e9f0] flex items-center gap-3.5 px-5 shrink-0">
      <Link href="/portfolio" className={SWITCH} title="Switch client">
        <span className="font-normal text-[11px] text-[#64748b] mr-0.5">Client</span>
        <span className="truncate max-w-[260px]">{clientName}</span> <Chev />
      </Link>
      <EngagementSwitcher engagements={engagements} />
      <div className="flex-1" />
      {cur && <span className="text-[11px] text-[#64748b]">Data period {periodLabel(cur.start, cur.end)}</span>}
      <a className="text-[11px] text-[#475569] hover:underline cursor-pointer">Help</a>
      <div className="w-7 h-7 rounded-full bg-[#0f172a] text-white text-[11px] font-bold grid place-items-center" title={userName}>{initials}</div>
    </div>
  );
}

export function ClientTabBar({ engagements }: { engagements: ShellEngagement[] }) {
  const pathname = usePathname() || "";
  const cur = useCurrent(engagements);
  const [gear, setGear] = useState(false);
  const gearOn = GEAR.find(([href]) => pathname.startsWith(href));

  return (
    <div className="bg-white border-b border-[#e5e9f0] flex items-end px-4 shrink-0 overflow-x-auto">
      {TABS.map(([href, label]) => {
        const on = pathname === href || pathname.startsWith(href + "/");
        return (
          <Link key={href} href={withAudit(href, cur?.id)}
            className={`px-3.5 pt-3 pb-2.5 text-[13px] whitespace-nowrap border-b-2 ${on ? "border-[#197ff9] text-[#0f172a] font-semibold" : "border-transparent text-[#475569] hover:text-[#0f172a]"}`}>
            {label}
          </Link>
        );
      })}
      <div className="flex-1" />
      {cur && PRESENCE_PAGES.find((p) => pathname.startsWith(p)) ? <PresenceHint auditId={cur.id} page={PRESENCE_PAGES.find((p) => pathname.startsWith(p))!.slice(1)} /> : null}
      <div className="relative self-center">
        <button onClick={() => setGear((v) => !v)} title="History and settings"
          className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] font-semibold border ${gearOn ? "bg-[#0f172a] text-white border-[#0f172a]" : "bg-white text-[#0f172a] border-[#cbd5e1] hover:border-[#94a3b8]"}`}>
          <Settings size={14} /> {gearOn ? gearOn[1] : ""}
        </button>
        {gear && (
          <>
            <div className="fixed inset-0 z-30" onClick={() => setGear(false)} />
            <div className={`${MENU} right-0 top-9 w-[220px]`}>
              {GEAR.map(([href, label, desc]) => (
                <Link key={href} href={withAudit(href, cur?.id)} onClick={() => setGear(false)} className="block px-2.5 py-2 rounded-md hover:bg-[#f8fafc]">
                  <div className="font-semibold text-[13px] text-[#0f172a]">{label}</div>
                  <div className="text-[11px] text-[#64748b]">{desc}</div>
                </Link>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
