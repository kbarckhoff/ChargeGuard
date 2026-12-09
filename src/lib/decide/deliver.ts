import { cleanLogo } from "@/lib/client-logo";
// ─── Deliverables: build client files from the database, store what goes out ──
// Server-only helpers shared by the workbook, report and Decide routes.
//
// Every client-facing file that is generated is stored in `deliverables`
// (supabase-deliverables-migration.sql) with its SHA-256, size and bytes
// (base64 text: the files are small), so the exact file that went out can be
// downloaded later. "Mark as sent" stamps sent_at on the latest stored copy.
// If the migration hasn't run, storing is skipped and the download still works.

import { realizationOverridesFrom } from "../greg-model";
import { createHash } from "crypto";
import { DEPARTMENTS, engagementTitle, isMissingColumnError, periodLabel } from "../greg-model";
import { QUESTION_BY_ID } from "../setup-questions";
import {
  departmentContents, grossReviewed, loadFindings, openItemsFor, opportunityFor, ratesFrom, type EngagementCtx, type WbFinding,
} from "../engagement-data";
import { ALL_DEPTS, buildClientWorkbook, buildDepartmentWorkbook, type WbMeta, type WbOpenItem } from "../workbook-builder";
import { buildDecideModel, modelTexts, type DecideModel } from "./model";
import { hasClientViolation } from "../workbook-builder";

