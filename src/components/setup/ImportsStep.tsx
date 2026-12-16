"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { TIERS } from "@/lib/greg-model";
import { intakeFilesForFacility, type IntakeFile } from "@/lib/intake-files";
import { CDMImport } from "@/components/cdm/CDMImport";
import { RUImport } from "@/components/cdm/RUImport";
import { FormularyImport } from "@/components/cdm/FormularyImport";
import { ConvergeInputImport } from "@/components/cdm/ConvergeInputImport";
import { currentOf, controlLine, diagnosticHref, failReason, fingerprint, trailerLine, useImportBatches, type BatchInfo } from "@/components/cdm/ingest-batches-client";
import type { FileCounts, StepProps } from "./types";
import { StepFooter, StepPage } from "./shared";
import { BTN_P, BTN_SM, Chip, Tag, Callout, LINK } from "./ui";

// What each file unlocks (prototype filesFor).
const UNLOCKS: Record<string, string> = {
  cdm: "Every CDM rule, the shelf everything is checked against",
  ru: "Turns findings into dollars at the facility's own volume; dormancy",
  claims_extract: "Charge capture, denials, NCCI, pricing vs. paid, root cause to the CDM line",
  formulary: "Billing units, NDC, inactive drugs",
  item_master: "Device and supply setup",
  gl: "Nomenclature and GL map (#43). Routing to departments uses rule families, not GL.",
  chart: "Remediation evidence for flagged items",
  claims_pro: "Professional fee rules: pricing vs paid, E/M mix, modifiers, missed and paired charges",
  claims_ip: "Room and board units, 3-day window, DRG severity, bill lag, behavioral health",
  encounters: "Late and lost charges, charge posting lag, service-to-bill lag",
  pbd_sites: "Off-campus PO/PN/ER location modifiers",
  contracts: "Contract underpayment on percent-of-charge payers",
  ccr: "Department cost-to-charge outliers",
};
const EXPORTABLE = new Set(["cdm", "ru", "formulary"]); // /api/export-import types
const ORDER = ["cdm", "ru", "claims_extract", "formulary", "item_master", "gl", "claims_ip", "claims_pro", "encounters", "pbd_sites", "contracts", "ccr"];

export function countFor(counts: FileCounts, key: string): number {
  return (counts as any)[key] || 0;
}

/** The files a tier shows, with required flags from greg-model TIERS. */
export function filesForTier(tier: keyof typeof TIERS): (IntakeFile & { req: boolean })[] {
  const t = TIERS[tier];
  const all = intakeFilesForFacility();
  return ORDER.map((k) => all.find((f) => f.key === k)).filter(Boolean)
    .map((f) => ({ ...(f as IntakeFile), req: t.requiredFiles.includes((f as IntakeFile).key) }));
}

function Importer({ f, auditId, loaded }: { f: IntakeFile; auditId: string; loaded: boolean }) {
  const label = loaded ? "Replace" : "Upload";
  switch (f.handler) {
    case "cdm": return <CDMImport auditId={auditId} label={label} />;
    case "ru": return <RUImport auditId={auditId} label={label} />;
    case "formulary": return <FormularyImport auditId={auditId} label={label} />;
    case "claims_extract": return <ConvergeInputImport auditId={auditId} kind="claims-extract" label={label} />;
    case "item_master": return <ConvergeInputImport auditId={auditId} kind="item-master" label={label} />;
    case "gl": return <ConvergeInputImport auditId={auditId} kind="gl" label={label} />;
    case "claims_pro": return <ConvergeInputImport auditId={auditId} kind="claims-pro" label={label} />;
    case "claims_ip": return <ConvergeInputImport auditId={auditId} kind="claims-ip" label={label} />;
    case "encounters": return <ConvergeInputImport auditId={auditId} kind="encounters" label={label} />;
    case "pbd_sites": return <ConvergeInputImport auditId={auditId} kind="pbd-sites" label={label} />;
    case "contracts": return <ConvergeInputImport auditId={auditId} kind="contracts" label={label} />;
    case "ccr": return <ConvergeInputImport auditId={auditId} kind="ccr" label={label} />;
    default: return null;
  }
}

/** Control totals and fingerprint of the file that is loaded now, and the last failed attempt if newer. */
function ControlStatus({ auditId, live, newest, loaded, available }: { auditId: string; live: BatchInfo | null; newest: BatchInfo | null; loaded: boolean; available: boolean }) {
  const failedAfter = newest && newest.status === "failed" && (!live || newest.created_at > live.created_at) ? newest : null;
  return (
    <div className="flex flex-col gap-1 text-[11px] leading-snug">
      {live && (
        <div className="text-[#334155]">
          <div>{controlLine(live)}</div>
          <div className="text-[#64748b]">{trailerLine(live)}. Fingerprint <span className="font-mono">{fingerprint(live)}</span>{live.file_name ? ` · ${live.file_name}` : ""}</div>
        </div>
      )}
      {!live && loaded && (
        <div className="text-[#64748b]">{available ? "Loaded before import controls: no fingerprint or control totals. Upload it again to record them." : "Import controls are not set up in the database yet."}</div>
      )}
      {failedAfter && (
        <div className="text-[#7f1d1d] bg-[#fef2f2] border border-[#fbd5d5] rounded-md px-2 py-1.5">
          Last upload not loaded{failedAfter.file_name ? ` (${failedAfter.file_name})` : ""}: {failReason(failedAfter)}{" "}
          <a className="text-[#197ff9] hover:underline" href={diagnosticHref(auditId, failedAfter)}>Row report</a>
          {live ? <div className="text-[#64748b]">The previous file is still in place.</div> : null}
        </div>
      )}
    </div>
  );
}

