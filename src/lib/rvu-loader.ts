// ─── Load a CMS PFS Relative Value zip into the reference tables ──
// One zip (RVU<yy><A-D>) feeds two tables:
//   cms_reference  work / PE (facility + non-facility) / MP RVUs, the conversion
//                  factor, total RVUs and the national MPFS amounts (key "mpfs")
//   cms_gpci       PW / PE / MP GPCIs by MAC + locality (key "gpci")
// Each part is validated before it replaces live data; a part that fails keeps
// the existing rows and records the error on cms_reference_sources.
//
// Used by the in-app refresher (/api/cron/refresh-reference via reference-refresh.ts)
// and the platform-admin route POST /api/admin/rvu. Server only.

import {
  csvGrid, parsePprrvuGrid, parseGpciGrid, pprrvuProblems, gpciProblems, pickRvuEntries, rvuReleaseFrom,
  type Cell, type PprrvuParse, type GpciParsed,
} from "./cms-rvu";

export const RVU_LANDING = "https://www.cms.gov/medicare/payment/fee-schedules/physician/pfs-relative-value-files";
const UA = "Mozilla/5.0 (Converge reference refresher)";

/** Columns of cms_reference the RVU file owns. */
export const MPFS_OWNED = ["mc_fee", "mc_rvu", "pf_fee", "pf_rvu", "work_rvu", "pe_rvu_nf", "pe_rvu_fac", "mp_rvu", "conv_factor"] as const;
/** Without the RVU component columns (supabase-locality-levels-migration.sql / supabase-wave3-migration.sql not run). */
const MPFS_OWNED_BASIC = ["mc_fee", "mc_rvu", "pf_fee", "pf_rvu"] as const;

export interface RvuLoadResult {
  release: string | null;
  sourceUrl: string | null;
  mpfs: { status: "loaded" | "failed" | "skipped"; rows?: number; convFactor?: number | null; components?: boolean; entry?: string | null; problems?: string[]; notes?: string[] };
  gpci: { status: "loaded" | "failed" | "skipped"; rows?: number; year?: number | null; entry?: string | null; problems?: string[] };
}

async function tableOf(name: string, data: Buffer): Promise<Cell[][]> {
  if (/\.csv$/i.test(name)) return csvGrid(data.toString("latin1"));
  const { readWorkbook, sheetRows } = await import("./sheet");
  const wb = await readWorkbook(data);
  // The table is the sheet with the most rows.
  let best: Cell[][] = [];
  for (const n of wb.sheetNames) {
    const rows = sheetRows(wb.sheets[n], { raw: true, blankRows: false }) as Cell[][];
    if (rows.length > best.length) best = rows;
  }
  return best;
}

/** Read the PPRRVU and GPCI tables out of an RVU zip and parse them (no I/O beyond the buffer). */
export async function parseRvuZip(buf: Buffer | ArrayBuffer): Promise<{ names: string[]; pprrvuEntry: string | null; gpciEntry: string | null; pprrvu: PprrvuParse | null; gpci: ReturnType<typeof parseGpciGrid> | null }> {
  const AdmZip: any = (await import("adm-zip" as any)).default;
  const zip = new AdmZip(Buffer.isBuffer(buf) ? buf : Buffer.from(buf as ArrayBuffer));
  const entries: any[] = zip.getEntries();
  const names = entries.map((e) => String(e.entryName));
  const pick = pickRvuEntries(names);
  const data = (n: string | null) => (n ? entries.find((e) => e.entryName === n)?.getData() as Buffer : null);
  const pp = data(pick.pprrvu);
  const gp = data(pick.gpci);
  return {
    names, pprrvuEntry: pick.pprrvu, gpciEntry: pick.gpci,
    pprrvu: pp ? parsePprrvuGrid(await tableOf(pick.pprrvu!, pp)) : null,
    gpci: gp ? parseGpciGrid(await tableOf(pick.gpci!, gp)) : null,
  };
}

const missingColumn = (e: any) => !!e && (e.code === "42703" || e.code === "PGRST204" || /column .* does not exist|could not find the .* column/i.test(e.message || ""));
const missingTable = (e: any) => !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message || ""));

