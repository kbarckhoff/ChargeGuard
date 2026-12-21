"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S, BTN_SM, Callout, Card, Chip, Kpi, TD, TH, type Tone } from "@/components/setup/ui";
import { Modal } from "@/components/portfolio/ui";
import { LockedNote, MigrationNote, Toast, ValidationExportGate, download, postJson } from "@/components/engagement/common";
import type { ValidationAck } from "@/lib/greg-model";
import { money } from "@/lib/opportunity";

export interface DeptWorkbook {
  dept: string;
  questions: number;
  questionsByLevel: { gate: number; dollars: number; compliance: number };
  answered: number;
  lines: number;
  done: number;
  wontChange: number;
  recurring: number;
  oneTime: number;
  exposure: number;
  status: string;            // draft | sent | returned | imported
  contact: string;
  version: number;
  sentAt: string | null;
  returnedAt: string | null;
  importedAt: string | null;
}
export interface OpenItemRow {
  rule: string; what: string; qid: string; qn: number | null; owner: string;
  askedIn: string | null; askedStatus: string | null; answeredNow: boolean;
}

const ST_LABEL: Record<string, string> = { draft: "Draft", sent: "Sent", returned: "Returned", imported: "Answers imported" };
const ST_TONE: Record<string, Tone> = { draft: "open", sent: "open", returned: "att", imported: "done" };
const md = (d: string | null) => (d ? new Date(d).toLocaleDateString("en-US", { month: "numeric", day: "numeric" }) : "");

function netLabel(d: DeptWorkbook): string {
  const parts: string[] = [];
  if (d.recurring > 0) parts.push(money(d.recurring));
  if (d.oneTime > 0) parts.push(`${money(d.oneTime)} one-time`);
  if (!parts.length && d.exposure > 0) return `Exposure ${money(d.exposure)}`;
  return parts.join(" + ") || "—";
}

interface Preview {
  file: string;
  combined?: boolean;
  departments?: string[];
  questions: { total: number; answered: number; blank: number };
  lines: { total: number; done: number; wontChange: number };
  items: { item: string; answer: string; effect: string }[];
  openItems: number;
  unknown: number;
}

