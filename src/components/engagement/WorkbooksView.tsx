"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S, BTN_SM, Callout, Card, Chip, INPUT, Kpi, TD, TH, type Tone } from "@/components/setup/ui";
import { Modal } from "@/components/portfolio/ui";
import { LockedNote, MigrationNote, Toast, ValidationExportGate, download, postJson } from "@/components/engagement/common";
import { DEPARTMENTS, type ValidationAck } from "@/lib/greg-model";
import { money } from "@/lib/opportunity";
import { SentVersions } from "@/components/engagement/ReportsView";
import { referenceNeedFor } from "@/lib/setup-questions";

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
  const [editContact, setEditContact] = useState(false);
  const [contact, setContact] = useState("");
  const [imp, setImp] = useState<{ file: File; preview: Preview; all: boolean } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const allRef = useRef<HTMLInputElement>(null);
  const [rerun, setRerun] = useState(false);
  const [addTo, setAddTo] = useState<Record<string, string>>({});
  const fileRef = useRef<HTMLInputElement>(null);
  const q = `auditId=${p.auditId}`;
  const w = p.depts.find((d) => d.dept === sel) || null;

  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 6000); };
  const act = async (action: "contact" | "sent" | "new_version", extra: Record<string, unknown> = {}) => {
    if (!w) return false;
    setBusy(action);
    const r = await postJson("/api/workbooks/update", { auditId: p.auditId, department: w.dept, action, ...extra });
    setBusy(null);
    if (!r.ok) { say(r.error || "Not saved"); return false; }
    if (r.data?.storageNote) say(r.data.storageNote);
    router.refresh(); setRefresh((n) => n + 1);
    return true;
  };
  const build = async (dept: string) => {
    setBusy("build");
    const err = await download(`/api/workbooks/build?${q}&department=${encodeURIComponent(dept)}`);
    setBusy(null);
    say(err || `${dept} workbook built and downloaded. Client-output check passed.`);
    if (!err) { router.refresh(); setRefresh((n) => n + 1); }
    return !err;
  };
  const buildAll = async () => {
    setBusy("all");
    const err = await download(`/api/workbooks/client?${q}`);
    setBusy(null);
    say(err || "Client workbook built and downloaded. Client-output check passed.");
    if (!err) { router.refresh(); setRefresh((n) => n + 1); }
    return !err;
  };
  const actAll = async (action: "sent" | "new_version") => {
    setBusy(`all-${action}`);
    const r = await postJson("/api/workbooks/client", { auditId: p.auditId, action });
    setBusy(null);
    if (!r.ok) { say(r.error || "Not saved"); return false; }
    say(r.data?.storageMissing ? "Marked as sent. The sent copy isn't kept until supabase-deliverables-migration.sql is run." : `Client workbook marked as sent (version ${r.data?.version}). Every department in it shows as Sent.`);
    router.refresh(); setRefresh((n) => n + 1);
    return true;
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
  const rerunAnswered = async () => {
    setRerun(true);
    const r = await postJson("/api/scan", { auditId: p.auditId });
    setRerun(false);
    say(r.ok ? "Re-ran the analysis with the answered setup questions." : r.error || "Re-run failed");
    if (r.ok) router.refresh();
  };
  const addItem = async (o: OpenItemRow) => {
    const dept = addTo[o.qid] || guessDept(o.owner);
    const r = await postJson("/api/workbooks/open-item", { auditId: p.auditId, questionId: o.qid, department: dept });
    say(r.ok ? `Question added to the ${dept} workbook` : r.error || "Not saved");
    if (r.ok) router.refresh();
  };

  const answeredWaiting = p.openItems.filter((o) => o.answeredNow);

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Workbooks" sub="Everything that goes to the hospital and comes back: one client workbook with a tab per owning department (or one file per department), plus the open setup questions." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <ValidationExportGate auditId={p.auditId} validationOff={p.validationOff} ack={p.validationAck} />
        {p.locked && <LockedNote />}
        {p.migrationMissing && <MigrationNote />}
        {!p.migrationMissing && !p.hasFindings && <Callout>No findings yet, so there are no workbooks. <Link className="text-[#197ff9] hover:underline" href={`/setup?${q}&step=run`}>Run the analysis</Link></Callout>}

        {p.depts.length > 0 && (
          <Card title="Client workbook" cap="One file for the hospital: Start Here with the ranked actions (each owner links to its tab), one tab per department below, and Open Items. This is the default file to send."
            right={<div className="flex gap-2 flex-wrap justify-end">
              <button className={BTN_P} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={buildAll}>{busy === "all" ? "Building…" : "Download client workbook"}</button>
              {!p.locked && <>
                <button className={BTN_S} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={() => actAll("sent")}>{busy === "all-sent" ? "Saving…" : "Mark as sent"}</button>
                <button className={BTN_S} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={async () => { if (await actAll("new_version")) await buildAll(); }}>Send updated version</button>
                <button className={BTN_S} disabled={!!busy} onClick={() => allRef.current?.click()}>{busy === "preview" ? "Reading…" : "Import client workbook"}</button>
              </>}
            </div>}>
            <div className="px-4 py-3 text-[13px] text-[#334155]">
              {p.depts.length} department tab{p.depts.length === 1 ? "" : "s"}: {p.depts.map((d) => d.dept).join(", ")}. To send one department its own file, pick it below and use Download for this department. A returned file of either kind can be imported.
            </div>
            <input ref={allRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f, false, true); }} />
          </Card>
        )}

        {p.depts.length > 0 && (
          <div className="flex gap-4 items-start">
            <Card className="flex-1">
              <table className="w-full">
                <thead><tr><th className={TH}>Department</th><th className={`${TH} text-right`}>Questions</th><th className={`${TH} text-right`}>Correction lines</th><th className={`${TH} text-right`}>Net</th><th className={TH}>Status</th></tr></thead>
                <tbody>
                  {p.depts.map((d) => (
                    <tr key={d.dept} onClick={() => { setSel(d.dept); setEditContact(false); }} className={`cursor-pointer ${d.dept === sel ? "bg-[#eef5ff]" : "hover:bg-[#f8fafc]"}`}>
                      <td className={`${TD} font-semibold text-[#0f172a]`}>{d.dept}</td>
                      <td className={`${TD} text-right tabular-nums`}>{d.questions}</td>
                      <td className={`${TD} text-right tabular-nums`}>{d.lines.toLocaleString("en-US")}</td>
                      <td className={`${TD} text-right tabular-nums`}>{netLabel(d)}</td>
                      <td className={TD}><Chip tone={ST_TONE[d.status] || "open"}>{ST_LABEL[d.status] || d.status}{d.status === "sent" && d.sentAt ? ` ${md(d.sentAt)}` : d.status === "imported" && d.importedAt ? ` ${md(d.importedAt)}` : ""}</Chip></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="px-4 py-2.5 text-[12px] text-[#64748b]">A department gets a workbook only when it has at least one finding it can act on. Each finding appears in one workbook only.</div>
            </Card>

            {w && (
              <Card className="w-[400px] shrink-0" title={<div><div>{w.dept}</div><div className="text-[12px] font-normal text-[#64748b]">{w.contact || "No contact yet"}</div></div>}
                right={!p.locked && !editContact ? <button className="text-[12px] text-[#197ff9] hover:underline" onClick={() => { setContact(w.contact); setEditContact(true); }}>Edit contact</button> : undefined}>
                <div className="p-4 flex flex-col gap-3.5 text-[13px]">
                  {editContact && (
                    <div className="flex gap-2">
                      <input className={INPUT} type="email" placeholder="name@hospital.org" value={contact} onChange={(e) => setContact(e.target.value)} />
                      <button className={BTN_SM} disabled={busy === "contact"} onClick={async () => { if (await act("contact", { email: contact })) setEditContact(false); }}>Save</button>
                      <button className={BTN_SM} onClick={() => setEditContact(false)}>Cancel</button>
                    </div>
                  )}
                  <dl className="grid grid-cols-[120px_1fr] gap-y-2">
                    <dt className="text-[#64748b]">Status</dt><dd><Chip tone={ST_TONE[w.status] || "open"}>{ST_LABEL[w.status] || w.status}</Chip>{w.version > 1 && <span className="text-[12px] text-[#64748b]"> · version {w.version}</span>}</dd>
                    <dt className="text-[#64748b]">Questions</dt><dd>{w.questions}{w.questions > 0 && ` (${w.questionsByLevel.gate} gate, ${w.questionsByLevel.dollars} dollars, ${w.questionsByLevel.compliance} compliance)`}</dd>
                    <dt className="text-[#64748b]">Correction lines</dt><dd>{w.lines.toLocaleString("en-US")}</dd>
                    <dt className="text-[#64748b]">Net</dt><dd>{netLabel(w)}</dd>
                  </dl>

                  {w.status === "imported" ? (
                    <Callout tone="ok">Answers imported {md(w.importedAt)}: {w.answered} of {w.questions} questions answered, {w.done} of {w.lines} lines marked Done{w.wontChange ? `, ${w.wontChange} Won't change` : ""}.</Callout>
                  ) : w.status === "returned" ? (
                    <Callout tone="att">Came back {md(w.returnedAt)}. Import it to record the answers and line statuses.</Callout>
                  ) : w.status === "sent" ? (
                    <Callout>Sent {md(w.sentAt)}. Waiting for it to come back.</Callout>
                  ) : (
                    <Callout>Not sent yet.{w.contact ? "" : " Add a contact before sending."}</Callout>
                  )}

                  {!p.locked && (
                    <div className="flex gap-2 flex-wrap">
                      {w.status === "draft" && <>
                        <button className={BTN_P} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={() => build(w.dept)}>{busy === "build" ? "Building…" : "Download for this department"}</button>
                        <button className={BTN_S} disabled={!!busy} onClick={async () => { if (await act("sent")) say("Marked as sent"); }}>Mark as sent</button>
                      </>}
                      {w.status !== "draft" && <>
                        <button className={w.status === "sent" || w.status === "returned" ? BTN_P : BTN_S} disabled={!!busy} onClick={() => fileRef.current?.click()}>{busy === "preview" ? "Reading…" : "Import returned workbook"}</button>
                        <button className={BTN_S} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={async () => { if (await act("new_version")) await build(w.dept); }}>Send updated version</button>
                      </>}
                    </div>
                  )}
                  {(p.locked || w.status !== "draft") && <button className={BTN_S} disabled={!!busy || clientBlocked} title={blockedTitle} onClick={() => build(w.dept)}>Download this department&apos;s workbook</button>}
                  <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f, false); }} />
                  <div className="text-[12px] text-[#64748b]">Plain language only. Rule numbers, status indicators, APCs, internal fields (effort, days to cash, dependencies) and internal-only findings are left out automatically, and the file is checked before it downloads.</div>
                </div>
              </Card>
            )}
          </div>
        )}

        <Card className="scroll-mt-4" title="Open items" cap="Rules that can't run until a setup question is answered. They produce no finding, not a zero."
          right={<div className="flex gap-2">
            <Link className={BTN_SM} href={`/setup?${q}&step=questions`}>Setup questions</Link>
            {!p.locked && <button className="rounded-md px-2.5 py-[5px] text-[12px] font-semibold bg-[#197ff9] hover:bg-[#0a6cff] text-white disabled:opacity-45" disabled={rerun || !answeredWaiting.length} onClick={rerunAnswered}>{rerun ? "Re-running…" : "Re-run answered rules"}</button>}
          </div>}>
          <div id="openitems" />
          {answeredWaiting.length > 0 && <div className="px-4 pt-3"><Callout tone="att">{answeredWaiting.length} setup question{answeredWaiting.length === 1 ? " is" : "s are"} answered since the last run ({answeredWaiting.map((o) => `question ${o.qn}`).join(", ")}). Re-run to unblock {answeredWaiting.length === 1 ? "its rule" : "their rules"}. A re-run rebuilds this engagement&apos;s findings.</Callout></div>}
          <table className="w-full mt-1">
            <thead><tr><th className={TH}>Rule</th><th className={TH}>What it checks</th><th className={TH}>Waiting on</th><th className={TH}>Usually answered by</th><th className={TH}>Where it was asked</th><th className={TH}></th></tr></thead>
            <tbody>
              {p.openItems.map((o) => (
                <tr key={o.rule + o.qid}>
                  <td className={`${TD} font-mono text-[12px]`}>{o.rule}</td>
                  <td className={`${TD} font-semibold text-[#0f172a]`}>{o.what}</td>
                  <td className={TD}>{o.qn ? `Question ${o.qn}` : o.qid || `Needs reference data: ${referenceNeedFor(o.rule)}`}</td>
                  <td className={TD}>{o.owner}</td>
                  <td className={TD}>
                    {o.answeredNow ? <Chip tone="done">Answered, re-run to unblock</Chip>
                      : o.askedIn ? <Chip tone={o.askedStatus === "imported" ? "done" : "open"}>{o.askedIn} workbook ({ST_LABEL[o.askedStatus || "draft"]?.toLowerCase()})</Chip>
                      : <Chip tone="att">Not asked yet</Chip>}
                  </td>
                  <td className={`${TD} text-right`}>
                    {!p.locked && !o.answeredNow && !o.askedIn && (
                      <div className="flex gap-1.5 justify-end">
                        <select className="border border-[#cbd5e1] rounded-md px-1.5 py-1 text-[12px]" value={addTo[o.qid] || guessDept(o.owner)} onChange={(e) => setAddTo((s) => ({ ...s, [o.qid]: e.target.value }))}>
                          {DEPARTMENTS.map((d) => <option key={d}>{d}</option>)}
                        </select>
                        <button className={BTN_SM} onClick={() => addItem(o)}>Add to workbook</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {!p.openItems.length && <tr><td className={TD} colSpan={6}><span className="text-[#64748b]">{p.lastRun ? "No rules are blocked. Every gated rule had the facts it needs at the last run." : "Open items are listed after the analysis runs."}</span></td></tr>}
            </tbody>
          </table>
          <div className="px-4 py-2.5 text-[12px] text-[#64748b]">An item added to a department goes on the Open Items tab of that department&apos;s workbook. Answers in the returned workbook are saved as setup answers.</div>
        </Card>
        <SentVersions auditId={p.auditId} title="Sent versions" kinds={["client_workbook", "dept_workbook"]} refreshKey={refresh} />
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

function guessDept(owner: string): string {
  const o = owner.toLowerCase();
  if (/pharm/.test(o)) return "Pharmacy";
  if (/lab/.test(o)) return "Laboratory";
  if (/peri|surg|\bor\b|supply/.test(o)) return "Surgery / OR / Endoscopy";
  if (/\bed\b|emerg|clinic|nurs/.test(o)) return "Emergency / Outpatient";
  if (/radiol|imag/.test(o)) return "Radiology / Imaging";
  if (/him|pfs|coding|billing/.test(o)) return "PFS / HIM";
  if (/complian/.test(o)) return "Compliance";
  return "Chargemaster / Finance";
}
