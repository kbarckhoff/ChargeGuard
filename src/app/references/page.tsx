import { referenceCoverage } from "@/lib/cms-reference";
import { allSourceStatus, dueFromLoaded, nextRelease, type SourceStatus } from "@/lib/reference-sources";
import { createClient } from "@supabase/supabase-js";
import { createClient as createSessionClient } from "@/lib/supabase/server";
import { loaderKind, MANUAL_NOTE } from "@/lib/reference-dispatch";
import { Database, Layers, Stethoscope, FlaskConical, Pill, Archive, ShieldCheck, CalendarClock, Syringe, FileText, AlertTriangle, CheckCircle2, Lock, ExternalLink, XCircle, ChartColumn, TestTube, ClipboardCheck } from "lucide-react";
import LoadSourceButton from "./LoadSourceButton";

const ICONS: Record<string, any> = {
  addendum_b: Layers, addendum_a: Database, mpfs: Stethoscope, clfs: FlaskConical,
  asp: Pill, hcpcs: Archive, vaccine: Syringe, cpt: FileText,
  level_benchmarks: ChartColumn, clia_waived: TestTube, lab_ncd: ClipboardCheck,
};

// Every source with a loader gets the same platform-admin button (LoadSourceButton,
// POST /api/admin/reference-refresh { key }); manual sources show how they are updated.
// Very large files that may not finish inside one 60 s request (the scheduled GitHub Action also loads them).
const LARGE_NOTE: Record<string, string> = {
  ncci_ptp: "Large file: if a refresh here runs out of time, the scheduled GitHub Action loads it.",
};
// Row-count unit per source (most sources count HCPCS codes).
const UNIT: Record<string, string> = { level_benchmarks: "benchmark rows", clia_waived: "waived codes", lab_ncd: "ICD-10 entries", ncci_ptp: "code pairs" };

const DESC: Record<string, string> = {
  addendum_b: "Payment status per HCPCS (bundled, packaged, separately payable, pass-through). Drives which lines are eligible for repricing.",
  addendum_a: "Ambulatory Payment Classification rates. The outpatient benchmark for the Medicare markup band.",
  mpfs: "Non-facility and facility fees plus RVUs. Used where a service is priced off the professional fee schedule.",
  clfs: "Medicare lab pricing. The CLFS-first benchmark for every laboratory CDM line.",
  asp: "Average Sales Price payment limits and billing units. Benchmarks drug and biological lines and their dosing.",
  hcpcs: "New, revised, and deleted HCPCS codes. Drives the retired-code flags so deleted codes get replaced.",
  vaccine: "Locality-adjusted vaccine administration rates (G0008/G0009/G0010/M0201).",
  cpt: "AMA CPT descriptions and annual code changes. Licensed content, supplied manually each year.",
  level_benchmarks: "National Medicare level mix for the ED, clinic visit, endoscopy and surgical APC level distributions. From data.cms.gov; the newest data year is picked automatically.",
  clia_waived: "Lab tests granted waived status under CLIA and whether they take modifier QW. Built from CMS New Waived Tests change requests (CMS retired the single list). Drives the waived-test modifier check.",
  lab_ncd: "Lab national coverage determinations: the covered tests and the ICD-10-CM codes that support or do not support coverage. Drives the medical necessity review list. Local MAC policies are not loaded.",
};

