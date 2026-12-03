import { NextResponse } from "next/server";
import { isMissingColumnError, isRuleValidated } from "@/lib/greg-model";
import { auditContext, loadAllFindings, loadRuleSources, selectFindingsPart2Safe } from "@/components/findings2/server";
import { assignedIds, editMetaFor } from "@/components/findings2/multi-analyst";
import {
  PAGE_SIZE, FULL_COLS, NOT_TIED, CDM_FIELD_SET, EMPTY_FILTERS, hasFindingFilter, isTied, matchFinding, safeTerm, tabOf,
  LINE_TAG_RE, type FindingFilters, type LightFinding,
} from "@/components/findings2/lib";

export const runtime = "nodejs";
export const maxDuration = 60;

// Findings page data. Body:
//   { auditId, mode: "lines" | "findings", page, onlyFlag, filters: FindingFilters,
//     sort?: { field, dir: "asc" | "desc" }, colFilters?: { [field]: text } }
// lines     one page of the uploaded CDM (50 per page) with each line's findings,
//           R&U units and gross, and whether it has a note.
// findings  one finding per row (Rapid tier, or the "Not tied to a CDM line" report).
export async function POST(request: Request) {
  try {
    const b = await request.json().catch(() => ({}));
    const ctx = await auditContext(b?.auditId);
    if ("error" in ctx) return NextResponse.json({ error: ctx.error }, { status: ctx.status });
    const { db, audit } = ctx;

    const filters: FindingFilters = { ...EMPTY_FILTERS, ...(b.filters || {}) };
    if (!Array.isArray(filters.keys)) filters.keys = [];
    const page = Math.max(1, Math.floor(Number(b.page) || 1));
    const mode = b.mode === "findings" ? "findings" : "lines";
    const q = safeTerm(filters.q || "");

    const all = await loadAllFindings(db, audit.id);
    if (all.missing) return NextResponse.json({ migrationMissing: true });
    if (all.error) return NextResponse.json({ error: all.error }, { status: 500 });

    // "Assigned to me": keep only the signed-in analyst's findings.
    if (filters.mine) {
      const mine = await assignedIds(db, audit.id, ctx.userId);
      if (!mine) return NextResponse.json({ error: "The Assigned to me filter needs supabase-multi-analyst-migration.sql. Run it in Supabase, then reload." }, { status: 409 });
      all.rows = all.rows.filter((f) => mine.has(f.id));
    }

    // "Not yet validated" (internal view): findings whose rule (or register ref) is
    // not validated in the Rule library, to check against the sample while
    // validating in batches. With an empty library nothing is validated yet.
    if (filters.unvalidated) {
      const src = await loadRuleSources(db, ctx.orgId);
      all.rows = all.rows.filter((f) => !isRuleValidated(f.rule_id, src as any));
    }

    // ── One finding per row ──
    if (mode === "findings") {
      const rapid = audit.tier === "rapid";
      const ql = q.toLowerCase();
      const rows = all.rows
        .filter((f) => (rapid ? true : !isTied(f)))
        .filter((f) => matchFinding(f, rapid ? filters : { ...filters, report: filters.report === NOT_TIED ? "All" : filters.report }))
        .filter((f) => !ql || [f.title, f.basis, f.rule_id, f.category, f.client_issue].some((v) => String(v || "").toLowerCase().includes(ql)))
        .sort((a, b2) => tabOf(a).localeCompare(tabOf(b2)) || (Number(b2.net_realizable) || 0) - (Number(a.net_realizable) || 0) || a.id.localeCompare(b2.id));
      const total = rows.length;
      const ids = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((f) => f.id);
      let full: any[] = [];
      if (ids.length) {
        const { data, error } = await selectFindingsPart2Safe(db, FULL_COLS, (qb) => qb.in("id", ids));
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        const byId = new Map((data || []).map((f: any) => [f.id, f]));
        full = ids.map((id) => byId.get(id)).filter(Boolean);
        const em = await editMetaFor(db, ids);
        full = full.map((f) => ({ ...f, ...(em.get(f.id) || {}) }));
      }
      return NextResponse.json({ mode, total, page, pageSize: PAGE_SIZE, findings: full });
    }

    // ── CDM lines ──
    const byLine = new Map<string, LightFinding[]>();
    for (const f of all.rows) {
      if (!f.charge_item_id) continue;
      if (!byLine.has(f.charge_item_id)) byLine.set(f.charge_item_id, []);
      byLine.get(f.charge_item_id)!.push(f);
    }
    const restricted = !!b.onlyFlag || hasFindingFilter(filters);
    const sortField: string | null = b.sort?.field && CDM_FIELD_SET.has(b.sort.field) ? b.sort.field : null;
    const asc = b.sort?.dir !== "desc";
    const colFilters: [string, string][] = Object.entries((b.colFilters || {}) as Record<string, string>)
      .filter(([k, v]) => CDM_FIELD_SET.has(k) && safeTerm(String(v || "")))
      .map(([k, v]) => [k, safeTerm(String(v))]);

    const applyFilters = (qb: any) => {
      if (q) qb = qb.or(`procedure_number.ilike.%${q}%,hcpcs_cpt_code.ilike.%${q}%,charge_description.ilike.%${q}%`);
      for (const [k, v] of colFilters) {
        if (k === "gross_charge" || k === "units_billed") {
          const n = Number(v.replace(/[$\s]/g, ""));
          if (Number.isFinite(n)) qb = qb.eq(k, n);
        } else qb = qb.ilike(k, `%${v}%`);
      }
      return qb;
    };

    let total = 0;
    let items: any[] = [];
    let hasSourceRow = true;

    if (restricted) {
      const ids = [...new Set(all.rows.filter((f) => f.charge_item_id && matchFinding(f, filters)).map((f) => f.charge_item_id as string))];
      const cand: any[] = [];
      const cols = (withSrc: boolean) => ["id", withSrc ? "source_row" : null, sortField].filter(Boolean).join(", ");
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        let { data, error } = await applyFilters(db.from("charge_items").select(cols(hasSourceRow)).eq("audit_id", audit.id).in("id", chunk));
        if (error && hasSourceRow && isMissingColumnError(error)) {
          hasSourceRow = false;
          ({ data, error } = await applyFilters(db.from("charge_items").select(cols(false)).eq("audit_id", audit.id).in("id", chunk)));
        }
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        cand.push(...(data || []));
      }
      const cmp = (x: any, y: any) => {
        if (sortField) {
          const a = x[sortField], c = y[sortField];
          if (a !== c) {
            if (a == null) return 1;
            if (c == null) return -1;
            const r = typeof a === "number" && typeof c === "number" ? a - c : String(a).localeCompare(String(c), undefined, { numeric: true });
            if (r) return asc ? r : -r;
          }
        }
        return (Number(x.source_row) || 0) - (Number(y.source_row) || 0) || String(x.id).localeCompare(String(y.id));
      };
      cand.sort(cmp);
      total = cand.length;
      const pageIds = cand.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((r) => r.id);
      if (pageIds.length) {
        const { data, error } = await db.from("charge_items").select("*").in("id", pageIds);
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        const byId = new Map((data || []).map((r: any) => [r.id, r]));
        items = pageIds.map((id) => byId.get(id)).filter(Boolean);
      }
    } else {
      const run = (orderSrc: boolean) => {
        let qb = applyFilters(db.from("charge_items").select("*", { count: "exact" }).eq("audit_id", audit.id));
        if (sortField) qb = qb.order(sortField, { ascending: asc, nullsFirst: false });
        if (orderSrc) qb = qb.order("source_row", { ascending: true, nullsFirst: false });
        return qb.order("id").range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1);
      };
      let { data, error, count } = await run(true);
      if (error && isMissingColumnError(error)) { hasSourceRow = false; ({ data, error, count } = await run(false)); }
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      items = data || [];
      total = count || 0;
    }

    // R&U for the page (by charge code).
    const codes = [...new Set(items.map((r) => String(r.procedure_number || "").trim()).filter(Boolean))];
    const ru = new Map<string, { units: number; gross: number }>();
    if (codes.length) {
      const { data } = await db.from("charge_usage").select("charge_code, units, gross").eq("audit_id", audit.id).in("charge_code", codes);
      for (const u of (data || []) as any[]) {
        const k = String(u.charge_code || "").trim();
        const cur = ru.get(k) || { units: 0, gross: 0 };
        cur.units += Number(u.units) || 0;
        cur.gross += Number(u.gross) || 0;
        ru.set(k, cur);
      }
    }

    // Lines with a note.
    const noted = new Set<string>();
    {
      const { data } = await db.from("engagement_events").select("detail").eq("audit_id", audit.id).eq("action", "note").limit(5000);
      for (const e of (data || []) as any[]) for (const m of String(e.detail || "").matchAll(LINE_TAG_RE)) noted.add(m[1]);
    }

    const rows = items.map((it) => {
      const code = String(it.procedure_number || "").trim();
      const u = ru.get(code);
      return {
        item: it,
        findings: byLine.get(it.id) || [],
        ruUnits: u ? u.units : null,
        ruGross: u ? u.gross : null,
        hasNote: noted.has(it.id),
      };
    });
    return NextResponse.json({ mode, total, page, pageSize: PAGE_SIZE, rows, hasSourceRow });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Something went wrong" }, { status: 500 });
  }
}
