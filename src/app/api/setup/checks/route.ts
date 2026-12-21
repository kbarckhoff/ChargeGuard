import { NextResponse } from "next/server";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveActiveOrg } from "@/lib/active-org";
import { periodLabel } from "@/lib/greg-model";
import { KIND_LABEL, shortHash, totalsPhrase, trailerPhrase, type IngestKind } from "@/lib/ingest-controls";

export const runtime = "nodejs";
export const maxDuration = 300;

// Setup > Review Imports: checks across the loaded files. Only checks that can
// actually be computed from what is stored are marked passed or to look at;
// everything else comes back as "not_checked" with the reason.
type Status = "done" | "att" | "not_checked";
interface Check { key: string; label: string; status: Status; detail: string }
interface FileNote { tone: "att" | "neutral"; text: string }

const PAGE = 1000;
const MAX_PAGES = 300; // up to 300k rows per file

async function pageAll(db: any, table: string, cols: string, auditId: string, each: (rows: any[]) => void) {
  for (let p = 0; p < MAX_PAGES; p++) {
    const { data, error } = await db.from(table).select(cols).eq("audit_id", auditId).range(p * PAGE, p * PAGE + PAGE - 1);
    if (error || !data || data.length === 0) return;
    each(data);
    if (data.length < PAGE) return;
  }
}

