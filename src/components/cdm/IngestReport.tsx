"use client";

// What an upload tile shows after a file is read and loaded (or halted):
// fingerprint, control totals, the file's own total row, and a row-level
// diagnostic that downloads as CSV.
import { diagnosticCsv, formatTotal, shortHash, topIssues, totalsPhrase, trailerPhrase } from "@/lib/ingest-controls";
import type { UploadOutcome } from "./ingest-upload";

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function IngestReport({ outcome }: { outcome: UploadOutcome | null }) {
  if (!outcome) return null;
  const { controls: c, fp } = outcome;
  const base = fp.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "_");
  const rows = topIssues(c.issues);
  const errs = c.issues.filter((i) => i.severity === "error").length;
  const warns = c.issues.filter((i) => i.severity === "warning").length;
  const csv = () => download(`${base}_diagnostic.csv`, diagnosticCsv(rows, `${fp.name} (${shortHash(fp.sha256)})${outcome.status === "failed" ? ` - not loaded: ${outcome.message}` : ""}`));
  const ctl = totalsPhrase(c.kind, outcome.status === "committed" ? outcome.rowsLoaded : c.rowsExpected, c.loadedTotals);

  return (
    <div className="mt-1.5 flex flex-col gap-1 text-[11px] leading-snug">
      {outcome.status === "committed" && (
        <div className="text-[#14532d] bg-[#ecfdf3] border border-[#c7eed6] rounded-md px-2 py-1.5">
          Control totals: {ctl} · matches file
          <div className="text-[#475569]">{trailerPhrase(c.trailer).replace(/^./, (s) => s.toUpperCase())}. Fingerprint {shortHash(fp.sha256)}.</div>
        </div>
      )}
      {outcome.status === "legacy" && (
        <div className="text-[#7c2d12] bg-[#fff7e6] border border-[#fde7c2] rounded-md px-2 py-1.5">
          {outcome.inserted.toLocaleString()} rows loaded. {outcome.note} File totals: {ctl}. Fingerprint {shortHash(fp.sha256)}.
        </div>
      )}
      {outcome.status === "failed" && (
        <div className="text-[#7f1d1d] bg-[#fef2f2] border border-[#fbd5d5] rounded-md px-2 py-1.5">
          <div className="font-semibold">Not loaded.</div>
          <div>{outcome.message}</div>
          {outcome.mismatches?.length ? (
            <div className="mt-0.5">{outcome.mismatches.map((m) => `${formatTotal(m.field, m.file)} in the file, ${formatTotal(m.field, m.loaded)} loaded`).join("; ")}.</div>
          ) : null}
          {rows.length > 0 && (
            <ul className="mt-1 list-disc pl-4">
              {rows.filter((r) => r.severity === "error").slice(0, 3).map((r, i) => <li key={i}>Row {r.row}: {r.field !== "(row)" ? `${r.field} "${r.value}" ` : ""}{r.reason}</li>)}
            </ul>
          )}
          <div className="text-[#475569] mt-0.5">Fingerprint {shortHash(fp.sha256)} · {c.rowsInFile.toLocaleString()} data rows read.</div>
        </div>
      )}
      {outcome.status !== "failed" && c.trailer && !c.trailer.matches && (
        <div className="text-[#7c2d12] bg-[#fff7e6] border border-[#fde7c2] rounded-md px-2 py-1.5">Loaded rows {trailerPhrase(c.trailer)}.</div>
      )}
      {outcome.status !== "failed" && c.skipped.length > 0 && (
        <div className="text-[#7c2d12]">{c.skipped.length.toLocaleString()} row{c.skipped.length === 1 ? "" : "s"} left out (no code).</div>
      )}
      {(errs > 0 || warns > 0) && (
        <button type="button" onClick={csv} className="self-start text-[#197ff9] hover:underline">
          Download row report ({errs ? `${errs.toLocaleString()} error${errs === 1 ? "" : "s"}` : ""}{errs && warns ? ", " : ""}{warns ? `${warns.toLocaleString()} warning${warns === 1 ? "" : "s"}` : ""}; first {rows.length} rows)
        </button>
      )}
    </div>
  );
}
