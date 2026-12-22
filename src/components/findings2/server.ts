// Server-only helpers for the Findings page and /api/findings2 routes.
// Pass a service-role (admin) client everywhere.

import { readRuleSourcesForOrg } from "@/lib/rule-library";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { part2SafeAll } from "@/lib/part2";
import { isMissingColumnError, normalizeTier, type Tier } from "@/lib/greg-model";
import {
  LIGHT_COLS, NOT_TIED, CDM_FIELDS, CDM_FIELD_SET, isTied, tabOf, typeKeyOf, refOf, regOf, reportSections, normStatus,
  type LightFinding, type CdmColumn, type ColumnsSource, type RuleSourceInfo, type FindingType,
} from "./lib";
export type { RuleSourceInfo, FindingType };

export interface AuditCtx {
  db: any;
  userId: string;
  orgId: string;
  audit: { id: string; org_id: string; status: string | null; tier: Tier; name: string | null; created_at: string; hospital_name: string | null; total_charge_items: number | null; metadata?: Record<string, any> | null };
  locked: boolean;
}

/** Auth + org + audit ownership. Returns an error string and HTTP status on failure. */
export async function auditContext(auditId: string | null | undefined): Promise<AuditCtx | { error: string; status: number }> {
  const sc = await createSessionClient();
  const { data: { user } } = await sc.auth.getUser();
  if (!user) return { error: "Not authenticated", status: 401 };
  const db = createAdminClient();
  const { orgId } = await resolveActiveOrg(db, user.id);
  if (!orgId) return { error: "No active client", status: 403 };
  if (!auditId) return { error: "auditId is required", status: 400 };
  let { data: a, error } = await db.from("audits")
    .select("id, org_id, status, tier, name, created_at, hospital_name, total_charge_items, metadata").eq("id", auditId).maybeSingle();
  if (error && isMissingColumnError(error)) {
    ({ data: a } = await db.from("audits").select("id, org_id, status, name, created_at, hospital_name, total_charge_items, metadata").eq("id", auditId).maybeSingle());
  }
  if (!a || (a as any).org_id !== orgId) return { error: "Engagement not found for this client", status: 404 };
  const audit = { ...(a as any), tier: normalizeTier((a as any).tier) };
  return { db, userId: user.id, orgId, audit, locked: audit.status === "completed" };
}

/** Every finding for an audit (light columns). `missing` = the Greg-model migration hasn't run. */
export async function loadAllFindings(db: any, auditId: string): Promise<{ rows: LightFinding[]; missing: boolean; error?: string }> {
  const rows: LightFinding[] = [];
  let cols = LIGHT_COLS + P2_COL;
  // Keyset pages (id after the last one read) instead of offsets: each page is an index range read, so a
  // large engagement (tens of thousands of findings) does not get slower page by page and hit the
  // database statement timeout.
  let last: string | null = null;
  const page = (c: string) => { let q = db.from("findings").select(c).eq("audit_id", auditId); if (last) q = q.gt("id", last); return q.order("id").limit(1000); };
  for (;;) {
    let { data, error } = await page(cols);
    if (error && isMissingColumnError(error) && cols !== LIGHT_COLS) {
      cols = LIGHT_COLS;   // part2_redacted not added yet (supabase-wave3-migration.sql)
      ({ data, error } = await page(cols));
    }
    if (error) {
      if (isMissingColumnError(error)) return { rows: [], missing: true };
      return { rows: [], missing: false, error: error.message };
    }
    if (!data || !data.length) break;
    rows.push(...(data as LightFinding[]));
    if (data.length < 1000) break;
    last = String((data[data.length - 1] as any).id);
  }
  return { rows: part2SafeAll(rows), missing: false };
}

const P2_COL = ", part2_redacted";
/**
 * Full finding rows by id with 42 CFR Part 2 applied (claim references removed on
 * flagged findings). Falls back to the select without part2_redacted when the
 * column is missing.
 */