// Parse the date formats claims extracts use: ISO, MM/DD/YYYY, YYYYMMDD.
function parseDate(v: unknown): number | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return Date.UTC(y, +m[1] - 1, +m[2]); }
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return null;
}
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const money = (n: number) => n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3).toLocaleString()}K` : `$${Math.round(n).toLocaleString()}`;
const n = (x: number) => x.toLocaleString("en-US");

// A 3-digit revenue code (305) or a HCPCS that looks like it lost its leading zero
// (4-digit numeric anesthesia code, or "42T" for 0042T) suggests the file was
// opened as numbers somewhere along the way.
const revLostZero = (r: unknown) => /^\d{3}$/.test(String(r ?? "").trim());
const hcpcsLostZero = (h: unknown) => { const s = String(h ?? "").trim().toUpperCase(); return /^\d{4}$/.test(s) || /^\d{1,3}[TUMF]$/.test(s); };

export async function GET(request: Request) {
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    const db = createAdminClient();
    const { orgId } = await resolveActiveOrg(db, user.id);
    const auditId = new URL(request.url).searchParams.get("auditId");
    if (!auditId) return NextResponse.json({ error: "auditId is required" }, { status: 400 });
    const { data: a } = await db.from("audits").select("*").eq("id", auditId).maybeSingle();
    if (!a || (a as any).org_id !== orgId) return NextResponse.json({ error: "Engagement not found for this client" }, { status: 404 });

    const pStart: string | null = (a as any).data_period_start || null;
    const pEnd: string | null = (a as any).data_period_end || null;

    // ── CDM ──
    let cdmRows = 0, cdmNoRev = 0, cdmZero = 0, cdmRevZero = 0, cdmHcpcsZero = 0;
    const codeCount = new Map<string, number>();
    const cdmCodes = new Set<string>();
    const sample: any[] = [];
    await pageAll(db, "charge_items", "procedure_number, charge_description, hcpcs_cpt_code, revenue_code, gross_charge, department", auditId, (rows) => {
      for (const r of rows) {
        cdmRows++;
        const code = String(r.procedure_number ?? "").trim();
        if (code) { codeCount.set(code, (codeCount.get(code) || 0) + 1); cdmCodes.add(code); }
        if (!String(r.revenue_code ?? "").trim()) cdmNoRev++;
        if (r.gross_charge != null && Number(r.gross_charge) === 0) cdmZero++;
        if (revLostZero(r.revenue_code)) cdmRevZero++;
        if (hcpcsLostZero(r.hcpcs_cpt_code)) cdmHcpcsZero++;
        if (sample.length < 8) sample.push(r);
      }
    });
    const cdmDupes = [...codeCount.values()].filter((c) => c > 1).length;

    // ── R&U ──
    let ruRows = 0, ruNotInCdm = 0, ruGross = 0;
    await pageAll(db, "charge_usage", "charge_code, gross", auditId, (rows) => {
      for (const r of rows) {
        ruRows++;
        ruGross += Number(r.gross) || 0;
        const c = String(r.charge_code ?? "").trim();
        if (c && cdmCodes.size && !cdmCodes.has(c)) ruNotInCdm++;
      }
    });

    // ── Claims extract ──
    let clRows = 0, clBilled = 0, clBilledRows = 0, clDated = 0, clNoHcpcs = 0, clRevZero = 0, clHcpcsZero = 0;
    let minT = Infinity, maxT = -Infinity, outside = 0;
    const ps = pStart ? Date.parse(`${pStart}T00:00:00Z`) : null;
    const pe = pEnd ? Date.parse(`${pEnd}T00:00:00Z`) : null;
    await pageAll(db, "claims_extract", "service_date, hcpcs, rev_code, billed_amount", auditId, (rows) => {
      for (const r of rows) {
        clRows++;
        if (r.billed_amount != null) { clBilledRows++; clBilled += Number(r.billed_amount) || 0; }
        if (!String(r.hcpcs ?? "").trim()) clNoHcpcs++;
        if (revLostZero(r.rev_code)) clRevZero++;
        if (hcpcsLostZero(r.hcpcs)) clHcpcsZero++;
        const t = parseDate(r.service_date);
        if (t != null) {
          clDated++;
          if (t < minT) minT = t;
          if (t > maxT) maxT = t;
          if ((ps != null && t < ps) || (pe != null && t > pe)) outside++;
        }
      }
    });

    const count = async (t: string) => (await db.from(t).select("id", { count: "exact", head: true }).eq("audit_id", auditId)).count || 0;
    const [formRows, imRows, glRows] = await Promise.all([count("charge_formulary"), count("item_master"), count("gl_departments")]);
    // Build guide inputs (supabase-greg-inputs-migration.sql); a missing table counts as 0.
    const [proRows, ipRows, encRows, siteRows, conRows, ccrRows] = await Promise.all(["claims_professional", "claims_inpatient", "encounter_log", "pbd_sites", "payer_contracts", "cost_report_ccr"].map((t) => count(t).catch(() => 0)));

    // ── Import controls (import_batches): the committed batch behind each loaded file ──
    let controlsOn = true;
    const liveBatch = new Map<string, any>();
    {
      const { data: bs, error: bErr } = await db.from("import_batches")
        .select("id, kind, scope, file_name, file_sha256, rows_expected, rows_loaded, totals, status, created_at")
        .eq("audit_id", auditId).eq("status", "committed").order("created_at", { ascending: false });
      if (bErr) controlsOn = false; // migration not run (or unreadable): report as not checked
      for (const b of bs || []) if (b.kind !== "peer" && !liveBatch.has(b.kind)) liveBatch.set(b.kind, b);
    }
    const trailerNote = (kind: string) => {
      const b = liveBatch.get(kind);
      if (!b) return "Not compared with a summary row: loaded before import controls.";
      const t = b.totals?.trailer;
      return t ? `${t.matches ? "Matches" : "Does not match"} the file's total row (row ${t.rowNumber}).` : "Not compared with a summary row: the file has none.";
    };

    // ── Checks across files ──
    const checks: Check[] = [];
    {
      const period = periodLabel(pStart, pEnd);
      if (!pStart || !pEnd) {
        checks.push({ key: "period", label: "Same period in every file", status: "not_checked", detail: "Not checked: the engagement has no data period set. Set it on the Engagement step." });
      } else if (!clRows) {
        checks.push({ key: "period", label: "Same period in every file", status: "not_checked", detail: `Engagement period ${period}. Not checked: no claims extract loaded, and the CDM and R&U files have no dates.` });
      } else if (!clDated) {
        checks.push({ key: "period", label: "Same period in every file", status: "not_checked", detail: `Engagement period ${period}. Not checked: the claims extract has no service dates. The CDM and R&U files have no dates.` });
      } else {
        const range = `${periodLabel(isoDay(minT), isoDay(maxT))} (${isoDay(minT)} to ${isoDay(maxT)})`;
        checks.push(outside
          ? { key: "period", label: "Same period in every file", status: "att", detail: `Engagement period ${period}. Claims run ${range}: ${n(outside)} of ${n(clDated)} dated lines fall outside the period. R&U and CDM not checked: those files have no dates.` }
          : { key: "period", label: "Same period in every file", status: "done", detail: `Engagement period ${period}. Claims run ${range}, all inside the period. R&U and CDM not checked: those files have no dates.` });
      }
    }
    checks.push(!clRows
      ? { key: "claims_totals", label: "Claims extract totals present", status: "not_checked", detail: "Not checked: no claims extract loaded." }
      : clBilledRows && clBilled > 0
        ? { key: "claims_totals", label: "Claims extract totals present", status: liveBatch.get("claims_extract")?.totals?.trailer?.matches === false ? "att" : "done", detail: `${n(clRows)} lines, ${money(clBilled)} billed. ${trailerNote("claims_extract")}` }
        : { key: "claims_totals", label: "Claims extract totals present", status: "att", detail: `${n(clRows)} lines but no billed amounts. Dollar findings from claims will be empty.` });
    checks.push(!ruRows
      ? { key: "ru_totals", label: "R&U totals present", status: "not_checked", detail: "Not checked: no R&U file loaded." }
      : ruGross > 0
        ? { key: "ru_totals", label: "R&U totals present", status: liveBatch.get("ru")?.totals?.trailer?.matches === false ? "att" : "done", detail: `${n(ruRows)} lines, ${money(ruGross)} gross charges. ${trailerNote("ru")}` }
        : { key: "ru_totals", label: "R&U totals present", status: "att", detail: `${n(ruRows)} lines but no gross charges.` });
    {
      const files = (cdmRows ? 1 : 0) + (clRows ? 1 : 0);
      const issues: string[] = [];
      if (cdmRevZero) issues.push(`${n(cdmRevZero)} CDM revenue codes have 3 digits`);
      if (cdmHcpcsZero) issues.push(`${n(cdmHcpcsZero)} CDM codes look like they lost a leading zero`);
      if (clRevZero) issues.push(`${n(clRevZero)} claim revenue codes have 3 digits`);
      if (clHcpcsZero) issues.push(`${n(clHcpcsZero)} claim codes look like they lost a leading zero`);
      checks.push(!files
        ? { key: "text_codes", label: "Codes kept as text", status: "not_checked", detail: "Not checked: no CDM or claims extract loaded." }
        : issues.length
          ? { key: "text_codes", label: "Codes kept as text", status: "att", detail: `${issues.join("; ")}. If the source had 0305 or 0042T, the leading zero was lost when the file was saved. Ask for a fresh export with codes as text.` }
          : { key: "text_codes", label: "Codes kept as text", status: "done", detail: "No leading zeros lost in the CDM or claims extract." });
    }
    {
      // Every loaded file came through a committed import batch whose row count
      // and control totals matched the file (checked inside the commit).
      const loadedKinds: [IngestKind, number][] = ([["cdm", cdmRows], ["ru", ruRows], ["claims_extract", clRows], ["formulary", formRows], ["item_master", imRows], ["gl", glRows]] as [IngestKind, number][]).filter(([, c]) => c > 0);
      if (!controlsOn) {
        checks.push({ key: "load_controls", label: "Loads reconciled to the file", status: "not_checked", detail: "Not checked: import controls are not set up in the database yet." });
      } else if (!loadedKinds.length) {
        checks.push({ key: "load_controls", label: "Loads reconciled to the file", status: "not_checked", detail: "Not checked: no files loaded." });
      } else {
        const ok: string[] = [], bad: string[] = [];
        for (const [k, rowsNow] of loadedKinds) {
          const b = liveBatch.get(k);
          if (!b) { bad.push(`${KIND_LABEL[k]} was loaded before import controls (no fingerprint)`); continue; }
          if ((b.rows_loaded ?? -1) !== rowsNow) { bad.push(`${KIND_LABEL[k]} has ${n(rowsNow)} rows now but its upload loaded ${n(b.rows_loaded ?? 0)}`); continue; }
          ok.push(`${KIND_LABEL[k]} ${totalsPhrase(k, rowsNow, b.totals?.loaded)} (${shortHash(b.file_sha256)}; ${trailerPhrase(b.totals?.trailer)})`);
        }
        checks.push(bad.length
          ? { key: "load_controls", label: "Loads reconciled to the file", status: "att", detail: `${bad.join("; ")}.${ok.length ? ` Reconciled: ${ok.join("; ")}.` : ""}` }
          : { key: "load_controls", label: "Loads reconciled to the file", status: "done", detail: `Row counts and control totals matched the file at load: ${ok.join("; ")}.` });
      }
    }
    checks.push(formRows
      ? { key: "formulary_date", label: "Formulary is current", status: "not_checked", detail: "Not checked: the formulary file has no export date. Confirm with Pharmacy that it was exported after the data period ended." }
      : { key: "formulary_date", label: "Formulary is current", status: "not_checked", detail: "Not checked: no formulary loaded." });

    // ── Per-file notes ──
    const notes: Record<string, FileNote[]> = { cdm: [], ru: [], claims_extract: [], formulary: [], item_master: [], gl: [] };
    if (cdmNoRev) notes.cdm.push({ tone: "att", text: `${n(cdmNoRev)} lines have no revenue code.` });
    if (cdmDupes) notes.cdm.push({ tone: "att", text: `${n(cdmDupes)} charge codes appear more than once.` });
    if (cdmZero) notes.cdm.push({ tone: "att", text: `${n(cdmZero)} lines are priced at $0.` });
    if (ruNotInCdm) notes.ru.push({ tone: "att", text: `${n(ruNotInCdm)} R&U lines have a charge code that isn't in the CDM.` });
    if (clNoHcpcs) notes.claims_extract.push({ tone: "att", text: `${n(clNoHcpcs)} claim lines have no HCPCS code.` });
    if (clRows) notes.claims_extract.push({ tone: "neutral", text: "Patient identifiers were removed in the browser before upload." });

    return NextResponse.json({
      checks,
      notes,
      counts: { cdm: cdmRows, ru: ruRows, claims_extract: clRows, formulary: formRows, item_master: imRows, gl: glRows, claims_pro: proRows, claims_ip: ipRows, encounters: encRows, pbd_sites: siteRows, contracts: conRows, ccr: ccrRows },
      sample: sample.map((r) => ({ code: r.procedure_number, desc: r.charge_description, hcpcs: r.hcpcs_cpt_code, rev: r.revenue_code, price: r.gross_charge, dept: r.department })),
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
