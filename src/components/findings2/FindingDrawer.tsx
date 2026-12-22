"use client";

import { ArrowRight, Check, X } from "lucide-react";
import { useEffect, useState } from "react";
import { gregRuleFor, normConfidence } from "@/lib/greg-model";
import {
  ASK_LEVELS, EXCLUDE_REASONS, answererFor, bandFor, defaultQuestion, fmt$, fmtPrice, moneyLabel, normStatus,
  priorityOf, realizationFor, refOf, regOf, tabOf, type FullFinding, type RuleSourceInfo,
} from "./lib";
import { Field, Info, Prio, StatusChip } from "./ui";
import { whenLabel } from "./multi-analyst";

export interface DrawerProps {
  auditId: string;
  userId: string;
  finding: FullFinding;
  line: Record<string, any> | null;
  ruleSources: Record<string, RuleSourceInfo>;
  rates: Record<string, number> | null;
  locked: boolean;
  onClose: () => void;
  onChanged: (msg: string) => void;
  /** Reload the page data (after a conflict). */
  onReload: () => void;
}

const SOURCE_LABEL: Record<string, string> = { validated: "Validated", not_validated: "Not validated", not_started: "Not started" };

export async function postUpdate(body: Record<string, any>): Promise<{ ok: boolean; error?: string; conflict?: boolean; updated?: number; skipped?: number; message?: string }> {
  try {
    const res = await fetch("/api/findings2/update", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, conflict: !!j.conflict, error: j.error || `Request failed (${res.status})` };
    return { ok: true, ...j };
  } catch (e: any) {
    return { ok: false, error: e?.message || "Network error" };
  }
}

const LOCK_REASON = "This engagement is completed and locked, so findings are read-only.";