async function sourceRow(db: any, key: string, patch: Record<string, any>) {
  const now = new Date().toISOString();
  let { error } = await db.from("cms_reference_sources").upsert({ key, last_checked: now, ...patch }, { onConflict: "key" });
  if (error && missingColumn(error)) {
    const { source_url: _u, ...rest } = patch;
    ({ error } = await db.from("cms_reference_sources").upsert({ key, last_checked: now, ...rest }, { onConflict: "key" }));
  }
  if (error) console.warn(`[rvu] cms_reference_sources ${key} not updated:`, error.message);
}

/** Upsert the MPFS columns; returns rows written and whether the component columns exist. */
async function persistMpfs(db: any, rows: PprrvuParse["rows"]): Promise<{ written: number; components: boolean }> {
  let owned: readonly string[] = MPFS_OWNED;
  let written = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const batch = (cols: readonly string[]) => rows.slice(i, i + 1000).map((r) => { const rec: Record<string, any> = { hcpcs: r.hcpcs }; for (const c of cols) rec[c] = (r as any)[c] ?? null; return rec; });
    let { error } = await db.from("cms_reference").upsert(batch(owned), { onConflict: "hcpcs" });
    if (error && missingColumn(error) && owned !== MPFS_OWNED_BASIC) {
      owned = MPFS_OWNED_BASIC;   // components need the migration; national amounts still load
      ({ error } = await db.from("cms_reference").upsert(batch(owned), { onConflict: "hcpcs" }));
    }
    if (error) throw new Error(`cms_reference upsert failed at row ${i}: ${error.message}`);
    written += Math.min(1000, rows.length - i);
  }
  return { written, components: owned === MPFS_OWNED };
}

async function persistGpci(db: any, rows: GpciParsed[], year: number, sourceFile: string): Promise<number> {
  const { error: delErr } = await db.from("cms_gpci").delete().eq("year", year);
  if (delErr) throw new Error(missingTable(delErr) ? "the cms_gpci table is missing (run supabase-locality-levels-migration.sql)" : delErr.message);
  let n = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("cms_gpci").insert(rows.slice(i, i + 500).map((r) => ({ ...r, year, source_file: sourceFile })));
    if (error) throw new Error(`cms_gpci insert failed after ${n} rows: ${error.message}`);
    n += Math.min(500, rows.length - i);
  }
  return n;
}

/** Parse, validate and load both tables from an RVU zip. */
export async function loadRvuZip(db: any, buf: Buffer | ArrayBuffer, o: { sourceUrl?: string | null; fileName?: string | null; only?: ("mpfs" | "gpci")[] } = {}): Promise<RvuLoadResult> {
  const p = await parseRvuZip(buf);
  const release = rvuReleaseFrom(o.sourceUrl || "") || rvuReleaseFrom(o.fileName || "") || rvuReleaseFrom(p.pprrvuEntry || "");
  const want = (k: "mpfs" | "gpci") => !o.only || o.only.includes(k);
  const out: RvuLoadResult = { release, sourceUrl: o.sourceUrl ?? null, mpfs: { status: "skipped" }, gpci: { status: "skipped" } };

  if (want("mpfs")) {
    if (!p.pprrvu) out.mpfs = { status: "failed", entry: null, problems: [`no PPRRVU csv/xlsx in the zip (entries: ${p.names.slice(0, 12).join(", ")})`] };
    else {
      const problems = pprrvuProblems(p.pprrvu);
      if (problems.length) out.mpfs = { status: "failed", entry: p.pprrvuEntry, problems, convFactor: p.pprrvu.convFactor };
      else {
        try {
          const { written, components } = await persistMpfs(db, p.pprrvu.rows);
          out.mpfs = { status: "loaded", rows: written, convFactor: p.pprrvu.convFactor, components, entry: p.pprrvuEntry, notes: p.pprrvu.errors };
        } catch (e: any) { out.mpfs = { status: "failed", entry: p.pprrvuEntry, problems: [e?.message || String(e)] }; }
      }
    }
    if (out.mpfs.status === "loaded") {
      await sourceRow(db, "mpfs", { vintage: release || "unknown release", source_url: o.sourceUrl ?? null, status: "ok", row_count: out.mpfs.rows, last_refreshed: new Date().toISOString(), last_error: out.mpfs.components ? null : "RVU components not stored: run supabase-wave3-migration.sql" });
    } else await sourceRow(db, "mpfs", { status: "error", last_error: (out.mpfs.problems || []).join("; ").slice(0, 900) });
  }

  if (want("gpci")) {
    if (!p.gpci) out.gpci = { status: "failed", entry: null, problems: ["no GPCI csv/xlsx in the zip"] };
    else {
      const problems = gpciProblems(p.gpci);
      if (problems.length) out.gpci = { status: "failed", entry: p.gpciEntry, year: p.gpci.year, problems };
      else {
        try {
          const n = await persistGpci(db, p.gpci.rows, p.gpci.year!, `${release || "RVU zip"}: ${p.gpciEntry}`);
          out.gpci = { status: "loaded", rows: n, year: p.gpci.year, entry: p.gpciEntry };
        } catch (e: any) { out.gpci = { status: "failed", entry: p.gpciEntry, year: p.gpci.year, problems: [e?.message || String(e)] }; }
      }
    }
    if (out.gpci.status === "loaded") {
      await sourceRow(db, "gpci", { vintage: `${out.gpci.year} (${release || "RVU zip"})`, source_url: o.sourceUrl ?? null, status: "ok", row_count: out.gpci.rows, last_refreshed: new Date().toISOString(), last_error: null });
    } else await sourceRow(db, "gpci", { status: "error", last_error: (out.gpci.problems || []).join("; ").slice(0, 900) });
  }
  return out;
}

