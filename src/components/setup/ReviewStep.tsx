"use client";

import { useEffect, useState } from "react";
import type { StepProps } from "./types";
import { StepFooter, StepPage } from "./shared";
import { filesForTier, countFor } from "./ImportsStep";
import { BTN_SM, Card, Chip, Callout, TH, TD, LINK } from "./ui";
import {
  STATUS_LABEL, controlLine, currentOf, diagnosticHref, failReason, fingerprint, hasRowReport, trailerLine, useImportBatches, when, type BatchInfo,
} from "@/components/cdm/ingest-batches-client";
import { totalsPhrase } from "@/lib/ingest-controls";

const STATUS_TONE: Record<BatchInfo["status"], "done" | "att" | "err" | "open"> = { committed: "done", superseded: "open", failed: "err", staging: "att" };

/** Per-file import controls: what is loaded now, and every earlier upload. */
function ImportHistory({ auditId, kind, hist }: { auditId: string; kind: string; hist: ReturnType<typeof useImportBatches> }) {
  if (hist.loading) return <div className="px-4 pb-3 text-[12px] text-[#64748b]">Reading the import history...</div>;
  if (!hist.available) return <div className="px-4 pb-3"><Callout>{hist.message || "Import controls are not set up in the database yet."}</Callout></div>;
  const { live, list } = currentOf(hist.batches, kind);
  if (!list.length) return null;
  return (
    <div className="border-t border-[#e5e9f0]">
      <div className="px-4 pt-3 pb-1 text-[12px] font-semibold text-[#0f172a]">Import controls</div>
      {live ? (
        <div className="px-4 pb-3 text-[13px] text-[#1e293b] flex flex-col gap-0.5">
          <div>{controlLine(live)}</div>
          <div className="text-[12px] text-[#64748b]">{trailerLine(live)}. Fingerprint <span className="font-mono">{fingerprint(live)}</span> · {live.file_name || "file"} · loaded {when(live.committed_at || live.created_at)}{live.created_by_name ? ` by ${live.created_by_name}` : ""}</div>
          {live.totals?.skipped ? <div className="text-[12px] text-[#b45309]">{Number(live.totals.skipped).toLocaleString()} rows left out (no code).</div> : null}
          {hasRowReport(live) && <a className={`text-[12px] ${LINK}`} href={diagnosticHref(auditId, live)}>Row report (warnings)</a>}
        </div>
      ) : (
        <div className="px-4 pb-3"><Callout tone="att">No upload of this file has passed the load checks yet.</Callout></div>
      )}
      <table className="w-full border-collapse">
        <thead><tr>{["Uploaded", "File", "Fingerprint", "Rows and totals", "Status", ""].map((h, i) => <th key={i} className={TH}>{h}</th>)}</tr></thead>
        <tbody>
          {list.map((b) => (
            <tr key={b.id}>
              <td className={`${TD} whitespace-nowrap`}>{when(b.created_at)}{b.created_by_name ? <div className="text-[11px] text-[#64748b]">{b.created_by_name}</div> : null}</td>
              <td className={TD}>{b.file_name || ""}{b.scope ? <div className="text-[11px] text-[#64748b]">{b.scope}</div> : null}</td>
              <td className={`${TD} font-mono text-[12px]`}>{fingerprint(b)}</td>
              <td className={`${TD} text-[12px]`}>{totalsPhrase(b.kind, b.status === "committed" || b.status === "superseded" ? (b.rows_loaded ?? b.rows_expected) : b.rows_expected, b.totals?.loaded)}</td>
              <td className={`${TD} text-[12px]`}>
                <Chip tone={STATUS_TONE[b.status]}>{STATUS_LABEL[b.status]}</Chip>
                {b.status === "superseded" && b.superseded_at ? <div className="text-[11px] text-[#64748b]">replaced {when(b.superseded_at)}</div> : null}
                {b.status === "failed" ? <div className="text-[11px] text-[#7f1d1d]">{failReason(b)}</div> : null}
              </td>
              <td className={`${TD} text-[12px] whitespace-nowrap`}>{hasRowReport(b) ? <a className={LINK} href={diagnosticHref(auditId, b)}>Row report</a> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface Check { key: string; label: string; status: "done" | "att" | "not_checked"; detail: string }
interface ChecksResp {
  checks: Check[];
  notes: Record<string, { tone: "att" | "neutral"; text: string }[]>;
  sample: { code: string; desc: string; hcpcs: string; rev: string; price: number | null; dept: string }[];
  error?: string;
}

export function ReviewStep({ data, go }: StepProps) {
  const files = filesForTier(data.tier);
  const shown = files.filter((f) => f.req || countFor(data.counts, f.key) > 0);
  const [sel, setSel] = useState<string>(shown.find((f) => countFor(data.counts, f.key) > 0)?.key || shown[0]?.key || "cdm");
  const [resp, setResp] = useState<ChecksResp | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const countsKey = JSON.stringify(data.counts);
  const hist = useImportBatches(data.auditId, countsKey);
  useEffect(() => {
    let alive = true;
    setErr(null);
    fetch(`/api/setup/checks?auditId=${data.auditId}`).then((r) => r.json()).then((j) => {
      if (!alive) return;
      if (j.error) setErr(j.error); else setResp(j);
    }).catch((e) => alive && setErr(e?.message || "Could not run the checks"));
    return () => { alive = false; };
  }, [data.auditId, countsKey]);

  const checks = resp?.checks || [];
  const passed = checks.filter((c) => c.status === "done").length;
  const toLook = checks.filter((c) => c.status === "att").length;
  const notChecked = checks.filter((c) => c.status === "not_checked").length;
  const missingReq = files.filter((f) => f.req && countFor(data.counts, f.key) === 0);
  const selFile = shown.find((f) => f.key === sel);
  const selCount = selFile ? countFor(data.counts, selFile.key) : 0;
  const notes = (resp?.notes?.[sel] || []);

  return (
    <StepPage title="Review Imports" sub="Check that the files agree before the run. Checks that can't be computed from a file say so."
      footer={<StepFooter prev="imports" next="peer" go={go} />}>
      {missingReq.length > 0 && (
        <Callout tone="att">Required for this tier and not loaded yet: {missingReq.map((f) => f.title).join(", ")}. Add {missingReq.length === 1 ? "it" : "them"} on the Imports step before the run.</Callout>
      )}
      <Card title="Checks across files" cap={resp ? `${passed} passed · ${toLook} to look at · ${notChecked} not checked` : err ? "" : "Checking..."}>
        {err && <div className="p-4"><Callout tone="err">{err}</Callout></div>}
        {!resp && !err && <div className="px-4 py-3 text-[13px] text-[#64748b]">Reading the loaded files...</div>}
        {resp && (
          <table className="w-full border-collapse"><tbody>
            {checks.map((c) => (
              <tr key={c.key}>
                <td className={`${TD} w-[36px]`}><Chip tone={c.status === "done" ? "done" : c.status === "att" ? "att" : "open"} /></td>
                <td className={`${TD} font-semibold text-[#0f172a] w-[30%]`}>{c.label}</td>
                <td className={`${TD} text-[#475569]`}>{c.detail}</td>
              </tr>
            ))}
          </tbody></table>
        )}
      </Card>

      <div className="flex gap-4 items-start">
        <Card className="w-[260px] shrink-0 overflow-hidden">
          {shown.map((f) => {
            const n = countFor(data.counts, f.key);
            const w = (resp?.notes?.[f.key] || []).filter((x) => x.tone === "att").length;
            const on = sel === f.key;
            return (
              <button key={f.key} onClick={() => setSel(f.key)}
                className={`w-full text-left px-4 py-3 border-b border-[#e5e9f0] last:border-b-0 ${on ? "bg-[#eef5ff] shadow-[inset_3px_0_0_#197ff9]" : "hover:bg-[#f8fafc]"}`}>
                <div className="font-semibold text-[13px] text-[#0f172a]">{f.title}</div>
                <div className="text-[12px] text-[#64748b]">{n ? `${n.toLocaleString()} rows${w ? ` · ${w} to check` : ""}` : f.req ? "Required, not loaded" : "Not loaded"}</div>
                {(() => { const c = currentOf(hist.batches, f.key); return c.live
                  ? <div className="text-[11px] text-[#64748b] font-mono">{fingerprint(c.live)}</div>
                  : c.newest?.status === "failed" ? <div className="text-[11px] text-[#b91c1c]">Last upload not loaded</div> : null; })()}
              </button>
            );
          })}
        </Card>
        <Card className="flex-1 min-w-0" title={selFile?.title || "File"} right={<button className={BTN_SM} onClick={() => go("imports")}>{selCount ? "Replace file" : "Upload"}</button>}>
          <div className="p-4 flex flex-col gap-2">
            {!selCount
              ? <Callout tone={selFile?.req ? "att" : undefined}>{selFile?.req ? "Not uploaded yet. Go to the Imports step to add this file." : "Not uploaded (optional). Upload it on the Imports step if you have it."}</Callout>
              : !resp ? <div className="text-[13px] text-[#64748b]">Reading the file...</div>
              : notes.length
                ? notes.map((m, i) => <Callout key={i} tone={m.tone === "att" ? "att" : undefined}>{m.text}</Callout>)
                : <Callout tone="ok">{selCount.toLocaleString()} rows loaded. No issues found.</Callout>}
          </div>
          {selFile && <ImportHistory auditId={data.auditId} kind={selFile.key} hist={hist} />}
          {sel === "cdm" && selCount > 0 && resp?.sample?.length ? (
            <table className="w-full border-collapse">
              <thead><tr>{["Charge code", "Description", "HCPCS", "Rev", "Price", "Department"].map((h) => <th key={h} className={`${TH} ${h === "Price" ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
              <tbody>
                {resp.sample.map((r, i) => (
                  <tr key={i}>
                    <td className={`${TD} font-mono`}>{r.code}</td>
                    <td className={TD}>{r.desc}</td>
                    <td className={`${TD} font-mono`}>{r.hcpcs || <span className="text-[#b45309]">missing</span>}</td>
                    <td className={`${TD} font-mono`}>{r.rev || <span className="text-[#b45309]">missing</span>}</td>
                    <td className={`${TD} text-right tabular-nums`}>{r.price != null ? `$${Number(r.price).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ""}</td>
                    <td className={TD}>{r.dept}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </Card>
      </div>
    </StepPage>
  );
}