export async function selectFindingsPart2Safe(db: any, cols: string, where: (q: any) => any): Promise<{ data: any[]; error: any }> {
  // value_note / secondary_dept: supabase-greg-answers-migration.sql (dropped from the select until it runs).
  let r = await where(db.from("findings").select(cols + P2_COL + ", source_lines, value_note, secondary_dept, gross_by_payer"));
  if (r.error && isMissingColumnError(r.error)) r = await where(db.from("findings").select(cols + P2_COL + ", source_lines, value_note, secondary_dept"));
  if (r.error && isMissingColumnError(r.error)) r = await where(db.from("findings").select(cols + P2_COL + ", source_lines"));
  if (r.error && isMissingColumnError(r.error)) r = await where(db.from("findings").select(cols + ", source_lines"));
  if (r.error && isMissingColumnError(r.error)) r = await where(db.from("findings").select(cols));
  if (r.error) return { data: [], error: r.error };
  // part2SafeAll already removes claim references on 42 CFR Part 2 findings; the evidence (counts,
  // CDM and side-file references, the failed claim lines) stays so the drawer can show it.
  const rows = part2SafeAll((r.data || []) as any[]);
  return { data: rows, error: null };
}

/**
 * The CDM's columns in file order with the file's header names.
 *   raw      charge_items.raw_data holds the original row: show every file column.
 *   mapped   only mapped fields are stored; headers come from the remembered
 *            import mapping (cdm_import_configs auto:cdm:*), in file order.
 *   default  nothing known: show the standard mapped fields.
 */
