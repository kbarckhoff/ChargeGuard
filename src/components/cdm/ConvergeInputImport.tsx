"use client";

import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { Upload, Loader2 } from "lucide-react";
import {
  csvTable, claimsExtractMapper, itemMasterMapper, glDepartmentsMapper, type CellMapper,
} from "@/lib/converge-inputs-parser";
import { buildControls, keyHeaders, type IngestKind } from "@/lib/ingest-controls";
import { controlledUpload, readAndFingerprint, type UploadOutcome } from "./ingest-upload";
import { IngestReport } from "./IngestReport";

type Kind = "claims-extract" | "item-master" | "gl";

const CONFIG: Record<Kind, { label: string; endpoint: string; kind: IngestKind; mapper: (headers: string[]) => CellMapper<any>; skip: string; title: string }> = {
  "claims-extract": {
    label: "Import Claims Extract", endpoint: "/api/import-claims-extract", kind: "claims_extract", mapper: claimsExtractMapper,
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
      const mapper = cfg.mapper(t.headers);
      const { controls, keep } = buildControls<string[]>({
        kind: cfg.kind, headers: t.headers, rows: t.rows, map: mapper.map,
        skipReason: (rec) => (mapper.keep(rec) ? null : cfg.skip),
        lineOf: (i) => t.lineNos[i],
        keys: keyHeaders(cfg.kind, t.headers).map((h) => String(t.headers.indexOf(h))),
      });
      // PHI guardrail report: identifier columns never leave the browser.
      const phi = mapper.phi?.();
      if (phi && (phi.removedColumns.length || phi.transformedValues)) {
        const parts: string[] = [];
        if (phi.removedColumns.length) parts.push(`${phi.removedColumns.length} patient-identifier column${phi.removedColumns.length === 1 ? "" : "s"} left out and not uploaded (${phi.removedColumns.slice(0, 6).join(", ")}${phi.removedColumns.length > 6 ? ", ..." : ""})`);
        if (phi.transformedValues) parts.push(`${phi.transformedValues.toLocaleString()} claim reference value${phi.transformedValues === 1 ? "" : "s"} that looked like an SSN or Medicare ID replaced with a surrogate`);
        setPhiNote(`PHI guardrail: ${parts.join("; ")}.`);
      }
      const records = keep.map((k) => k.record);
      const out = await controlledUpload({
        auditId, kind: cfg.kind, fp, controls, endpoint: cfg.endpoint, chunkSize: 1000,
        body: (s, e2) => ({ rows: records.slice(s, e2) }),
        legacy: async () => {
          let inserted = 0;
          for (let i = 0; i < records.length; i += 1000) {
            const r = await fetch(cfg.endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId, rows: records.slice(i, i + 1000), replace: i === 0 }) });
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
      {msg && <p className="text-xs text-[#64748b] mt-1">{msg}</p>}
      {phiNote && <p className="text-xs text-[#8a5a1a] bg-[#fff8ec] border border-[#f5d99a] rounded-md px-2 py-1.5 mt-1.5">{phiNote}</p>}
      <IngestReport outcome={outcome} />
    </div>
  );
}