export type DeliverableKind = "client_workbook" | "dept_workbook" | "internal_report" | "narrative" | "deck" | "sow" | "start_here";
export const KIND_LABEL: Record<DeliverableKind, string> = {
  client_workbook: "Client workbook", dept_workbook: "Department workbook", internal_report: "CDM Analysis Report",
  narrative: "Findings narrative", deck: "Executive deck", sow: "SOW draft", start_here: "Start Here",
};
export const MIME: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export const fileSafe = (s: string) => (s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Client";
export const todayIso = () => new Date().toISOString().slice(0, 10);

export function metaFor(ctx: EngagementCtx): WbMeta {
  const a = ctx.audit;
  return {
    clientName: a.hospital_name || "Client",
    engagement: engagementTitle(a.engagement_label, a.tier),
    preparedOn: todayIso(),
    dataPeriod: periodLabel(a.data_period_start, a.data_period_end),
    logo: cleanLogo(ctx.settings?.logo),
  };
}

// ── Workbooks ───────────────────────────────────────────────
export async function buildDeptFile(admin: any, ctx: EngagementCtx, rows: WbFinding[], dept: string, version: number) {
  const c = await departmentContents(admin, ctx, rows, dept);
  const opp = opportunityFor(ctx, rows);
  const meta = metaFor(ctx);
  const built = await buildDepartmentWorkbook({
    clientName: meta.clientName, department: dept, version, marker: `${ctx.audit.id}|${dept}`,
    actions: opp.actions, questions: c.questions, lines: c.lines, openItems: c.openItems, meta,
    extras: c.extras, rates: ratesFrom(ctx.settings) as any,
  });
  const name = `${fileSafe(dept)}_Workbook_${fileSafe(meta.clientName)}_v${version}_${todayIso()}.xlsx`;
  return { ...built, fileName: name, contents: c };
}

/** All open items asked of a department, each with its department. */
export function allOpenItems(ctx: EngagementCtx): WbOpenItem[] {
  const facts = (ctx.audit.metadata?.setup_facts || {}) as Record<string, string>;
  const seen = new Set<string>();
  const out: WbOpenItem[] = [];
  for (const o of openItemsFor(ctx.audit)) {
    if (!o.askedIn || !QUESTION_BY_ID[o.question_id] || seen.has(o.question_id)) continue;
    seen.add(o.question_id);
    out.push({ qid: o.question_id, question: QUESTION_BY_ID[o.question_id].question, why: QUESTION_BY_ID[o.question_id].why, answer: facts[o.question_id] || "", dept: o.askedIn });
  }
  return out;
}

export async function buildClientFile(admin: any, ctx: EngagementCtx, rows: WbFinding[], version = 1) {
  const opp = opportunityFor(ctx, rows);
  const meta = metaFor(ctx);
  const departments: { department: string; questions: any[]; lines: any[]; extras?: any }[] = [];
  let findings = 0;
  for (const d of DEPARTMENTS) {
    const c = await departmentContents(admin, ctx, rows, d);
    if (!c.findings.length) continue;
    findings += c.findings.length;
    departments.push({ department: d, questions: c.questions, lines: c.lines, extras: c.extras });
  }
  const built = await buildClientWorkbook({ clientName: meta.clientName, marker: `${ctx.audit.id}|${ALL_DEPTS}`, version, actions: opp.actions, departments, openItems: allOpenItems(ctx), meta, rates: ratesFrom(ctx.settings) as any });
  const fileName = `Client_Workbook_${fileSafe(meta.clientName)}_v${version}_${todayIso()}.xlsx`;
  return { ...built, fileName, departments: departments.map((d) => d.department), findings };
}

// ── Decide ──────────────────────────────────────────────────
export async function decideModelFor(admin: any, ctx: EngagementCtx): Promise<{ model: DecideModel | null; migrationMissing: boolean; violations: string[] }> {
  const { rows, migrationMissing } = await loadFindings(admin, ctx.audit.id);
  if (migrationMissing) return { model: null, migrationMissing, violations: [] };
  const opp = opportunityFor(ctx, rows);
  const meta = metaFor(ctx);
  const gross = rows.length ? await grossReviewed(admin, ctx.audit.id) : 0;
  const model = buildDecideModel({
    clientName: meta.clientName, engagement: meta.engagement || "", preparedOn: meta.preparedOn || todayIso(), dataPeriod: meta.dataPeriod || "Not set",
    opp, grossReviewed: gross,
    openItems: openItemsFor(ctx.audit).map((o) => ({ question_id: o.question_id, owner: o.owner, askedIn: o.askedIn })),
    realizationRates: realizationOverridesFrom(ctx.settings?.realization_rates),
    confidenceWeights: ctx.settings?.confidence_weights || null,
    references: ctx.audit.metadata?.last_run?.references || null,
  });
  const violations = modelTexts(model).filter(hasClientViolation);
  return { model, migrationMissing: false, violations };
}

// ── Storage ─────────────────────────────────────────────────
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export async function storeDeliverable(admin: any, ctx: EngagementCtx, d: { kind: DeliverableKind; department?: string | null; fileName: string; buffer: Uint8Array; version?: number | null; sent?: boolean }):
  Promise<{ id: string | null; stored: boolean; missing: boolean; sha256: string }> {
  const hash = sha256(d.buffer);
  const row = {
    audit_id: ctx.audit.id, org_id: ctx.orgId, kind: d.kind, department: d.department || null, file_name: d.fileName,
    sha256: hash, byte_size: d.buffer.byteLength, content_b64: Buffer.from(d.buffer).toString("base64"),
    version: d.version ?? null, created_by: ctx.userId, sent_at: d.sent ? new Date().toISOString() : null,
  };
  try {
    const { data, error } = await admin.from("deliverables").insert(row).select("id").single();
    if (error) return { id: null, stored: false, missing: isMissingTable(error), sha256: hash };
    return { id: data?.id || null, stored: true, missing: false, sha256: hash };
  } catch { return { id: null, stored: false, missing: true, sha256: hash }; }
}

export function isMissingTable(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42P01" || err.code === "PGRST205" || isMissingColumnError(err) || /relation .*deliverables.* does not exist|could not find the table/i.test(err.message || "");
}

/** Stamp sent_at on the latest stored copy of a kind (+ department). Returns its id, or null when nothing is stored. */
export async function markLatestSent(admin: any, ctx: EngagementCtx, kind: DeliverableKind, department: string | null): Promise<{ id: string | null; missing: boolean }> {
  let q = admin.from("deliverables").select("id, sent_at, kind, department, file_name, sha256, byte_size, content_b64, version")
    .eq("audit_id", ctx.audit.id).eq("kind", kind).order("created_at", { ascending: false }).limit(1);
  q = department ? q.eq("department", department) : q.is("department", null);
  const { data, error } = await q;
  if (error) return { id: null, missing: isMissingTable(error) };
  const last = data?.[0];
  if (!last) return { id: null, missing: false };
  const now = new Date().toISOString();
  if (!last.sent_at) {
    await admin.from("deliverables").update({ sent_at: now }).eq("id", last.id);
    return { id: last.id, missing: false };
  }
  // Already sent once: record this send as its own row (same bytes).
  const { data: ins } = await admin.from("deliverables").insert({
    audit_id: ctx.audit.id, org_id: ctx.orgId, kind, department, file_name: last.file_name, sha256: last.sha256, byte_size: last.byte_size,
    content_b64: last.content_b64, version: last.version, created_by: ctx.userId, sent_at: now,
  }).select("id").single();
  return { id: ins?.id || null, missing: false };
}

export interface DeliverableRow { id: string; kind: DeliverableKind; department: string | null; file_name: string; sha256: string; byte_size: number; version: number | null; created_at: string; sent_at: string | null; created_by: string | null }

export async function listDeliverables(admin: any, auditId: string): Promise<{ rows: DeliverableRow[]; missing: boolean }> {
  const { data, error } = await admin.from("deliverables")
    .select("id, kind, department, file_name, sha256, byte_size, version, created_at, sent_at, created_by")
    .eq("audit_id", auditId).order("created_at", { ascending: false }).limit(300);
  if (error) return { rows: [], missing: isMissingTable(error) || true };
  return { rows: (data || []) as DeliverableRow[], missing: false };
}