export async function resolveColumns(db: any, orgId: string, auditId: string): Promise<{ columns: CdmColumn[]; source: ColumnsSource; fileColumns: number | null; fileName: string | null }> {
  // The engagement's own upload (audits.metadata.cdm_file: name + headers in
  // file order), written by /api/import. Older imports don't have it.
  const { data: aRow } = await db.from("audits").select("metadata").eq("id", auditId).maybeSingle();
  const cdmFile = ((aRow as any)?.metadata || {}).cdm_file || null;
  const fileHeaders: string[] = Array.isArray(cdmFile?.headers) ? cdmFile.headers.map(String) : [];
  const fileName: string | null = cdmFile?.name ? String(cdmFile.name) : null;

  // The mapping for this layout: prefer the remembered config whose headers are
  // this file's headers; else the most recent CDM mapping for the client.
  const { data: cfgs } = await db.from("cdm_import_configs")
    .select("name, column_mappings, sample_headers, created_at")
    .eq("org_id", orgId).like("name", "auto:cdm:%").order("created_at", { ascending: false }).limit(20);
  const sig = (hs: string[]) => hs.map((h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean).sort().join("|");
  const fileSig = fileHeaders.length ? sig(fileHeaders) : "";
  const cfg = ((fileSig && (cfgs || []).find((c: any) => Array.isArray(c.sample_headers) && sig(c.sample_headers) === fileSig)) || (cfgs || [])[0]) as any;
  const mapping: Record<string, string> = (cfg?.column_mappings || {}) as Record<string, string>;
  const headers: string[] = fileHeaders.length ? fileHeaders : Array.isArray(cfg?.sample_headers) ? cfg.sample_headers.map(String) : [];
  const fieldForHeader = new Map<string, string>();
  for (const [target, src] of Object.entries(mapping)) if (src && CDM_FIELD_SET.has(target)) fieldForHeader.set(String(src), target);
  const kindOf = (field?: string) => CDM_FIELDS.find((f) => f.field === field)?.kind;

  // 1. Raw rows stored?
  const { data: sample } = await db.from("charge_items").select("raw_data").eq("audit_id", auditId).limit(1);
  const rawKeys = Object.keys(((sample || [])[0] as any)?.raw_data || {});
  if (rawKeys.length) {
    const ordered = [...headers.filter((h) => rawKeys.includes(h)), ...rawKeys.filter((k) => !headers.includes(k))];
    const columns = ordered.map((h) => {
      const field = fieldForHeader.get(h);
      return { key: `r:${h}`, label: h, raw: h, field, kind: kindOf(field) } as CdmColumn;
    });
    return { columns, source: "raw", fileColumns: columns.length, fileName };
  }

  // 2. Mapped fields under the file's header names.
  const mapped: CdmColumn[] = [];
  const seen = new Set<string>();
  for (const h of headers) {
    const field = fieldForHeader.get(h);
    if (field && !seen.has(field)) { seen.add(field); mapped.push({ key: `f:${field}`, label: h, field, kind: kindOf(field) }); }
  }
  for (const [target, src] of Object.entries(mapping)) {
    if (src && CDM_FIELD_SET.has(target) && !seen.has(target)) { seen.add(target); mapped.push({ key: `f:${target}`, label: String(src), field: target, kind: kindOf(target) }); }
  }
  if (mapped.length) {
    if (!seen.has("procedure_number")) mapped.unshift({ key: "f:procedure_number", label: "Charge code", field: "procedure_number", kind: "code" });
    return { columns: mapped, source: "mapped", fileColumns: headers.length || null, fileName };
  }

  // 3. Fallback.
  const def = ["procedure_number", "charge_description", "hcpcs_cpt_code", "modifier_1", "modifier_2", "revenue_code", "gross_charge", "department", "department_gl", "ndc_code"];
  return {
    columns: CDM_FIELDS.filter((f) => def.includes(f.field)).map((f) => ({ key: `f:${f.field}`, label: f.label, field: f.field, kind: f.kind })),
    source: "default", fileColumns: null, fileName,
  };
}


/** Counts and option lists for the filter pane. */
export function summarize(findings: LightFinding[]) {
  const tabCounts: Record<string, number> = {};
  const types = new Map<string, FindingType>();
  let notTied = 0;
  const linesOf = new Map<string, Set<string>>();
  for (const f of findings) {
    const tied = isTied(f);
    const tab = tabOf(f);
    if (!tied) { notTied++; tabCounts[NOT_TIED] = (tabCounts[NOT_TIED] || 0) + 1; }
    if (tab !== NOT_TIED) tabCounts[tab] = (tabCounts[tab] || 0) + 1;
    const key = typeKeyOf(f);
    let t = types.get(key);
    // A type counts as tied when any of its findings sits on a CDM line; untied counts the rest.
    if (t) { t.count++; if (tied) t.tied = true; }
    else { t = { key, label: f.category || f.title || f.rule_id || "Finding", tab, ref: regOf(f), count: 1, tied, untied: 0, lines: 0, open: 0, owner: f.owner_dept || null, net: 0 }; types.set(key, t); }
    if (!tied) t.untied = (t.untied || 0) + 1;
    if (f.charge_item_id) { const s = linesOf.get(key) || new Set<string>(); s.add(f.charge_item_id); linesOf.set(key, s); }
    const st = normStatus(f.client_status);
    if (!["done", "excluded", "internal_only"].includes(st)) t.open = (t.open || 0) + 1;
    if (f.level === "$" && Number(f.net_realizable) > 0) t.net = (t.net || 0) + Number(f.net_realizable);
    if (t.owner !== (f.owner_dept || null)) t.owner = t.owner && f.owner_dept && t.owner !== f.owner_dept ? "Several" : t.owner || f.owner_dept || null;
  }
  for (const [k, s] of linesOf) { const t = types.get(k); if (t) t.lines = s.size; }
  // Several rules can share one category label (e.g. one denial row per CARC): add what tells them apart.
  const byLabel = new Map<string, FindingType[]>();
  for (const t of types.values()) byLabel.set(t.label, [...(byLabel.get(t.label) || []), t]);
  for (const [, ts] of byLabel) if (ts.length > 1) for (const t of ts) {
    const id = t.key.split("::")[0];
    const den = /^DEN\.(.+)$/.exec(id);
    t.label = `${t.label} · ${den ? `CARC ${den[1]}` : id || "other"}`;
  }
  const findingTypes = [...types.values()].sort((a, b) => a.tab.localeCompare(b.tab) || b.count - a.count);
  return { tabCounts, notTied, findingTypes, sections: reportSections(tabCounts) };
}

export async function loadRuleSources(db: any, orgId: string | null | undefined): Promise<Record<string, RuleSourceInfo>> {
  const { data, error } = await readRuleSourcesForOrg(db, orgId, "rule_id, name, status, source, link, version_checked, checked_on");
  if (error || !data) return {};
  const out: Record<string, RuleSourceInfo> = {};
  for (const r of data as any[]) out[String(r.rule_id)] = r as RuleSourceInfo;
  return out;
}

/** Fire-and-forget event insert (the table may not exist before the migration). */
export async function logEvents(db: any, rows: { audit_id: string; org_id: string; actor: string; action: string; detail: string }[]) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 500) {
    await db.from("engagement_events").insert(rows.slice(i, i + 500)).then(() => {}, () => {});
  }
}
