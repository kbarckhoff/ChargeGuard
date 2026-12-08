// ─── CMS reference refresh (GitHub Action + manual) ──────────
// Pulls the free public CMS files, validates each download, and upserts the
// owned columns into Supabase cms_reference. Same validate-before-swap guard as
// the in-app refresher: a bad/format-changed file records an error and leaves
// the live data untouched.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/refresh-reference.mjs
//   ONLY=clfs,asp node scripts/refresh-reference.mjs      # subset
//   FORCE=true node scripts/refresh-reference.mjs         # ignore due dates
//   ONLY=mpfs RVU_ZIP=./rvu26d.zip node --experimental-strip-types scripts/refresh-reference.mjs
//                                                         # MPFS RVUs + GPCI from a downloaded RVU zip
// The mpfs source imports src/lib/cms-rvu.ts, and level_benchmarks / clia_waived /
// lab_ncd import src/lib/reference-wave4-load.ts, so run with --experimental-strip-types (Node 22).
//
// Resolver strategy (CMS landing pages are JS-rendered, so scraping them for a
// .zip link fails): each source builds an ordered list of DIRECT candidate URLs
// at https://www.cms.gov/files/zip/<slug>.zip for the most recent quarters and
// probes them; if none resolve it falls back to scraping a page's HTML for any
// /files/zip/*.zip href (also unwrapping CMS "?file=" license links).
import { createClient } from "@supabase/supabase-js";
import AdmZip from "adm-zip";
import { readSheets } from "./lib/sheet.mjs";

const URL = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!URL || !KEY) { console.error("Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY"); process.exit(1); }
const db = createClient(URL, KEY, { auth: { autoRefreshToken: false, persistSession: false } });
const UA = "Mozilla/5.0 (ChargeGuard reference refresher)";

const norm = (v) => {
  if (v == null) return "";
  let s = String(v).trim().toUpperCase().replace(/\.0+$/, "");
  if (/^\d+$/.test(s)) return s.padStart(5, "0");
  const m = s.match(/^([A-Z])(\d+)$/);
  return m ? m[1] + m[2].padStart(4, "0") : s;
};
const str = (v) => (v == null || v === "" ? null : String(v).trim());
const num = (v) => { const n = parseFloat(String(v).replace(/[$,]/g, "")); return isNaN(n) ? 0 : n; };
const pick = (row, ...needles) => {
  const keys = Object.keys(row);
  for (const n of needles) {
    const k = keys.find((key) => key.toLowerCase().replace(/\s+/g, " ").trim().includes(n));
    if (k != null) return row[k];
  }
  return undefined;
};

