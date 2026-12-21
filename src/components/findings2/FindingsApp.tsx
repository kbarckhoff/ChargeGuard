"use client";

import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, MoreVertical, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ASK_LEVELS, CLIENT_STATUSES, EMPTY_FILTERS, EXCLUDE_REASONS, LEVEL_FILTERS, NOT_TIED, OPEN_STATUSES, PAGE_SIZE,
  STATUS_FILTER_LABEL, XCOLS, cellValue, fmt$, fmtPrice, hasFindingFilter, lineStatus, moneyLabel, normStatus, refOf, regOf, tabOf,
  type CdmColumn, type ColumnsSource, type FindingFilters, type FindingType, type FullFinding, type LightFinding, type RuleSourceInfo,
} from "./lib";
import { Chk, F2Styles, Field, Ico, StatusChip, Toast } from "./ui";
import { FindingDrawer, postUpdate } from "./FindingDrawer";

export interface FindingsMeta {
  auditId: string;
  userId: string;
  tier: "cdm_review" | "rapid" | "full" | "remediation";
  tierName: string;
  locked: boolean;
  totalLines: number;
  totalFindings: number;
  /** Findings held internal (internal-only rules and rules not validated yet): counted in the total, never sent to the client. */
  internalOnlyCount?: number;
  notTiedCount: number;
  columns: CdmColumn[];
  columnsSource: ColumnsSource;
  fileColumns: number | null;
  fileName?: string | null;
  tabCounts: Record<string, number>;
  sections: [string, [string, number][]][];
  findingTypes: FindingType[];
  ruleSources: Record<string, RuleSourceInfo>;
  rates: Record<string, number> | null;
  hasEarlier: boolean;
  departments: string[];
  initialReport: string | null;
  initialKeys?: string[];
  /** Initial search (e.g. a charge code from the Summary changes view). */
  initialQ?: string | null;
}

interface LineRow { item: Record<string, any>; findings: LightFinding[]; ruUnits: number | null; ruGross: number | null; hasNote: boolean }
interface ListData { mode: "lines" | "findings"; total: number; page: number; rows?: LineRow[]; findings?: FullFinding[] }
interface Act { at: string | null; what: string; detail: string; who?: string | null }
interface LineDetail {
  item: Record<string, any>; findings: FullFinding[]; ruUnits: number | null; ruGross: number | null;
  activity: Act[]; notes: Act[]; earlier: { hasEarlier: boolean; rows: { at: string | null; engagement: string; what: string; status: string }[] };
}
interface SavedView {
  name: string; filters: FindingFilters; onlyFlag: boolean; hidden: string[]; extra: string[];
  sort: { field: string; dir: "asc" | "desc" } | null; colFilters: Record<string, string>;
}

const fmtDate = (s: string | null | undefined) => {
  if (!s) return "";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US");
};
const fmtNum = (n: number | null | undefined) => (n == null ? "" : Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const RESOLVED = ["done", "excluded", "internal_only"];
const LOCK_REASON = "This engagement is completed and locked, so findings are read-only.";

async function postJson<T>(url: string, body: any): Promise<T & { error?: string; migrationMissing?: boolean }> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok && !j.error) j.error = `Request failed (${res.status})`;
  return j;
}