export function WorkbooksView(p: {
  auditId: string; locked: boolean; migrationMissing: boolean; hasFindings: boolean;
  depts: DeptWorkbook[]; initialDept: string | null; openItems: OpenItemRow[]; lastRun: string | null;
  validationOff: boolean; validationAck: ValidationAck | null;
}) {
  // Workbook downloads wait for the one-time acknowledgement while validation is off.
  const clientBlocked = p.validationOff && !p.validationAck;
  const blockedTitle = clientBlocked ? "Blocked until you confirm the rule validation notice above" : undefined;
  const router = useRouter();
  const [sel, setSel] = useState<string | null>(p.initialDept);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [imp, setImp] = useState<{ file: File; preview: Preview; all: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const q = `auditId=${p.auditId}`;
  const w = p.depts.find((d) => d.dept === sel) || null;

  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 6000); };
  const build = async (dept: string) => {
    setBusy("build");
    const err = await download(`/api/workbooks/build?${q}&department=${encodeURIComponent(dept)}`);
    setBusy(null);
    say(err || `${dept} workbook built and downloaded. Client-output check passed.`);
    if (!err) router.refresh();
    return !err;
  };
  const upload = async (file: File, apply: boolean, all = false) => {
    if (!all && !w) return;
    const fd = new FormData();
    fd.set("file", file); fd.set("auditId", p.auditId); fd.set("department", all ? "*" : w!.dept);
    if (apply) fd.set("apply", "1");
    setBusy(apply ? "apply" : "preview");
    const res = await fetch("/api/workbooks/import", { method: "POST", body: fd });
    const j = await res.json().catch(() => ({}));
    setBusy(null);
    if (!res.ok) { say(j?.error || "Import failed"); return; }
    if (apply) { setImp(null); say(`Answers imported.${j.preview?.openItems ? ` ${j.preview.openItems} setup answer${j.preview.openItems === 1 ? "" : "s"} saved; re-run to unblock rules.` : ""}`); router.refresh(); }
    else setImp({ file, preview: j.preview, all });
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Workbooks" sub="One workbook per department: the findings that department owns, the questions for them, and the lines to correct. Send it, then import it when it comes back." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <ValidationExportGate auditId={p.auditId} validationOff={p.validationOff} ack={p.validationAck} />
        {p.locked && <LockedNote />}
        {p.migrationMissing && <MigrationNote />}
        {!p.migrationMissing && !p.hasFindings && <Callout>No findings yet, so there are no workbooks. <Link className="text-[#197ff9] hover:underline" href={`/setup?${q}&step=run`}>Run the analysis</Link></Callout>}
        {p.hasFindings && !p.depts.length && <Callout>No department has a finding it can act on yet.</Callout>}
        {p.hasFindings && (
          <Card title="Approved changes for IT" cap="After the departments mark findings Done in their workbooks and you import them, download one file of the approved changes for the client IT team to load.">
            <div className="px-4 py-3 flex items-center gap-3">
              <button className={BTN_SM} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={async () => { setBusy("changes"); const err = await download(`/api/workbooks/approved-changes?${q}`); setBusy(null); say(err || "Approved changes downloaded."); }}>{busy === "changes" ? "Building…" : "Download approved changes"}</button>
              <span className="text-[12px] text-[#64748b]">Lines marked Done only. Internal and excluded findings are never included.</span>
            </div>
          </Card>
        )}

        {p.depts.length > 0 && (
          <Card>
            <table className="w-full">
              <thead><tr>
                <th className={TH}>Department</th><th className={`${TH} text-right`}>Questions</th><th className={`${TH} text-right`}>Lines to correct</th>
                <th className={`${TH} text-right`}>Net</th><th className={TH}>Status</th><th className={TH}></th>
              </tr></thead>
              <tbody>
                {p.depts.map((d) => (
                  <tr key={d.dept}>
                    <td className={`${TD} font-semibold text-[#0f172a]`}>{d.dept}</td>
                    <td className={`${TD} text-right tabular-nums`}>{d.questions}{d.questions > 0 && <span className="text-[11px] text-[#64748b]"> ({d.answered} answered)</span>}</td>
                    <td className={`${TD} text-right tabular-nums`}>{d.lines.toLocaleString("en-US")}{d.lines > 0 && d.done > 0 && <span className="text-[11px] text-[#64748b]"> ({d.done} done)</span>}</td>
                    <td className={`${TD} text-right tabular-nums`}>{netLabel(d)}</td>
                    <td className={TD}><Chip tone={ST_TONE[d.status] || "open"}>{ST_LABEL[d.status] || d.status}{d.status === "sent" && d.sentAt ? ` ${md(d.sentAt)}` : d.status === "imported" && d.importedAt ? ` ${md(d.importedAt)}` : ""}</Chip>{d.version > 1 && <span className="text-[11px] text-[#64748b]"> v{d.version}</span>}</td>
                    <td className={`${TD} text-right whitespace-nowrap`}>
                      <div className="flex gap-1.5 justify-end">
                        <button className={BTN_SM} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={() => { setSel(d.dept); void build(d.dept); }}>{busy === "build" && sel === d.dept ? "Building…" : "Download"}</button>
                        {!p.locked && d.status === "draft" && <button className={BTN_SM} disabled={!!busy} onClick={async () => { setSel(d.dept); const r = await postJson("/api/workbooks/update", { auditId: p.auditId, department: d.dept, action: "sent" }); say(r.ok ? `${d.dept} marked as sent` : r.error || "Not saved"); if (r.ok) router.refresh(); }}>Mark as sent</button>}
                        {!p.locked && d.status !== "draft" && <button className={BTN_SM} disabled={!!busy} onClick={() => { setSel(d.dept); fileRef.current?.click(); }}>{busy === "preview" && sel === d.dept ? "Reading…" : "Import returned"}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f, false); }} />
            <div className="px-4 py-2.5 text-[12px] text-[#64748b]">A department gets a workbook only when it has a finding it can act on, and each finding is in one workbook. Plain language only: rule numbers, status indicators, APCs and internal-only findings are left out, and each file is checked before it downloads.</div>
          </Card>
        )}
      </div>

      {imp && (imp.all || w) && (
        <Modal width={760} title={imp.all ? "Import returned client workbook" : "Import returned workbook"} sub={`${imp.file.name} · ${imp.all ? (imp.preview.departments || []).join(", ") || "All departments" : w!.dept}`} onClose={() => busy !== "apply" && setImp(null)}
          footer={<><div className="flex-1" /><button className={BTN_S} disabled={busy === "apply"} onClick={() => setImp(null)}>Cancel</button><button className={BTN_P} disabled={busy === "apply"} onClick={() => upload(imp.file, true, imp.all)}>{busy === "apply" ? "Importing…" : "Import answers"}</button></>}>
          <div className="flex flex-col gap-3.5">
            <div className="grid grid-cols-3 gap-3">
              <Kpi label="Questions answered" value={`${imp.preview.questions.answered} of ${imp.preview.questions.total}`} />
              <Kpi label="Lines marked Done" value={`${imp.preview.lines.done} of ${imp.preview.lines.total}`} />
              <Kpi label={"Marked \"Won't change\""} value={imp.preview.lines.wontChange} />
            </div>
            {imp.preview.unknown > 0 && <Callout tone="att">{imp.preview.unknown} row{imp.preview.unknown === 1 ? "" : "s"} didn&apos;t match a current finding for {imp.all ? "its department" : "this department"} (excluded since, or from an older run). They are skipped.</Callout>}
            <div className="border border-[#e5e9f0] rounded-lg overflow-hidden max-h-[340px] overflow-y-auto">
              <table className="w-full">
                <thead><tr><th className={TH}>Item</th><th className={TH}>Their answer</th><th className={TH}>What happens</th></tr></thead>
                <tbody>
                  {imp.preview.items.map((it, i) => (
                    <tr key={i}><td className={TD}>{it.item}</td><td className={TD}>{it.answer || <span className="text-[#94a3b8]">Blank</span>}</td><td className={TD}>{it.effect}</td></tr>
                  ))}
                  {!imp.preview.items.length && <tr><td className={TD} colSpan={3}><span className="text-[#64748b]">Nothing new in this file.</span></td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </Modal>
      )}
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