function fmtDate(d: Date | null): string {
  if (!d) return "not set";
  return d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

// Rank a "Month YYYY" / "YYYY QN" vintage label so we can compare the loaded
// release to the current quarter (a real "is it the newest?" check, not a guess
// off the calendar). Returns year*10 + quarter(1-4), or null if unparseable.
function quarterRank(label: string | undefined): number | null {
  if (!label) return null;
  const s = label.toLowerCase();
  const mName: Record<string, number> = { january: 1, jan: 1, february: 1, march: 1, april: 2, apr: 2, may: 2, june: 2, july: 3, jul: 3, august: 3, september: 3, october: 4, oct: 4, november: 4, december: 4 };
  let m;
  if ((m = s.match(/q([1-4]).*?(20\d\d)/)) || (m = s.match(/(20\d\d).*?q([1-4])/))) {
    const q = Number(m[1].length === 1 ? m[1] : m[2]); const y = Number(m[1].length === 4 ? m[1] : m[2]);
    return y * 10 + q;
  }
  if ((m = s.match(/([a-z]+)\s+(20\d\d)/)) && mName[m[1]]) return Number(m[2]) * 10 + mName[m[1]];
  if ((m = s.match(/20\d\d/))) return Number(m[0]) * 10 + 1; // year-only → treat as Q1
  return null;
}
function currentQuarterRank(now = new Date()): number {
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return now.getUTCFullYear() * 10 + q;
}

// Benchmarks = the public CMS reference data Converge prices every CDM line
// against, with each source's update cadence and whether a newer release is due.
export default async function BenchmarksPage() {
  const cov = referenceCoverage();
  const countByKey: Record<string, number | null> = {
    addendum_b: cov.si, addendum_a: cov.apc, mpfs: cov.mpfs, clfs: cov.clfs,
    asp: cov.asp, hcpcs: cov.retired, vaccine: null, cpt: null,
  };
  const sources = allSourceStatus();

  // Only platform admins see the refresh buttons.
  let isOwner = false;
  try {
    const sc = await createSessionClient();
    const { data: { user } } = await sc.auth.getUser();
    if (user) {
      const adm = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
      const { data: me } = await adm.from("users").select("is_platform_owner").eq("id", user.id).maybeSingle();
      isOwner = !!me?.is_platform_owner;
    }
  } catch { /* no session: no buttons */ }

  // Live refresh status from the metadata table the refresh job writes to.
  type RefreshMeta = { status?: string; last_refreshed?: string; last_checked?: string; last_error?: string | null; row_count?: number; vintage?: string; source_url?: string | null };
  const refreshByKey: Record<string, RefreshMeta> = {};
  try {
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data } = await db.from("cms_reference_sources").select("key, status, last_refreshed, last_checked, last_error, row_count, vintage, source_url");
    for (const r of data || []) refreshByKey[r.key as string] = r;
  } catch { /* table may not exist yet; the page still renders from the static registry */ }
  const curQ = currentQuarterRank();
  // How many sources are behind the current release (real quarter comparison,
  // falling back to the calendar heuristic when the vintage isn't parseable).
  // "Behind" uses the same rule as the daily refresh (dueFromLoaded): a source
  // is behind when its last good load is older than the latest CMS release date,
  // so the page and the automation always agree. Level benchmarks carry a data
  // year (CY2024 data is the newest CMS publishes in 2026), not a release label.
  const dueKeys = new Set(dueFromLoaded(Object.values(refreshByKey).map((r: any) => ({ key: r.key, status: r.status ?? null, last_refreshed: r.last_refreshed ?? null }))).map((s) => s.key));
  const isBehind = (s: SourceStatus): boolean => {
    if (s.cadence === "manual") return false;
    const meta = refreshByKey[s.key] || (s.key === "addendum_a" ? refreshByKey["addendum_b"] : undefined);
    if (meta?.last_refreshed && meta.status === "ok") return dueKeys.has(s.key === "addendum_a" && !refreshByKey[s.key] ? "addendum_b" : s.key);
    const loadedRank = quarterRank(meta?.vintage) ?? quarterRank(s.vintage);
    if (loadedRank == null) return s.overdue;
    return s.cadence === "annual" ? Math.floor(loadedRank / 10) < Math.floor(curQ / 10) : loadedRank < curQ;
  };
  const staleCount = sources.filter(isBehind).length;

  return (
    <>
      <header className="h-14 border-b border-[#e2e8f0] bg-white px-6 flex items-center justify-between flex-shrink-0">
        <h1 className="text-base font-semibold text-[#0f172a]">References</h1>
        <div className="flex items-center gap-3">
          <span className="text-sm text-[#94a3b8]">{cov.total.toLocaleString()} reference codes</span>
          <a href="/api/admin/rule-validation?format=csv" title="Checks every code in the companion-charge rules against the live reference: exists, retired, OPPS status indicator and packaging, NCCI edits. Platform owner only." className="inline-flex items-center rounded-lg border border-[#e2e8f0] bg-white px-3 py-1.5 text-xs font-semibold text-[#374151] hover:bg-[#f6f7f9] whitespace-nowrap">Rule code validation (CSV)</a>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-4xl mx-auto space-y-5">
          <div className="bg-white rounded-xl border border-[#e2e8f0] p-5 flex items-start gap-3">
            <div className="w-10 h-10 rounded-lg bg-[#eff4ff] flex items-center justify-center shrink-0"><ShieldCheck size={19} className="text-[#1e293b]" /></div>
            <div>
              <h2 className="text-sm font-semibold text-[#0f172a]">CMS reference data</h2>
              <p className="text-[13px] text-[#64748b] mt-1">
                Every priced CDM line is benchmarked against these public CMS fee schedules. {staleCount > 0 ? `${staleCount} ${staleCount === 1 ? "source is" : "sources are"} behind the current release.` : "All sources are current."}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {sources.map((s: SourceStatus) => {
              const Icon = ICONS[s.key] || Database;
              const count = countByKey[s.key];
              // Prefer the live refresh metadata: once the job has actually pulled
              // a release, drive "loaded" + "update due" from when it last ran,
              // instead of the static bundled vintage.
              // Addendum A (APC payment rates) is populated from the Addendum B
              // file by the same refresh job, so mirror the addendum_b status.
              const meta = refreshByKey[s.key] || (s.key === "addendum_a" ? refreshByKey["addendum_b"] : undefined);
              let vintage = s.vintage, overdue = s.overdue, nextDue = s.nextDue;
              if (meta?.last_refreshed && s.cadence !== "manual") {
                const eff = new Date(meta.last_refreshed);
                nextDue = nextRelease(s.cadence, eff);
                overdue = nextDue != null && Date.now() >= nextDue.getTime();
                if (meta.vintage) vintage = meta.vintage;
                // Real check: if the loaded release's quarter is behind the current
                // quarter, flag it as behind regardless of when the job last ran.
              }
              overdue = isBehind(s);
              const lastRefreshed = meta?.last_refreshed ? new Date(meta.last_refreshed) : null;
              const failed = meta?.status === "error";
              const notLoaded = !meta?.last_refreshed && /^not loaded/i.test(s.vintage);
              const srcUrl = meta?.source_url || s.cmsUrl;
              return (
                <div key={s.key} className="bg-white rounded-xl border border-[#e2e8f0] p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <div className="w-9 h-9 rounded-lg bg-[#f1f5f9] flex items-center justify-center"><Icon size={17} className="text-[#475569]" /></div>
                      <div>
                        <div className="text-[13.5px] font-semibold text-[#0f172a] leading-tight">{s.name}</div>
                        <div className="text-[11px] text-[#94a3b8] uppercase tracking-wide">{s.abbr}</div>
                      </div>
                    </div>
                    {count != null && (
                      <div className="text-right">
                        <div className="text-[20px] font-bold text-[#0f172a] leading-none">{count.toLocaleString()}</div>
                        <div className="text-[11px] text-[#94a3b8] mt-1">codes</div>
                      </div>
                    )}
                  </div>
                  <p className="text-[12.5px] text-[#64748b] mt-3 leading-snug">{DESC[s.key]}</p>

                  <div className="flex items-center flex-wrap gap-2 mt-3 pt-3 border-t border-[#f1f5f9]">
                    {s.cadence === "manual" ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#8a5a1a] bg-[#fef4e6] px-2 py-0.5 rounded"><Lock size={11} /> Manual (licensed)</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#475569] bg-[#f1f5f9] px-2 py-0.5 rounded capitalize"><CalendarClock size={11} /> {s.cadence}</span>
                    )}
                    {!notLoaded && <span className="text-[11px] text-[#94a3b8]">Loaded: {vintage}</span>}
                    {s.cadence !== "manual" && (
                      notLoaded ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8a5a1a] bg-[#fef4e6] px-2 py-0.5 rounded"><AlertTriangle size={11} /> Not loaded yet</span>
                      ) : overdue ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#b42318] bg-[#fdeceb] px-2 py-0.5 rounded"><AlertTriangle size={11} /> Newer release available</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#067647] bg-[#e7f7ef] px-2 py-0.5 rounded"><CheckCircle2 size={11} /> Current · next {fmtDate(nextDue)}</span>
                      )
                    )}
                  </div>

                  {/* Provenance: when the live job last refreshed this source, a link
                      to verify the CMS file, and a warning if the last run failed. */}
                  <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mt-2 text-[11px] text-[#94a3b8]">
                    {lastRefreshed && <span>Refreshed {fmtDate(lastRefreshed)}{meta?.row_count != null ? ` · ${meta.row_count.toLocaleString()} ${UNIT[s.key] || "codes"}` : ""}</span>}
                    <a href={srcUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[#1e293b] hover:underline">
                      <ExternalLink size={10} /> {meta?.source_url ? "Source file" : "CMS source"}
                    </a>
                  </div>
                  {failed && (
                    <div className="mt-2 flex items-start gap-1.5 text-[11px] text-[#b42318] bg-[#fdeceb] border border-[#f7cfcb] rounded px-2 py-1.5">
                      <XCircle size={12} className="mt-px shrink-0" />
                      <span>Last refresh failed{meta?.last_checked ? ` (${fmtDate(new Date(meta.last_checked))})` : ""}{meta?.last_error ? `: ${String(meta.last_error).replace(/\s*Still using the last good list\.?\s*$/i, "").replace(/[.\s]+$/, "")}` : ""}. Still serving the last good data.</span>
                    </div>
                  )}
                  {loaderKind(s.key) === "manual" ? (
                    <p className="mt-3 text-[11px] text-[#64748b]">{MANUAL_NOTE[s.key] || "Updated by hand."}</p>
                  ) : isOwner && loaderKind(s.key) ? (
                    <>
                      <LoadSourceButton sourceKey={s.key} label={notLoaded ? "Load now" : "Refresh now"} />
                      {LARGE_NOTE[s.key] && <p className="mt-1 text-[11px] text-[#94a3b8]">{LARGE_NOTE[s.key]}</p>}
                    </>
                  ) : null}
                </div>
              );
            })}
          </div>

        </div>
      </div>
    </>
  );
}
