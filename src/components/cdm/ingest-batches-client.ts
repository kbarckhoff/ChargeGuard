"use client";

// Reads the import history (import_batches) for an engagement, for the Imports
// tiles and the Review Imports step. Refreshes when an upload finishes.
import { useEffect, useState } from "react";
import { shortHash, totalsPhrase, trailerPhrase, type IngestKind } from "@/lib/ingest-controls";
import { INGEST_CHANGED_EVENT } from "./ingest-upload";

export interface BatchInfo {
  id: string; kind: IngestKind; scope: string | null; file_name: string | null; file_sha256: string | null; byte_size: number | null;
  header_list: string[]; rows_expected: number; rows_loaded: number | null; totals: any; server_totals: any;
  status: "staging" | "committed" | "failed" | "superseded"; diagnostic: any;
  created_at: string; committed_at: string | null; superseded_at: string | null; created_by_name: string | null;
}
export interface BatchesState { available: boolean; message?: string; batches: BatchInfo[]; loading: boolean; error?: string }

export function useImportBatches(auditId: string, refreshKey: string = ""): BatchesState {
  const [st, setSt] = useState<BatchesState>({ available: true, batches: [], loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((t) => t + 1);
    window.addEventListener(INGEST_CHANGED_EVENT, on);
    return () => window.removeEventListener(INGEST_CHANGED_EVENT, on);
  }, []);
  useEffect(() => {
    let alive = true;
    fetch(`/api/import-batches?auditId=${encodeURIComponent(auditId)}`).then((r) => r.json()).then((j) => {
      if (!alive) return;
      if (j.error) setSt({ available: true, batches: [], loading: false, error: j.error });
      else setSt({ available: j.available !== false, message: j.message, batches: j.batches || [], loading: false });
    }).catch((e) => alive && setSt({ available: true, batches: [], loading: false, error: e?.message || "Could not read the import history" }));
    return () => { alive = false; };
  }, [auditId, refreshKey, tick]);
  return st;
}

export const batchesFor = (all: BatchInfo[], kind: string) => all.filter((b) => b.kind === kind);
/** The batch whose rows are live now (newest committed), and the newest attempt overall. */
export function currentOf(all: BatchInfo[], kind: string) {
  const list = batchesFor(all, kind);
  return { live: list.find((b) => b.status === "committed") || null, newest: list[0] || null, list };
}

export const controlLine = (b: BatchInfo) =>
  `Control totals: ${totalsPhrase(b.kind, b.rows_loaded ?? b.rows_expected, b.totals?.loaded)}${b.status === "committed" || b.status === "superseded" ? " · matches file" : ""}`;
export const trailerLine = (b: BatchInfo) => trailerPhrase(b.totals?.trailer).replace(/^./, (s) => s.toUpperCase());
export const failReason = (b: BatchInfo) => b.diagnostic?.halt?.message || b.diagnostic?.message || "Did not pass the load checks.";
export const fingerprint = (b: BatchInfo) => shortHash(b.file_sha256) || "none";
export const diagnosticHref = (auditId: string, b: BatchInfo) => `/api/import-batches/${b.id}/diagnostic?auditId=${encodeURIComponent(auditId)}`;
export const hasRowReport = (b: BatchInfo) => Array.isArray(b.diagnostic?.rows) && b.diagnostic.rows.length > 0 || b.status === "failed";
export const when = (iso: string | null | undefined) => {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
};
export const STATUS_LABEL: Record<BatchInfo["status"], string> = { committed: "Loaded", superseded: "Replaced", failed: "Not loaded", staging: "Uploading" };
