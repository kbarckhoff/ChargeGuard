"use client";

import { useEffect, useState } from "react";
import type { StepProps } from "./types";
import { StepFooter, StepPage } from "./shared";
import { filesForTier, countFor } from "./ImportsStep";
import { BTN_SM, Card, Chip, Callout, TH, TD } from "./ui";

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
