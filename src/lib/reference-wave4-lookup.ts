// ─── Wave 4 reference lookups used by the scan ──────────────
// In-memory views of the wave 4 tables, loaded with the CMS reference
// (cms-reference.ts loadAuxReference -> loadWave4Aux) and, for the Lab NCDs,
// per scan for the HCPCS on the claims (loadRelevantLabNcd, like the NCCI PTP
// edits). Rules read them through the getters; when a table is empty or the
// migration has not run, the getters return empty and the rules fall back to
// their bundled lists with a note saying so.
//
// Tables: clia_waived_tests, apc_hcpcs_map, lab_ncd, lab_ncd_hcpcs,
// lab_ncd_icd10 (supabase-reference-wave4-migration.sql).

export interface CliaWaivedEntry { hcpcs: string; qw_required: boolean }
export interface ApcMapEntry { hcpcs: string; apc: string; apc_desc?: string | null; family: string; family_label: string; level_no: number; year?: number | null }
export interface LabNcdEntry { id: string; title: string; covered: [string, string | null][]; nonCovered: [string, string | null][] }

const normCode = (raw: any): string => {
  let s = String(raw ?? "").trim().toUpperCase().replace(/\.0+$/, "");
  if (!s) return "";
  if (/^\d+$/.test(s)) return s.padStart(5, "0");
  const m = s.match(/^([A-Z])(\d+)$/);
  return m ? m[1] + m[2].padStart(4, "0") : s;
};
const normIcd = (raw: any) => String(raw ?? "").trim().toUpperCase().replace(/\./g, "");

let CLIA: { byCode: Map<string, CliaWaivedEntry>; vintage: string | null } | null = null;
let APC: ApcMapEntry[] = [];
let NCD: { byHcpcs: Map<string, LabNcdEntry[]>; vintage: string | null } | null = null;

// ── Setters (loaders and tests) ──
export function setCliaWaived(rows: CliaWaivedEntry[] | null, vintage: string | null = null) {
  CLIA = rows && rows.length ? { byCode: new Map(rows.map((r) => [normCode(r.hcpcs), { hcpcs: normCode(r.hcpcs), qw_required: !!r.qw_required }])), vintage } : null;
}
export function setApcMap(rows: ApcMapEntry[] | null) { APC = (rows || []).filter((r) => r && r.hcpcs && r.apc && r.family); }
export function setLabNcdIndex(ncds: (LabNcdEntry & { hcpcs: string[] })[] | null, vintage: string | null = null) {
  if (!ncds) { NCD = null; return; }
  const byHcpcs = new Map<string, LabNcdEntry[]>();
  for (const n of ncds) {
    const e: LabNcdEntry = { id: n.id, title: n.title, covered: n.covered.map(([a, b]) => [normIcd(a), b ? normIcd(b) : null]), nonCovered: n.nonCovered.map(([a, b]) => [normIcd(a), b ? normIcd(b) : null]) };
    for (const h of n.hcpcs) { const k = normCode(h); (byHcpcs.get(k) || byHcpcs.set(k, []).get(k)!).push(e); }
  }
  NCD = { byHcpcs, vintage };
}
export function resetWave4() { CLIA = null; APC = []; NCD = null; }

// ── Getters ──
/** The loaded CMS waived-test list, or null (not loaded: rules use the bundled fallback). */
export function cliaWaivedState(): { byCode: Map<string, CliaWaivedEntry>; vintage: string | null } | null { return CLIA; }
export function apcMapRows(): ApcMapEntry[] { return APC; }
export function labNcdLoaded(): boolean { return !!NCD; }
export function labNcdVintage(): string | null { return NCD?.vintage ?? null; }
/** NCDs that list this HCPCS (empty when none, or when the Lab NCD list is not loaded). */
export function labNcdFor(hcpcs: string): LabNcdEntry[] { return NCD?.byHcpcs.get(normCode(hcpcs)) || []; }

/** Does a diagnosis fall on an NCD list entry (a code, its category, or inside a range)? */
export function icdOnList(dx: string, list: [string, string | null][]): boolean {
  const d = normIcd(dx);
  if (!d) return false;
  for (const [from, to] of list) {
    if (!to) { if (d === from || d.startsWith(from)) return true; continue; }
    if (d.startsWith(from) || d.startsWith(to) || (d > from && d < to)) return true;
  }
  return false;
}
/**
 * Does a line fail the NCD's diagnosis lists? With a covered list: no diagnosis
 * on it. With only a "does not support" list: every diagnosis on it. A line
 * passes when any NCD for the code passes.
 */