// ── Robust zip resolution ──
// The 3 most recent quarter releases (next/current/prev), newest first, so we
// pick the newest that's actually posted (CMS posts Q4 around Oct 1, etc).
const QMONTH = ["january", "april", "july", "october"];
function quarterCandidates(now = new Date()) {
  const out = [];
  const y = now.getUTCFullYear();
  for (const yy of [y + 1, y, y - 1]) {
    for (let qi = 3; qi >= 0; qi--) {
      const start = Date.UTC(yy, qi * 3, 1);
      // Only quarters already in effect (a January file posted in December waits until January 1).
      if (start <= now.getTime()) out.push({ m: QMONTH[qi], y: yy, qn: qi + 1, letter: "ABCD"[qi], start });
    }
  }
  out.sort((a, b) => b.start - a.start);
  return out.slice(0, 3);
}
async function fetchBuf(url, tries = 3) {
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow" });
      // 5xx / 429 are transient (CMS gateway timeouts) — wait and retry.
      if ((res.status >= 500 || res.status === 429) && attempt < tries) { await new Promise((r) => setTimeout(r, 3000 * attempt)); continue; }
      if (!res.ok) return null;
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      const buf = Buffer.from(await res.arrayBuffer());
      // A real zip starts with "PK"; guards against HTML 200s / soft-404s.
      if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return buf;
      if (ct.includes("zip")) return buf;
      return null;
    } catch (e) {
      if (attempt >= tries) throw e;
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  return null;
}
// Try direct candidate URLs (slugs under /files/zip/), first hit wins.
async function tryDirect(slugs) {
  for (const s of slugs) {
    const url = s.startsWith("http") ? s : `https://www.cms.gov/files/zip/${s}`;
    try { const buf = await fetchBuf(url); if (buf) return { buf, url }; } catch { /* next */ }
  }
  return null;
}
// Fallback: scrape a page's HTML for any /files/zip/*.zip href (unwrapping the
// CMS "?file=/files/zip/..." AMA-license links), filter by include/exclude, pick
// the newest by embedded 20xx, and download it.
async function scrapePage(pageUrl, include = [], exclude = []) {
  let html;
  try { html = await (await fetch(pageUrl, { headers: { "User-Agent": UA } })).text(); } catch { return null; }
  const zips = new Set();
  for (const m of html.matchAll(/(?:href|file)=["']?([^"'&> ]*\/files\/zip\/[^"'&> ]+\.zip)/gi)) {
    let u = m[1];
    if (u.includes("file=")) u = decodeURIComponent(u.split("file=").pop());
    zips.add(u.startsWith("http") ? u : `https://www.cms.gov${u}`);
  }
  let pool = [...zips].filter((u) => include.every((i) => new RegExp(i, "i").test(u)) && !exclude.some((e) => new RegExp(e, "i").test(u)));
  if (!pool.length) pool = [...zips];
  pool.sort((a, b) => (b.match(/20\d\d/g)?.pop() || "").localeCompare(a.match(/20\d\d/g)?.pop() || ""));
  for (const u of pool) { try { const buf = await fetchBuf(u); if (buf) return { buf, url: u }; } catch { /* next */ } }
  return null;
}
// The CMS source file URL of the release the current source actually loaded —
// recorded so the References page can show the real quarter + a link to verify.
let lastResolvedUrl = null;
async function resolveZip({ slugs = [], pages = [], include = [], exclude = [] }) {
  const direct = await tryDirect(slugs);
  if (direct) { lastResolvedUrl = direct.url; return direct; }
  for (const p of pages) { const hit = await scrapePage(p, include, exclude); if (hit) { lastResolvedUrl = hit.url; return hit; } }
  throw new Error("no resolvable zip (tried direct slugs + page scrape; CMS layout/date may have shifted)");
}

// Derive a human release label ("October 2026", "July 2026") from a CMS file URL,
// so "Loaded: …" shows the real quarter instead of just the year.
function labelFromUrl(url) {
  const u = String(url || "").toLowerCase();
  const CAP = (s) => s[0].toUpperCase() + s.slice(1);
  const QBYNUM = { 1: "January", 2: "April", 3: "July", 4: "October" };
  const QBYLET = { a: "January", b: "April", c: "July", d: "October" };
  let m;
  if ((m = u.match(/(january|april|july|october)-?(20\d\d)/))) return `${CAP(m[1])} ${m[2]}`;
  if ((m = u.match(/(20\d\d)-(january|april|july|october)/))) return `${CAP(m[2])} ${m[1]}`;
  if ((m = u.match(/rvu(\d\d)([a-d])/))) return `${QBYLET[m[2]]} 20${m[1]}`;
  if ((m = u.match(/(\d\d)clabq(\d)/))) return `${QBYNUM[m[2]]} 20${m[1]}`;
  if ((m = u.match(/20\d\d/))) return m[0];
  return "";
}

