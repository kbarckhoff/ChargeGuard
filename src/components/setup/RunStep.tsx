"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TIERS } from "@/lib/greg-model";
import { setupRuleView, ruleWillRun } from "@/lib/setup-rules";
import { QUESTION_BY_ID, referenceNeedFor } from "@/lib/setup-questions";
import { REFERENCE_SOURCES } from "@/lib/reference-sources";
import type { StepProps } from "./types";
import { filesForTier, countFor } from "./ImportsStep";
import { BTN_P, BTN_S, Card, Chip, Kpi, Callout, LINK, TH, TD } from "./ui";
import { ValidationOffBanner } from "@/components/engagement/common";
import { RunProgress } from "./RunProgress";

// Which loaded file each "needs" word refers to.
const NEED_FILE: Record<string, string> = { "Claims extract": "claims_extract", claims: "claims_extract", CDM: "cdm", "R&U": "ru", formulary: "formulary", "Chart samples": "chart" };
const REF_LABEL: Record<string, string> = Object.fromEntries(REFERENCE_SOURCES.map((r) => [r.key, r.abbr]));

interface RunResult {
  findingsGenerated?: number; included?: number | null; internal_only?: number | null; excluded?: number | null; blocked?: number; tier?: string | null;
  diff?: { new: number; resolved: number; changed: number; first_run?: boolean } | null;
}
interface JobView { id: string; status: string; stage: string; stage_label: string; pct: number; rows_processed: number; rows_total: number; progress: any; error: string | null; started_at: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function RunStep({ data, go }: StepProps) {
  const router = useRouter();
  const [job, setJob] = useState<JobView | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const driving = useRef<string | null>(null);   // the job id this tab is driving
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const running = starting || (!!job && (job.status === "running" || job.status === "queued"));
  // Browser notification and tab title when a long run finishes (people switch tabs during a 4 to 5 minute run).
  const [notify, setNotify] = useState(false);
  const askNotify = async () => { try { const p = await Notification.requestPermission(); setNotify(p === "granted"); } catch { /* not supported */ } };
  const baseTitle = useRef<string | null>(null);
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (baseTitle.current == null) baseTitle.current = document.title;
    if (running && job) document.title = `${Math.round(job.pct)}% · Analysis running · Converge`;
    else if (result) {
      // The page refresh after a run resets the title; set it again once the refresh has landed.
      document.title = `✓ Analysis done · Converge`;
      const t = window.setTimeout(() => { document.title = `✓ Analysis done · Converge`; }, 1500);
      return () => window.clearTimeout(t);
    }
    else if (baseTitle.current) document.title = baseTitle.current;
  }, [running, job, result]);
  useEffect(() => () => { if (baseTitle.current) document.title = baseTitle.current; }, []);

  const view = useMemo(() => setupRuleView({ tier: data.tier, facilityType: data.facilityType, disabled: data.disabledRules, facts: data.facts, ruleSources: data.ruleSources }),
    [data.tier, data.facilityType, data.disabledRules, data.facts, data.ruleSources]);
  const applicable = view.rules.filter((r) => r.applies);
  const willRun = applicable.filter(ruleWillRun).length;
  const notInTier = applicable.filter((r) => !r.inTier).length;
  const notValidated = applicable.filter((r) => ruleWillRun(r) && r.validated === false).length;

  const files = filesForTier(data.tier);
  const missing = files.filter((f) => f.req && countFor(data.counts, f.key) === 0);
  const hasFile = (k: string) => (k === "chart" ? data.chartSamples.length > 0 : countFor(data.counts, k) > 0);
  const needsMissing = (needs: string) => needs.split(",").map((s) => s.trim()).map((w) => NEED_FILE[w]).filter((k) => k && !hasFile(k));

  // Call the step endpoint until the job is done or failed. Survives a reload: the
  // page picks the unfinished job up again on mount and carries on from its cursor.
  const drive = useCallback(async (jobId: string) => {
    if (driving.current === jobId) return;
    driving.current = jobId;
    let failures = 0;
    try {
      while (alive.current && driving.current === jobId) {
        let j: any = {};
        try {
          const res = await fetch(`/api/scan-jobs/${jobId}/step`, { method: "POST" });
          j = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(j.error || `The run could not continue (${res.status})`);
          failures = 0;
        } catch (e: any) {
          // A dropped request (timeout, network) is retried; the job keeps its place.
          if (++failures >= 5) { setErr(`${e?.message || "The run could not continue"}. Reload the page to pick it up again.`); return; }
          await sleep(2000 * failures);
          continue;
        }
        if (j.job) setJob(j.job);
        if (j.failed) { setErr(j.job?.error || "The run failed."); return; }
        if (j.done) {
          setResult(j.result || {}); router.refresh();
          try { if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification("Converge: analysis done", { body: `${Number(j.result?.findingsGenerated || 0).toLocaleString("en-US")} findings are ready to review.` }); } catch { /* ignore */ }
          return;
        }
        if (j.busy) await sleep(3000);   // another tab or request holds this step
      }
    } finally { if (driving.current === jobId) driving.current = null; }
  }, [router]);

  // On load: resume an unfinished run for this engagement.
  useEffect(() => {
    let off = false;
    (async () => {
      try {
        const res = await fetch(`/api/scan-jobs?auditId=${encodeURIComponent(data.auditId)}`);
        const j = await res.json().catch(() => ({}));
        if (off || !res.ok || !j.job) return;
        if (j.active) { setJob(j.job); drive(j.job.id); }
        else if (j.job.status === "failed" && !data.lastRun?.at) setErr(j.job.error);
      } catch { /* the Run button still works */ }
    })();
    return () => { off = true; };
  }, [data.auditId, data.lastRun?.at, drive]);

  const run = async () => {
    setStarting(true); setErr(null); setResult(null);
    try {
      const res = await fetch("/api/scan-jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId: data.auditId }) });
      const j = await res.json().catch(() => ({}));
      if (res.status === 409 && j.job) { setJob(j.job); drive(j.job.id); }      // already running: follow it
      else if (!res.ok || !j.job) setErr(j.error || `The run failed to start (${res.status})`);
      else { setJob(j.job); drive(j.job.id); }
    } catch (e: any) { setErr(e?.message || "The run failed to start"); }
    setStarting(false);
  };

  const refs = data.references.filter((r) => r.vintage);
  const last = data.lastRun;
  const ranBefore = data.findings > 0 || !!last;

  return (
    <div className="flex-1 min-w-0 flex flex-col min-h-0 bg-[#f4f6f9]">
      <div className="flex-1 overflow-y-auto">
        <div className="flex items-end gap-3 px-6 pt-5 pb-3.5">
          <div>
            <h1 className="text-[20px] font-bold text-[#0f172a] tracking-[-0.01em]">Run Analysis</h1>
            <div className="text-[13px] text-[#64748b]">Converge runs the rules for this tier against the files you loaded and the CMS references listed below.</div>
          </div>
        </div>
        <div className="px-6 pb-6 flex flex-col gap-4">
          {running && <RunProgress job={job} notify={notify} onNotify={askNotify} />}
          {result && !running && (
            <div className="bg-[#f0fdf4] border border-[#bbf7d0] rounded-lg p-4 flex items-center gap-3" role="status">
              <span className="h-6 w-6 rounded-full bg-[#16a34a] text-white text-[13px] leading-6 text-center" aria-hidden>✓</span>
              <div className="flex-1">
                <div className="text-[15px] font-semibold text-[#14532d]">Analysis done: {(result.findingsGenerated ?? 0).toLocaleString()} findings ready</div>
                <div className="text-[12px] text-[#166534]">Details are below. Open the findings to start the review.</div>
              </div>
              <Link className={BTN_P} href={`/findings?auditId=${data.auditId}`}>Open findings</Link>
              <Link className={BTN_S} href={`/summary?auditId=${data.auditId}`}>Summary</Link>
            </div>
          )}
          {/* ruleSources null = the Rule library is empty (or unreadable): the scan applies no validation. */}
          {data.ruleSources == null && <ValidationOffBanner />}
          <div className="grid grid-cols-4 gap-3">
            <Kpi label="Rules that will run" value={willRun} band={TIERS[data.tier].name} />
            <Kpi label="Not in this tier" value={notInTier} />
            <Kpi label="Blocked, awaiting a setup answer" value={view.blocked.length} band="Produce no finding until answered" onClick={() => go("questions")} />
            <Kpi label="Not validated" value={data.ruleSources == null ? "Not checked" : notValidated} band={data.ruleSources == null ? "No sources recorded in the rule library yet" : "Run, kept out of client outputs"} />
          </div>

          {view.blocked.length > 0 && (
            <Card title="Blocked rules" cap="Answer the setup question to unblock">
              <table className="w-full border-collapse">
                <thead><tr><th className={TH}>Rule</th><th className={TH}>What</th><th className={TH}>Waiting on</th><th className={TH}>Usually answered by</th></tr></thead>
                <tbody>{view.blocked.map((b) => (
                  <tr key={b.rule}>
                    <td className={`${TD} font-semibold text-[#0f172a]`}>{b.rule}</td>
                    <td className={TD}>{b.what}</td>
                    <td className={TD}>{QUESTION_BY_ID[b.question_id]
                      ? <button className={LINK} onClick={() => go("questions")}>Question {QUESTION_BY_ID[b.question_id].n}</button>
                      : <span>Needs reference data: {referenceNeedFor(b.rule)}</span>}</td>
                    <td className={TD}>{b.owner}</td>
                  </tr>
                ))}</tbody>
              </table>
            </Card>
          )}

          <Card>
            <table className="w-full border-collapse">
              <thead><tr><th className={TH}>Rule group</th><th className={TH}>Built from</th><th className={`${TH} text-right`}>Rules</th><th className={TH}>Status</th></tr></thead>
              <tbody>{view.groups.map((g) => {
                const n = g.rules.filter(ruleWillRun).length;
                const miss = needsMissing(g.needs);
                return (
                  <tr key={g.key}>
                    <td className={`${TD} font-semibold ${g.inTier ? "text-[#0f172a]" : "text-[#94a3b8]"}`}>{g.name}</td>
                    <td className={TD}>{g.needs}</td>
                    <td className={`${TD} text-right tabular-nums`}>{g.inTier ? n : ""}</td>
                    <td className={TD}>
                      {!g.inTier ? <Chip tone="open">Not in {TIERS[data.tier].short}</Chip>
                        : g.rules.length === 0 ? <Chip tone="open">Not built yet</Chip>
                        : n === 0 ? <Chip tone="open">All turned off</Chip>
                        : miss.length ? <Chip tone="att">Runs, but a file it needs isn&apos;t loaded</Chip>
                        : <Chip tone="done">Will run</Chip>}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </Card>

          <Callout>
            {refs.length
              ? <>References this run uses (recorded on the engagement when it runs): {refs.map((r) => `${REF_LABEL[r.key] || r.key} ${r.vintage}`).join(", ")}.</>
              : <>No reference vintages are recorded yet. The run uses the CMS reference tables currently loaded; see References.</>}
          </Callout>

          {missing.length > 0 && <Callout tone="att">Load {missing.map((f) => f.title).join(", ")} before the run. {TIERS[data.tier].name} needs {missing.length === 1 ? "it" : "them"}. <button className={LINK} onClick={() => go("imports")}>Go to Imports</button></Callout>}
          {err && <Callout tone="err">{err}</Callout>}
          {result && (
            <Callout tone="ok">
              Analysis complete. {(result.findingsGenerated ?? 0).toLocaleString()} findings
              {result.included != null ? ` (${result.included.toLocaleString()} for the client, ${(result.internal_only ?? 0).toLocaleString()} internal only${result.excluded ? `, ${result.excluded.toLocaleString()} excluded from a prior engagement` : ""})` : ""}.
              {" "}{result.blocked ? `${result.blocked} rule${result.blocked === 1 ? "" : "s"} blocked, each waiting on a setup answer or a missing file or field (the reason is on the rule).` : "No rules blocked."}
              {result.diff && !result.diff.first_run && ` Compared with the previous run: ${result.diff.new.toLocaleString()} new, ${result.diff.resolved.toLocaleString()} resolved, ${result.diff.changed.toLocaleString()} changed.`}
            </Callout>
          )}
          {!result && !running && last?.at && (
            <div className="text-[12px] text-[#64748b]">Last run {new Date(last.at).toLocaleString("en-US")}: {(last.findings ?? 0).toLocaleString()} findings{last.blocked ? `, ${last.blocked} rules blocked` : ""}.</div>
          )}
        </div>
      </div>
      <div className="shrink-0 flex items-center gap-2.5 px-6 py-3 border-t border-[#e5e9f0] bg-white">
        <button className={BTN_S} onClick={() => go("peer")}>Back</button>
        <div className="flex-1" />
        {(result || ranBefore) && !running && <Link className={BTN_S} href={`/summary?auditId=${data.auditId}`}>Open Summary</Link>}
        <button className={BTN_P} onClick={run} disabled={running || data.locked || missing.length > 0}
          title={missing.length ? "Load the required files first" : undefined}>
          {running ? "Running..." : result || ranBefore ? "Run again" : "Run analysis"}
        </button>
      </div>
    </div>
  );
}
