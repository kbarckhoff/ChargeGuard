"use client";

import { IngestProgress } from "./IngestProgress";
import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { Upload, Loader2 } from "lucide-react";
import {
  csvTable, claimsExtractMapper, itemMasterMapper, glDepartmentsMapper, encounterLogMapper, pbdSitesMapper, contractTermsMapper, costReportCcrMapper, type CellMapper,
} from "@/lib/converge-inputs-parser";
import { buildControls, keyHeaders, type IngestKind } from "@/lib/ingest-controls";
import { controlledUpload, readAndFingerprint, type UploadOutcome } from "./ingest-upload";
import { IngestReport } from "./IngestReport";

type Kind = "claims-extract" | "item-master" | "gl" | "claims-pro" | "claims-ip" | "encounters" | "pbd-sites" | "contracts" | "ccr";

// `salt` = the engagement id: the patient identifier column is hashed with it in the browser (phi-guard).
const CONFIG: Record<Kind, { label: string; endpoint: string; kind: IngestKind; mapper: (headers: string[], salt: string) => CellMapper<any>; skip: string; title: string; extra?: Record<string, any> }> = {
  "claims-extract": {
    label: "Import Claims Extract", endpoint: "/api/import-claims-extract", kind: "claims_extract", mapper: (h, salt) => claimsExtractMapper(h, { salt }),
    skip: "Row has no claim number and no HCPCS",
    title: "De-identified claims extract (claim number, HCPCS, billed/allowed/paid, denial/CARC, RARC, payer)",
  },
  "item-master": {
    label: "Import Item Master", endpoint: "/api/import-item-master", kind: "item_master", mapper: itemMasterMapper,
    skip: "Row has no item number, HCPCS or description",
    title: "Hospital item master (item #, description, HCPCS, rev code, C-code, device flag, charge code)",
  },
  "gl": {
    label: "Import GL / Departments", endpoint: "/api/import-gl", kind: "gl", mapper: glDepartmentsMapper,
    skip: "Row has no GL number and no department",
    title: "Finance GL / department list (GL number, department name, charge-code prefix)",
  },
  "claims-pro": {
    label: "Import Professional Claims", endpoint: "/api/import-input", kind: "claims_pro", mapper: (h, salt) => claimsExtractMapper(h, { salt }), extra: { kind: "claims_pro" },
    skip: "Row has no claim number and no CPT/HCPCS",
    title: "De-identified professional (837P / 835) claim lines with rendering provider, specialty and charge entry date",
  },
  "claims-ip": {
    label: "Import Inpatient / BH Claims", endpoint: "/api/import-input", kind: "claims_ip", mapper: (h, salt) => claimsExtractMapper(h, { salt }), extra: { kind: "claims_ip" },
    skip: "Row has no claim number",
    title: "De-identified inpatient and behavioral health (837I / 835) claim lines with admit and discharge dates, bill type and date, DRG and secondary diagnoses",
  },
  "encounters": {
    label: "Import Encounter Charge Log", endpoint: "/api/import-input", kind: "encounters", mapper: (h, salt) => encounterLogMapper(h, { salt }), extra: { kind: "encounters" },
    skip: "Row has no encounter ID and no date",
    title: "Encounter / charge log: service documented, charge posted, charge entry and bill drop dates",
  },
  "pbd-sites": {
    label: "Import Site Inventory", endpoint: "/api/import-input", kind: "pbd_sites", mapper: (h) => pbdSitesMapper(h), extra: { kind: "pbd_sites" },
    skip: "Row has no site ID and no site name",
    title: "Provider-based site inventory: on- or off-campus, excepted status, charge codes or departments billed from each site",
  },
  "contracts": {
    label: "Import Contract Terms", endpoint: "/api/import-input", kind: "contracts", mapper: (h) => contractTermsMapper(h), extra: { kind: "contracts" },
    skip: "Row has no payer",
    title: "Payer contract terms: payer, methodology, rate, lesser-of clause, stop-loss",
  },
  "ccr": {
    label: "Import Cost-to-Charge Ratios", endpoint: "/api/import-input", kind: "ccr", mapper: (h) => costReportCcrMapper(h), extra: { kind: "ccr" },
    skip: "Row has no department",
    title: "Cost report cost-to-charge ratios by department (Worksheet C)",
  },
};