export function ncdFails(ncds: LabNcdEntry[], dxs: string[]): LabNcdEntry[] | null {
  if (!ncds.length || !dxs.length) return null;
  const failing = ncds.filter((n) => n.covered.length ? !dxs.some((d) => icdOnList(d, n.covered)) : n.nonCovered.length ? dxs.every((d) => icdOnList(d, n.nonCovered)) : false);
  return failing.length === ncds.length ? failing : null;
}

// ── Loaders (db = service-role client) ──
async function readAll(db: any, table: string, cols: string, filter?: (q: any) => any): Promise<{ rows: any[]; ok: boolean }> {
  const rows: any[] = [];
  try {
    for (let off = 0; ; off += 1000) {
      let q = db.from(table).select(cols);
      if (filter) q = filter(q);
      const { data, error } = await q.range(off, off + 999);
      if (error) return { rows: [], ok: false };
      if (!data || !data.length) break;
      rows.push(...data);
      if (data.length < 1000) break;
    }
    return { rows, ok: true };
  } catch { return { rows: [], ok: false }; }
}
async function vintageOf(db: any, key: string): Promise<string | null> {
  try { const { data } = await db.from("cms_reference_sources").select("vintage").eq("key", key).maybeSingle(); return (data as any)?.vintage ?? null; } catch { return null; }
}

/** CLIA waived list and the HCPCS to APC map (small tables), loaded with the reference. Never throws. */
export async function loadWave4Aux(db: any): Promise<void> {
  const c = await readAll(db, "clia_waived_tests", "hcpcs,qw_required");
  setCliaWaived(c.rows.map((r) => ({ hcpcs: String(r.hcpcs), qw_required: !!r.qw_required })), c.rows.length ? await vintageOf(db, "clia_waived") : null);
  const a = await readAll(db, "apc_hcpcs_map", "hcpcs,apc,apc_desc,family,family_label,level_no,year");
  // Newest year only.
  const yr = Math.max(0, ...a.rows.map((r) => Number(r.year) || 0));
  setApcMap(a.rows.filter((r) => (Number(r.year) || 0) === yr).map((r) => ({ hcpcs: String(r.hcpcs), apc: String(r.apc), apc_desc: r.apc_desc ?? null, family: String(r.family), family_label: String(r.family_label ?? r.family), level_no: Number(r.level_no) || 0, year: Number(r.year) || null })));
}

/** The Lab NCDs that cover the billed HCPCS, with their ICD-10-CM lists. Empty / missing tables leave the index unloaded. */
export async function loadRelevantLabNcd(db: any, codes: Set<string>): Promise<number> {
  const list = [...codes].map(normCode).filter(Boolean);
  try {
    // Is anything loaded at all? (an empty table keeps the illustrative fallback)
    const probe = await db.from("lab_ncd_hcpcs").select("ncd_id").limit(1);
    if (probe.error || !(probe.data || []).length) { setLabNcdIndex(null); return 0; }
    const hits: { ncd_id: string; hcpcs: string }[] = [];
    for (let i = 0; i < list.length; i += 200) {
      const { data, error } = await db.from("lab_ncd_hcpcs").select("ncd_id,hcpcs").in("hcpcs", list.slice(i, i + 200));
      if (error) { setLabNcdIndex(null); return 0; }
      hits.push(...((data as any[]) || []));
    }
    const ids = [...new Set(hits.map((h) => String(h.ncd_id)))];
    const vintage = await vintageOf(db, "lab_ncd");
    if (!ids.length) { NCD = { byHcpcs: new Map(), vintage }; return 0; }   // loaded, but no billed code is under a Lab NCD
    const t = await readAll(db, "lab_ncd", "ncd_id,title", (q) => q.in("ncd_id", ids));
    const icd = await readAll(db, "lab_ncd_icd10", "ncd_id,list,icd10_from,icd10_to", (q) => q.in("ncd_id", ids));
    const ncds = ids.map((id) => ({
      id,
      title: String(t.rows.find((r) => String(r.ncd_id) === id)?.title || ""),
      hcpcs: hits.filter((h) => String(h.ncd_id) === id).map((h) => String(h.hcpcs)),
      covered: icd.rows.filter((r) => String(r.ncd_id) === id && r.list === "covered").map((r) => [String(r.icd10_from), r.icd10_to ? String(r.icd10_to) : null] as [string, string | null]),
      nonCovered: icd.rows.filter((r) => String(r.ncd_id) === id && r.list === "non_covered").map((r) => [String(r.icd10_from), r.icd10_to ? String(r.icd10_to) : null] as [string, string | null]),
    }));
    setLabNcdIndex(ncds, vintage);
    return ncds.length;
  } catch { setLabNcdIndex(null); return 0; }
}
