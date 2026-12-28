"use client";

import { Lock } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_SM, Callout, Card, TD, TH } from "@/components/setup/ui";
import { MigrationNote, Toast, ValidationExportGate, download, postJson } from "@/components/engagement/common";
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

// File-type icon (public/icons/excel.webp, public/icons/powerpoint.webp). Falls back to a
// text tag if the image isn't there.
function AppIcon({ app }: { app: string }) {
  const [bad, setBad] = useState(false);
  const src = app === "Excel" ? "/icons/excel.webp" : app === "Word" ? "/icons/word.webp" : "/icons/powerpoint.webp";
  if (bad) return <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-[#DCEBFE] text-[#0F4C9C]">{app}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={app} title={app} className="h-7 w-auto shrink-0" onError={() => setBad(true)} />;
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
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 6000); };
  // A failed download stays on its card until the next try (a toast alone is easy to miss while a large file builds).
  const [errs, setErrs] = useState<Record<string, string>>({});
  const get = async (name: string, url: string) => {
    setBusy(name);
    setErrs((e) => { const n = { ...e }; delete n[name]; return n; });
    const err = await download(url);
    setBusy(null);
    if (err) setErrs((e) => ({ ...e, [name]: err }));
    say(err ? `${name} not built: ${err}` : `${name} downloaded`);
  };

  const reports: { key: string; name: string; who: string; what: string[]; url: string; internal: boolean; last: string | null; badge: string }[] = [
    {
      key: "analysis", name: "CDM Analysis Report", who: "Analyst working file", badge: "Excel", internal: true, last: p.lastRun,
      url: `/api/export?${q}&format=report`,
      what: [
        "Executive Summary: CDM and revenue scope, payer mix, and every flag ranked by financial exposure (count, priority, gross and MC+MA impact, fee schedule, key findings, definition, questions, action)",
        "Impact Analysis by department, Pharmacy, Clinical Laboratory and Supply summaries",
        "One FLAG tab per finding type with color-keyed columns (client data, CMS reference, analytical), R&U by charge code, department revenue, and the full CDM with every flag",
        "Ties to the Summary page: the counted net on the flags adds up to the headline, and the check row says so",
      ],
    },
    {
      key: "exec", name: "Executive Summary", who: "CFO and leadership", badge: "PowerPoint", internal: false, last: null,
      url: `/api/decide/deck?${q}`,
      what: [
        "Net opportunity (recurring and one-time), the waterfall by phase and the cost of inaction",
        "Where the dollars sit by department and the prioritized action list",
        "Open items, assumptions and method in plain language, with no rule numbers or internal fields",
      ],
    },
    {
      key: "client", name: "Chargemaster Review Report", who: "Client report", badge: "Word", internal: false, last: null,
      url: `/api/reports/client-report?${q}&format=docx`,
      what: [
        "Executive summary by category with proven and estimated dollars kept apart, and counts where there is no dollar amount",
        "Top priority corrections: finding groups ranked by dollars, then by billing risk, each with a recommended action",
        "Findings by department (share of each department's lines flagged) and the largest finding groups in each category",
        "Proposed next step picked from the findings with the thresholds in Client settings, and the review fee credit",
      ],
    },
    {
      key: "corrections", name: "Correction List", who: "Client chargemaster team", badge: "Excel", internal: false, last: null,
      url: `/api/reports/client-report?${q}&format=xlsx`,
      what: [
        "One row per client-facing finding, numbered by the same priority as the report",
        "Department from the CDM line; findings from claims with no CDM line are listed on their own",
        "Dollar type on every row (proven, estimated or count only), the amount and the recommended action",
        "Owner, Status and Notes columns left blank for the client team",
      ],
    },
  ];

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Reports" sub="The reports this engagement produces: the CDM Analysis Report for the analyst, the Executive Summary for leadership, and the Chargemaster Review Report with its Correction List for the client. Department workbooks are on the Workbooks tab." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <ValidationExportGate auditId={p.auditId} validationOff={p.validationOff} ack={p.validationAck} />
        {p.migrationMissing && <MigrationNote />}
        {!p.hasFindings && !p.migrationMissing && <Callout>No findings yet. Reports fill in after the analysis runs.</Callout>}
        <div className="grid grid-cols-2 gap-4">
          {reports.map((r) => {
            const blocked = clientBlocked && !r.internal;
            return (
              <div key={r.key} className="bg-white rounded-xl border border-[#E5E9F0] overflow-hidden flex flex-col">
                <div className="px-5 py-4 border-b border-[#F1F5F9] relative">
                  <span className="absolute left-0 top-0 bottom-0 w-[3px] bg-[#197FF9]" />
                  <div className="flex items-center gap-2">
                    <div className="text-[17px] font-bold text-[#0F172A] flex-1">{r.name}</div>
                    <AppIcon app={r.badge} />
                  </div>
                  <div className="text-[12px] text-[#64748B] mt-1">{r.who}{r.internal ? " · not sent to the client as is" : " · client-ready"}</div>
                </div>
                <ul className="px-5 py-4 flex flex-col gap-2 text-[13px] text-[#334155] flex-1">
                  {r.what.map((w) => <li key={w} className="flex gap-2"><span className="mt-[7px] w-1.5 h-1.5 rounded-full bg-[#197FF9] shrink-0" />{w}</li>)}
                </ul>
                {errs[r.name] && (
                  <div role="alert" className="mx-5 mb-3 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[12.5px] text-[#991B1B] flex gap-2">
                    <span className="flex-1">Not built: {errs[r.name]}</span>
                    <button className="text-[#991B1B]/70 hover:text-[#991B1B]" aria-label="Dismiss" onClick={() => setErrs((e) => { const n = { ...e }; delete n[r.name]; return n; })}>×</button>
                  </div>
                )}
                <div className="px-5 py-3 border-t border-[#F1F5F9] flex items-center gap-3">
                  <span className="text-[12px] text-[#64748b] flex-1">{r.last ? `Data from the run on ${fmt(r.last)}` : "Built from the current findings"}</span>
                  <button className={BTN_P} disabled={busy === r.name || !p.hasFindings || blocked} title={blocked ? "Blocked until you confirm the rule validation notice above" : undefined}
                    onClick={() => get(r.name, r.url)}>{busy === r.name ? "Building…" : "Download"}</button>
                </div>
              </div>
            );
          })}
        </div>
        <Callout>The Executive Summary is checked as it is built: no rule numbers, status indicators, APCs or internal fields, and no internal-only or excluded findings.</Callout>
      </div>
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