function ChartSamplesTile({ data }: { data: StepProps["data"] }) {
  const router = useRouter();
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const call = async (method: "POST" | "DELETE", body: any) => {
    setBusy(true); setErr(null);
    try {
      const res = await fetch("/api/engagements/chart-samples", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId: data.auditId, ...body }) });
      if (!res.ok) { const j = await res.json().catch(() => ({})); setErr(j.error || `Could not save (${res.status})`); }
      else router.refresh();
    } catch (e: any) { setErr(e?.message || "Could not save"); }
    setBusy(false);
  };
  const onFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).map((f) => ({ name: f.name, size: f.size }));
    if (ref.current) ref.current.value = "";
    if (files.length) call("POST", { files });
  };
  const list = data.chartSamples;
  return (
    <div className="bg-white border border-[#e5e9f0] rounded-lg p-4 flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <h4 className="text-[14px] font-semibold text-[#0f172a]">Chart samples (MAR, OR log, notes)</h4>
        <div className="flex-1" /><Tag>Required for Remediation</Tag>
      </div>
      <div>{list.length ? <Chip tone="done">{list.length} file{list.length === 1 ? "" : "s"} recorded</Chip> : <Chip tone="att">Not uploaded</Chip>}</div>
      {list.length > 0 && (
        <ul className="text-[12px] text-[#475569] flex flex-col gap-1">
          {list.map((f) => (
            <li key={f.name} className="flex items-center gap-2">
              <span className="font-mono truncate">{f.name}</span>
              {!data.locked && <button className="text-[11px] text-[#64748b] hover:underline" disabled={busy} onClick={() => call("DELETE", { name: f.name })}>Remove</button>}
            </li>
          ))}
        </ul>
      )}
      <div className="text-[12px] text-[#64748b]">Unlocks: {UNLOCKS.chart}</div>
      <div className="text-[11px] text-[#64748b]">File names are recorded on the engagement. The files are not read yet: the chart-review protocol comes in a later build.</div>
      {err && <div className="text-[12px] text-[#b91c1c]">{err}</div>}
      <div className="mt-auto flex gap-2">
        <button className={list.length ? BTN_SM : BTN_P} disabled={busy || data.locked} onClick={() => ref.current?.click()}>{busy ? "Saving..." : list.length ? "Add files" : "Upload"}</button>
        <input ref={ref} type="file" multiple className="hidden" onChange={onFiles} />
      </div>
    </div>
  );
}

export function ImportsStep({ data, go }: StepProps) {
  const files = filesForTier(data.tier);
  const hist = useImportBatches(data.auditId, JSON.stringify(data.counts));
  const req = files.filter((f) => f.req);
  const remediation = data.tier === "remediation";
  const doneReq = req.filter((f) => countFor(data.counts, f.key) > 0).length + (remediation && data.chartSamples.length ? 1 : 0);
  const totalReq = req.length + (remediation ? 1 : 0);

  return (
    <StepPage title="Imports"
      sub={`${TIERS[data.tier].name} needs ${totalReq} file${totalReq === 1 ? "" : "s"}: ${doneReq} of ${totalReq} loaded. Optional files add more of the analysis.`}
      footer={<StepFooter prev="questions" next="review" go={go} />}>
      <div className="grid grid-cols-3 gap-3">
        {files.map((f) => {
          const n = countFor(data.counts, f.key);
          const loaded = n > 0;
          return (
            <div key={f.key} className="bg-white border border-[#e5e9f0] rounded-lg p-4 flex flex-col gap-2.5">
              <div className="flex items-center gap-2">
                <h4 className="text-[14px] font-semibold text-[#0f172a]">{f.title}</h4>
                <div className="flex-1" />
                {f.req ? <Tag>Required for {TIERS[data.tier].short}</Tag> : <span className="text-[12px] text-[#64748b]">Optional</span>}
              </div>
              <div>{loaded ? <Chip tone="done">Loaded · {n.toLocaleString()} rows</Chip> : <Chip tone={f.req ? "att" : "open"}>Not uploaded</Chip>}</div>
              {(() => { const c = currentOf(hist.batches, f.key); return (loaded || c.newest) && !hist.loading
                ? <ControlStatus auditId={data.auditId} live={c.live} newest={c.newest} loaded={loaded} available={hist.available} /> : null; })()}
              <div className="text-[12px] text-[#64748b]">Unlocks: {UNLOCKS[f.key] || f.desc}</div>
              <div className="text-[11px] text-[#94a3b8]">Accepts: {f.accepts}</div>
              <div className="mt-auto flex flex-wrap items-center gap-3">
                {data.locked ? <span className="text-[12px] text-[#64748b]">Locked</span> : <Importer f={f} auditId={data.auditId} loaded={loaded} />}
                <a className={`text-[12px] ${LINK}`} href={`/api/import-spec?type=${f.key}`}>Template</a>
                {loaded && f.countKey && EXPORTABLE.has(f.countKey) && <a className={`text-[12px] ${LINK}`} href={`/api/export-import?type=${f.countKey}&auditId=${data.auditId}`}>Download</a>}
              </div>
            </div>
          );
        })}
        {remediation && <ChartSamplesTile data={data} />}
      </div>
      <Callout icon="lock">The claims extract is de-identified in your browser before upload: patient names, dates of birth, member IDs, addresses and account numbers are removed; claim numbers that look like SSNs or MBIs get stable surrogates.</Callout>
    </StepPage>
  );
}
