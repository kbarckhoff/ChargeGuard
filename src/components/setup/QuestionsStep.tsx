"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { readWorkbook, sheetToObjects, downloadWorkbook } from "@/lib/sheet";
import { TIERS } from "@/lib/greg-model";
import { SETUP_SECTIONS, QUESTION_BY_ID, questionsForTier, isAnswered, gatesForQuestion, type SetupQuestion } from "@/lib/setup-questions";
import { setupRuleView } from "@/lib/setup-rules";
import type { StepProps } from "./types";
import { StepFooter, StepPage } from "./shared";
import { BTN_S, Card, Chip, Kpi, Progress, Callout, INPUT, LINK, TH, TD } from "./ui";

type Filter = "All" | "Open" | (typeof SETUP_SECTIONS)[number];

export function QuestionsStep({ data, go }: StepProps) {
  const router = useRouter();
  const locked = data.locked;
  const [facts, setFacts] = useState<Record<string, string>>({ ...data.facts });
  const [filter, setFilter] = useState<Filter>("All");
  const [msg, setMsg] = useState<{ tone: "ok" | "err" | "att"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const savedRef = useRef<Record<string, string>>({ ...data.facts });
  // Question 1 (MAC and locality): a select list from the loaded CMS GPCI file, free text until it is loaded.
  const [localities, setLocalities] = useState<{ label: string }[] | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/admin/gpci").then((r) => (r.ok ? r.json() : null)).then((j) => { if (live) setLocalities(Array.isArray(j?.localities) ? j.localities : []); }).catch(() => { if (live) setLocalities([]); });
    return () => { live = false; };
  }, []);

  const asked = questionsForTier(data.tier);
  const rapid = data.tier === "rapid";
  const done = asked.filter((q) => isAnswered(facts[q.id])).length;
  const { blocked } = useMemo(() => setupRuleView({ tier: data.tier, facilityType: data.facilityType, disabled: data.disabledRules, facts, ruleSources: data.ruleSources }),
    [data.tier, data.facilityType, data.disabledRules, facts, data.ruleSources]);
  const blocksRules = (qid: string) => blocked.some((b) => b.question_id === qid) || gatesForQuestion(qid).length > 0;

  const list = asked.filter((q) => filter === "All" || (filter === "Open" ? !isAnswered(facts[q.id]) : q.section === filter));

  // Saves run one at a time. The route reads, merges and writes the answers, so two saves in
  // flight together could each write over the other's answer.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const saveFacts = (patch: Record<string, string>): Promise<boolean> => {
    const run = queueRef.current.then(() => saveFactsNow(patch));
    queueRef.current = run.catch(() => {});
    return run;
  };
  const saveFactsNow = async (patch: Record<string, string>): Promise<boolean> => {
    try {
      const res = await fetch("/api/audits/setup-facts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId: data.auditId, facts: patch }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setMsg({ tone: "err", text: j.error || `Could not save (${res.status})` }); return false; }
      savedRef.current = { ...(j.facts || {}) };
      return true;
    } catch (e: any) { setMsg({ tone: "err", text: e?.message || "Could not save" }); return false; }
  };
  const commit = async (qid: string, value: string) => {
    const v = value.trim();
    if ((savedRef.current[qid] || "") === v) return;
    setMsg(null);
    if (await saveFacts({ [qid]: v })) router.refresh();
  };

  // ── Download for the client: an .xlsx the hospital fills in and returns ──
  const download = async () => {
    const header = ["ID", "#", "Section", "Question", "Why it matters", "Usually answered by", "Choices", "Answer"];
    const rows = asked.map((q) => [q.id, q.n, q.section, q.question, q.why, q.owner, q.options ? q.options.join(" / ") : "", facts[q.id] || ""]);
    const intro = [
      [`Setup questions for ${data.clientName || "your facility"}`],
      [`${TIERS[data.tier].name}. ${asked.length} questions.`],
      [""],
      ["How the facility is set up, which no data file can tell us. Please fill in the Answer column on the Questions sheet and send the file back."],
      ["Leave a question blank if you don't know. An unanswered question holds back the rules that depend on it; it never turns into a guess."],
      ["Please don't change the ID column: it is how your answers are matched when the file comes back."],
    ];
    const safe = (data.clientName || "Client").replace(/[^A-Za-z0-9 _-]+/g, "").trim().replace(/\s+/g, "_") || "Client";
    try {
      await downloadWorkbook([
        { name: "Read me", rows: intro, cols: [120] },
        { name: "Questions", rows: [header, ...rows], cols: [6, 4, 22, 70, 50, 24, 40, 50], header: true },
      ], `${safe}_Setup_Questions.xlsx`);
    } catch (e: any) { setMsg({ tone: "err", text: `Could not build the file: ${e?.message || "unknown error"}` }); }
  };

  // ── Import returned answers: the same workbook, merged by ID (or #) ──
  const onImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!f) return;
    setBusy(true); setMsg(null);
    try {
      const wb = await readWorkbook(await f.arrayBuffer());
      const sheetName = wb.sheetNames.find((n) => /question/i.test(n)) || wb.sheetNames[0];
      const rows = sheetToObjects(wb.sheets[sheetName], { raw: false, defval: "" });
      const patch: Record<string, string> = {};
      let skipped = 0;
      for (const r of rows) {
        const keys = Object.keys(r);
        const k = (name: RegExp) => keys.find((x) => name.test(x.trim()));
        const idKey = k(/^id$/i), numKey = k(/^#$|^no\.?$|^number$/i), ansKey = k(/^answer$/i);
        if (!ansKey) continue;
        let qid = idKey ? String(r[idKey]).trim().toLowerCase() : "";
        if (!QUESTION_BY_ID[qid] && numKey) qid = `q${parseInt(String(r[numKey]), 10)}`;
        if (!QUESTION_BY_ID[qid]) { skipped++; continue; }
        const ans = String(r[ansKey] ?? "").trim();
        if (ans && ans !== (facts[qid] || "")) patch[qid] = ans;
      }
      const n = Object.keys(patch).length;
      if (!n) { setMsg({ tone: "att", text: rows.length ? "No new answers found in that file." : "That file has no Questions sheet with an Answer column." }); return; }
      if (await saveFacts(patch)) {
        setFacts((prev) => ({ ...prev, ...patch }));
        setMsg({ tone: "ok", text: `Returned questionnaire imported: ${n} answer${n === 1 ? "" : "s"} added or updated.${skipped ? ` ${skipped} row${skipped === 1 ? "" : "s"} skipped (no matching question).` : ""}` });
        router.refresh();
      }
    } catch (err: any) {
      setMsg({ tone: "err", text: `Could not read that file: ${err?.message || "unknown error"}` });
    } finally { setBusy(false); }
  };

  const input = (q: SetupQuestion) => {
    const v = facts[q.id] || "";
    if (q.id === "q1") {
      if (localities && localities.length) {
        const opts = localities.map((l) => l.label);
        return (
          <select className={INPUT} value={v} disabled={locked}
            onChange={(e) => { const nv = e.target.value; setFacts((p) => ({ ...p, q1: nv })); commit("q1", nv); }}>
            <option value="">Not answered</option>
            {v && !opts.includes(v) && <option value={v}>{v}</option>}
            {opts.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        );
      }
      return (
        <div>
          <input className={INPUT} value={v} placeholder="MAC number and locality, e.g. MAC 01112, locality 26" disabled={locked}
            onChange={(e) => setFacts((p) => ({ ...p, q1: e.target.value }))}
            onBlur={(e) => commit("q1", e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
          {localities && <div className="text-[11px] text-[#64748b] mt-1">The locality list appears here once the CMS locality file is loaded. Until then, fee-schedule pricing waits.</div>}
        </div>
      );
    }
    if (q.input === "select" && q.options) {
      const opts = v && !q.options.includes(v) ? [v, ...q.options] : q.options;
      return (
        <select className={INPUT} value={v} disabled={locked}
          onChange={(e) => { const nv = e.target.value; setFacts((p) => ({ ...p, [q.id]: nv })); commit(q.id, nv); }}>
          <option value="">Not answered</option>
          {opts.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      );
    }
    return (
      <input className={INPUT} value={v} placeholder="Not answered" disabled={locked}
        onChange={(e) => setFacts((p) => ({ ...p, [q.id]: e.target.value }))}
        onBlur={(e) => commit(q.id, e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
    );
  };

  const tabs: Filter[] = ["All", "Open", ...SETUP_SECTIONS];
  return (
    <StepPage title="Setup questions"
      sub="How the facility is set up, which no data file can tell you. An unanswered question blocks the rules that depend on it; it never turns into a guess."
      actions={<>
        <button className={BTN_S} onClick={download}>Download for the client</button>
        <button className={BTN_S} onClick={() => fileRef.current?.click()} disabled={busy || locked}>{busy ? "Importing..." : "Import returned answers"}</button>
        <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={onImport} />
      </>}
      footer={<StepFooter prev="engagement" next="imports" go={go} />}>
      {msg && <Callout tone={msg.tone}>{msg.text}</Callout>}
      <div className="grid grid-cols-3 gap-3">
        <Kpi label="Answered" value={`${done} of ${asked.length}`}><Progress pct={asked.length ? (done / asked.length) * 100 : 0} /></Kpi>
        <Kpi label="Not answered yet" value={asked.length - done} onClick={() => setFilter("Open")}
          band={rapid ? `Rapid asks only these ${asked.length}` : "Open questions can block the rules that need them"} />
        <Kpi label="Rules blocked right now" value={blocked.length}
          band={blocked.length ? blocked.map((b) => b.rule).join(", ") : "Nothing is waiting on an answer"} />
      </div>
      <Card>
        <div className="flex px-3 border-b border-[#e5e9f0] overflow-x-auto">
          {tabs.map((t) => (
            <button key={t} onClick={() => setFilter(t)}
              className={`px-3 py-2.5 text-[13px] whitespace-nowrap border-b-2 -mb-px ${filter === t ? "border-[#197ff9] text-[#0f172a] font-semibold" : "border-transparent text-[#64748b] hover:text-[#0f172a]"}`}>{t}</button>
          ))}
        </div>
        <table className="w-full border-collapse">
          <thead><tr>
            <th className={TH}>#</th><th className={TH}>Question</th><th className={`${TH} w-[28%]`}>Answer</th><th className={TH}>Usually answered by</th><th className={TH}>Unlocks</th><th className={TH}>Status</th>
          </tr></thead>
          <tbody>
            {list.length === 0 && <tr><td className={`${TD} text-center text-[#64748b]`} colSpan={6}>{filter === "Open" ? "Every question here is answered." : "No questions in this section for this tier."}</td></tr>}
            {list.map((q) => {
              const ans = isAnswered(facts[q.id]);
              return (
                <tr key={q.id}>
                  <td className={`${TD} text-[#64748b] tabular-nums`}>{q.n}</td>
                  <td className={TD}>
                    <div className="font-semibold text-[#0f172a]">{q.question}{q.rapid && !rapid && <span className="font-normal text-[12px] text-[#64748b]"> · Rapid</span>}</div>
                    <div className="text-[11px] text-[#64748b] mt-0.5">{q.why}</div>
                  </td>
                  <td className={TD}>{input(q)}</td>
                  <td className={TD}>{q.owner}</td>
                  <td className={`${TD} text-[12px] text-[#64748b]`}>{q.unlocks}</td>
                  <td className={TD}>{ans ? <Chip tone="done">Answered</Chip> : blocksRules(q.id) ? <Chip tone="att">Blocks rules</Chip> : <Chip tone="open">Not answered</Chip>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      <Callout>Questions still open after setup go into the matching department&apos;s workbook (column &quot;Suggested answerer&quot;), so the hospital can answer them there. <Link className={LINK} href={`/workbooks?auditId=${data.auditId}`}>See open items</Link></Callout>
    </StepPage>
  );
}
