// Browser side of a controlled upload (ingest controls), shared by every upload
// tile: fingerprint the file, record a halted file, or create a staging batch,
// send the rows in chunks tagged with the batch, then commit. The live table
// only changes at commit, all or nothing. If the database has not had
// supabase-ingest-controls-migration.sql yet, falls back to the old direct load
// and says so.
import {
  batchTotalsOf, diagnosticOf, sha256Hex,
  type FileFingerprint, type IngestControls, type IngestKind,
} from "@/lib/ingest-controls";

export const INGEST_CHANGED_EVENT = "ingest:changed";

export async function readAndFingerprint(file: File): Promise<{ buf: ArrayBuffer; text: () => string; fp: FileFingerprint }> {
  const buf = await file.arrayBuffer();
  const sha256 = await sha256Hex(buf);
  let cached: string | null = null;
  return {
    buf,
    text: () => (cached ??= new TextDecoder("utf-8").decode(buf)),
    fp: { name: file.name, sha256, byteSize: file.size },
  };
}

export type UploadOutcome =
  | { status: "committed"; batchId: string; rowsLoaded: number; fp: FileFingerprint; controls: IngestControls }
  | { status: "legacy"; inserted: number; fp: FileFingerprint; controls: IngestControls; note: string }
  | { status: "failed"; message: string; fp: FileFingerprint; controls: IngestControls; batchId?: string; mismatches?: { field: string; file: number; loaded: number }[] };

const post = async (url: string, body: any) => {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, j };
};

export async function controlledUpload(o: {
  auditId: string;
  kind: IngestKind;
  scope?: string;
  fp: FileFingerprint;
  controls: IngestControls;
  endpoint: string;
  chunkSize: number;
  /** Request body (without auditId / batchId / rowOffset) for kept rows [start, end). */
  body: (start: number, end: number) => Record<string, any>;
  /** Old direct load, used only when the ingest-controls migration has not run. Returns rows inserted. */
  legacy: () => Promise<number>;
  onProgress?: (msg: string) => void;
}): Promise<UploadOutcome> {
  const { auditId, kind, fp, controls } = o;
  const base = {
    auditId, kind, scope: o.scope, fileName: fp.name, sha256: fp.sha256, byteSize: fp.byteSize,
    headers: controls.headers, rowsExpected: controls.rowsExpected, totals: batchTotalsOf(controls),
  };
  const done = () => { try { window.dispatchEvent(new Event(INGEST_CHANGED_EVENT)); } catch { /* not in a browser */ } };

  if (controls.halt) {
    const r = await post("/api/import-batches", { ...base, failed: true, diagnostic: diagnosticOf(controls) });
    done();
    return { status: "failed", message: controls.halt.message, fp, controls, batchId: r.j?.batchId };
  }

  const created = await post("/api/import-batches", { ...base, diagnostic: diagnosticOf(controls) });
  if (!created.ok && created.j?.code === "controls_missing") {
    const inserted = await o.legacy();
    done();
    return { status: "legacy", inserted, fp, controls, note: "Loaded without import controls: the database update for them has not been applied yet." };
  }
  if (!created.ok || !created.j?.batchId) {
    return { status: "failed", message: created.j?.error || `Could not start the upload (${created.status}).`, fp, controls };
  }
  const batchId: string = created.j.batchId;

  const total = controls.rowsExpected;
  for (let start = 0; start < total; start += o.chunkSize) {
    const end = Math.min(total, start + o.chunkSize);
    o.onProgress?.(`Uploading ${end.toLocaleString()} of ${total.toLocaleString()} rows...`);
    let r: Awaited<ReturnType<typeof post>> | null = null;
    // One retry per chunk: staging is keyed by row position, so a retry cannot double-load.
    for (let attempt = 0; attempt < 2; attempt++) {
      try { r = await post(o.endpoint, { ...o.body(start, end), auditId, batchId, rowOffset: start }); } catch (e: any) { r = { ok: false, status: 0, j: { error: e?.message } }; }
      if (r.ok || (r.status >= 400 && r.status < 500)) break;
    }
    if (!r || !r.ok) {
      const message = `Upload stopped at rows ${(start + 1).toLocaleString()}-${end.toLocaleString()}: ${r?.j?.error || "the server did not accept them"}.`;
      await post(`/api/import-batches/${batchId}/abort`, { auditId, message }).catch(() => null);
      done();
      return { status: "failed", message: `${message} Nothing was loaded; the previous file is still in place.`, fp, controls, batchId };
    }
  }

  o.onProgress?.("Checking control totals...");
  const c = await post(`/api/import-batches/${batchId}/commit`, { auditId });
  done();
  if (!c.ok) {
    return { status: "failed", message: c.j?.error || `The load did not finish (${c.status}).`, fp, controls, batchId, mismatches: c.j?.diagnostic?.mismatches };
  }
  return { status: "committed", batchId, rowsLoaded: c.j?.rowsLoaded ?? total, fp, controls };
}