// ── Spreadsheet extraction ──
// All tables (every xlsx/csv/txt entry × every sheet) from a zip buffer.
async function tablesFromZip(buf, excludeEntry = "crosswalk|ndc|readme|layout") {
  const zip = new AdmZip(buf);
  const tables = [];
  for (const e of zip.getEntries()) {
    if (!/\.(xlsx|xls|csv|txt)$/i.test(e.entryName)) continue;
    if (new RegExp(excludeEntry, "i").test(e.entryName)) continue;
    let sheets; try { sheets = await readSheets(e.getData()); } catch { continue; }
    for (const sh of sheets) {
      if (sh.rows.length) tables.push({ name: `${e.entryName}:${sh.name}`, rows: sh.rows });
    }
  }
  return tables;
}
// Header-keyed rows from the table that yields the MOST rows (avoids picking a
// cover/notes sheet that merely mentions "HCPCS").
async function rowsFromZip(buf, hint = "hcpcs") {
  const tables = await tablesFromZip(buf);
  let best = [];
  for (const t of tables) {
    const hi = t.rows.findIndex((r) => r.some((c) => String(c).toLowerCase().includes(hint)));
    if (hi < 0) continue;
    const headers = t.rows[hi].map((c) => String(c ?? ""));
    const out = [];
    for (let i = hi + 1; i < t.rows.length; i++) { const o = {}; t.rows[i].forEach((c, j) => { o[headers[j] || `c${j}`] = c; }); out.push(o); }
    if (out.length > best.length) best = out;
  }
  return best;
}
// Raw text of the first zip entry matching `re` (for fixed-width files like CLFS).
function rawTextFromZip(buf, re) {
  const zip = new AdmZip(buf);
  const e = zip.getEntries().find((x) => re.test(x.entryName) && !/readme|layout|record/i.test(x.entryName));
  return e ? e.getData().toString("latin1") : "";
}
function findHeaderRow(rows, hints) {
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const short = rows[i].map((c) => String(c)).filter((c) => c.length <= 40).map((c) => c.toLowerCase());
    if (hints.filter((h) => short.some((c) => c.includes(h))).length >= 2) return i;
  }
  return -1;
}
function pickTable(tables, { prefer = [], avoid = [], hints = [] }) {
  for (const re of prefer) { const t = tables.find((t) => re.test(t.name) && !avoid.some((a) => a.test(t.name))); if (t) return t; }
  return tables.find((t) => !avoid.some((a) => a.test(t.name)) && findHeaderRow(t.rows, hints) >= 0) || tables[0];
}

// cms_gpci from a parsed GPCI table (src/lib/cms-rvu.ts parseGpciGrid): replaces that year's rows.
async function loadGpci(g, sourceFile, url) {
  const { error: delErr } = await db.from("cms_gpci").delete().eq("year", g.year);
  if (delErr) { console.error(`    gpci: NOT loaded (${delErr.message}; run supabase-locality-levels-migration.sql)`); return; }
  for (let i = 0; i < g.rows.length; i += 500) {
    const { error } = await db.from("cms_gpci").insert(g.rows.slice(i, i + 500).map((r) => ({ ...r, year: g.year, source_file: sourceFile })));
    if (error) { console.error(`    gpci: insert failed after ${i} rows (${error.message})`); return; }
  }
  await db.from("cms_reference_sources").upsert({ key: "gpci", vintage: `${g.year} (${sourceFile})`, source_url: url || null, status: "ok", row_count: g.rows.length, last_refreshed: new Date().toISOString(), last_checked: new Date().toISOString(), last_error: null }, { onConflict: "key" });
  console.log(`    gpci: ${g.rows.length} localities for ${g.year}`);
}