export function FindingDrawer({ auditId, userId, finding: f, line, ruleSources, rates, locked, onClose, onChanged, onReload }: DrawerProps) {
  const [tab, setTab] = useState<"decision" | "ref">("decision");
  const [disp, setDisp] = useState<"" | "ex" | "ask">("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [level, setLevel] = useState("$");
  const [answerer, setAnswerer] = useState("");
  const [question, setQuestion] = useState("");
  const [issue, setIssue] = useState("");
  const [change, setChange] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  useEffect(() => {
    setTab("decision"); setDisp(""); setReason(""); setNote(""); setErr(null); setConflict(null);
    setLevel(["$", "gate", "compliance"].includes(f.level || "") ? (f.level as string) : "$");
    setAnswerer(answererFor(f.owner_dept));
    setQuestion(defaultQuestion(f));
    setIssue(f.client_issue || "");
    setChange(f.client_change || "");
  }, [f.id, f.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps

  const st = normStatus(f.client_status);
  const ref = refOf(f);
  const reg = regOf(f);
  const rule = gregRuleFor(f.rule_id, f.category);
  const src = ruleSources[ref];
  // The scan only applies validation once the Rule-to-Source Map has rows.
  const unvalidated = Object.keys(ruleSources).length > 0 && (!src || src.status !== "validated");
  const dept = f.owner_dept || "Chargemaster / Finance";
  const net = Number(f.net_realizable) || 0;
  const tabName = tabOf(f);
  const code = line ? String(line.procedure_number || "") : "";

  const run = async (body: Record<string, any>, msg: string) => {
    setBusy(true); setErr(null); setConflict(null);
    const r = await postUpdate({ auditId, findingIds: [f.id], expectedUpdatedAt: f.updated_at || undefined, ...body });
    setBusy(false);
    if (r.conflict) { setConflict(r.error || "Someone else changed this finding. Reload to see the latest."); return; }
    if (!r.ok) { setErr(r.error || "Could not save"); return; }
    if (r.updated === 0) { setErr(r.message || "Nothing changed."); return; }
    setDisp("");
    onChanged(msg);
  };

  const money = (() => {
    if (f.level === "$" && net > 0) {
      const [lo, hi] = bandFor(net);
      const rz = realizationFor(f, rates);
      return (
        <div>
          <div className="f2lbl mb-1.5">Dollars</div>
          <dl className="f2kv">
            <dt>Net realizable</dt><dd className="tabular-nums"><b>{fmt$(net)} {f.cadence === "one_time" ? "one time" : "per year"}</b> · {normConfidence(f.confidence).toLowerCase()} confidence</dd>
            <dt>Band</dt><dd className="tabular-nums">{fmt$(lo)} to {fmt$(hi)} <Info text="Placeholder band: plus or minus 25% of net realizable." /></dd>
            <dt>Realization</dt><dd>{rz.rate != null ? `${Math.round(rz.rate * 100)}% · ` : ""}{rz.label}{rz.parts.length ? <Info text={`${rz.parts.join("; ")}. Payer-class rates are planning assumptions set in Client settings and apply on the next run.`} /> : null}</dd>
            <dt>Analysis scope</dt><dd className="tabular-nums">{f.gross_scope != null ? <>{fmt$(f.gross_scope)} gross <span className="text-[11px] text-[#64748B]">(not revenue)</span></> : "Not computed"}</dd>
          </dl>
        </div>
      );
    }
    if (f.level === "gate") return <div className="f2callout"><span className="ic">i</span><div>Gate finding: it blocks billing, so it goes to the client even without a dollar figure.</div></div>;
    if (f.level === "compliance") return <div className="f2callout"><span className="ic">i</span><div>Compliance finding: counted as exposure avoided, not revenue.</div></div>;
    return <div className="f2callout"><span className="ic">i</span><div>Not valued: a count and a reason, no dollar figure. It goes to the owning department&apos;s workbook and is never added to any total.{(f as any).value_note ? <> Reason: {(f as any).value_note}</> : null}</div></div>;
  })();

  const internalWhy = (() => {
    if (unvalidated) return "The rule isn't validated yet in the Rule-to-Source Map, so it stays out of client outputs.";
    return "It isn't an action for a hospital department (an internal record or inventory list), so it stays in the internal report.";
  })();

  const choiceBtn = (k: "ex" | "ask", label: string) => (
    <button key={k} disabled={locked} title={locked ? LOCK_REASON : undefined} className={`f2btn flex-1 ${disp === k ? "sel" : "s"}`} onClick={() => setDisp(disp === k ? "" : k)}>{label}</button>
  );

  let stateBlock: React.ReactNode = null;
  if (st === "included") {
    stateBlock = (
      <>
        <div className="f2callout"><span className="ic"><ArrowRight size={14} strokeWidth={1.75} aria-hidden /></span><div>Included. Goes to the <b>{dept}</b> workbook {f.level === "none" || !f.level ? "as a review item with the count and reason (no dollar figure)" : `as a correction line (level: ${f.level === "$" ? "dollars" : f.level})`}. Nothing else is needed unless you disagree.</div></div>
        <div className="flex gap-2">{choiceBtn("ex", "Exclude")}{choiceBtn("ask", "Ask in workbook")}</div>
      </>
    );
  } else if (st === "question_sent") {
    stateBlock = (
      <>
        <div className="f2callout"><span className="ic">i</span><div>Question in the {dept} workbook{f.suggested_answerer ? ` for the ${f.suggested_answerer}` : ""}: &ldquo;{f.question || "No question text"}&rdquo; The line stays in the workbook; the answer updates it when the file comes back.</div></div>
        <div className="flex gap-2">
          <button className="f2btn s flex-1" disabled={locked || busy} title={locked ? LOCK_REASON : undefined} onClick={() => run({ action: "withdraw" }, "Question withdrawn")}>Withdraw question</button>
          {choiceBtn("ex", "Exclude")}
        </div>
      </>
    );
  } else if (st === "answered") {
    stateBlock = (
      <>
        <div className="f2callout att"><span className="ic">!</span><div>{dept} answered: &ldquo;{f.answer || "No answer text"}&rdquo; Update the wording below if the answer changes the fix, or exclude it.</div></div>
        <div className="flex gap-2">
          <button className="f2btn s flex-1" disabled={locked || busy} title={locked ? LOCK_REASON : undefined} onClick={() => run({ action: "keep" }, `Kept in the ${dept} workbook`)}>Keep in workbook</button>
          {choiceBtn("ex", "Exclude")}
        </div>
      </>
    );
  } else if (st === "done") {
    stateBlock = <div className="f2callout ok"><span className="ic"><Check size={14} strokeWidth={1.75} aria-hidden /></span><div>{dept} marked this Done in the returned workbook.{f.hospital_note ? ` "${f.hospital_note}"` : ""}</div></div>;
  } else if (st === "wont_change") {
    stateBlock = (
      <>
        <div className="f2callout att"><span className="ic">!</span><div>{dept} won&rsquo;t change this.{f.hospital_note ? ` "${f.hospital_note}"` : " No note was given."}</div></div>
        <div className="flex gap-2">{choiceBtn("ex", "Exclude")}</div>
      </>
    );
  } else if (st === "excluded") {
    stateBlock = (
      <>
        <div className="f2callout"><span className="ic">i</span><div>Excluded: {f.exclude_reason || "No reason recorded"}{f.exclude_note ? `. ${f.exclude_note}` : ""}</div></div>
        <div className="flex gap-2"><button className="f2btn s flex-1" disabled={locked || busy} title={locked ? LOCK_REASON : undefined} onClick={() => run({ action: "include" }, "Included again")}>Include again</button></div>
      </>
    );
  } else if (st === "internal_only") {
    stateBlock = (
      <>
        <div className="f2callout"><span className="ic">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none"><rect x="5" y="11" width="14" height="9" rx="2" stroke="#64748B" strokeWidth="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" stroke="#64748B" strokeWidth="2" /></svg>
        </span><div>Internal only. {internalWhy}</div></div>
        {unvalidated ? (
          <div className="flex gap-2"><a className="f2btn s flex-1 text-center" href={`/rules?rule=${encodeURIComponent(ref)}`}>Validate the rule</a></div>
        ) : null}
      </>
    );
  }

  const wordingVisible = ["included", "question_sent", "answered"].includes(st);
  const wordingDirty = issue !== (f.client_issue || "") || change !== (f.client_change || "");

  const lineCode = line ? (
    <dl className="f2kv">
      <dt>Charge code</dt><dd className="f2mono">{code}</dd>
      <dt>Code</dt><dd className="f2mono">{line.hcpcs_cpt_code || "None"}</dd>
      <dt>Description</dt><dd>{line.charge_description}</dd>
      <dt>Price</dt><dd className="tabular-nums">{fmtPrice(line.gross_charge) || "None"}</dd>
      <dt>Owner</dt><dd>{dept} <span className="text-[11px] text-[#64748B]">by rule family</span></dd>
    </dl>
  ) : (
    <dl className="f2kv">
      <dt>Basis</dt><dd>{f.basis || "Not tied to a single CDM line."}</dd>
      <dt>Owner</dt><dd>{dept} <span className="text-[11px] text-[#64748B]">by rule family</span></dd>
    </dl>
  );

  const refRows: [string, React.ReactNode, string?][] = [
    ["Rule", <span key="r" className="f2mono">{reg || "Unmapped"}</span>, f.rule_id && f.rule_id !== reg ? `Engine check ${f.rule_id}` : undefined],
    ["Report tab", tabName, rule ? `${rule.cat} · ${rule.tier === "R" ? "Rapid" : rule.tier === "F" ? "Full" : rule.tier === "M" ? "Remediation" : "Rapid and Full"} tier` : undefined],
    ["Category", f.category || "None"],
    ["Threshold used", f.threshold_used || "No adjustable threshold (a code-set or reference test)", "Set in Client settings"],
    ["Source", f.authority || "See the Rule-to-Source Map", f.ref_vintage && typeof f.ref_vintage === "object" ? Object.entries(f.ref_vintage).slice(0, 4).map(([k, v]) => `${k}: ${typeof v === "object" && v ? (v as any).version || (v as any).vintage || "" : v}`).join(" · ") || undefined : undefined],
    ["Dollars", f.dollar_basis === "proven" ? "Proven (from the files alone)" : f.dollar_basis === "estimated" ? "Estimated (rests on an assumption)" : "Count only"],
    ["Lines that triggered it", f.source_lines?.unit === "claims" && f.source_lines?.total ? `${Number(f.source_lines.total).toLocaleString("en-US")} claim${f.source_lines.total === 1 ? "" : "s"}${f.source_lines.lines && f.source_lines.lines !== f.source_lines.total ? ` (${f.source_lines.lines} lines)` : ""}`
      : f.source_lines?.total ? `${Number(f.source_lines.total).toLocaleString("en-US")} line(s) from ${[...new Set(((f.source_lines.refs || []) as any[]).map((x) => x.src === "cdm" ? "the CDM" : String(x.src).replace(/_/g, " ")))].join(", ") || "the loaded files"}` : "The CDM line above",
      f.source_lines?.refs?.length ? ((f.source_lines.refs || []) as any[]).slice(0, 6).map((x) => x.claim_id ? `claim ${x.claim_id}${x.hcpcs ? ` ${x.hcpcs}` : ""}` : x.charge_code || x.hcpcs || x.line || "").filter(Boolean).join(", ") + (f.source_lines.total > 6 ? ", ..." : "") : undefined],
    ["Rule source", src ? SOURCE_LABEL[src.status] || src.status : "Not in the Rule-to-Source Map",
      src ? [src.source, src.version_checked ? `version ${src.version_checked}` : "", src.checked_on ? `checked ${src.checked_on}` : ""].filter(Boolean).join(" · ") || undefined : undefined],
  ];
  if (line) {
    refRows.push(["HCPCS / CPT", <span key="h" className="f2mono">{line.hcpcs_cpt_code || "None"}</span>]);
    refRows.push(["Revenue code", <span key="v" className="f2mono">{line.revenue_code || "None"}</span>]);
    const mods = [line.modifier_1, line.modifier_2, line.modifier_3].filter(Boolean).join(", ");
    if (mods) refRows.push(["Modifiers", <span key="m" className="f2mono">{mods}</span>]);
    if (line.apc_status) refRows.push(["OPPS status indicator", line.apc_status, "From the charge line"]);
    if (line.apc_payment != null) refRows.push(["APC payment", fmtPrice(line.apc_payment)]);
    if (line.clinical_lab_fee != null) refRows.push(["Clinical lab fee", fmtPrice(line.clinical_lab_fee)]);
    if (line.professional_fee != null) refRows.push(["Physician fee", fmtPrice(line.professional_fee)]);
    if (line.dme_fee != null) refRows.push(["DME fee", fmtPrice(line.dme_fee)]);
    if (line.ndc_code) refRows.push(["NDC", <span key="n" className="f2mono">{line.ndc_code}</span>]);
  }
  if (f.financial_impact != null) refRows.push(["Engine impact", fmt$(f.financial_impact), "Before the realization rate"]);

  return (
    <aside className="w-[440px] flex-none bg-white border-l border-[#E5E9F0] flex flex-col min-h-0 shadow-[-8px_0_24px_rgba(15,23,42,.04)]">
      <div className="flex items-start gap-2 px-[18px] pt-4 pb-1.5">
        <div className="min-w-0">
          <div className="text-[11px] text-[#64748B]">{tabName} · rule {reg || f.rule_id || "unmapped"}{code ? <> · <span className="f2mono">{code}</span></> : null}</div>
          <div className="text-[15px] font-semibold text-[#0F172A] mt-0.5">{f.title || f.client_issue || "Finding"}</div>
        </div>
        <div className="flex-1" />
        <button onClick={onClose} title="Close" aria-label="Close" className="text-[#64748B] text-[16px] leading-none px-1"><X size={16} strokeWidth={1.75} aria-hidden /></button>
      </div>
      <div className="flex border-b border-[#E5E9F0] px-2.5">
        <button className={`f2tab ${tab === "decision" ? "on" : ""}`} onClick={() => setTab("decision")}>Finding</button>
        <button className={`f2tab ${tab === "ref" ? "on" : ""}`} onClick={() => setTab("ref")}>Code reference</button>
      </div>

      <div className="flex-1 overflow-auto px-4 pt-3.5 pb-4 flex flex-col gap-4 text-[13px] text-[#1E293B]">
        {tab === "ref" ? (
          <>
            <div className="text-[11px] text-[#64748B]">What the rule checked and where it comes from.</div>
            <table className="w-full text-[13px]"><tbody>
              {refRows.map(([k, v, sub], i) => (
                <tr key={i} className="border-b border-[#E5E9F0]">
                  <td className="py-2 pr-3 text-[#64748B] align-top w-[46%]">{k}</td>
                  <td className="py-2"><b className="font-semibold">{v}</b>{sub ? <div className="text-[11px] text-[#64748B]">{sub}</div> : null}</td>
                </tr>
              ))}
            </tbody></table>
            {src?.link ? <a className="text-[#197FF9] text-[12px] font-semibold" href={src.link} target="_blank" rel="noreferrer">Open the rule source ›</a> : null}
            <a className="text-[#197FF9] text-[12px] font-semibold" href={`/rules?rule=${encodeURIComponent(ref)}`}>See this rule in the Rule library ›</a>
          </>
        ) : (
          <>
            <div className="flex gap-3.5 items-center flex-wrap">
              <StatusChip status={st} />
              <Prio p={priorityOf(f.severity)} />
              <span className="tabular-nums font-semibold">{moneyLabel(f)}</span>
            </div>
            <div className="flex items-center gap-2 text-[12px] text-[#475569] flex-wrap">
              <span className="flex-1" />
              {f.last_edited_by || f.last_edited_name ? (
                <span className="text-[11px] text-[#64748B]">Last edited by {f.last_edited_by === userId ? "you" : f.last_edited_name || "another analyst"}, {whenLabel(f.updated_at)}</span>
              ) : null}
            </div>
            {conflict ? (
              <div className="f2callout err"><span className="ic">!</span><div className="flex-1">{conflict}
                <div className="mt-1.5"><button className="f2btn s sm" onClick={() => { setConflict(null); onReload(); }}>Reload</button></div></div></div>
            ) : null}
            {lineCode}
            <div>
              <div className="f2lbl mb-1.5">Why it was flagged</div>
              <div className="leading-relaxed">{f.description || f.title}</div>
            </div>
            {money}
            {stateBlock}

            {disp === "ex" ? (
              <Field label="Why exclude it?" hint="Required. Excluded findings leave the dollars and the workbooks, and stay excluded in later engagements while the line is unchanged.">
                <select className="f2input" value={reason} onChange={(e) => setReason(e.target.value)}>
                  <option value="">Choose a reason</option>
                  {EXCLUDE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <textarea className="f2input mt-2" rows={3} placeholder="Note for the record" value={note} onChange={(e) => setNote(e.target.value)} />
              </Field>
            ) : null}
            {disp === "ask" ? (
              <>
                <div className="flex gap-3">
                  <div className="flex-1"><Field label="Level">
                    <select className="f2input" value={level} onChange={(e) => setLevel(e.target.value)}>
                      {ASK_LEVELS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
                    </select>
                  </Field></div>
                  <div className="flex-1"><Field label="Suggested answerer">
                    <input className="f2input" value={answerer} onChange={(e) => setAnswerer(e.target.value)} />
                  </Field></div>
                </div>
                <Field label="Question" hint={`Added to the ${dept} workbook's questions. The correction line stays in.`}>
                  <textarea className="f2input" rows={4} value={question} onChange={(e) => setQuestion(e.target.value)} />
                </Field>
              </>
            ) : null}

            {wordingVisible ? (
              <div>
                <div className="f2lbl mb-1.5">What the {dept} workbook will say</div>
                <Field label="Issue"><input className="f2input" value={issue} disabled={locked} onChange={(e) => setIssue(e.target.value)} /></Field>
                <div className="mt-2"><Field label="What to change"><textarea className="f2input" rows={3} value={change} disabled={locked} onChange={(e) => setChange(e.target.value)} /></Field></div>
                <div className="flex items-center gap-2 mt-1.5">
                  <div className="text-[11px] text-[#64748B] flex-1">Plain language only: no rule numbers, status indicators or APCs. Edits here update the workbook.</div>
                  {wordingDirty ? (
                    <>
                      <button className="f2btn t sm" onClick={() => { setIssue(f.client_issue || ""); setChange(f.client_change || ""); }}>Undo</button>
                      <button className="f2btn s sm" disabled={locked || busy} title={locked ? LOCK_REASON : undefined} onClick={() => run({ action: "wording", issue, change }, "Workbook wording saved")}>Save wording</button>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
            {locked ? <div className="text-[11px] text-[#64748B]">{LOCK_REASON}</div> : null}
            {err ? <div className="f2callout err"><span className="ic">!</span><div>{err}</div></div> : null}
          </>
        )}
      </div>

      {tab === "decision" && disp ? (
        <div className="border-t border-[#E5E9F0] px-4 py-3 flex items-center gap-2.5 bg-white">
          <button className="f2btn s" onClick={() => setDisp("")}>Cancel</button>
          <div className="flex-1" />
          {disp === "ex" ? (
            <button className="f2btn p" disabled={!reason || busy || locked}
              onClick={() => run({ action: "exclude", reason, note }, `Excluded. Removed from the dollars and the ${dept} workbook`)}>Exclude</button>
          ) : (
            <button className="f2btn p" disabled={!question.trim() || busy || locked}
              onClick={() => run({ action: "ask", level, answerer, question }, `Question added to the ${dept} workbook`)}>Add question</button>
          )}
        </div>
      ) : null}
    </aside>
  );
}
