// Server helpers for controlled (batched) imports. Used by the import routes
// (staging chunks) and the import-batches routes (create, commit, abort).
// Schema: supabase-ingest-controls-migration.sql.
import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { isAuditLocked } from "@/lib/audit-lock";
import { logEvent } from "@/lib/engagement-data";
import {
  INGEST_MIGRATION_MSG, KIND_LABEL, TOTAL_FIELDS, isMissingIngestSchema, shortHash, totalsPhrase, trailerPhrase,
  type IngestKind,
} from "@/lib/ingest-controls";

export const fail = (error: string, status = 400, extra: Record<string, any> = {}) => NextResponse.json({ error, ...extra }, { status });
export const migrationMissing = () => fail(INGEST_MIGRATION_MSG, 503, { code: "controls_missing" });

export interface BatchRow {
  id: string; audit_id: string; org_id: string; kind: IngestKind; scope: string | null; file_name: string | null;
  file_sha256: string | null; byte_size: number | null; header_list: string[]; rows_expected: number; rows_loaded: number | null;
  totals: any; server_totals: any; status: "staging" | "committed" | "failed" | "superseded"; diagnostic: any;
  created_by: string | null; created_at: string; committed_at: string | null; superseded_at: string | null;
}

/** Signed-in user, active org, and (optionally) the engagement check. */
export async function ingestRequest(auditId: string | null | undefined, opts: { write?: boolean } = {}):
  Promise<{ ok: true; db: any; userId: string; orgId: string } | { ok: false; res: NextResponse }> {
  const sc = await createSessionClient();
  const { data: { user } } = await sc.auth.getUser();
  if (!user) return { ok: false, res: fail("Not authenticated", 401) };
  const db = createAdminClient();
  const { orgId } = await resolveActiveOrg(db, user.id);
  if (!orgId) return { ok: false, res: fail("User not found", 404) };
  if (!auditId) return { ok: false, res: fail("auditId is required") };
  const { data: a } = await db.from("audits").select("org_id").eq("id", auditId).maybeSingle();
  if (!a || (a as any).org_id !== orgId) return { ok: false, res: fail("Engagement not found for this client", 404) };
  if (opts.write && await isAuditLocked(db, auditId)) return { ok: false, res: fail("This quarter is completed (locked). Reopen it to import.", 409) };
  return { ok: true, db, userId: user.id, orgId };
}

/** A staging batch the caller may write to: same audit, same kind, still staging. */
export async function stagingBatch(db: any, batchId: string, auditId: string, kind: IngestKind, orgId: string | null):
  Promise<{ ok: true; batch: BatchRow } | { ok: false; res: NextResponse }> {
  const { data, error } = await db.from("import_batches").select("*").eq("id", batchId).maybeSingle();
  if (error) return { ok: false, res: isMissingIngestSchema(error) ? migrationMissing() : fail(error.message, 500) };
  const b = data as BatchRow | null;
  if (!b || b.audit_id !== auditId || !orgId || b.org_id !== orgId) return { ok: false, res: fail("Upload not found for this engagement", 404) };
  if (b.kind !== kind) return { ok: false, res: fail(`This upload is a ${KIND_LABEL[b.kind]} file, not ${KIND_LABEL[kind]}.`, 400) };
  if (b.status !== "staging") return { ok: false, res: fail(`This upload is already ${b.status}. Start the upload again.`, 409) };
  return { ok: true, batch: b };
}

/**
 * Stage mapped records for a batch. Rows go to import_batch_rows (never read by
 * the scan or any screen); the commit moves them into the live table. seq is the
 * row's position in the upload, so a retried chunk overwrites instead of
 * double-loading.
 */
export async function stageRecords(db: any, batchId: string, records: Record<string, any>[], offset: number): Promise<{ staged: number; error?: string }> {
  let staged = 0;
  for (let i = 0; i < records.length; i += 1000) {
    const slice = records.slice(i, i + 1000).map((r, j) => {
      const { audit_id: _a, org_id: _o, ...payload } = r; // set by the commit, from the batch
      return { batch_id: batchId, seq: offset + i + j, payload };
    });
    const { error } = await db.from("import_batch_rows").upsert(slice, { onConflict: "batch_id,seq" });
    if (error) return { staged, error: error.message };
    staged += slice.length;
  }
  return { staged };
}

/** Fail a batch: drop its staged rows, store why, log it. */
export async function failBatch(db: any, b: BatchRow, actor: string, diagnostic: Record<string, any>) {
  await db.from("import_batch_rows").delete().eq("batch_id", b.id);
  await db.from("import_batches").update({ status: "failed", rows_loaded: 0, diagnostic: { ...(b.diagnostic || {}), ...diagnostic } }).eq("id", b.id);
  await logIngestEvent(db, b, actor, false, diagnostic?.message);
}

/** One engagement_events line per commit or failure. */
export async function logIngestEvent(db: any, b: Pick<BatchRow, "audit_id" | "org_id" | "kind" | "scope" | "file_name" | "file_sha256" | "rows_expected" | "totals">, actor: string, ok: boolean, why?: string) {
  const what = `${KIND_LABEL[b.kind]}${b.scope ? ` (${b.scope})` : ""}: ${b.file_name || "file"}`;
  const ctl = totalsPhrase(b.kind, b.rows_expected || 0, b.totals?.loaded);
  const fp = b.file_sha256 ? ` · fingerprint ${shortHash(b.file_sha256)}` : "";
  const detail = ok
    ? `${what} · ${ctl} · ${trailerPhrase(b.totals?.trailer)}${fp}`
    : `${what} · not loaded: ${why || "failed checks"}${fp}`;
  await logEvent(db, { auditId: b.audit_id, orgId: b.org_id, actor, action: ok ? "Imported file" : "Import failed", detail });
}

export const totalFieldsFor = (kind: IngestKind) => TOTAL_FIELDS[kind];