export function ConvergeInputImport({ auditId, kind, label }: { auditId: string; kind: Kind; label?: string }) {
  const cfg = CONFIG[kind];
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [phiNote, setPhiNote] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<UploadOutcome | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true); setMsg("Reading file..."); setPhiNote(null); setOutcome(null);
    try {
      const { text, fp } = await readAndFingerprint(file);
      const t = csvTable(text());
      const mapper = cfg.mapper(t.headers, auditId);
      const { controls, keep } = buildControls<string[]>({
        kind: cfg.kind, headers: t.headers, rows: t.rows, map: mapper.map,
        skipReason: (rec) => (mapper.keep(rec) ? null : cfg.skip),
        lineOf: (i) => t.lineNos[i],
        keys: keyHeaders(cfg.kind, t.headers).map((h) => String(t.headers.indexOf(h))),
      });
      // PHI guardrail report: identifier columns never leave the browser.
      const phi = mapper.phi?.();
      if (phi && (phi.removedColumns.length || phi.transformedValues || phi.hashedColumns?.length)) {
        const parts: string[] = [];
        if (phi.hashedColumns?.length) parts.push(`patient identifier column ${phi.hashedColumns.join(", ")} replaced in your browser by a one-way key (used only to link one patient's claims in this engagement)`);
        if (phi.removedColumns.length) parts.push(`${phi.removedColumns.length} patient-identifier column${phi.removedColumns.length === 1 ? "" : "s"} left out and not uploaded (${phi.removedColumns.slice(0, 6).join(", ")}${phi.removedColumns.length > 6 ? ", ..." : ""})`);
        if (phi.transformedValues) parts.push(`${phi.transformedValues.toLocaleString()} claim reference value${phi.transformedValues === 1 ? "" : "s"} that looked like an SSN or Medicare ID replaced with a surrogate`);
        setPhiNote(`PHI guardrail: ${parts.join("; ")}.`);
      }
      const records = keep.map((k) => k.record);
      const out = await controlledUpload({
        auditId, kind: cfg.kind, fp, controls, endpoint: cfg.endpoint, chunkSize: 1000,
        body: (s, e2) => ({ ...(cfg.extra || {}), rows: records.slice(s, e2) }),
        legacy: async () => {
          let inserted = 0;
          for (let i = 0; i < records.length; i += 1000) {
            const r = await fetch(cfg.endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...(cfg.extra || {}), auditId, rows: records.slice(i, i + 1000), replace: i === 0 }) });
            const j = await r.json();
            if (!r.ok) throw new Error(j.error || String(r.status));
            inserted += j.inserted || 0;
          }
          return inserted;
        },
        onProgress: setMsg,
      });
      setOutcome(out); setMsg(null);
      if (out.status !== "failed") router.refresh();
    } catch (err: any) {
      setMsg("Failed: " + (err?.message || err));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <div className="flex flex-col items-stretch">
      <input ref={fileRef} type="file" accept=".csv,.txt,.tsv,.dat,.prn" onChange={onFile} className="hidden" />
      <button onClick={() => fileRef.current?.click()} disabled={busy}
        className="flex items-center justify-center gap-2 px-4 py-2 bg-white border border-[#e2e6ec] text-[#374151] rounded-lg text-sm font-medium hover:bg-[#f6f7f9] disabled:opacity-50"
        title={cfg.title}>
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {label || cfg.label}
      </button>
      <IngestProgress msg={msg} />
      {phiNote && <p className="text-xs text-[#8a5a1a] bg-[#fff8ec] border border-[#f5d99a] rounded-md px-2 py-1.5 mt-1.5">{phiNote}</p>}
      <IngestReport outcome={outcome} />
    </div>
  );
}
