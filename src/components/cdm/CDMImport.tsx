"use client";

import { IngestProgress } from "./IngestProgress";
import { useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { readWorkbook } from "@/lib/sheet";
import { isTextTableName, parseTextTable } from "@/lib/text-table";
import { Upload, Loader2, Check, X } from "lucide-react";
import { CDM_TARGETS, autoMapCdm, cdmSheetAsText, mapCdmRow } from "@/lib/import-mappers";
import { buildControls, type FileFingerprint } from "@/lib/ingest-controls";
import { controlledUpload, readAndFingerprint, type UploadOutcome } from "./ingest-upload";
import { IngestReport } from "./IngestReport";

const TARGETS = CDM_TARGETS;
const norm = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const FILE_TYPE = "cdm";
// Signature for a header set (order-independent), matched against saved configs.
const headerSig = (headers: string[]) => headers.map(norm).filter(Boolean).sort().join("|");

// Look for a previously-saved mapping whose headers match this file's headers.
async function savedMappingFor(headers: string[]): Promise<Record<string, string> | null> {
  try {
    const res = await fetch("/api/import-configs");
    if (!res.ok) return null;
    const { configs } = await res.json();
    const sig = headerSig(headers);
    const auto = `auto:${FILE_TYPE}:${sig}`;
    // Prefer the auto-remembered config for this exact header set; otherwise any
    // saved config whose sample_headers match the same signature.
    const hit = (configs || []).find((c: any) => c.name === auto)
      || (configs || []).find((c: any) => Array.isArray(c.sample_headers) && headerSig(c.sample_headers) === sig);
    return hit?.column_mappings || null;
  } catch { return null; }
}

const autoMap = autoMapCdm;

const sheetAsText = cdmSheetAsText;

export function CDMImport({ auditId, label = "Upload CDM" }: { auditId: string; label?: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [rows, setRows] = useState<Record<string, any>[] | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [fileName, setFileName] = useState("");
  const [syncPrompt, setSyncPrompt] = useState<{ missing: number } | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [fp, setFp] = useState<FileFingerprint | null>(null);
  const [outcome, setOutcome] = useState<UploadOutcome | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true); setMsg("Reading file..."); setOutcome(null);
    // Fingerprint (SHA-256) and size, recorded on the import batch.
    try { setFp((await readAndFingerprint(file)).fp); } catch (err: any) { setMsg("Failed: " + err.message); setBusy(false); return; }
    const load = async (data: Record<string, any>[], fields?: string[]) => {
      const clean = data.filter((x) => x && Object.keys(x).length);
      if (!clean.length) { setMsg("No rows found in the file."); setBusy(false); return; }
      const hdrs = fields && fields.length ? fields.map(String) : Object.keys(clean[0]);
      // Re-use a saved mapping for these exact headers if we have one; otherwise
      // fall back to the alias-based auto-match.
      const saved = await savedMappingFor(hdrs);
      setRows(clean); setHeaders(hdrs); setMapping(saved || autoMap(hdrs)); setFileName(file.name);
      setBusy(false); setMsg(saved ? "Reused your saved column mapping for this file layout." : null);
    };
    try {
      const lower = file.name.toLowerCase();
      if (isTextTableName(lower)) {
        // CSV or a text file from IT (tab, pipe, comma or fixed-width).
        const tt = parseTextTable(await file.text());
        load(tt.rows, tt.fields);
      } else if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
        const wb = await readWorkbook(await file.arrayBuffer());
        load(sheetAsText(wb.sheets[wb.sheetNames[0]]));
      } else { setMsg("Upload a .csv, .txt, .xlsx, or .xls file."); setBusy(false); }
    } catch (err: any) { setMsg("Failed: " + err.message); setBusy(false); }
    finally { if (fileRef.current) fileRef.current.value = ""; }
  };

  const runImport = async () => {
    const missing = TARGETS.filter((t) => t.req && !mapping[t.key]).map((t) => t.label);
    if (missing.length) { setMsg("Map required column(s): " + missing.join(", ")); return; }
    if (!fp) { setMsg("Choose the file again."); return; }
    setBusy(true); setMsg("Checking the file...");
    // Control totals, total-row detection and code checks, before anything is sent.
    const { controls, keep } = buildControls({
      kind: "cdm", headers, rows: rows as Record<string, any>[], cdmMapping: mapping,
      map: (r) => mapCdmRow(r, mapping),
      skipReason: (rec) => (!rec.procedure_number && !rec.hcpcs_cpt_code && rec.charge_description === "UNMAPPED" ? "Row has no charge code, HCPCS or description" : null),
    });
    const CHUNK = 2000;
    const first = (s: number) => (s === 0 ? { fileHeaders: headers, fileName, totalRows: controls.rowsExpected } : {});
    const out = await controlledUpload({
      auditId, kind: "cdm", fp, controls, endpoint: "/api/import", chunkSize: CHUNK,
      body: (s, e) => ({
        items: keep.slice(s, e).map((k) => k.row), sourceRows: keep.slice(s, e).map((k) => k.fileRow - 1),
        columnMappings: mapping, fileType: FILE_TYPE, ...first(s),
      }),
      legacy: async () => {
        let inserted = 0;
        for (let i = 0; i < keep.length; i += CHUNK) {
          const res = await fetch("/api/import", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ auditId, items: keep.slice(i, i + CHUNK).map((k) => k.row), sourceRows: keep.slice(i, i + CHUNK).map((k) => k.fileRow - 1), columnMappings: mapping, replace: i === 0, fileType: FILE_TYPE, rowOffset: i, ...first(i) }),
          });
          const j = await res.json();
          if (!res.ok) throw new Error(j.error || String(res.status));
          inserted += j.inserted || 0;
        }
        return inserted;
      },
      onProgress: setMsg,
    }).catch((err: any) => { setMsg("Failed: " + (err?.message || err)); return null; });
    setRows(null); if (out) setMsg(null); setOutcome(out);
    if (!out || out.status === "failed") { setBusy(false); return; }

    // Smart-sync: reconcile this fresh upload against changes we recommended in
    // prior reviews. Auto-mark the ones the hospital implemented; if any approved
    // changes are still missing from this EHR extract, offer to re-apply them.
    try {
      const r = await fetch("/api/change-log/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId, action: "reconcile" }) });
      const j = await r.json();
      if (r.ok && (j.missing || 0) > 0) { setSyncPrompt({ missing: j.missing }); setBusy(false); return; }
    } catch { /* non-fatal */ }

    setBusy(false);
    router.refresh();
  };

  const reapplyMissing = async () => {
    setSyncBusy(true);
    try { await fetch("/api/change-log/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auditId, action: "reapply" }) }); } catch { /* ignore */ }
    setSyncBusy(false); setSyncPrompt(null); router.refresh();
  };

  return (
    <div className="flex flex-col items-stretch">
      <input ref={fileRef} type="file" accept=".csv,.txt,.tsv,.dat,.prn,.xlsx,.xls" onChange={onFile} className="hidden" />
      <button onClick={() => fileRef.current?.click()} disabled={busy}
        className="flex items-center justify-center gap-2 px-4 py-2 bg-white border border-[#e2e6ec] text-[#374151] rounded-lg text-sm font-medium hover:bg-[#f6f7f9] disabled:opacity-50"
        title="Upload the chargemaster (.csv, .txt or .xlsx)">
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {label}
      </button>
      <IngestProgress msg={msg} />
      <IngestReport outcome={outcome} />

      {rows && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !busy && setRows(null)}>
          <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[85vh] overflow-y-auto shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-6 py-4 border-b border-[#edf0f4] sticky top-0 bg-white rounded-t-2xl">
              <div><h3 className="text-sm font-bold text-[#111827]">Match columns</h3><p className="text-xs text-[#9aa2af] mt-0.5">{fileName} · {rows.length.toLocaleString()} rows</p></div>
              <button onClick={() => setRows(null)} className="p-2 rounded-lg hover:bg-[#f6f7f9] text-[#9aa2af]"><X size={18} /></button>
            </div>
            <div className="p-6">
              <p className="text-xs text-[#6b7280] mb-4">We auto-matched your file&apos;s columns. Review each field and adjust if needed. <span className="text-[#b45309] font-medium">* required</span></p>
              <div className="rounded-xl border border-[#edf0f4] overflow-hidden">
                <div className="grid grid-cols-[180px_1fr_150px] items-center gap-3 px-4 py-2 bg-[#f8fafc] border-b border-[#edf0f4] text-[11px] font-semibold uppercase tracking-wide text-[#94a3b8]">
                  <div>Converge field</div><div>Your column</div><div>Sample value</div>
                </div>
                <div className="divide-y divide-[#f1f5f9]">
                  {TARGETS.map((t) => {
                    const sample = mapping[t.key] && rows?.[0] ? String((rows[0] as any)[mapping[t.key]] ?? "") : "";
                    return (
                      <div key={t.key} className="grid grid-cols-[180px_1fr_150px] items-center gap-3 px-4 py-2.5">
                        <div className="text-[13px] font-medium text-[#374151] flex items-center gap-1.5">
                          {mapping[t.key] ? <Check size={14} className="text-[#12b76a] shrink-0" /> : <span className="w-3.5 shrink-0" />}
                          <span>{t.label}{t.req && <span className="text-[#b45309]">*</span>}</span>
                        </div>
                        <select value={mapping[t.key] || ""} onChange={(e) => setMapping({ ...mapping, [t.key]: e.target.value })}
                          className={`w-full h-9 border rounded-lg px-3 text-[13px] focus:outline-none focus:border-[#1e293b] ${t.req && !mapping[t.key] ? "border-[#f4b6b6] bg-[#fdeceb]" : "border-[#e2e6ec]"}`}>
                          <option value="">Not mapped</option>
                          {headers.map((h) => <option key={h} value={h}>{h}</option>)}
                        </select>
                        <div className="text-[12px] text-[#94a3b8] truncate" title={sample}>{sample || "-"}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            {/* The import runs with this dialog open, so its progress shows here, not only under the tile behind it. */}
            {busy && msg && <div className="px-6 pt-3 border-t border-[#edf0f4]"><IngestProgress msg={msg} /></div>}
            <div className="flex items-center justify-between px-6 py-4 border-t border-[#edf0f4] sticky bottom-0 bg-white rounded-b-2xl">
              <button onClick={() => setRows(null)} disabled={busy} className="px-4 py-2 rounded-lg text-sm font-medium bg-white border border-[#e2e6ec] text-[#374151] hover:bg-[#f6f7f9] disabled:opacity-50">Cancel</button>
              <button onClick={runImport} disabled={busy} className="px-5 py-2 rounded-lg text-sm font-semibold bg-[#1e293b] text-white hover:bg-[#0f172a] disabled:opacity-50 flex items-center gap-2">
                {busy && <Loader2 size={14} className="animate-spin" />} {busy ? "Importing..." : `Import ${rows.length.toLocaleString()} rows`}
              </button>
            </div>
          </div>
        </div>
      )}

      {syncPrompt && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-md shadow-xl p-6">
            <h3 className="text-sm font-bold text-[#111827] mb-1.5">Approved changes still missing</h3>
            <p className="text-[13px] text-[#4b5563] mb-4">
              This new CDM upload doesn't include <span className="font-semibold">{syncPrompt.missing}</span> change{syncPrompt.missing === 1 ? "" : "s"} you approved in a prior review. Would you like to re-apply {syncPrompt.missing === 1 ? "it" : "them"} to this review so they're recommended again?
            </p>
            <div className="flex items-center justify-end gap-2">
              <button onClick={() => { setSyncPrompt(null); router.refresh(); }} className="px-4 py-2 rounded-lg text-sm font-medium bg-white border border-[#e2e6ec] text-[#374151] hover:bg-[#f6f7f9]">Skip</button>
              <button onClick={reapplyMissing} disabled={syncBusy} className="px-5 py-2 rounded-lg text-sm font-semibold bg-[#1e293b] text-white hover:bg-[#0f172a] disabled:opacity-50 flex items-center gap-2">
                {syncBusy && <Loader2 size={14} className="animate-spin" />} Re-apply {syncPrompt.missing}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
