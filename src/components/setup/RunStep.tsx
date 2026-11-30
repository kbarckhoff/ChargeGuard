"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TIERS } from "@/lib/greg-model";
import { setupRuleView, ruleWillRun } from "@/lib/setup-rules";
import { QUESTION_BY_ID } from "@/lib/setup-questions";
import { REFERENCE_SOURCES } from "@/lib/reference-sources";
import type { StepProps } from "./types";
import { filesForTier, countFor } from "./ImportsStep";
import { BTN_P, BTN_S, Card, Chip, Kpi, Callout, LINK, TH, TD } from "./ui";
import { ValidationOffBanner } from "@/components/engagement/common";

// Which loaded file each "needs" word refers to.
const NEED_FILE: Record<string, string> = { "Claims extract": "claims_extract", claims: "claims_extract", CDM: "cdm", "R&U": "ru", formulary: "formulary", "Chart samples": "chart" };
const REF_LABEL: Record<string, string> = Object.fromEntries(REFERENCE_SOURCES.map((r) => [r.key, r.abbr]));

interface RunResult { findingsGenerated?: number; included?: number; internal_only?: number; excluded?: number; blocked?: number; tier?: string; legacyInsert?: boolean }

export function RunStep({ data, go }: StepProps) {
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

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

  const run = async () => {
    setRunning(true); setErr(null); setResult(null);
    try {
      const res = await fetch("/api/scan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId: data.auditId }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) setErr(j.error ? `${j.error}${j.detail ? ` (${j.detail})` : ""}` : `The run failed (${res.status})`);
      else { setResult(j); router.refresh(); }
    } catch (e: any) { setErr(e?.message || "The run failed to start"); }
    setRunning(false);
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
                    <td className={TD}><button className={LINK} onClick={() => go("questions")}>Question {QUESTION_BY_ID[b.question_id]?.n}</button></td>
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
          {running && <Card><div className="p-4 text-[13px] text-[#475569]">Running the rules against the loaded files. This can take up to a minute.</div></Card>}
          {err && <Callout tone="err">{err}</Callout>}
          {result && (
            <Callout tone="ok">
              Analysis complete. {(result.findingsGenerated ?? 0).toLocaleString()} findings
              {result.included != null ? ` (${result.included.toLocaleString()} for the client, ${(result.internal_only ?? 0).toLocaleString()} internal only${result.excluded ? `, ${result.excluded.toLocaleString()} excluded from a prior engagement` : ""})` : ""}.
              {" "}{result.blocked ? `${result.blocked} rule${result.blocked === 1 ? "" : "s"} blocked, waiting on setup answers.` : "No rules blocked."}
              {result.legacyInsert && " The client fields weren't saved because supabase-greg-model-migration.sql hasn't been run yet."}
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