// key → { cadence, effective, owned:[cols], minRows, refresh():ParsedRow[] }
const SOURCES = {
  asp: {
    cadence: "quarterly", effective: "2026-07-01", owned: ["asp", "dosage"], minRows: 400,
    refresh: async () => {
      const q = quarterCandidates();
      const slugs = q.flatMap((c) => [
        `${c.m}-${c.y}-medicare-part-b-payment-limit-files.zip`,
        `${c.m}-${c.y}-medicare-part-b-payment-limit-files-final-file.zip`,
        `${c.m}-${c.y}-medicare-part-b-payment-limit-files-preliminary.zip`,
        `${c.m}-${c.y}-asp-pricing-file.zip`,
      ]);
      const { buf } = await resolveZip({ slugs, pages: ["https://www.cms.gov/medicare/payment/part-b-drugs/asp-pricing-files"], include: ["payment-limit|asp"], exclude: ["crosswalk", "ndc"] });
      return (await rowsFromZip(buf)).map((r) => ({ hcpcs: norm(pick(r, "hcpcs code", "hcpcs")), asp: str(pick(r, "payment limit", "limit")), dosage: str(pick(r, "dosage")) })).filter((r) => r.hcpcs);
    },
  },
  clfs: {
    cadence: "quarterly", effective: "2026-01-01", owned: ["clfs"], minRows: 800,
    refresh: async () => {
      // CLFS ships csv/xlsx/txt with a multi-row title + AMA preamble before the
      // real header. Parse one buffer → [{hcpcs, clfs}]. Handles both the raw CSV
      // text and (fallback) any xlsx/txt sheet in the zip.
      const splitCsv = (line) => {
        const o = []; let cur = "", q = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
          else if (ch === "," && !q) { o.push(cur); cur = ""; }
          else cur += ch;
        }
        o.push(cur); return o;
      };
      const norml = (h) => String(h ?? "").replace(/"/g, "").toLowerCase().replace(/\s+/g, " ").trim();
      const rowsFromLines = (lines) => {
        let hi = -1, headers = null;
        for (let i = 0; i < Math.min(lines.length, 80); i++) {
          const cells = splitCsv(lines[i]).map(norml);
          if (cells.some((h) => /^hcpcs( code)?s?$/.test(h))) { hi = i; headers = cells; break; }
        }
        if (hi < 0) return [];
        const hc = headers.findIndex((h) => /^hcpcs( code)?s?$/.test(h));
        const pay = headers.findIndex((h) => /(payment|rate|fee|amount|price)/.test(h) && !/date|effective|hcpcs|mod/.test(h));
        if (hc < 0 || pay < 0) return [];
        const out = [];
        for (const l of lines.slice(hi + 1)) {
          if (!l.trim()) continue;
          const cols = splitCsv(l);
          const code = norm((cols[hc] || "").replace(/"/g, ""));
          if (!/^[A-Z0-9]{5}$/.test(code)) continue;
          const amt = num((cols[pay] || "").replace(/"/g, ""));
          if (!(amt > 0)) continue;
          out.push({ hcpcs: code, clfs: amt.toFixed(2) });
        }
        return out;
      };
      const parseClfs = async (buf) => {
        // 1) raw CSV / TXT text
        const text = rawTextFromZip(buf, /\.csv$/i) || rawTextFromZip(buf, /\.txt$/i);
        let out = text ? rowsFromLines(text.split(/\r?\n/)) : [];
        if (out.length) return out;
        // 2) any xlsx/csv/txt sheet in the zip, turned into CSV-ish lines
        for (const t of await tablesFromZip(buf)) {
          const lines = t.rows.map((r) => r.map((c) => String(c ?? "").replace(/,/g, " ")).join(","));
          out = rowsFromLines(lines);
          if (out.length) return out;
        }
        return []; // e.g. a PDF-only release — unparseable here
      };

      // Try each recent quarter, newest first, and use the first that actually
      // parses — so a PDF-only Q4 falls back to the most recent spreadsheet
      // quarter (CLFS is set annually, so the prior quarter is still accurate).
      const q = quarterCandidates();
      const candidates = q.map((c) => `https://www.cms.gov/files/zip/${String(c.y).slice(2)}clabq${c.qn}.zip`);
      for (const url of candidates) {
        let buf = null; try { buf = await fetchBuf(url); } catch { buf = null; }
        if (!buf) continue;
        const out = await parseClfs(buf);
        console.log(`    clfs: ${out.length} rows from ${url}`);
        if (out.length >= 100) { lastResolvedUrl = url; return { rows: out, url }; }
        if (out.length === 0) console.log(`    clfs: ${url} not parseable (likely PDF-only) — trying older quarter`);
      }
      // Last resort: scrape the CLFS files page for any clab zip.
      const { buf, url } = await resolveZip({ slugs: [], pages: ["https://www.cms.gov/medicare/payment/fee-schedules/clinical-laboratory-fee-schedule-clfs/files"], include: ["clab"] });
      const out = await parseClfs(buf);
      console.log(`    clfs: ${out.length} rows from scraped ${url}`);
      return { rows: out, url };
    },
  },
  addendum_b: {
    // Addendum B carries per-HCPCS Status Indicator, short description AND the
    // OPPS payment rate, so it feeds apc_payment directly (no separate A join).
    cadence: "quarterly", effective: "2026-04-01", owned: ["si", "short_desc", "apc_payment"], minRows: 8000,
    refresh: async () => {
      const q = quarterCandidates();
      const slugs = q.flatMap((c) => [`${c.m}-${c.y}-opps-addendum-b.zip`, `${c.m}-${c.y}-addendum-b.zip`]);
      const { buf } = await resolveZip({
        slugs,
        pages: ["https://www.cms.gov/medicare/payment/prospective-payment-systems/hospital-outpatient-pps/quarterly-addenda-updates"],
        include: ["addendum.?b"], exclude: [],
      });
      return (await rowsFromZip(buf)).map((r) => ({
        hcpcs: norm(pick(r, "hcpcs")),
        si: str(pick(r, "status indicator", "si")),
        short_desc: str(pick(r, "short desc", "descriptor")),
        apc_payment: str(pick(r, "payment rate", "payment")),
      })).filter((r) => r.hcpcs);
    },
  },
  mpfs: {
    // The PFS Relative Value zip (RVU<yy><A-D>). The PPRRVU table gives the work,
    // PE (facility + non-facility) and MP RVUs and the conversion factor (read
    // from the file's CONV FACTOR column, never hard-coded); national amounts =
    // total RVUs x CF. The GPCI table in the same zip loads cms_gpci (see
    // loadGpci below). Parsers: src/lib/cms-rvu.ts (shared with the app).
    // RVU_ZIP=/path/to/rvu26d.zip loads a file downloaded by hand instead.
    cadence: "quarterly", effective: "2026-01-01",
    owned: ["mc_fee", "mc_rvu", "pf_fee", "pf_rvu", "work_rvu", "pe_rvu_nf", "pe_rvu_fac", "mp_rvu", "conv_factor"],
    ownedFallback: ["mc_fee", "mc_rvu", "pf_fee", "pf_rvu"],
    minRows: 5000,
    refresh: async () => {
      const rvu = await import("../src/lib/cms-rvu.ts");
      let buf, url;
      if (process.env.RVU_ZIP) {
        const fs = await import("node:fs");
        buf = fs.readFileSync(process.env.RVU_ZIP);
        url = `file:${process.env.RVU_ZIP.split(/[\\/]/).pop()}`;
      } else {
        // Release pages in effect now, newest first (a release whose quarter has not started is skipped).
        const now = new Date();
        const pages = quarterCandidates(now).filter((c) => c.start <= now.getTime())
          .map((c) => `https://www.cms.gov/medicare/payment/fee-schedules/physician/pfs-relative-value-files/rvu${String(c.y).slice(2)}${c.letter.toLowerCase()}`);
        ({ buf, url } = await resolveZip({ slugs: [], pages, include: ["rvu"], exclude: ["gpci", "oppscap"] }));
      }
      const zip = new AdmZip(buf);
      const entries = zip.getEntries();
      const pick = rvu.pickRvuEntries(entries.map((e) => e.entryName));
      const grid = async (name) => {
        const data = entries.find((e) => e.entryName === name).getData();
        if (/\.csv$/i.test(name)) return rvu.csvGrid(data.toString("latin1"));
        const sheets = await readSheets(data);
        return sheets.sort((a, b) => b.rows.length - a.rows.length)[0]?.rows || [];
      };
      if (!pick.pprrvu) throw new Error(`no PPRRVU csv/xlsx in ${url}`);
      const pp = rvu.parsePprrvuGrid(await grid(pick.pprrvu));
      const problems = rvu.pprrvuProblems(pp, 5000);
      if (problems.length) throw new Error(`${pick.pprrvu}: ${problems.join("; ")}`);
      console.log(`    mpfs: ${pp.rows.length} codes from ${pick.pprrvu}, conversion factor ${pp.convFactor} (${pp.checked} rows checked against the totals)`);
      for (const n of pp.errors) console.log(`    mpfs note: ${n}`);
      // GPCI from the same zip (its own table, its own validation).
      if (pick.gpci) {
        const g = rvu.parseGpciGrid(await grid(pick.gpci));
        const gp = rvu.gpciProblems(g);
        if (gp.length) console.error(`    gpci: NOT loaded (${gp.join("; ")})`);
        else await loadGpci(g, `${rvu.rvuReleaseFrom(url) || "RVU zip"}: ${pick.gpci}`, url);
      } else console.error("    gpci: no GPCI table in the zip");
      lastResolvedUrl = url;
      return { rows: pp.rows, url };
    },
  },
  hcpcs: {
    // Alpha-numeric HCPCS (ANWEB) file → retired-code flag from the termination
    // date / action code, so deleted codes get flagged for replacement.
    cadence: "quarterly", effective: "2026-04-01", owned: ["retired"], minRows: 5000,
    refresh: async () => {
      const q = quarterCandidates();
      const slugs = q.flatMap((c) => [`${c.m}-${c.y}-alpha-numeric-hcpcs-file.zip`, `${c.m}-${c.y}-alpha-numeric-hcpcs-files.zip`]);
      const { buf } = await resolveZip({ slugs, pages: ["https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system/quarterly-update"], include: ["hcpcs"], exclude: ["record", "layout"] });
      const rows = await rowsFromZip(buf, "hcpc");
      const now = Date.now();
      const isPast = (v) => { if (!v) return false; const t = Date.parse(String(v)); return !isNaN(t) && t < now; };
      return rows.map((r) => {
        const code = norm(pick(r, "hcpc"));
        const term = pick(r, "termination date", "term date");
        const action = String(pick(r, "action code") || "").trim().toUpperCase();
        const retired = (isPast(term) || action === "D") ? "YES" : null;
        return { hcpcs: code, retired };
      }).filter((r) => r.hcpcs);
    },
  },
};

// ── Wave 4: sources with their own tables (src/lib/reference-wave4-load.ts, shared with the app) ──
// Each resolves the newest release, validates it and replaces its rows itself
// (level_benchmarks + apc_hcpcs_map, clia_waived_tests, lab_ncd*), and records
// vintage + source URL on cms_reference_sources. Hand-downloaded files:
//   CLIA_FILE=./waived-list.xlsx  LAB_NCD_FILE=./lab-code-list.zip
const wave4 = () => import("../src/lib/reference-wave4-load.ts");
const sheetsForWave4 = async (buf) => (await readSheets(buf)).map((s) => ({ name: s.name, rows: s.rows }));
const fileArg = async (env) => { if (!process.env[env]) return {}; const fs = await import("node:fs"); return { buf: new Uint8Array(fs.readFileSync(process.env[env])), fileName: process.env[env].split(/[\\/]/).pop() }; };
// level_benchmarks and clia_waived are resumable in the app (60 s requests); here
// they run to the end in one process. CLIA is built from the CMS "New Waived
// Tests" change requests (CLIA_FULL=true rebuilds from 2010; CLIA_FILE loads a list by hand).
const OWN_TABLE = {
  level_benchmarks: { cadence: "annual", effective: "2000-01-01", run: async () => (await wave4()).loadLevelBenchmarks(db) },
  clia_waived: { cadence: "quarterly", effective: "2000-01-01", run: async () => (await wave4()).loadCliaWaived(db, { ...(await fileArg("CLIA_FILE")), full: String(process.env.CLIA_FULL).toLowerCase() === "true", readSheets: sheetsForWave4 }) },
  lab_ncd: { cadence: "quarterly", effective: "2000-01-01", run: async () => (await wave4()).loadLabNcd(db, { ...(await fileArg("LAB_NCD_FILE")), readSheets: sheetsForWave4 }) },
};

function nextRelease(cadence, from) {
  const y = from.getUTCFullYear();
  if (cadence === "annual") { const jan = Date.UTC(y, 0, 1); return new Date(from.getTime() >= jan ? Date.UTC(y + 1, 0, 1) : jan); }
  for (const m of [0, 3, 6, 9]) { const d = Date.UTC(y, m, 1); if (d > from.getTime()) return new Date(d); }
  return new Date(Date.UTC(y + 1, 0, 1));
}
const isDue = (s) => Date.now() >= nextRelease(s.cadence, new Date(s.effective + "T00:00:00Z")).getTime();

function validate(rows, minRows) {
  if (!rows?.length) return "no rows parsed";
  if (rows.length < minRows) return `only ${rows.length} rows (expected >= ${minRows}) - likely a format change`;
  if (rows.filter((r) => r.hcpcs).length / rows.length < 0.95) return ">5% of rows missing a HCPCS key";
  return null;
}

async function persist(key, owned, rows, url, fallback = null) {
  const vintage = labelFromUrl(url) || String(new Date().getUTCFullYear());
  // A HCPCS can appear more than once in a CMS file; collapse to one row (last
  // wins) so the batch upsert doesn't hit "ON CONFLICT ... cannot affect row a
  // second time".
  const seen = new Map();
  for (const r of rows) if (r.hcpcs) seen.set(r.hcpcs, r);
  const uniq = [...seen.values()];
  let written = 0;
  for (let i = 0; i < uniq.length; i += 1000) {
    const batch = uniq.slice(i, i + 1000).map((r) => { const rec = { hcpcs: r.hcpcs }; for (const c of owned) rec[c] = r[c] ?? null; return rec; });
    let { error } = await db.from("cms_reference").upsert(batch, { onConflict: "hcpcs" });
    if (error && fallback && /column/i.test(error.message)) {
      console.error(`    ${key}: ${error.message}; loading without the extra columns (run supabase-wave3-migration.sql)`);
      owned = fallback; fallback = null;
      const b2 = uniq.slice(i, i + 1000).map((r) => { const rec = { hcpcs: r.hcpcs }; for (const c of owned) rec[c] = r[c] ?? null; return rec; });
      ({ error } = await db.from("cms_reference").upsert(b2, { onConflict: "hcpcs" }));
    }
    if (error) throw new Error(error.message);
    written += batch.length;
  }
  await db.from("cms_reference_sources").upsert({ key, vintage, source_url: url || null, status: "ok", row_count: written, last_refreshed: new Date().toISOString(), last_checked: new Date().toISOString(), last_error: null }, { onConflict: "key" });
  console.log(`    persisted ${key}: vintage="${vintage}" from ${url || "(unknown url)"}`);
  return written;
}

const only = (process.env.ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
const force = String(process.env.FORCE).toLowerCase() === "true";
const targets = Object.entries(SOURCES).filter(([k, s]) => (only.length ? only.includes(k) : (force || isDue(s))));
const ownTargets = Object.entries(OWN_TABLE).filter(([k, s]) => (only.length ? only.includes(k) : (force || isDue(s))));
console.log(`Refreshing: ${[...targets, ...ownTargets].map(([k]) => k).join(", ") || "(nothing due)"}`);

let failures = 0;
for (const [key, s] of ownTargets) {
  try {
    const r = await s.run();
    for (const n of r.notes || []) console.log(`    ${key} note: ${n}`);
    if (r.status !== "loaded") throw new Error((r.problems || []).join("; ") || "not loaded");
    if ((r.problems || []).length) console.error(`  ${key}: partly loaded - ${r.problems.join("; ")}`);
    console.log(`  ${key}: refreshed ${r.rows} rows, vintage "${r.vintage}" from ${r.sourceUrl || "(file)"}`);
  } catch (e) {
    failures++;
    console.error(`  ${key}: FAILED - ${e.message}`);   // the loader already recorded the error on cms_reference_sources
  }
}
for (const [key, s] of targets) {
  try {
    lastResolvedUrl = null;
    const res = await s.refresh(s);
    const rows = Array.isArray(res) ? res : (res?.rows || []);
    const url = (res && !Array.isArray(res) && res.url) || lastResolvedUrl;
    const bad = validate(rows, s.minRows);
    if (bad) throw new Error(bad);
    const n = await persist(key, s.owned, rows, url, s.ownedFallback || null);
    console.log(`  ${key}: refreshed ${n} rows`);
  } catch (e) {
    failures++;
    console.error(`  ${key}: FAILED - ${e.message}`);
    try { await db.from("cms_reference_sources").upsert({ key, status: "error", last_error: e.message, last_checked: new Date().toISOString() }, { onConflict: "key" }); } catch {}
  }
}
process.exit(failures ? 1 : 0);