// ── Finding and downloading the current zip ─────────────────
const QLET = ["a", "b", "c", "d"];
/** The release pages to try, newest first (next year's A, then this year's D..A, then last year's D). */
export function rvuReleaseCandidates(now = new Date()): string[] {
  const y = now.getUTCFullYear() % 100;
  const out: string[] = [];
  const q = Math.floor(now.getUTCMonth() / 3);   // 0..3
  if (now.getUTCMonth() >= 10) out.push(`rvu${String((y + 1) % 100).padStart(2, "0")}a`);
  for (let i = q; i >= 0; i--) out.push(`rvu${String(y).padStart(2, "0")}${QLET[i]}`);
  out.push(`rvu${String((y + 99) % 100).padStart(2, "0")}d`);
  return out;
}

/** The /files/zip/rvu*.zip links on a CMS release page (or the landing page). */
export function rvuZipLinks(html: string): string[] {
  const set = new Set<string>();
  for (const m of String(html).matchAll(/(?:href|file)=["']?([^"'&> ]*\/files\/zip\/[^"'&> ]*rvu[^"'&> ]*\.zip)/gi)) {
    let u = m[1];
    if (u.includes("file=")) u = decodeURIComponent(u.split("file=").pop()!);
    set.add(u.startsWith("http") ? u : `https://www.cms.gov${u}`);
  }
  return [...set];
}

async function fetchZip(url: string): Promise<Buffer | null> {
  const res = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow" });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b ? buf : null;
}

/**
 * Download the newest posted RVU zip. A release whose effective quarter has not
 * started yet (next year's A file posted in November) is skipped unless
 * `includeUpcoming` is set, so a mid-year run never loads next year's values.
 */
export async function downloadCurrentRvuZip(o: { now?: Date; includeUpcoming?: boolean; url?: string | null } = {}): Promise<{ buf: Buffer; url: string }> {
  if (o.url) {
    const b = await fetchZip(o.url);
    if (!b) throw new Error(`${o.url} did not return a zip`);
    return { buf: b, url: o.url };
  }
  const now = o.now || new Date();
  const tried: string[] = [];
  for (const rel of rvuReleaseCandidates(now)) {
    const yy = 2000 + parseInt(rel.slice(3, 5), 10), qi = QLET.indexOf(rel[5]);
    if (!o.includeUpcoming && Date.UTC(yy, qi * 3, 1) > now.getTime()) continue;
    const page = `${RVU_LANDING}/${rel}`;
    tried.push(page);
    let html = "";
    try { const r = await fetch(page, { headers: { "User-Agent": UA } }); if (r.ok) html = await r.text(); } catch { /* next */ }
    for (const u of rvuZipLinks(html)) {
      try { const b = await fetchZip(u); if (b) return { buf: b, url: u }; } catch { /* next */ }
    }
  }
  throw new Error(`no RVU zip could be downloaded (tried ${tried.join(", ")})`);
}
