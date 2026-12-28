"use client";

import { useEffect, useRef, useState } from "react";

// The live panel for a running analysis: every stage with a check or a spinner, a moving bar,
// elapsed time, an estimate of the time left, and a "still working" heartbeat so a long step
// (scoring and saving a large CDM can take several minutes) never looks frozen.

const STAGES: { key: string; label: string }[] = [
  { key: "load", label: "Loading your files" },
  { key: "cdm_rules", label: "Running the CDM rules" },
  { key: "claims_rules", label: "Running the claims rules" },
  { key: "fields", label: "Comparing with the last run and filling client fields" },
  { key: "write", label: "Saving findings" },
  { key: "swap", label: "Replacing the previous findings" },
  { key: "finish", label: "Wrapping up" },
];

export interface RunJobView { stage: string; stage_label: string; pct: number; rows_processed: number; rows_total: number; progress: any; started_at: string }

const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m ? `${m} min ${String(s % 60).padStart(2, "0")} s` : `${s} s`;
};

/** Time left from the pace so far; null until there is enough to go on. */
export function estimateLeftMs(pct: number, elapsedMs: number): number | null {
  if (!(pct >= 8) || elapsedMs < 20_000 || pct >= 100) return null;
  return (elapsedMs * (100 - pct)) / pct;
}

export function RunProgress({ job, notify, onNotify }: { job: RunJobView | null; notify: boolean; onNotify: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, []);
  // When the run last moved (stage or percent changed), for the heartbeat line.
  const lastMove = useRef<{ key: string; at: number }>({ key: "", at: Date.now() });
  const key = job ? `${job.stage}|${job.pct}|${job.progress?.findings?.written ?? ""}|${job.progress?.previous_read ?? ""}` : "";
  if (key !== lastMove.current.key) lastMove.current = { key, at: Date.now() };

  const pct = Math.max(0, Math.min(100, job?.pct ?? 0));
  const started = job?.started_at ? Date.parse(job.started_at) : now;
  const elapsed = now - started;
  const left = estimateLeftMs(pct, elapsed);
  const idx = Math.max(0, STAGES.findIndex((s) => s.key === job?.stage));
  const quiet = now - lastMove.current.at;

  const detail = (k: string): string | null => {
    if (!job || k !== job.stage) return null;
    if (k === "load" && job.rows_total > 0) return `${Math.min(job.rows_processed, job.rows_total).toLocaleString("en-US")} of ${job.rows_total.toLocaleString("en-US")} rows`;
    if ((k === "cdm_rules" || k === "claims_rules") && job.progress?.families?.[k]?.total) { const f = job.progress.families[k]; return `${f.done ?? 0} of ${f.total} rule groups`; }
    if (k === "fields" && job.progress?.previous_read) return `${Number(job.progress.previous_read).toLocaleString("en-US")} previous findings read; scoring the new ones`;
    if (k === "write" && job.progress?.findings?.total) return `${(job.progress.findings.written || 0).toLocaleString("en-US")} of ${job.progress.findings.total.toLocaleString("en-US")} findings saved`;
    return null;
  };

  return (
    <div className="bg-white border border-[#c7d7fe] rounded-lg p-4 flex flex-col gap-3 shadow-[0_1px_2px_rgba(15,23,42,.04)]" role="status" aria-live="polite">
      <div className="flex items-baseline gap-3">
        <span className="inline-block h-3 w-3 rounded-full border-2 border-[#197ff9] border-t-transparent animate-spin self-center" aria-hidden />
        <span className="text-[15px] font-semibold text-[#0f172a]">Analysis running</span>
        <span className="tabular-nums text-[15px] font-semibold text-[#197ff9]">{Math.round(pct)}%</span>
        <span className="flex-1" />
        <span className="text-[12px] text-[#475569] tabular-nums">Elapsed {fmtDur(elapsed)}</span>
        <span className="text-[12px] text-[#0f172a] font-medium tabular-nums">{left != null ? `About ${Math.max(1, Math.round(left / 60000))} min left` : "Usually 2 to 6 minutes"}</span>
      </div>
      <div className="h-2.5 rounded-full bg-[#e5e9f0] overflow-hidden">
        <i className="block h-full rounded-full bg-[#197ff9] transition-[width] duration-700 ease-out"
          style={{ width: `${Math.max(2, pct)}%`, backgroundImage: "linear-gradient(45deg,rgba(255,255,255,.25) 25%,transparent 25%,transparent 50%,rgba(255,255,255,.25) 50%,rgba(255,255,255,.25) 75%,transparent 75%,transparent)", backgroundSize: "16px 16px", animation: "cg-stripes 1s linear infinite" }} />
      </div>
      <style>{"@keyframes cg-stripes{from{background-position:0 0}to{background-position:16px 0}}"}</style>
      <ol className="flex flex-col gap-1.5 text-[13px]">
        {STAGES.map((s, i) => {
          const state = i < idx ? "done" : i === idx ? "now" : "next";
          const d = detail(s.key);
          return (
            <li key={s.key} className="flex items-center gap-2">
              {state === "done" ? <span className="h-4 w-4 rounded-full bg-[#16a34a] text-white text-[10px] leading-4 text-center" aria-hidden>✓</span>
                : state === "now" ? <span className="h-4 w-4 rounded-full border-2 border-[#197ff9] border-t-transparent animate-spin" aria-hidden />
                : <span className="h-4 w-4 rounded-full border-2 border-[#cbd5e1]" aria-hidden />}
              <span className={state === "next" ? "text-[#94a3b8]" : state === "now" ? "font-semibold text-[#0f172a]" : "text-[#475569]"}>{s.label}</span>
              {d && <span className="text-[12px] text-[#64748b] tabular-nums">· {d}</span>}
            </li>
          );
        })}
      </ol>
      <div className="text-[12px] text-[#64748b] flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{quiet > 20_000 ? `Still working on this step (${fmtDur(quiet)}). Large files take a few minutes here; nothing is stuck.` : "Working."}</span>
        <span>You can leave this page or close it: the run keeps going on the server, and the previous findings stay until the new ones are saved.</span>
        {typeof window !== "undefined" && "Notification" in window && (
          notify ? <span className="text-[#16a34a]">We&apos;ll notify you when it&apos;s done.</span>
            : <button className="text-[#197ff9] hover:underline" onClick={onNotify}>Notify me when it&apos;s done</button>
        )}
      </div>
    </div>
  );
}
