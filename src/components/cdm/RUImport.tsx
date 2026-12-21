"use client";

import { IngestProgress } from "./IngestProgress";
import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { parseTextTable } from "@/lib/text-table";
import { readWorkbook } from "@/lib/sheet";
import { cdmSheetAsText } from "@/lib/import-mappers";
import { Upload, Loader2 } from "lucide-react";
import { mapRuRow } from "@/lib/import-mappers";
import { buildControls } from "@/lib/ingest-controls";
import { controlledUpload, readAndFingerprint, type UploadOutcome } from "./ingest-upload";
import { IngestReport } from "./IngestReport";

export function RUImport({ auditId, label = "Import R&U" }: { auditId: string; label?: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<UploadOutcome | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true); setMsg("Reading file..."); setOutcome(null);
    try {
      const { text, fp } = await readAndFingerprint(file);
      // Codes stay text: Papa without dynamicTyping never turns 0450 into 450.
      // CSV or a text file from IT (tab, pipe, comma or fixed-width): all values stay text.
      const tt = /\.xlsx$/i.test(file.name)
        ? await (async () => { const wb = await readWorkbook(await file.arrayBuffer()); const recs = cdmSheetAsText(wb.sheets[wb.sheetNames[0]]); return { rows: recs, fields: Object.keys(recs[0] || {}) }; })()
        : parseTextTable(text());
      const rows = tt.rows;
      const headers = tt.fields;
      const { controls, keep } = buildControls({
        kind: "ru", headers, rows, map: mapRuRow,
        skipReason: (rec) => (rec.charge_code ? null : "Row has no charge code"),
      });
      const out = await controlledUpload({
        auditId, kind: "ru", fp, controls, endpoint: "/api/import-ru", chunkSize: 500,
        body: (s, e2) => ({ rows: keep.slice(s, e2).map((k) => k.row) }),
        legacy: async () => {
          let inserted = 0;
          for (let i = 0; i < keep.length; i += 500) {
            const r = await fetch("/api/import-ru", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId, rows: keep.slice(i, i + 500).map((k) => k.row), replace: i === 0 }) });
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
      <input ref={fileRef} type="file" accept=".csv,.txt,.tsv,.dat,.prn,.xlsx" onChange={onFile} className="hidden" />
      <button
        onClick={() => fileRef.current?.click()}
        disabled={busy}
        className="flex items-center justify-center gap-2 px-4 py-2 bg-white border border-[#e2e6ec] text-[#374151] rounded-lg text-sm font-medium hover:bg-[#f6f7f9] disabled:opacity-50"
        title="Import Revenue & Usage (volumes, payer mix, MC+MA) by charge code"
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {label}
      </button>
      <IngestProgress msg={msg} />
      <IngestReport outcome={outcome} />
    </div>
  );
}