export function FindingsApp({ meta }: { meta: FindingsMeta }) {
  const validReport = (r: string | null) => !!r && (r === NOT_TIED || meta.sections.some(([, tabs]) => tabs.some(([t]) => t === r)));
  const [filters, setFilters] = useState<FindingFilters>({ ...EMPTY_FILTERS, report: validReport(meta.initialReport) ? meta.initialReport! : meta.totalLines === 0 && meta.notTiedCount > 0 ? NOT_TIED : "All", keys: meta.initialKeys || [], q: meta.initialQ || "" });
  const [qInput, setQInput] = useState(meta.initialQ || "");
  const [onlyFlag, setOnlyFlag] = useState(true);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<SavedView["sort"]>(null);
  const [colFilters, setColFilters] = useState<Record<string, string>>({});
  const [hidden, setHidden] = useState<string[]>([]);
  const [extra, setExtra] = useState<string[]>([]);
  const [colMenu, setColMenu] = useState<string | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [lineSel, setLineSel] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<{ finding: FullFinding; line: Record<string, any> | null } | null>(null);
  const [data, setData] = useState<ListData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [migrationMissing, setMigrationMissing] = useState(false);
  const [tick, setTick] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [fOpen, setFOpen] = useState(false);
  const [fSearch, setFSearch] = useState("");
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewSel, setViewSel] = useState("");
  const [detail, setDetail] = useState<LineDetail | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [btab, setBtab] = useState<"find" | "det" | "hist">("find");
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState("");
  const [bulkForm, setBulkForm] = useState<"" | "ex" | "ask">("");
  const [bulkReason, setBulkReason] = useState("");
  const [bulkNote, setBulkNote] = useState("");
  const [bulkLevel, setBulkLevel] = useState("");
  const [bulkAnswerer, setBulkAnswerer] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  // View toggle: the CDM line by line, or one row per finding with its CDM lines below.
  const [viewBy, setViewBy] = useState<"line" | "finding">("line");
  const [typeSel, setTypeSel] = useState<string | null>(null);
  const [tPage, setTPage] = useState(1);
  const [tData, setTData] = useState<ListData | null>(null);
  const [tLoading, setTLoading] = useState(false);
  const tSeq = useRef(0);

  const byFinding = filters.report === NOT_TIED;
  // A new report clears the selected finding so the lower pane never shows a finding from the last report.
  useEffect(() => { setTypeSel(null); setTData(null); setTPage(1); }, [filters.report]);
  const viewsKey = `converge.findings.views.${meta.userId}`;

  const flash = useCallback((m: string) => { setToast(m); window.setTimeout(() => setToast((t) => (t === m ? null : t)), 3200); }, []);

  // Saved views (per user, this browser).
  useEffect(() => {
    try { const raw = window.localStorage.getItem(viewsKey); if (raw) setViews(JSON.parse(raw) || []); } catch { /* ignore */ }
  }, [viewsKey]);
  const persistViews = (v: SavedView[]) => { setViews(v); try { window.localStorage.setItem(viewsKey, JSON.stringify(v)); } catch { /* ignore */ } };

  // Debounced search box.
  useEffect(() => {
    const t = window.setTimeout(() => {
      setFilters((f) => (f.q === qInput ? f : { ...f, q: qInput }));
      setPage(1);
    }, 350);
    return () => window.clearTimeout(t);
  }, [qInput]);

  const changeFilters = (patch: Partial<FindingFilters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1); setSel([]); setViewSel("");
  };

  // Load the current page.
  const queryKey = JSON.stringify({ filters, onlyFlag, sort, colFilters, page, byFinding });
  useEffect(() => {
    const my = ++seq.current;
    setLoading(true); setError(null);
    postJson<ListData>("/api/findings2/list", {
      auditId: meta.auditId, mode: byFinding ? "findings" : "lines", page, onlyFlag, filters, sort, colFilters,
    }).then((j) => {
      if (my !== seq.current) return;
      setLoading(false);
      if (j.migrationMissing) { setMigrationMissing(true); return; }
      if (j.error) { setError(j.error); return; }
      setData(j);
    }).catch((e) => { if (my === seq.current) { setLoading(false); setError(e?.message || "Could not load"); } });
  }, [queryKey, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load the selected line (bottom pane).
  useEffect(() => {
    if (!lineSel || byFinding) { setDetail(null); return; }
    let live = true;
    setDetailErr(null);
    postJson<LineDetail>("/api/findings2/line", { auditId: meta.auditId, chargeItemId: lineSel }).then((j) => {
      if (!live) return;
      if (j.error) { setDetailErr(j.error); return; }
      if (j.migrationMissing) { setMigrationMissing(true); return; }
      setDetail(j);
    }).catch((e) => live && setDetailErr(e?.message || "Could not load the line"));
    return () => { live = false; };
  }, [lineSel, tick, byFinding, meta.auditId]);

  // By finding: the CDM lines (or, for findings not tied to a line, the findings) with the selected finding.
  const selType = meta.findingTypes.find((t) => t.key === typeSel) || null;
  useEffect(() => {
    if (viewBy !== "finding" || !typeSel) { setTData(null); return; }
    const my = ++tSeq.current;
    setTLoading(true);
    const tied = selType ? selType.tied : true;
    postJson<ListData>("/api/findings2/list", {
      auditId: meta.auditId, mode: tied ? "lines" : "findings", page: tPage, onlyFlag: true,
      filters: { ...filters, report: tied ? "All" : NOT_TIED, keys: [typeSel], q: "" }, sort: null, colFilters: {},
    }).then((j) => { if (my !== tSeq.current) return; setTLoading(false); if (!j.error) setTData(j); })
      .catch(() => { if (my === tSeq.current) setTLoading(false); });
  }, [viewBy, typeSel, tPage, tick, JSON.stringify({ s: filters.status, d: filters.dept, l: filters.level, u: filters.unvalidated })]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Open the drawer for the selected finding on one CDM line. */
  const openOnLine = async (itemId: string) => {
    const j = await postJson<LineDetail>("/api/findings2/line", { auditId: meta.auditId, chargeItemId: itemId });
    if (j.error) { flash(j.error); return; }
    const f = j.findings.find((x) => `${x.rule_id || ""}::${x.category || ""}` === typeSel) || j.findings[0];
    if (f) setDrawer({ finding: f, line: j.item });
  };

  // A new finding type: drop the previous type's rows until its own load returns.
  useEffect(() => { setTData(null); }, [typeSel]);

  // Keep an open drawer in sync with refreshed data (the line grid, the findings list, or the By finding pane).
  useEffect(() => {
    if (!drawer) return;
    const id = drawer.finding.id;
    let fresh = drawer.line ? detail?.findings.find((f) => f.id === id) : data?.findings?.find((f) => f.id === id);
    let line = drawer.line ? detail?.item || drawer.line : null;
    if (!fresh && tData && !drawer.line) fresh = (tData.findings || []).find((f) => f.id === id);
    if (!fresh && tData && drawer.line && viewBy === "finding") {
      // Opened from the By finding pane: reload that line so the drawer shows the saved change.
      const itemId = String((drawer.line as any).id || "");
      if (itemId) postJson<LineDetail>("/api/findings2/line", { auditId: meta.auditId, chargeItemId: itemId }).then((j) => {
        const f = j?.findings?.find((x) => x.id === id);
        if (f) setDrawer((d) => (d && d.finding.id === id ? { finding: f, line: j.item } : d));
      }).catch(() => null);
      return;
    }
    if (fresh && fresh !== drawer.finding) setDrawer({ finding: fresh, line });
  }, [detail, data, tData]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => setTick((t) => t + 1);
  const onChanged = (msg: string) => { flash(msg); refresh(); };

  const total = data?.total || 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // ── Filter pane ──
  const typeItems = useMemo(() => meta.findingTypes.filter((t) =>
    filters.report === "All" ? true : filters.report === NOT_TIED ? (t.untied ?? (t.tied ? 0 : t.count)) > 0 : t.tab === filters.report), [meta.findingTypes, filters.report]);
  const typeShown = typeItems.filter((t) => !fSearch || `${t.label} ${t.tab} ${t.ref}`.toLowerCase().includes(fSearch.toLowerCase()));
  const allTypes = !filters.keys.length;
  const toggleType = (k: string) => {
    const cur = filters.keys;
    if (!cur.length) changeFilters({ keys: [k] });
    else changeFilters({ keys: cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k] });
  };

  const applyView = (name: string) => {
    setViewSel(name);
    const v = views.find((x) => x.name === name);
    if (!v) return;
    setFilters({ ...EMPTY_FILTERS, ...v.filters }); setQInput(v.filters.q || "");
    setOnlyFlag(v.onlyFlag); setHidden(v.hidden || []); setExtra(v.extra || []); setSort(v.sort || null); setColFilters(v.colFilters || {});
    setPage(1); setSel([]);
  };
  const saveView = () => {
    const name = (window.prompt("Name this view", viewSel || "") || "").trim();
    if (!name) return;
    const v: SavedView = { name, filters: { ...filters, q: qInput }, onlyFlag, hidden, extra, sort, colFilters };
    persistViews([...views.filter((x) => x.name !== name), v]);
    setViewSel(name);
    flash("View saved");
  };
  const deleteView = () => {
    if (!viewSel) return;
    persistViews(views.filter((x) => x.name !== viewSel));
    setViewSel("");
  };
  const clearAll = () => {
    setFilters({ ...EMPTY_FILTERS }); setQInput(""); setOnlyFlag(true); setSort(null); setColFilters({});
    setPage(1); setSel([]); setViewSel(""); setDrawer(null);
  };

  const filterPane = (
    <div className="w-[264px] flex-none bg-white border-r border-[#E5E9F0] flex flex-col min-h-0">
      <div className="px-4 pt-3.5 pb-2.5 flex items-center gap-2">
        <div className="text-[15px] font-semibold text-[#0F172A]">Filters</div>
        <div className="flex-1" />
        <button className="text-[11px] text-[#197FF9]" onClick={clearAll}>Clear</button>
      </div>
      <div className="px-4 pb-4 pt-1 flex flex-col gap-3.5 overflow-auto flex-1">
        <Field label="Saved view" hint={viewSel ? <button className="text-[#197FF9]" onClick={deleteView}>Delete this view</button> : undefined}>
          <select className="f2input" value={viewSel} onChange={(e) => applyView(e.target.value)}>
            <option value="">{views.length ? "Select a saved view" : "No saved views yet"}</option>
            {views.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
          </select>
        </Field>

        <Field label="Report" hint={<>The internal report tabs, same as the export. <a className="text-[#197FF9]" href="/rules">Rules and reasoning</a></>}>
          <select className="f2input" value={filters.report} onChange={(e) => { changeFilters({ report: e.target.value, keys: [] }); setDrawer(null); setLineSel(null); }}>
            <option value="All">All reports ({meta.totalFindings.toLocaleString()})</option>
            {meta.sections.map(([sec, tabs]) => (
              <optgroup key={sec} label={sec}>
                {tabs.map(([t, n]) => <option key={t} value={t} disabled={!n && t !== filters.report}>{t} ({n.toLocaleString()})</option>)}
              </optgroup>
            ))}
          </select>
        </Field>

        <Field label="Findings" hint="Show only lines with these findings.">
          <button className="f2input text-left" onClick={() => setFOpen(!fOpen)}>
            {allTypes ? `All findings (${typeItems.length})` : `${filters.keys.length} selected`}
          </button>
          {fOpen ? (
            <div className="border border-[#CBD5E1] rounded-md mt-1.5 bg-white">
              <div className="p-1.5"><input className="f2input !py-1 !text-[12px]" placeholder="Search findings" value={fSearch} onChange={(e) => setFSearch(e.target.value)} /></div>
              <div className="flex gap-2 items-center px-2 py-1.5 cursor-pointer font-semibold border-b border-[#E5E9F0] text-[12px]" onClick={() => changeFilters({ keys: [] })}>
                <Chk on={allTypes} label="Select all" />Select all
              </div>
              <div className="max-h-[260px] overflow-auto">
                {typeShown.length ? typeShown.map((t) => (
                  <div key={t.key} className="flex gap-2 items-start px-2 py-1.5 cursor-pointer text-[12px] hover:bg-[#F8FAFC]" onClick={() => toggleType(t.key)}>
                    <span className="mt-[1px]"><Chk on={allTypes || filters.keys.includes(t.key)} label={t.label} /></span>
                    <div className="min-w-0">
                      <div className="text-[#1E293B]">{t.label} <span className="text-[#64748B]">({t.count})</span></div>
                      <div className="text-[11px] text-[#64748B]">{t.tab} · rule {t.ref || "unmapped"}</div>
                    </div>
                  </div>
                )) : <div className="px-2 py-2 text-[11px] text-[#64748B]">No findings match.</div>}
              </div>
              <div className="flex gap-2 p-1.5 border-t border-[#E5E9F0]">
                <button className="f2btn s sm flex-1" onClick={() => changeFilters({ keys: [] })}>Clear</button>
                <button className="f2btn p sm flex-1" onClick={() => setFOpen(false)}>Done</button>
              </div>
            </div>
          ) : null}
        </Field>

        <Field label="Status">
          <select className="f2input" value={filters.status} onChange={(e) => changeFilters({ status: e.target.value })}>
            <option value="">All statuses</option>
            {CLIENT_STATUSES.map((s) => <option key={s} value={s}>{STATUS_FILTER_LABEL[s]}</option>)}
          </select>
        </Field>
        <Field label="Owning department">
          <select className="f2input" value={filters.dept} onChange={(e) => changeFilters({ dept: e.target.value })}>
            <option value="">All departments</option>
            {meta.departments.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </Field>
        <Field label="Level">
          <select className="f2input" value={filters.level} onChange={(e) => changeFilters({ level: e.target.value })}>
            <option value="">All</option>
            {LEVEL_FILTERS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
          </select>
        </Field>
        <Field label="Validation" hint="Internal view. Findings from rules not yet validated in the Rule library stay out of every client output.">
          <label className="flex gap-2 items-center text-[12px] text-[#1E293B] cursor-pointer" onClick={() => changeFilters({ unvalidated: !filters.unvalidated })}>
            <span className={`f2toggle ${filters.unvalidated ? "on" : ""}`} />Not yet validated
          </label>
        </Field>
        <Field label="Search">
          <input className="f2input" placeholder={byFinding ? "Code, rule, finding" : "Code, charge #, description"} value={qInput} onChange={(e) => setQInput(e.target.value)} />
        </Field>
        <div className="flex gap-2"><button className="f2btn s sm flex-1" onClick={saveView}>Save view</button></div>
      </div>
    </div>
  );

  // ── Spreadsheet ──
  const visCols = meta.columns.filter((c) => !hidden.includes(c.key));
  const xCols = XCOLS.filter((c) => extra.includes(c.key));
  const rows = data?.mode === "lines" ? data.rows || [] : [];
  const pageIds = byFinding ? (data?.findings || []).map((f) => f.id) : rows.map((r) => r.item.id as string);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => sel.includes(id));
  const someOnPage = pageIds.some((id) => sel.includes(id));
  const togglePage = () => setSel(allOnPage ? sel.filter((id) => !pageIds.includes(id)) : [...new Set([...sel, ...pageIds])]);
  const toggleSel = (id: string) => setSel(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);

  const head = (k: string, label: string, right: boolean, col?: CdmColumn) => {
    const sorted = col?.field && sort?.field === col.field;
    const filtered = col?.field && colFilters[col.field];
    return (
      <th key={k} className={`relative ${right ? "r" : ""}`}>
        <span className={col ? "mono" : ""}>{label}</span>
        {sorted ? <span className="text-[#197FF9] ml-1">{sort!.dir === "asc" ? "↑" : "↓"}</span> : null}
        {filtered ? <span className="text-[#197FF9] ml-1" title={`Filtered: ${filtered}`}>●</span> : null}
        <span className="cm" onClick={(e) => { e.stopPropagation(); setColMenu(colMenu === k ? null : k); }}><MoreVertical size={13} strokeWidth={1.75} aria-hidden /></span>
        {colMenu === k ? (
          <ColMenu col={col} columns={meta.columns} hidden={hidden} extra={extra} sort={sort} colFilters={colFilters}
            setHidden={setHidden} setExtra={setExtra}
            onSort={(sv) => { setSort(sv); setPage(1); setColMenu(null); }}
            onFilter={(field, txt) => { const next = { ...colFilters }; if (txt.trim()) next[field] = txt.trim(); else delete next[field]; setColFilters(next); setPage(1); }}
            onReset={() => { setHidden([]); setExtra([]); setSort(null); setColFilters({}); setPage(1); setColMenu(null); }}
            onClose={() => setColMenu(null)} />
        ) : null}
      </th>
    );
  };

  const xcell = (r: LineRow, k: string) => {
    const g = r.findings;
    switch (k) {
      case "units": return <td key={k} className="r num">{fmtNum(r.ruUnits)}</td>;
      case "grossc": {
        const gross = r.ruGross != null && r.ruGross > 0 ? r.ruGross : r.ruUnits != null && r.item.gross_charge != null ? r.ruUnits * Number(r.item.gross_charge) : null;
        return <td key={k} className="r num">{gross != null ? fmt$(gross) : ""}</td>;
      }
      case "action": return <td key={k} title={g.map((x) => x.client_change).filter(Boolean).join("; ")}>{g[0]?.client_change || ""}</td>;
      case "issues": return <td key={k} title={g.map((x) => x.client_issue || x.title).join("; ")}>{g.length ? <>{g[0].client_issue || g[0].title}{g.length > 1 ? <span className="text-[11px] text-[#64748B]"> +{g.length - 1}</span> : null}</> : ""}</td>;
      case "owner": return <td key={k}>{[...new Set(g.map((x) => x.owner_dept).filter(Boolean))].join(", ")}</td>;
      case "net": {
        const live = g.filter((x) => !["excluded", "internal_only"].includes(normStatus(x.client_status)));
        const sum = live.reduce((s, x) => s + (x.level === "$" ? Number(x.net_realizable) || 0 : 0), 0);
        return <td key={k} className="r num">{sum > 0 ? fmt$(sum) : g.length ? moneyLabel(g[0]) : ""}</td>;
      }
      case "status": { const s = lineStatus(g); return <td key={k}>{s ? <StatusChip status={s} /> : ""}</td>; }
      default: return <td key={k} />;
    }
  };

  const iconCell = (r: LineRow) => {
    const g = r.findings;
    const sts = g.map((x) => normStatus(x.client_status));
    const resolved = g.length > 0 && sts.every((s) => RESOLVED.includes(s)) && sts.some((s) => s !== "internal_only");
    const internal = sts.includes("internal_only");
    // Three fixed slots (finding, note, internal) so icons line up on every row.
    // The finding count lives in the Issues column ("+N") and the bottom pane.
    const n = g.length;
    return (
      <td>
        <span className="f2icons">
          <span className="slot" title={n ? `${n} finding${n > 1 ? "s" : ""}${resolved ? ", all resolved" : ""}` : undefined}>{n ? (resolved ? Ico.check : Ico.flag) : null}</span>
          <span className="slot" title={r.hasNote ? "Has a note" : undefined}>{r.hasNote ? Ico.note : null}</span>
          <span className="slot" title={internal ? "Has internal-only findings" : undefined}>{internal ? Ico.lock : null}</span>
        </span>
      </td>
    );
  };

  const pager = (unit: string) => {
    const from = total ? (page - 1) * PAGE_SIZE + 1 : 0;
    const to = Math.min(total, page * PAGE_SIZE);
    return (
      <div className="f2pager flex items-center gap-2 px-3 py-1.5 border-t border-[#CBD5E1] bg-white text-[12px] text-[#475569] flex-none">
        <button className="nav" title="First page" disabled={page <= 1} onClick={() => setPage(1)}><ChevronsLeft size={14} strokeWidth={1.75} aria-hidden /></button>
        <button className="nav" title="Previous page" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={14} strokeWidth={1.75} aria-hidden /></button>
        <span>Page</span>
        <PageBox page={page} pages={pages} onGo={setPage} />
        <span>of {pages.toLocaleString()}</span>
        <button className="nav" title="Next page" disabled={page >= pages} onClick={() => setPage(page + 1)}><ChevronRight size={14} strokeWidth={1.75} aria-hidden /></button>
        <button className="nav" title="Last page" disabled={page >= pages} onClick={() => setPage(pages)}><ChevronsRight size={14} strokeWidth={1.75} aria-hidden /></button>
        <span className="ml-1.5">{from.toLocaleString()} to {to.toLocaleString()} of {total.toLocaleString()} {unit}</span>
        {loading ? <span className="text-[11px] text-[#64748B]">Loading…</span> : null}
        <div className="flex-1" />
        <button className="f2btn s sm" onClick={refresh}>⟳ Refresh</button>
      </div>
    );
  };

  const restricted = onlyFlag || hasFindingFilter(filters);
  const linesGrid = (
    <>
      <div className="flex items-center gap-2.5 px-3 py-1.5 bg-white border-b border-[#CBD5E1] flex-none flex-wrap">
        <span className="text-[11px] text-[#64748B]">Line items selected: {sel.length}</span>
        {sel.length ? <button className="text-[11px] text-[#197FF9]" onClick={() => setSel([])}>Clear</button> : null}
        {filters.keys.length ? <span className="f2tag">Findings: {filters.keys.length} selected <button onClick={() => changeFilters({ keys: [] })} aria-label="Clear findings filter"><X size={12} strokeWidth={1.75} aria-hidden /></button></span> : null}
        {filters.unvalidated ? <span className="f2tag">Not yet validated <button onClick={() => changeFilters({ unvalidated: false })} aria-label="Clear the not yet validated filter"><X size={12} strokeWidth={1.75} aria-hidden /></button></span> : null}
        {Object.keys(colFilters).length ? <span className="f2tag">Column filters: {Object.keys(colFilters).length} <button onClick={() => { setColFilters({}); setPage(1); }} aria-label="Clear column filters"><X size={12} strokeWidth={1.75} aria-hidden /></button></span> : null}
        <div className="flex-1" />
        <label className="text-[11px] text-[#64748B] flex gap-1.5 items-center cursor-pointer" onClick={() => { setOnlyFlag(!onlyFlag); setPage(1); }}>
          <span className={`f2toggle ${onlyFlag ? "on" : ""}`} />Only lines with findings
        </label>
        <span className="text-[11px] text-[#64748B] flex gap-1.5 items-center">{Ico.flag} findings {Ico.note} note {Ico.check} resolved {Ico.lock} internal only</span>
      </div>
      <div className="overflow-auto flex-1 min-h-0 bg-white" onClick={() => colMenu && setColMenu(null)}>
        {meta.totalLines === 0 ? (
          <div className="p-6 text-[13px] text-[#475569]">No CDM lines are loaded for this engagement. Load the CDM in Setup, then run the analysis.</div>
        ) : (
          <table className="f2ss" style={{ minWidth: Math.max(900, 120 + (visCols.length + xCols.length) * 120) }}>
            <thead>
              <tr>
                <th style={{ width: 28 }}><Chk on={allOnPage} part={!allOnPage && someOnPage} onClick={togglePage} label="Select all lines on this page" /></th>
                <th style={{ width: 74 }}><span className="f2icons"><span className="slot" title="Findings">{Ico.flag}</span><span className="slot" title="Note">{Ico.note}</span><span className="slot" title="Internal only">{Ico.lock}</span></span></th>
                {visCols.map((c) => head(c.key, c.label, c.kind === "r", c))}
                {xCols.map((c) => head(`x:${c.key}`, c.label, !!c.r))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const id = r.item.id as string;
                return (
                  <tr key={id} className={lineSel === id ? "sel" : ""} onClick={() => { setLineSel(id); setDrawer(null); setBtab("find"); setNoteOpen(false); }}>
                    <td onClick={(e) => { e.stopPropagation(); toggleSel(id); }}><Chk on={sel.includes(id)} label="Select line" /></td>
                    {iconCell(r)}
                    {visCols.map((c) => (
                      <td key={c.key} className={c.kind === "r" ? "r num" : c.kind ? "mono" : ""} style={c.kind === "code" ? { color: "#197FF9" } : undefined} title={cellValue(r.item, c)}>
                        {cellValue(r.item, c)}
                      </td>
                    ))}
                    {xCols.map((c) => xcell(r, c.key))}
                  </tr>
                );
              })}
              {!rows.length && !loading ? (
                <tr><td colSpan={2 + visCols.length + xCols.length} className="!text-[#64748B] !cursor-default">
                  {restricted ? "No lines match these filters." : "No lines match."}
                </td></tr>
              ) : null}
            </tbody>
          </table>
        )}
      </div>
      {pager(restricted ? "lines with findings" : "lines")}
    </>
  );

  // ── One finding per row (Rapid tier, Not tied to a CDM line) ──
  const findingsTable = (
    <>
      <div className="flex items-center gap-2.5 px-3 py-1.5 bg-white border-b border-[#CBD5E1] flex-none">
        <span className="text-[11px] text-[#64748B]">
          These findings come from a rate or a payer pattern, so there&apos;s no single CDM line to show them on.
        </span>
        <div className="flex-1" />
        <button className="text-[11px] text-[#197FF9]" onClick={() => changeFilters({ report: "All", keys: [] })}>Back to the CDM ›</button>
        <span className="text-[11px] text-[#64748B]">{total.toLocaleString()} findings</span>
      </div>
      <div className="overflow-auto flex-1 min-h-0 bg-white">
        <table className="f2ss" style={{ minWidth: 1000 }}>
          <thead>
            <tr>
              <th style={{ width: 28 }}><Chk on={allOnPage} part={!allOnPage && someOnPage} onClick={togglePage} label="Select all findings on this page" /></th>
              <th>Finding</th><th>Report</th><th>Rule</th><th>Basis</th><th>Owner</th><th className="r">Net</th><th>Status</th>
            </tr>
          </thead>
          <tbody>
            {(data?.mode === "findings" ? data.findings || [] : []).map((f) => (
              <tr key={f.id} className={drawer?.finding.id === f.id ? "sel" : ""} onClick={() => setDrawer({ finding: f, line: null })}>
                <td onClick={(e) => { e.stopPropagation(); toggleSel(f.id); }}><Chk on={sel.includes(f.id)} label="Select finding" /></td>
                <td style={{ fontWeight: 600, color: "#0F172A" }} title={f.title || ""}>{f.title || f.client_issue}</td>
                <td>{tabOf(f)}</td>
                <td className="mono">{regOf(f)}</td>
                <td title={f.basis || ""}>{f.basis}</td>
                <td>{f.owner_dept}</td>
                <td className="r num">{moneyLabel(f)}</td>
                <td><StatusChip status={f.client_status} /></td>
              </tr>
            ))}
            {!(data?.findings || []).length && !loading ? <tr><td colSpan={8} className="!text-[#64748B] !cursor-default">No findings match these filters.</td></tr> : null}
          </tbody>
        </table>
      </div>
      {pager("findings")}
    </>
  );

  // ── By finding: one row per finding, its CDM lines below ──
  const ql = qInput.trim().toLowerCase();
  const typeRows = typeItems
    .filter((t) => !filters.keys.length || filters.keys.includes(t.key))
    .filter((t) => !filters.dept || t.owner === filters.dept || t.owner === "Several")
    .filter((t) => !ql || `${t.label} ${t.tab} ${t.ref}`.toLowerCase().includes(ql))
    .slice().sort((a, b) => (b.net || 0) - (a.net || 0) || b.count - a.count);
  const tTotal = tData?.total || 0;
  const tPages = Math.max(1, Math.ceil(tTotal / PAGE_SIZE));
  const byTypeView = (
    <>
      <div className="flex items-center gap-2.5 px-3 py-1.5 bg-white border-b border-[#CBD5E1] flex-none">
        <span className="text-[11px] text-[#64748B]">Each row is one finding. Click it to see every CDM line that has it.</span>
        <div className="flex-1" />
        <span className="text-[11px] text-[#64748B]">{typeRows.length.toLocaleString()} finding{typeRows.length === 1 ? "" : "s"}</span>
      </div>
      <div className="overflow-auto flex-1 min-h-0 bg-white">
        <table className="f2ss" style={{ minWidth: 900 }}>
          <thead>
            <tr><th>Finding</th><th>Report</th><th>Rule</th><th>Owner</th><th className="r">CDM lines</th><th className="r">Open</th><th className="r">Net</th></tr>
          </thead>
          <tbody>
            {typeRows.map((t) => (
              <tr key={t.key} className={typeSel === t.key ? "sel" : ""} onClick={() => { setTypeSel(t.key); setTPage(1); setDrawer(null); }}>
                <td style={{ fontWeight: 600, color: "#0F172A" }} title={t.label}>{t.label}</td>
                <td>{t.tied || (t.tab && t.tab !== NOT_TIED) ? t.tab : NOT_TIED}</td>
                <td className="mono">{t.ref}</td>
                <td>{t.owner || ""}</td>
                <td className="r num">{t.tied ? (t.lines ?? t.count).toLocaleString() : ""}</td>
                <td className="r num">{(t.open ?? 0).toLocaleString()}</td>
                <td className="r num">{t.net ? fmt$(t.net) : ""}</td>
              </tr>
            ))}
            {!typeRows.length ? <tr><td colSpan={7} className="!text-[#64748B] !cursor-default">No findings match these filters.</td></tr> : null}
          </tbody>
        </table>
      </div>
      <div className="flex-none h-[280px] border-t-2 border-[#CBD5E1] bg-white flex flex-col">
        <div className="flex items-center gap-2.5 px-3 py-1.5 bg-[#E9EDF2] font-semibold text-[#0F172A] text-[12px]">
          {selType ? <>{selType.label}<span className="font-normal text-[#64748B]">{selType.tied ? `${tTotal.toLocaleString()} CDM line${tTotal === 1 ? "" : "s"} with this finding${selType.untied ? `, plus ${selType.untied.toLocaleString()} not tied to a line` : ""}` : `${tTotal.toLocaleString()} finding${tTotal === 1 ? "" : "s"}, not tied to a CDM line`}</span></> : "Select a finding"}
          <div className="flex-1" />
          {selType && tPages > 1 ? (
            <span className="font-normal text-[11px] text-[#475569] flex items-center gap-1.5">
              <button className="nav" disabled={tPage <= 1} onClick={() => setTPage(tPage - 1)} aria-label="Previous page"><ChevronLeft size={14} strokeWidth={1.75} aria-hidden /></button>
              Page {tPage} of {tPages}
              <button className="nav" disabled={tPage >= tPages} onClick={() => setTPage(tPage + 1)} aria-label="Next page"><ChevronRight size={14} strokeWidth={1.75} aria-hidden /></button>
            </span>
          ) : null}
        </div>
        {!selType ? <div className="p-4 text-[11px] text-[#64748B]">Click a finding above to list the CDM lines that have it. Click a line to open the finding.</div> : (
          <div className="overflow-auto flex-1 min-h-0">
            {tLoading && !tData ? <div className="p-4 text-[11px] text-[#64748B]">Loading…</div> : selType.tied ? (
              <table className="f2ss" style={{ minWidth: Math.max(900, 300 + (visCols.length + xCols.length) * 120) }}>
                <thead><tr>
                  <th style={{ width: 74 }}><span className="f2icons"><span className="slot" title="Findings">{Ico.flag}</span><span className="slot" title="Note">{Ico.note}</span><span className="slot" title="Internal only">{Ico.lock}</span></span></th>
                  <th>Status</th><th className="r">Net</th>
                  {visCols.map((c) => <th key={c.key} className={c.kind === "r" ? "r" : ""}>{c.label}</th>)}
                  {xCols.map((c) => <th key={`x:${c.key}`} className={c.r ? "r" : ""}>{c.label}</th>)}
                </tr></thead>
                <tbody>
                  {(tData?.mode === "lines" ? tData.rows || [] : []).map((r) => {
                    const f = r.findings.find((x) => `${x.rule_id || ""}::${x.category || ""}` === typeSel);
                    return (
                      <tr key={r.item.id as string} onClick={() => openOnLine(r.item.id as string)}>
                        {iconCell(r)}
                        <td>{f ? <StatusChip status={f.client_status} /> : null}</td>
                        <td className="r num">{f ? moneyLabel(f as any) : ""}</td>
                        {visCols.map((c) => <td key={c.key} className={c.kind === "r" ? "r num" : c.kind ? "mono" : ""} style={c.kind === "code" ? { color: "#197FF9" } : undefined} title={cellValue(r.item, c)}>{cellValue(r.item, c)}</td>)}
                        {xCols.map((c) => xcell(r, c.key))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <table className="f2ss" style={{ minWidth: 900 }}>
                <thead><tr><th>Finding</th><th>Basis</th><th>Owner</th><th className="r">Net</th><th>Status</th></tr></thead>
                <tbody>
                  {(tData?.mode === "findings" ? tData.findings || [] : []).map((f) => (
                    <tr key={f.id} onClick={() => setDrawer({ finding: f, line: null })}>
                      <td style={{ fontWeight: 600, color: "#0F172A" }}>{f.title || f.client_issue}</td>
                      <td title={f.basis || ""}>{f.basis}</td>
                      <td>{f.owner_dept}</td>
                      <td className="r num">{moneyLabel(f)}</td>
                      <td><StatusChip status={f.client_status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </>
  );

  // ── Bottom pane ──
  const addNote = async () => {
    if (!lineSel || !noteText.trim()) return;
    setBusy(true);
    const r = await postUpdate({ auditId: meta.auditId, action: "note", chargeItemIds: [lineSel], text: noteText });
    setBusy(false);
    if (!r.ok) { flash(r.error || "Could not add the note"); return; }
    setNoteText(""); setNoteOpen(false); onChanged("Note added");
  };

  const bottomPane = (() => {
    const shell = "flex-none h-[230px] border-t-2 border-[#CBD5E1] bg-white flex flex-col";
    const bar = "flex items-center gap-2.5 px-3 py-1.5 bg-[#E9EDF2] font-semibold text-[#0F172A] text-[12px]";
    if (!lineSel) {
      return <div className={shell}><div className={bar}>Select a line</div><div className="p-4 text-[11px] text-[#64748B]">Click a row to see its findings, details and history here.</div></div>;
    }
    if (detailErr) return <div className={shell}><div className={bar}>Line</div><div className="p-4 text-[12px] text-[#7F1D1D]">{detailErr}</div></div>;
    if (!detail || detail.item.id !== lineSel) return <div className={shell}><div className={bar}>Loading the line…</div></div>;
    const L = detail.item;
    const g = detail.findings;
    const tabs = (
      <div className="flex border-b border-[#E5E9F0] px-2 flex-none items-center">
        {([["find", `Findings (${g.length})`], ["det", "Detail"], ["hist", "Activity"]] as const).map(([k, l]) => (
          <button key={k} className={`f2tab !py-[7px] ${btab === k ? "on" : ""}`} onClick={() => setBtab(k)}>{l}</button>
        ))}
        <div className="flex-1" />
        <button className="f2btn t sm" disabled={meta.locked} title={meta.locked ? LOCK_REASON : undefined} onClick={() => setNoteOpen(!noteOpen)}>Add note</button>
        <button className="f2btn t sm" disabled title="Coming soon">Attach file</button>
      </div>
    );
    let body: React.ReactNode;
    if (btab === "det") {
      body = (
        <>
          <table className="f2ss">
            <thead><tr>{meta.columns.map((c) => <th key={c.key}><span className="mono">{c.label}</span></th>)}<th className="r">R&amp;U units</th></tr></thead>
            <tbody><tr className="!cursor-default">
              {meta.columns.map((c) => <td key={c.key} className={c.kind === "r" ? "r num" : c.kind ? "mono" : ""}>{cellValue(L, c)}</td>)}
              <td className="r num">{fmtNum(detail.ruUnits)}</td>
            </tr></tbody>
          </table>
          <div className="px-3 py-2 text-[11px] text-[#64748B]">
            R&amp;U units in the data period: {detail.ruUnits != null ? fmtNum(detail.ruUnits) : "no R&U row for this charge code"}
            {detail.ruGross ? ` · gross charges ${fmt$(detail.ruGross)}` : ""}.
            {L.source_row ? ` Row ${Number(L.source_row).toLocaleString()} of the file.` : ""}
          </div>
          {detail.notes.map((n, i) => (
            <div key={i} className="px-3 pb-1.5 text-[12px] text-[#475569]">Note{n.who ? ` · ${n.who}` : ""} {fmtDate(n.at)}: {n.detail}</div>
          ))}
        </>
      );
    } else if (btab === "hist") {
      body = (
        <table className="f2ss">
          <thead><tr><th>Date</th><th>What happened</th><th>Detail</th><th>By</th></tr></thead>
          <tbody>
            {detail.activity.length ? detail.activity.map((r, i) => (
              <tr key={i} className="!cursor-default"><td>{fmtDate(r.at)}</td><td>{r.what}</td><td title={r.detail}>{r.detail}</td><td>{r.who || ""}</td></tr>
            )) : <tr><td colSpan={4} className="!text-[#64748B]">Nothing yet.</td></tr>}
            {meta.hasEarlier && detail.earlier.hasEarlier ? (
              <>
                <tr className="!cursor-default"><td colSpan={4} style={{ background: "#E9EDF2", fontWeight: 600, color: "#475569" }}>Earlier analyses of this client</td></tr>
                {detail.earlier.rows.length ? detail.earlier.rows.map((r, i) => (
                  <tr key={`e${i}`} className="!cursor-default"><td>{fmtDate(r.at)}</td><td>{r.what}</td><td>{r.engagement}{r.status ? ` · ${r.status}` : ""}</td><td /></tr>
                )) : <tr className="!cursor-default"><td colSpan={4} className="!text-[#64748B]">No earlier findings on this charge code.</td></tr>}
              </>
            ) : null}
          </tbody>
        </table>
      );
    } else {
      body = g.length ? (
        <table className="f2ss">
          <thead><tr><th>Finding</th><th>Report</th><th>Rule</th><th>Owner</th><th className="r">Net</th><th>Workbook</th><th>Status</th><th /></tr></thead>
          <tbody>
            {g.map((x) => {
              const s = normStatus(x.client_status);
              return (
                <tr key={x.id} className={drawer?.finding.id === x.id ? "sel" : ""} onClick={() => setDrawer({ finding: x, line: L })}>
                  <td style={{ fontWeight: 600, color: "#0F172A" }} title={x.title || ""}>{x.title || x.client_issue}</td>
                  <td>{tabOf(x)}</td>
                  <td className="mono">{regOf(x)}</td>
                  <td>{x.owner_dept}</td>
                  <td className="r num">{moneyLabel(x)}</td>
                  <td>{s === "internal_only" ? "Internal only" : s === "excluded" ? "Removed" : x.owner_dept}</td>
                  <td><StatusChip status={s} /></td>
                  <td><span className="text-[#197FF9]">Open ›</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <div className="p-4 text-[11px] text-[#64748B]">No findings on this line.</div>;
    }
    return (
      <div className={shell}>
        <div className={bar}>
          <span className="f2mono">{L.procedure_number}</span>
          <span className="truncate">{L.charge_description}</span>
          <span className="text-[11px] text-[#64748B] font-normal whitespace-nowrap">{[L.hcpcs_cpt_code, L.revenue_code ? `rev ${L.revenue_code}` : "", fmtPrice(L.gross_charge)].filter(Boolean).join(" · ")}</span>
        </div>
        {tabs}
        {noteOpen ? (
          <div className="flex gap-2 items-start px-3 py-2 border-b border-[#E5E9F0] flex-none">
            <textarea className="f2input !text-[12px]" rows={2} placeholder="Note for this line (kept in the engagement history)" value={noteText} onChange={(e) => setNoteText(e.target.value)} />
            <div className="flex flex-col gap-1.5">
              <button className="f2btn p sm" disabled={busy || !noteText.trim()} onClick={addNote}>Save note</button>
              <button className="f2btn s sm" onClick={() => { setNoteOpen(false); setNoteText(""); }}>Cancel</button>
            </div>
          </div>
        ) : null}
        <div className="overflow-auto flex-1">{body}</div>
      </div>
    );
  })();

  // ── Bulk bar ──
  const runBulk = async (action: "exclude" | "ask" | "include") => {
    const ids = sel;
    const target = byFinding ? { findingIds: ids } : { chargeItemIds: ids };
    const extraBody = action === "exclude" ? { reason: bulkReason, note: bulkNote } : action === "ask" ? { level: bulkLevel || undefined, answerer: bulkAnswerer || undefined } : {};
    setBusy(true);
    const r = await postUpdate({ auditId: meta.auditId, action, ...target, ...extraBody });
    setBusy(false);
    if (!r.ok) { flash(r.error || "Could not apply"); return; }
    const what = action === "exclude" ? "excluded with your reason" : action === "ask" ? "added as questions to their workbooks" : "included again";
    const unit = byFinding ? `${ids.length} finding${ids.length > 1 ? "s" : ""}` : `findings on ${ids.length} line${ids.length > 1 ? "s" : ""}`;
    setSel([]); setBulkForm(""); setBulkReason(""); setBulkNote(""); setBulkLevel(""); setBulkAnswerer("");
    onChanged(r.updated ? `${unit[0].toUpperCase()}${unit.slice(1)} ${what} (${r.updated} updated${r.skipped ? `, ${r.skipped} skipped` : ""})` : (r.message || "Nothing changed"));
  };

  const bulkBar = sel.length ? (
    <div className="flex-none">
      <div className="flex items-center gap-2.5 px-4 py-2 bg-[#EEF5FF] border-b border-[#DCEBFF] text-[13px]">
        <b>{sel.length} {byFinding ? "finding" : "line"}{sel.length > 1 ? "s" : ""} selected</b>
        <span className="text-[11px] text-[#64748B]">{byFinding ? "Applies to these findings" : "Applies to the findings on these lines"}</span>
        <div className="flex-1" />
        <button className={`f2btn sm ${bulkForm === "ex" ? "sel" : "s"}`} disabled={meta.locked} title={meta.locked ? LOCK_REASON : undefined} onClick={() => setBulkForm(bulkForm === "ex" ? "" : "ex")}>Exclude…</button>
        <button className={`f2btn sm ${bulkForm === "ask" ? "sel" : "s"}`} disabled={meta.locked} title={meta.locked ? LOCK_REASON : undefined} onClick={() => setBulkForm(bulkForm === "ask" ? "" : "ask")}>Ask in workbook…</button>
        <button className="f2btn s sm" disabled={meta.locked || busy} title={meta.locked ? LOCK_REASON : undefined} onClick={() => runBulk("include")}>Include again</button>
        <button className="f2btn t sm" onClick={() => { setSel([]); setBulkForm(""); }}>Clear</button>
      </div>
      {bulkForm === "ex" ? (
        <div className="flex items-end gap-3 px-4 py-2.5 bg-white border-b border-[#E5E9F0]">
          <div className="w-[300px]"><Field label="Why exclude them?">
            <select className="f2input" value={bulkReason} onChange={(e) => setBulkReason(e.target.value)}>
              <option value="">Choose a reason</option>
              {EXCLUDE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </Field></div>
          <div className="flex-1"><Field label="Note for the record"><input className="f2input" value={bulkNote} onChange={(e) => setBulkNote(e.target.value)} /></Field></div>
          <button className="f2btn s" onClick={() => setBulkForm("")}>Cancel</button>
          <button className="f2btn p" disabled={!bulkReason || busy} onClick={() => runBulk("exclude")}>Exclude</button>
        </div>
      ) : null}
      {bulkForm === "ask" ? (
        <div className="flex items-end gap-3 px-4 py-2.5 bg-white border-b border-[#E5E9F0]">
          <div className="w-[200px]"><Field label="Level">
            <select className="f2input" value={bulkLevel} onChange={(e) => setBulkLevel(e.target.value)}>
              <option value="">Keep each finding&rsquo;s level</option>
              {ASK_LEVELS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </select>
          </Field></div>
          <div className="w-[240px]"><Field label="Suggested answerer"><input className="f2input" placeholder="Default for each department" value={bulkAnswerer} onChange={(e) => setBulkAnswerer(e.target.value)} /></Field></div>
          <div className="flex-1 text-[11px] text-[#64748B] pb-2">Each finding gets a question built from its workbook wording. Excluded, done and internal-only findings are skipped.</div>
          <button className="f2btn s" onClick={() => setBulkForm("")}>Cancel</button>
          <button className="f2btn p" disabled={busy} onClick={() => runBulk("ask")}>Add questions</button>
        </div>
      ) : null}
    </div>
  ) : null;

  // ── Page ──
  const srcNote = meta.columnsSource === "raw"
    ? `${meta.columns.length} columns, shown as uploaded`
    : meta.columnsSource === "mapped"
      ? `${meta.columns.length} mapped columns under the file's header names${meta.fileColumns && meta.fileColumns > meta.columns.length ? ` (${meta.fileColumns} in the file)` : ""}`
      : `${meta.columns.length} standard columns (the file's headers weren't saved at import)`;
  const caption = filters.report === NOT_TIED
      ? "Findings that come from a pattern or a rate, not one CDM line"
      : `${meta.fileName || "Main CDM"} · ${meta.totalLines.toLocaleString()} lines · ${srcNote} · ${meta.totalFindings.toLocaleString()} findings in ${meta.findingTypes.length.toLocaleString()} finding type${meta.findingTypes.length === 1 ? "" : "s"}${meta.internalOnlyCount ? ` (${meta.internalOnlyCount.toLocaleString()} internal only, not sent to the client)` : ""}`;

  return (
    <div className="flex-1 flex min-h-0 bg-[#F4F6F9] text-[13px] text-[#1E293B]">
      <F2Styles />
      {filterPane}
      <div className="flex-1 flex flex-col min-w-[320px] min-h-0 overflow-hidden">
        <div className="flex items-center gap-3 px-4 pt-3 pb-2.5 flex-none flex-wrap">
          <div className="text-[20px] font-bold text-[#0F172A] tracking-[-.01em]">{filters.report === "All" ? "Findings" : `Findings · ${filters.report}`}</div>
          <span className="text-[11px] text-[#64748B]">{caption}</span>
          <div className="flex-1" />
          {filters.report !== NOT_TIED ? (
            <div className="inline-flex rounded-md border border-[#CBD5E1] bg-white overflow-hidden text-[12px]" role="group" aria-label="View findings by">
              {([["line", "By CDM line"], ["finding", "By finding"]] as const).map(([k, l]) => (
                <button key={k} className={`px-3 py-1.5 ${viewBy === k ? "bg-[#0F172A] text-white font-semibold" : "text-[#334155] hover:bg-[#F1F5F9]"}`}
                  onClick={() => { setViewBy(k); setDrawer(null); setSel([]); }}>{l}</button>
              ))}
            </div>
          ) : null}
        </div>
        {meta.locked ? <div className="mx-4 mb-2 f2callout !py-2"><span className="ic">i</span><div>This engagement is completed, so findings are read-only.</div></div> : null}
        {migrationMissing ? (
          <div className="mx-4 mb-2 f2callout att"><span className="ic">!</span><div>Run <span className="f2mono">supabase-greg-model-migration.sql</span> in Supabase, then run the analysis again. The client-facing finding fields aren&rsquo;t in the database yet.</div></div>
        ) : null}
        {error ? <div className="mx-4 mb-2 f2callout err"><span className="ic">!</span><div>{error}</div></div> : null}
        {meta.totalFindings === 0 ? <div className="mx-4 mb-2 f2callout"><span className="ic">i</span><div>No findings yet. Run the analysis from Setup.</div></div> : null}
        {bulkBar}
        {byFinding ? findingsTable : viewBy === "finding" ? byTypeView : <>{linesGrid}{bottomPane}</>}
      </div>
      {drawer ? (
        <FindingDrawer
          auditId={meta.auditId}
          finding={drawer.finding}
          line={drawer.line}
          ruleSources={meta.ruleSources}
          rates={meta.rates}
          locked={meta.locked}
          userId={meta.userId}
          onClose={() => setDrawer(null)}
          onChanged={onChanged}
          onReload={() => { flash("Reloaded"); refresh(); }}
        />
      ) : null}
      <Toast msg={toast} />
    </div>
  );
}

function ColMenu({ col, columns, hidden, extra, sort, colFilters, setHidden, setExtra, onSort, onFilter, onReset, onClose }: {
  col?: CdmColumn; columns: CdmColumn[]; hidden: string[]; extra: string[];
  sort: { field: string; dir: "asc" | "desc" } | null; colFilters: Record<string, string>;
  setHidden: (v: string[]) => void; setExtra: (v: string[]) => void;
  onSort: (s: { field: string; dir: "asc" | "desc" } | null) => void; onFilter: (field: string, txt: string) => void;
  onReset: () => void; onClose: () => void;
}) {
  const [txt, setTxt] = useState(col?.field ? colFilters[col.field] || "" : "");
  const applyTxt = () => { if (col?.field) onFilter(col.field, txt); onClose(); };
  const item = "px-1.5 py-1 cursor-pointer rounded hover:bg-[#F1F5F9]";
  return (
    <div onClick={(e) => e.stopPropagation()} className="absolute top-[30px] left-0 w-[230px] bg-white border border-[#E5E9F0] rounded-lg shadow-[0_16px_40px_rgba(15,23,42,.18)] z-30 p-2 font-normal text-[12px] text-[#1E293B] normal-case tracking-normal text-left whitespace-normal">
      {col?.field ? (
        <>
          <div className={item} onClick={() => onSort({ field: col.field!, dir: "asc" })}>↑ Sort ascending</div>
          <div className={item} onClick={() => onSort({ field: col.field!, dir: "desc" })}>↓ Sort descending</div>
          {sort?.field === col.field ? <div className={item} onClick={() => onSort(null)}>Clear sort</div> : null}
          <div className="border-t border-[#E5E9F0] my-1.5" />
          <div className="px-1.5 pb-1.5">
            <input autoFocus className="f2input !py-1 !text-[12px]" placeholder="Filter this column" value={txt}
              onChange={(e) => setTxt(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") applyTxt(); }} />
          </div>
        </>
      ) : (
        <div className="px-1.5 pb-1.5 text-[11px] text-[#64748B]">{col ? "This column isn't stored as a mapped field, so it can't be sorted or filtered here." : "Sort and filter work on the CDM's own columns."}</div>
      )}
      <div className="f2lbl px-1.5 py-1">Columns in the CDM file</div>
      <div className="max-h-[130px] overflow-auto">
        {columns.map((c) => (
          <div key={c.key} className={`flex gap-2 items-center ${item} f2mono`} onClick={() => setHidden(hidden.includes(c.key) ? hidden.filter((x) => x !== c.key) : [...hidden, c.key])}>
            <Chk on={!hidden.includes(c.key)} label={c.label} />{c.label}
          </div>
        ))}
      </div>
      <div className="f2lbl px-1.5 pt-2 pb-1">Add Converge columns</div>
      {XCOLS.map((c) => (
        <div key={c.key} className={`flex gap-2 items-center ${item}`} onClick={() => setExtra(extra.includes(c.key) ? extra.filter((x) => x !== c.key) : [...extra, c.key])}>
          <Chk on={extra.includes(c.key)} label={c.label} />{c.label}
        </div>
      ))}
      <div className="flex gap-2 px-1.5 pt-2 pb-0.5">
        <button className="f2btn s sm flex-1" onClick={onReset}>Reset</button>
        <button className="f2btn p sm flex-1" onClick={applyTxt}>Apply</button>
      </div>
    </div>
  );
}

function PageBox({ page, pages, onGo }: { page: number; pages: number; onGo: (p: number) => void }) {
  const [v, setV] = useState(String(page));
  useEffect(() => setV(String(page)), [page]);
  const go = () => {
    const n = Math.min(pages, Math.max(1, Math.floor(Number(v) || 1)));
    setV(String(n));
    if (n !== page) onGo(n);
  };
  return <input className="pg" value={v} aria-label="Page" onChange={(e) => setV(e.target.value)} onBlur={go} onKeyDown={(e) => { if (e.key === "Enter") go(); }} />;
}
