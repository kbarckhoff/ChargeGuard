"use client";

import { Lock } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_SM, Callout, Card, Chip, TD, TH } from "@/components/setup/ui";
import { MigrationNote, Toast, ValidationExportGate, download, postJson } from "@/components/engagement/common";
import { PHASES } from "@/lib/opportunity";
import type { ValidationAck } from "@/lib/greg-model";

type Row = {
  name: string; who: string; what: string; last: string | null;
  // a download, or a picker + download
  url?: string; pick?: { options: string[]; url: (v: string) => string }; note?: string;
};

const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString("en-US") : "—");
const fmtTime = (d: string | null) => (d ? new Date(d).toLocaleString("en-US", { month: "numeric", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
const kb = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export interface StoredFile {
  id: string; kind: string; label: string; department: string | null; file_name: string; sha256: string;
  byte_size: number; version: number | null; created_at: string; sent_at: string | null;
}

/**
 * Stored copies of the files Converge generated (deliverables table): the exact
 * file that went out can be downloaded again. `kinds` narrows the list (e.g.
 * workbooks only). Shows sent versions first; generated-but-not-sent files can
 * be marked sent.
 */
export function SentVersions(p: { auditId: string; kinds?: string[]; title?: string; allowMarkSent?: boolean; refreshKey?: number; locked?: boolean }) {
  const [rows, setRows] = useState<StoredFile[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const kindsKey = (p.kinds || []).join(",");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/workbooks/deliverables?auditId=${p.auditId}`);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setNote(j?.error || "Stored files couldn't be loaded."); setRows([]); return; }
      setNote(j.note || null);
      const kinds = kindsKey ? kindsKey.split(",") : null;
      setRows(((j.rows || []) as StoredFile[]).filter((r) => !kinds || kinds.includes(r.kind)));
    } catch { setNote("Stored files couldn't be loaded."); setRows([]); }
  }, [p.auditId, kindsKey]);
  useEffect(() => { void load(); }, [load, p.refreshKey]);

  const sent = (rows || []).filter((r) => r.sent_at);
  const generated = (rows || []).filter((r) => !r.sent_at);
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 5000); };
  const get = async (r: StoredFile) => { setBusy(r.id); const err = await download(`/api/workbooks/deliverables?auditId=${p.auditId}&id=${r.id}`, r.file_name); setBusy(null); if (err) say(err); };
  const markSent = async (r: StoredFile) => {
    setBusy(r.id);
    const res = await postJson("/api/workbooks/deliverables", { auditId: p.auditId, id: r.id, action: "sent" });
    setBusy(null);
    say(res.ok ? `${r.label} marked as sent` : res.error || "Not saved");
    if (res.ok) void load();
  };

  const table = (list: StoredFile[], sentList: boolean) => (
    <table className="w-full">
      <thead><tr><th className={TH}>File</th><th className={TH}>What</th><th className={TH}>{sentList ? "Sent" : "Made"}</th><th className={TH}>Size</th><th className={TH}>Fingerprint</th><th className={TH}></th></tr></thead>
      <tbody>
        {list.map((r) => (
          <tr key={r.id}>
            <td className={`${TD} text-[#0f172a] break-all`}>{r.file_name}</td>
            <td className={TD}>{r.label}{r.department ? ` · ${r.department}` : ""}{r.version && r.kind !== "sow" ? ` · v${r.version}` : ""}</td>
            <td className={`${TD} tabular-nums whitespace-nowrap`}>{fmtTime(sentList ? r.sent_at : r.created_at)}</td>
            <td className={`${TD} tabular-nums`}>{kb(r.byte_size)}</td>
            <td className={`${TD} font-mono text-[11px] text-[#64748b]`} title={r.sha256}>{r.sha256.slice(0, 10)}</td>
            <td className={`${TD} text-right whitespace-nowrap`}>
              <div className="flex gap-1.5 justify-end">
                {!sentList && p.allowMarkSent && !p.locked && r.kind !== "internal_report" && <button className={BTN_SM} disabled={busy === r.id} onClick={() => markSent(r)}>Mark as sent</button>}
                <button className={BTN_SM} disabled={busy === r.id} onClick={() => get(r)}>Download</button>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <Card title={p.title || "Sent versions"} cap="The exact files that went out, kept with a fingerprint so you can show what was sent and when."
      right={generated.length ? <button className="text-[12px] text-[#197ff9] hover:underline" onClick={() => setShowAll((v) => !v)}>{showAll ? "Hide other generated files" : `Other generated files (${generated.length})`}</button> : undefined}>
      {note && <div className="px-4 pt-3"><Callout tone="att">{note}</Callout></div>}
      {rows === null ? <div className="px-4 py-3 text-[13px] text-[#64748b]">Loading…</div>
        : sent.length ? table(sent, true)
        : <div className="px-4 py-3 text-[13px] text-[#64748b]">Nothing marked as sent yet.</div>}
      {showAll && generated.length > 0 && (
        <div className="border-t border-[#e5e9f0]">
          <div className="px-4 pt-3 text-[12px] font-semibold text-[#0f172a]">Generated, not marked as sent</div>
          {table(generated, false)}
        </div>
      )}
      <Toast msg={toast} onClose={() => setToast(null)} />
    </Card>
  );
}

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
  const [refresh, setRefresh] = useState(0);
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 6000); };
  const get = async (name: string, url: string, internal: boolean) => {
    setBusy(name);
    const err = await download(url);
    setBusy(null);
    say(err || `${name} downloaded${internal ? "" : ". A copy is kept under Sent versions"}`);
    if (!err) setRefresh((n) => n + 1);
  };

  const groups: [string, Row[]][] = [
    ["Act", [
      { name: "Client workbook", who: "The hospital", what: "One Excel file: Start Here (ranked actions linked to each department's tab), one tab per department with questions and correction lines, and Open Items", last: p.lastWorkbook,
        url: p.depts.length ? `/api/workbooks/client?${q}` : undefined, note: p.depts.length ? undefined : "No department has a finding it can act on yet." },
      { name: "Department workbook", who: "One department", what: "The same layout for a single department, for sending to that department alone", last: p.lastWorkbook,
        pick: p.depts.length ? { options: p.depts, url: (d) => `/api/workbooks/build?${q}&department=${encodeURIComponent(d)}` } : undefined },
      { name: "Start Here (ranked actions)", who: "CFO, department heads", what: "One sheet: rank, action, owner, phase, net, confidence", last: null, url: `/api/workbooks/start-here?${q}` },
    ]],
    ["Decide", [
      { name: "Findings narrative", who: "CFO and leadership", what: "Word: net opportunity, waterfall by phase, cost of inaction, prioritized actions, open items, assumptions, method", last: null, url: `/api/decide/narrative?${q}` },
      { name: "Executive deck", who: "CFO and leadership", what: "PowerPoint: net opportunity, waterfall chart, cost of inaction, action list, by department, open items, assumptions", last: null, url: `/api/decide/deck?${q}` },
    ]],
    ["Internal", [
      { name: "Internal report", who: "Analyst", what: "Excel: Executive Summary that ties to the Summary page, one tab per report tab with a reconciliation check, and the CDM with all flags. The audit trail", last: p.lastRun, url: `/api/export?${q}&format=report` },
      { name: "Findings export", who: "Analyst", what: "Excel: one sheet per findings tab, plus a Rules and Reasoning sheet (each tab's rules, what they test and why)", last: p.lastRun, url: `/api/findings/export?${q}&bucket=all` },
      { name: "Scoping sheet", who: "Analyst", what: "Effort, days to cash and dependencies per action, for pricing the next phase", last: p.lastScoping,
        pick: { options: PHASES.map((x) => `Phase ${x.p}`), url: (v) => `/api/summary/phase-export?${q}&phase=${v.replace(/\D/g, "")}&kind=scoping` } },
    ]],
  ];

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Reports" sub="Everything this engagement produces: the files you act on, decide with, and keep internally." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <ValidationExportGate auditId={p.auditId} validationOff={p.validationOff} ack={p.validationAck} />
        {p.migrationMissing && <MigrationNote />}
        {!p.hasFindings && !p.migrationMissing && <Callout>No findings yet. Reports fill in after the analysis runs.</Callout>}
        {groups.map(([g, rows]) => (
          <Card key={g} title={g} right={g === "Internal" ? <span className="text-[12px] text-[#64748b]"><Lock size={12} strokeWidth={1.75} className="inline-block align-[-1px] mr-1" aria-hidden />Never sent to the client</span> : undefined}>
            <table className="w-full">
              <thead><tr><th className={TH}>Report</th><th className={TH}>For</th><th className={TH}>What&apos;s in it</th><th className={TH}>Last made</th><th className={TH}></th></tr></thead>
              <tbody>
                {rows.map((r) => { const internal = g === "Internal"; const blocked = clientBlocked && !internal; const title = blocked ? "Blocked until you confirm the rule validation notice above" : undefined; return (
                  <tr key={r.name}>
                    <td className={`${TD} font-semibold text-[#0f172a]`}>{r.name}{r.name === "Client workbook" && <span className="ml-1.5"><Chip tone="open">Default</Chip></span>}</td>
                    <td className={TD}>{r.who}</td>
                    <td className={`${TD} text-[#64748b]`}>{r.what}{r.note && <div className="text-[12px] mt-0.5">{r.note}</div>}</td>
                    <td className={`${TD} tabular-nums`}>{fmt(r.last)}</td>
                    <td className={`${TD} text-right whitespace-nowrap`}>
                      {r.pick ? (
                          <div className="flex gap-1.5 justify-end">
                            <select className="border border-[#cbd5e1] rounded-md px-1.5 py-1 text-[12px] max-w-[200px]" value={picked[r.name] || r.pick.options[0]} onChange={(e) => setPicked((s) => ({ ...s, [r.name]: e.target.value }))}>
                              {r.pick.options.map((o) => <option key={o}>{o}</option>)}
                            </select>
                            <button className={BTN_SM} disabled={busy === r.name || !p.hasFindings || blocked} title={title} onClick={() => get(r.name, r.pick!.url(picked[r.name] || r.pick!.options[0]), internal)}>{busy === r.name ? "Building…" : "Download"}</button>
                          </div>
                        ) : r.url ? <button className={BTN_SM} disabled={busy === r.name || !p.hasFindings || blocked} title={title} onClick={() => get(r.name, r.url!, internal)}>{busy === r.name ? "Building…" : "Download"}</button>
                        : null}
                    </td>
                  </tr>
                ); })}
              </tbody>
            </table>
          </Card>
        ))}
        <SentVersions auditId={p.auditId} allowMarkSent refreshKey={refresh} kinds={["client_workbook", "dept_workbook", "start_here", "sow", "narrative", "deck"]} />
        <Callout>Client files (workbooks, Start Here, SOW drafts, the narrative and the deck) are checked as they are built: no rule numbers, status indicators, APCs or internal fields, and no internal-only or excluded findings. A file that fails the check is not downloaded. Every client file is kept so you can download the exact version that went out.</Callout>
      </div>
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
