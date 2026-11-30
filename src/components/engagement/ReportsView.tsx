"use client";

import { useState } from "react";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_SM, Callout, Card, TD, TH } from "@/components/setup/ui";
import { MigrationNote, Toast, ValidationExportGate, download } from "@/components/engagement/common";
import { PHASES } from "@/lib/opportunity";
import type { ValidationAck } from "@/lib/greg-model";

type Row = {
  name: string; who: string; what: string; last: string | null;
  // a download, a picker + download, or not built yet
  url?: string; pick?: { options: string[]; url: (v: string) => string }; notBuilt?: boolean; note?: string;
};

const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString("en-US") : "—");

export function ReportsView(p: {
  auditId: string; migrationMissing: boolean; hasFindings: boolean; depts: string[];
  lastWorkbook: string | null; lastScoping: string | null; lastRun: string | null;
  validationOff: boolean; validationAck: ValidationAck | null;
}) {
  // Client downloads wait for the one-time acknowledgement while validation is off.
  const clientBlocked = p.validationOff && !p.validationAck;
  const q = `auditId=${p.auditId}`;
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 6000); };
  const get = async (name: string, url: string) => {
    setBusy(name);
    const err = await download(url);
    setBusy(null);
    say(err || `${name} downloaded`);
  };

  const groups: [string, Row[]][] = [
    ["Act", [
      { name: "Department workbooks", who: "Each department", what: "Excel per department: Start Here, questions, correction lines, open items", last: p.lastWorkbook,
        pick: p.depts.length ? { options: p.depts, url: (d) => `/api/workbooks/build?${q}&department=${encodeURIComponent(d)}` } : undefined,
        note: p.depts.length ? undefined : "No department has a finding it can act on yet." },
      { name: "Start Here (ranked actions)", who: "CFO, department heads", what: "One sheet: rank, action, owner, phase, net, confidence", last: null, url: `/api/workbooks/start-here?${q}` },
    ]],
    ["Decide", [
      { name: "Findings narrative", who: "CFO and leadership", what: "Word: net opportunity, waterfall, cost of inaction, prioritized actions, open items", last: null, notBuilt: true },
      { name: "Executive deck", who: "CFO and leadership", what: "PowerPoint: one-page summary, waterfall, phases, action list, compliance exposure", last: null, notBuilt: true },
    ]],
    ["Explore", [
      { name: "Dashboard data", who: "Client revenue cycle team", what: "Power BI file built from Converge's output tables. Presentation only; every number comes from the engine", last: null, notBuilt: true },
    ]],
    ["Internal", [
      { name: "Internal report", who: "Greg", what: "Excel: every rule tab, roll-ups and the CDM with all flags. The audit trail", last: p.lastRun, url: `/api/export?${q}&format=report` },
      { name: "Findings export", who: "Greg", what: "Excel: one sheet per findings tab, plus a Rules and Reasoning sheet (each tab's rules, what they test and why)", last: p.lastRun, url: `/api/findings/export?${q}&bucket=all` },
      { name: "Scoping sheet", who: "Greg", what: "Effort, days to cash and dependencies per action, for pricing the next phase", last: p.lastScoping,
        pick: { options: PHASES.map((x) => `Phase ${x.p}`), url: (v) => `/api/summary/phase-export?${q}&phase=${v.replace(/\D/g, "")}&kind=scoping` } },
    ]],
  ];

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Reports" sub="Everything this engagement produces, grouped by Greg's three outputs plus the internal files." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <ValidationExportGate auditId={p.auditId} validationOff={p.validationOff} ack={p.validationAck} />
        {p.migrationMissing && <MigrationNote />}
        {!p.hasFindings && !p.migrationMissing && <Callout>No findings yet. Reports fill in after the analysis runs.</Callout>}
        {groups.map(([g, rows]) => (
          <Card key={g} title={g} right={g === "Internal" ? <span className="text-[12px] text-[#64748b]">🔒 Never sent to the client</span> : undefined}>
            <table className="w-full">
              <thead><tr><th className={TH}>Report</th><th className={TH}>For</th><th className={TH}>What&apos;s in it</th><th className={TH}>Last made</th><th className={TH}></th></tr></thead>
              <tbody>
                {rows.map((r) => { const blocked = clientBlocked && g !== "Internal"; return (
                  <tr key={r.name}>
                    <td className={`${TD} font-semibold text-[#0f172a]`}>{r.name}</td>
                    <td className={TD}>{r.who}</td>
                    <td className={`${TD} text-[#64748b]`}>{r.what}{r.note && <div className="text-[12px] mt-0.5">{r.note}</div>}</td>
                    <td className={`${TD} tabular-nums`}>{r.notBuilt ? "—" : fmt(r.last)}</td>
                    <td className={`${TD} text-right whitespace-nowrap`}>
                      {r.notBuilt ? <button className={BTN_SM} disabled title="This output isn't built yet">Not built yet</button>
                        : r.pick ? (
                          <div className="flex gap-1.5 justify-end">
                            <select className="border border-[#cbd5e1] rounded-md px-1.5 py-1 text-[12px] max-w-[200px]" value={picked[r.name] || r.pick.options[0]} onChange={(e) => setPicked((s) => ({ ...s, [r.name]: e.target.value }))}>
                              {r.pick.options.map((o) => <option key={o}>{o}</option>)}
                            </select>
                            <button className={BTN_SM} disabled={busy === r.name || !p.hasFindings || blocked} title={blocked ? "Blocked until you confirm the rule validation notice above" : undefined} onClick={() => get(r.name, r.pick!.url(picked[r.name] || r.pick!.options[0]))}>{busy === r.name ? "Building…" : "Download"}</button>
                          </div>
                        ) : r.url ? <button className={BTN_SM} disabled={busy === r.name || !p.hasFindings || blocked} title={blocked ? "Blocked until you confirm the rule validation notice above" : undefined} onClick={() => get(r.name, r.url!)}>{busy === r.name ? "Building…" : "Download"}</button>
                        : null}
                    </td>
                  </tr>
                ); })}
              </tbody>
            </table>
          </Card>
        ))}
        <Callout>Client files (workbooks, Start Here, SOW drafts) are checked as they are built: no rule numbers, status indicators, APCs or internal fields, and no internal-only or excluded findings. A file that fails the check is not downloaded.</Callout>
      </div>
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
