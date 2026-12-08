/* Reference refresh: resumable level benchmarks (data.cms.gov), the CLIA waived
 * list built from CMS "New Waived Tests" change requests, and the one refresh
 * route / button for every reference source.
 *
 * Everything here runs against FAKE servers (no network): a fake data.cms.gov
 * data API (catalog, data-viewer, data/stats, paged data with filter / column)
 * and a fake www.cms.gov (transmittal index pages, transmittal pages, CR PDFs,
 * an xlsx attachment). Fixtures: scripts/verify/fixtures/reference-wave4/clia-cr/.
 * REAL CMS content in them: the text of CR R13465CP (CR 14273, New Waived Tests,
 * effective January 1, 2026), an excerpt of R13884CP (CR 14569, October 2026
 * CLFS + CLIA quarterly update, its "Q4 New Codes" and deleted-codes tables), the
 * layout of the 2025 transmittal index page and the R13465CP page, and the
 * vaccine pricing table rows. Everything else (other CRs and their codes, the
 * level benchmark rows beyond the wave 4 fixtures) is TEST content shaped like
 * the real files. Nothing here proves the live CMS pages still look like this.
 *
 * Run: compiled to CJS, then `node -r ./_alias.js scripts/verify/run-reference-refresh.js` from .verify-dist.
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import {
  retryConfig, fetchRetry, stepLevelBenchmarks, loadLevelBenchmarks, buildApcBenchmarks, buildEmBenchmarks, DATA_CMS, LEVEL_PART_LABEL, JOBS_MIGRATION,
  parseTransmittalIndex, transmittalDocLinks, isCliaTransmittal, parseWaivedCrText, parseWaivedCrGrid, buildCliaCrRows, cliaCrProblems, cliaCrVintage,
  stepCliaWaived, loadCliaWaived, transmittalIndexUrl, TRANSMITTALS_BASE, CLIA_ARCHIVE_INDEX, CLIA_CODE_RE, CLIA_SOURCE_TEXT, pdfText, memoryJobStore, runToEnd,
} from "@/lib/reference-wave4-load";
import { appReadSheets } from "@/lib/reference-wave4";
import { REFERENCE_SOURCES } from "@/lib/reference-sources";
import { loaderKind, MANUAL_NOTE, runReferenceStep, refreshStatusCode } from "@/lib/reference-dispatch";
import { hasRefresher, parseVaccinePricingHtml, clfsRowsFromLines, labelFromUrl } from "@/lib/reference-refresh";
import { writeWorkbook } from "@/lib/sheet";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => { cond ? (pass++, console.log(`  PASS  ${name}`)) : (fail++, console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 700) : ""}`)); };
const ROOT = path.resolve(__dirname, "../../..");
const FX = path.join(ROOT, "scripts/verify/fixtures/reference-wave4");
const fx = (n: string) => fs.readFileSync(path.join(FX, n));
const src = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
retryConfig.baseMs = 5;   // fast backoff in tests

// ── In-memory database (the Supabase client subset the loaders use) ──
class MiniDb {
  tables: Record<string, any[]> = {};
  missingTables = new Set<string>();
  from(t: string) { return new MiniQ(this, t); }
}
class MiniQ {
  private op = "select"; private rows: any[] = []; private filt: ((r: any) => boolean)[] = []; private conflict = ""; private lim: number | null = null; private rng: [number, number] | null = null; private single = false;
  constructor(private db: MiniDb, private t: string) {}
  select(_c?: string) { return this; }
  upsert(rows: any, o: any) { this.op = "upsert"; this.rows = Array.isArray(rows) ? rows : [rows]; this.conflict = o?.onConflict || "id"; return this; }
  insert(rows: any) { this.op = "insert"; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
  delete() { this.op = "delete"; return this; }
  eq(c: string, v: any) { this.filt.push((r) => r[c] === v); return this; }
  neq(c: string, v: any) { this.filt.push((r) => r[c] !== v); return this; }
  in(c: string, vs: any[]) { this.filt.push((r) => vs.includes(r[c])); return this; }
  limit(n: number) { this.lim = n; return this; }
  range(a: number, b: number) { this.rng = [a, b]; return this; }
  maybeSingle() { this.single = true; return this; }
  then(res: any, rej: any) { return Promise.resolve(this.exec()).then(res, rej); }
  private exec(): any {
    if (this.db.missingTables.has(this.t)) return { data: null, error: { code: "42P01", message: `relation "${this.t}" does not exist` } };
    const T = (this.db.tables[this.t] = this.db.tables[this.t] || []);
    const match = (r: any) => this.filt.every((f) => f(r));
    if (this.op === "delete") { this.db.tables[this.t] = T.filter((r) => !match(r)); return { error: null }; }
    if (this.op === "select") {
      let out = T.filter(match);
      if (this.rng) out = out.slice(this.rng[0], this.rng[1] + 1);
      if (this.lim != null) out = out.slice(0, this.lim);
      return this.single ? { data: out[0] ?? null, error: null } : { data: JSON.parse(JSON.stringify(out)), error: null };
    }
    for (const r of this.rows) {
      const i = this.op === "upsert" ? T.findIndex((x) => x[this.conflict] === r[this.conflict]) : -1;
      if (i >= 0) T[i] = { ...T[i], ...JSON.parse(JSON.stringify(r)) }; else T.push(JSON.parse(JSON.stringify(r)));
    }
    return { error: null };
  }
}
const resp = (status: number, body: any, type = "application/json") => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return { ok: status >= 200 && status < 300, status, headers: { get: (h: string) => (/content-type/i.test(h) ? type : null) }, text: async () => buf.toString("utf8"), json: async () => JSON.parse(buf.toString("utf8")), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
};

// ══ Fake data.cms.gov ══
interface FakeApi { f: (url: string, init?: any) => Promise<any>; calls: string[]; maxInFlight: number; failures: Map<string, number>; }
function fakeDataApi(o: { physician: any[]; outpatient: any[]; delayMs?: number; noSrvcLvlFilter?: boolean; refuseColumns?: boolean; noStats?: boolean }): FakeApi {
  const api: FakeApi = { f: null as any, calls: [], maxInFlight: 0, failures: new Map() };
  let inFlight = 0;
  api.f = async (url: string) => {
    api.calls.push(url);
    inFlight++; api.maxInFlight = Math.max(api.maxInFlight, inFlight);
    try {
      if (o.delayMs) await sleep(o.delayMs);
      const u = decodeURIComponent(url);
      for (const [k, n] of api.failures) if (u.includes(k) && n > 0) { api.failures.set(k, n - 1); return resp(503, { message: "Service Unavailable" }); }
      if (u.includes("/jsonapi/taxonomy_term/dataset")) {
        const title = u.split("filter[name]=")[1];
        const spec = Object.values(DATA_CMS).find((s) => s.title === title);
        return resp(200, { data: spec ? [{ id: spec.key === "physicianGeo" ? "phys-uuid" : "op-uuid", attributes: { name: spec.title, field_term_retired: false } }] : [] });
      }
      const isPhys = u.includes("phys-uuid");
      if (u.includes("/data-viewer")) return resp(200, { meta: { data_file_name: isPhys ? "MUP_PHY_R26_P05_V10_D24_Geo.csv" : "MUP_OUT_RY26_P04_V10_DY24_Geo.csv", data_file_url: "/x.csv" } });
      const filters = [...u.matchAll(/filter\[([^\]]+)\]=([^&]+)/g)].map((m) => [m[1], m[2]] as [string, string]);
      if (o.noSrvcLvlFilter && filters.some(([k]) => k === "Srvc_Lvl")) { if (u.includes("/data/stats")) return resp(200, { found_rows: 0, total_rows: 0 }); return resp(200, []); }
      const all = (isPhys ? o.physician : o.outpatient).filter((r) => filters.every(([k, v]) => String(r[k]) === v));
      if (u.includes("/data/stats")) return o.noStats ? resp(404, {}) : resp(200, { found_rows: all.length, total_rows: (isPhys ? o.physician : o.outpatient).length });
      if (u.includes("/data?")) {
        const cm = u.match(/[?&]column=([^&]+)/);
        if (cm && o.refuseColumns) return resp(400, { message: "unknown column" });
        const size = +(u.match(/size=(\d+)/)?.[1] || 5000), off = +(u.match(/offset=(\d+)/)?.[1] || 0);
        let page = all.slice(off, off + size);
        if (cm) { const cols = cm[1].split(","); page = page.map((r) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]]))); }
        return resp(200, page);
      }
      return resp(404, {});
    } finally { inFlight--; }
  };
  return api;
}
// Datasets big enough for the production minimums (TEST rows around the wave 4 fixture rows).
const PHYS0 = JSON.parse(fx("physician_geo_national.json").toString("utf8")).rows;
const OPPS0 = JSON.parse(fx("outpatient_geo_national.json").toString("utf8")).rows;
const PHYS = [...PHYS0, ...Array.from({ length: 1100 }, (_, i) => ({ ...PHYS0[0], HCPCS_Cd: String(70000 + i), Place_Of_Srvc: "F", Tot_Srvcs: "10" }))];
const famApcs = OPPS0.filter((r: any) => r.Srvc_Lvl === "APC" && /^Level \d/.test(r.APC_Desc) && +r.APC_Cd >= 5051 && +r.APC_Cd <= 5504).map((r: any) => r);
const OPPS = [...OPPS0.filter((r: any) => r.Srvc_Lvl === "APC"), ...Array.from({ length: 420 }, (_, i) => { const a = famApcs[i % famApcs.length]; return { ...a, Srvc_Lvl: "APC-HCPCS", HCPCS_Cd: String(20000 + i), HCPCS_Desc: "TEST", CAPC_Srvcs: "5" }; })];

// ══ Fake www.cms.gov (transmittals) ══
function makePdf(text: string): Buffer {
  const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, " ").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const content = "BT /F1 9 Tf 11 TL 40 800 Td\n" + text.split(/\r?\n/).map((l) => `(${esc(l)}) Tj T*`).join("\n") + "\nET";
  const z = zlib.deflateSync(Buffer.from(content, "latin1"));
  return Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, "latin1"), z, Buffer.from("\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1")]);
}
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const longD = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };
/** A "New Waived Tests" CR in the layout CMS used 2013 to 2024 (TEST content). */
function crText(o: { num: string; cr: string; issued: string; eff: string; codes: [string, string][]; exempt?: boolean }) {
  return [
    "CMS Manual System Department of Health & Human Services (DHHS)",
    "Pub 100-04 Medicare Claims Processing Centers for Medicare & Medicaid Services (CMS)",
    `Transmittal ${o.num} Date: ${longD(o.issued)}`,
    `Change Request ${o.cr}`,
    "SUBJECT: New Waived Tests",
    "I. SUMMARY OF CHANGES: This Change Request (CR) informs contractors of new Clinical Laboratory Improvement Amendments of 1988 (CLIA) waived tests approved by the Food and Drug Administration.",
    `EFFECTIVE DATE: ${longD(o.eff)}`,
    "IMPLEMENTATION DATE: (TEST)",
    "The Current Procedural Terminology (CPT) codes for the following new tests must have the modifier QW to be recognized as a waived test.",
    "CPT Code Effective Date Description",
    ...o.codes.map(([c, n]) => `${c}QW ${longD(o.eff)} ${n}`),
    ...(o.exempt ? ["The CPT codes 81002, 81025, 82270, 82272, 82962, 83026, 84830, 85013, and 85651 do not require a QW modifier to be recognized as a waived test."] : []),
    "ATTACHMENTS: 0",
  ].join("\n");
}
// 110 waived-type lab codes for the TEST change requests (real CPT codes, assigned to TEST CRs).
const CODES = ("82010 82040 82043 82044 82120 82150 82247 82271 82274 82310 82374 82435 82465 82523 82565 82679 82947 82950 82977 82985 83001 83002 83036 83037 83516 83518 83605 83655 83690 83718 83721 83861 83880 83986 84075 84132 84155 84295 84439 84443 84450 84460 84478 84520 84550 84703 85014 85018 85025 85576 85610 86140 86294 86308 86318 86328 86386 86618 86701 86703 86769 86780 86803 87077 87081 87084 87210 87275 87276 87280 87338 87389 87400 87426 87428 87430 87449 87490 87491 87502 87591 87623 87624 87625 87631 87635 87636 87637 87651 87798 87802 87803 87804 87806 87808 87809 87811 87880 87899 80047 80048 80051 80053 80061 80069 80305 81003 89300 G0434 0240U").split(" ");
interface FakeCr { id: string; year: number; issued: string; eff: string; title: string; cr: string; pdf: Buffer | null; detail: boolean; attachments?: { url: string; buf: Buffer }[]; noPdfUrl?: boolean }
function buildCrs(): FakeCr[] {
  const out: FakeCr[] = [];
  let ci = 0, n = 2600;
  for (let y = 2013; y <= 2024; y++) for (const [mi, effM] of [[1, "01"], [7, "07"]] as const) {
    n += 37;
    const issued = `${y}-${String(mi + 1).padStart(2, "0")}-15`;
    const eff = `${y}-${effM}-01`;
    const codes: [string, string][] = [];
    for (let k = 0; k < 5 && ci < CODES.length; k++) codes.push([CODES[ci++], `TEST waived test kit ${ci}`]);
    if (y === 2020 && mi === 1) codes.push(["87880", "TEST strep A kit (again)"]);
    const id = `R${n}CP`, cr = String(9000 + n);
    out.push({ id, year: y, issued, eff, title: "New Waived Tests", cr, pdf: makePdf(crText({ num: String(n), cr, issued, eff, codes, exempt: y === 2016 && mi === 7 })), detail: y % 2 === 0 });
  }
  // 2026: a generated July CR and the REAL October 2026 CLFS + CLIA update (with its xlsx attachment, built below).
  out.push({ id: "R13855CP", year: 2026, issued: "2026-05-29", eff: "2026-07-01", title: "New Waived Tests", cr: "14485", pdf: makePdf(crText({ num: "13855", cr: "14485", issued: "2026-05-29", eff: "2026-07-01", codes: [["87637", "TEST respiratory panel kit"], ["87913", "TEST SARS-CoV-2 mutation kit"]] })), detail: true });
  out.push({ id: "R13884CP", year: 2026, issued: "2026-08-24", eff: "2026-10-01", title: "October 2026 Quarterly Update to the Clinical Laboratory Fee Schedule (CLFS) and Clinical…", cr: "14569", pdf: makePdf(fx("clia-cr/r13884cp.txt").toString("utf8")), detail: true });
  // 2025 (index from the fixture): the REAL R13465CP, a TEST R13120CP on page 2, and a CLFS update without waived codes (no transmittal page: PDF by its file name).
  out.push({ id: "R13465CP", year: 2025, issued: "2025-11-14", eff: "2026-01-01", title: "New Waived Tests", cr: "14273", pdf: makePdf(fx("clia-cr/r13465cp.txt").toString("utf8")), detail: true });
  out.push({ id: "R13120CP", year: 2025, issued: "2025-04-18", eff: "2025-07-01", title: "New Waived Tests", cr: "14066", pdf: makePdf(crText({ num: "13120", cr: "14066", issued: "2025-04-18", eff: "2025-07-01", codes: [["87428", "TEST flu + COVID kit"], ["G2023", "TEST specimen collection (QW in a TEST CR)"]] })), detail: true });
  out.push({ id: "R13390CP", year: 2025, issued: "2025-09-12", eff: "2026-01-01", title: "Annual Clinical Laboratory Fee Schedule (CLFS) Update", cr: "14230", pdf: makePdf("SUBJECT: Annual Update\nEFFECTIVE DATE: January 1, 2026\nNo waived tests in this CR."), detail: false });
  // 2011 (archived list): an old CR that first added 87880.
  out.push({ id: "R2132CP", year: 2011, issued: "2011-01-21", eff: "2011-01-01", title: "New Waived Tests", cr: "7288", pdf: makePdf(crText({ num: "2132", cr: "7288", issued: "2011-01-21", eff: "2011-01-01", codes: [["87880", "TEST Strep A dipstick (2011)"], ["87804", "TEST influenza kit (2011)"]] })), detail: false });
  return out;
}
const detailUrl = (c: FakeCr) => `${TRANSMITTALS_BASE}/${c.year}-transmittals/${c.id.toLowerCase()}`;
const pdfUrl = (c: FakeCr) => `https://www.cms.gov/files/document/${c.id.toLowerCase()}.pdf`;
function indexHtml(year: number, crs: FakeCr[], extra: { id: string; title: string; issued: string }[] = []): string {
  const row = (id: string, issued: string, title: string, cr: string) => `<tr><td class="views-field views-field-field-dyna-transmittal-number"><a href="/medicare/regulations-guidance/transmittals/${year}-transmittals/${id.toLowerCase()}" hreflang="en">${id}</a></td><td class="views-field views-field-field-dyna-issue-date"><time datetime="${issued}T12:00:00Z">${issued}</time></td><td class="views-field views-field-field-dyna-subject-formatted">${title}</td><td class="views-field"></td><td class="views-field views-field-field-dyna-cr-number">${cr}</td><td></td><td></td><td></td></tr>`;
  return `<html><body><h1>${year} Transmittals</h1><table class="views-table"><thead><tr><th>Transmittal #</th><th>Issue Date</th><th>Subject</th><th>Implementation Date</th><th>CR #</th><th>Provider Education</th><th>Release</th><th>Revision</th></tr></thead><tbody>`
    + crs.filter((c) => c.year === year).map((c) => row(c.id, c.issued, c.title, c.cr)).join("")
    + extra.map((e) => row(e.id, e.issued, e.title, "1")).join("")
    + `</tbody></table></body></html>`;
}
function detailHtml(c: FakeCr): string {
  return `<html><body><nav><a href="https://www.cms.gov/files/document/agent/broker-help-desks.pdf">help desk</a></nav><main><h1>${c.id}</h1><h2>Downloads</h2><ul><li><a href="/files/document/${c.id.toLowerCase()}.pdf">${c.id}</a></li>${(c.attachments || []).map((a) => `<li><a href="${a.url}">Quarter 4 of 2026_Update_CLFS_CLIA (XLSX)</a></li>`).join("")}</ul><h2>Get email updates</h2></main></body></html>`;
}
interface FakeCms { f: (url: string, init?: any) => Promise<any>; calls: string[]; crs: FakeCr[]; failures: Map<string, number>; extraIndex: Record<number, { id: string; title: string; issued: string }[]> }
function fakeCms(crs: FakeCr[], o: { delayMs?: number; years?: number[] } = {}): FakeCms {
  const cms: FakeCms = { f: null as any, calls: [], crs, failures: new Map(), extraIndex: {} };
  const legacy2011 = `<html><body><table><tr><th>Trans #</th><th>Issue Date</th><th>Subject</th><th>Impl Date</th><th>CR #</th></tr>`
    + crs.filter((c) => c.year === 2011).map((c) => `<tr><td><a href="/2744/20111201152556/http://www.cms.gov/Transmittals/downloads/${c.id}.pdf">${c.id}</a></td><td>01/21/2011</td><td>${c.title}</td><td>04/04/2011</td><td>${c.cr}</td></tr>`).join("")
    + `<tr><td><a href="/2744/20111201152556/http://www.cms.gov/Transmittals/downloads/R2100CP.pdf">R2100CP</a></td><td>01/07/2011</td><td>Update to Medicare Deductible, Coinsurance and Premium Rates for 2011</td><td>01/03/2011</td><td>7200</td></tr></table></body></html>`;
  cms.f = async (url: string) => {
    cms.calls.push(url);
    if (o.delayMs) await sleep(o.delayMs);
    for (const [k, n] of cms.failures) if (url.includes(k) && n > 0) { cms.failures.set(k, n - 1); return resp(503, "Service Unavailable", "text/html"); }
    const yearsAllowed = (y: number) => !o.years || o.years.includes(y);
    let m = url.match(/\/transmittals\/(\d{4})-transmittals\?items_per_page=100(&page=(\d+))?$/);
    if (m) {
      const y = +m[1];
      if (!yearsAllowed(y)) return resp(200, indexHtml(y, []), "text/html");
      if (y === 2025) return resp(200, m[3] === "1" ? fx("clia-cr/transmittals_2025_index_page1.html").toString("utf8") : fx("clia-cr/transmittals_2025_index.html").toString("utf8"), "text/html");
      return resp(200, indexHtml(y, crs, cms.extraIndex[y] || []), "text/html");
    }
    if (url === CLIA_ARCHIVE_INDEX[2011]) return resp(200, legacy2011, "text/html");
    if (url === CLIA_ARCHIVE_INDEX[2010] || url === CLIA_ARCHIVE_INDEX[2012]) return resp(404, "<html>Not found</html>", "text/html");
    m = url.match(/\/transmittals\/(\d{4})-transmittals\/(r\d+cp)$/);
    if (m) {
      if (m[2] === "r13465cp") return resp(200, fx("clia-cr/r13465cp_detail.html").toString("utf8"), "text/html");
      const c = crs.find((x) => x.id.toLowerCase() === m![2]);
      return c && c.detail ? resp(200, detailHtml(c), "text/html") : resp(404, "<html>Page not found</html>", "text/html");
    }
    m = url.match(/\/(r\d+cp)\.pdf$/i);
    if (m) { const c = crs.find((x) => x.id.toLowerCase() === m![1].toLowerCase()); return c?.pdf && !c.noPdfUrl ? resp(200, c.pdf, "application/pdf") : resp(404, "<html>nf</html>", "text/html"); }
    for (const c of crs) for (const a of c.attachments || []) if (url === a.url || url.endsWith(a.url)) return resp(200, a.buf, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    if (/mm\d+-new-waived-tests\.pdf$/.test(url)) return resp(200, makePdf("MLN Matters article (TEST)"), "application/pdf");
    return resp(404, "<html>nf</html>", "text/html");
  };
  return cms;
}

(async () => {
  // ══ (1) Level benchmarks: column / filter, parallel paging, retries, resumable ══
  console.log("\n(1) Level benchmarks: small queries, parallel pages, 503 retry, resumable");
  {
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS });
    const db = new MiniDb();
    const r = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["em"] });
    check("em alone loads in one step (status loaded, CY2024)", r.status === "loaded" && /E\/M, ED and endoscopy CY2024/.test(r.vintage || "") && db.tables.level_benchmarks.length > 0, r);
    const dataCalls = api.calls.filter((u) => u.includes("/data?"));
    check("physician query asks only for the needed columns and the national facility rows (column= + filter)", dataCalls.length > 0 && dataCalls.every((u) => /column=Rndrng_Prvdr_Geo_Lvl,HCPCS_Cd,Place_Of_Srvc,Tot_Srvcs/.test(decodeURIComponent(u)) && /filter\[Place_Of_Srvc\]=F/.test(decodeURIComponent(u)) && /filter\[Rndrng_Prvdr_Geo_Lvl\]=National/.test(decodeURIComponent(u))), dataCalls.slice(0, 2));
    check("row count read from data/stats first", api.calls.some((u) => u.includes("/data/stats?")));
    check("finished job leaves no saved progress", !(db.tables.reference_load_jobs || []).length);
  }
  {
    // APC with small pages so the load spans several steps.
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS, delayMs: 15 });
    const db = new MiniDb();
    const labels: string[] = [];
    let r: any, steps = 0;
    do {
      r = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["apc"], pageSize: 40, concurrency: 4, budgetMs: 45, reserveMs: 0 });
      steps++;
      if (r.status === "partial") labels.push(r.progress?.label);
      if (r.status === "partial") check(`step ${steps}: partial answer says next:true and saves progress`, r.next === true && (db.tables.reference_load_jobs || []).length === 1, r);
    } while (r.status === "partial" && steps < 40);
    check("APC load spans several requests and then finishes", steps > 2 && r.status === "loaded", { steps, status: r.status, problems: r.problems });
    check("progress label reads like 'Loading surgical levels, 3 of 12'", labels.length > 0 && labels.every((l) => /^Loading surgical levels, \d+ of \d+$/.test(l)), labels);
    const nums = labels.map((l) => +l.match(/, (\d+) of/)![1]);
    check("progress only moves forward", nums.every((x, i) => i === 0 || x >= nums[i - 1]), nums);
    check("pages fetched in parallel, never more than 4 at once", api.maxInFlight > 1 && api.maxInFlight <= 4, api.maxInFlight);
    const pageUrls = api.calls.filter((u) => u.includes("/data?"));
    check("no page fetched twice across the resumed requests", new Set(pageUrls).size === pageUrls.length, pageUrls.length);
    check("APC and APC-HCPCS asked for separately (Srvc_Lvl filter) with trimmed columns", pageUrls.some((u) => /filter\[Srvc_Lvl\]=APC&/.test(decodeURIComponent(u))) && pageUrls.some((u) => /filter\[Srvc_Lvl\]=APC-HCPCS/.test(decodeURIComponent(u))) && pageUrls.every((u) => /column=/.test(u)));
    const direct = buildApcBenchmarks(OPPS, { year: 2024 });
    const stored = db.tables.level_benchmarks.filter((x) => /^APC_/.test(x.service_line));
    check("stored APC benchmarks equal a one-shot build of the same rows (shares and count)", stored.length === direct.benchmarks.length && direct.benchmarks.every((b) => near(stored.find((s) => s.service_line === b.service_line && s.level_code === b.level_code)?.share ?? -1, b.share)), { stored: stored.length, direct: direct.benchmarks.length });
    check(`HCPCS to APC map stored once per code (${direct.map.length} of the 420 TEST codes map to a multi-level family)`, db.tables.apc_hcpcs_map.length === direct.map.length && direct.map.length > 300 && new Set(db.tables.apc_hcpcs_map.map((m) => m.hcpcs)).size === direct.map.length, db.tables.apc_hcpcs_map.length);
    check("job row cleared when done", !(db.tables.reference_load_jobs || []).length);
  }
  {
    // 503 twice on one page: retried inside the same request.
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS });
    api.failures.set("filter[Srvc_Lvl]=APC-HCPCS&column=", 2);
    const db = new MiniDb();
    const r = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["apc"], pageSize: 200, concurrency: 1 });
    const hits = api.calls.filter((u) => decodeURIComponent(u).includes("filter[Srvc_Lvl]=APC-HCPCS&column=") && decodeURIComponent(u).includes("offset=0"));
    check("HTTP 503 twice then 200: retried with backoff and loaded", r.status === "loaded" && hits.length === 3, { status: r.status, tries: hits.length, problems: r.problems });
    // fetchRetry: 429 then 200; a 404 is not retried.
    let n = 0;
    const f429 = async () => (++n === 1 ? resp(429, {}) : resp(200, { ok: 1 }));
    const r2 = await fetchRetry("https://x/y", f429);
    let m = 0;
    const f404 = async () => { m++; return resp(404, {}); };
    await fetchRetry("https://x/z", f404);
    check("fetchRetry: 429 retried, 404 not retried", r2.status === 200 && n === 2 && m === 1);
  }
  {
    // 503 that does not clear: the step fails with the message, keeps progress; the next call resumes.
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS });
    const db = new MiniDb();
    api.failures.set("offset=200", 99);
    const r = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["apc"], pageSize: 100, concurrency: 1 });
    check("data.cms.gov 503 after 3 tries: failed, message names HTTP 503, progress kept", r.status === "failed" && (r.problems || []).some((p) => /HTTP 503 after 3 tries/.test(p)) && (db.tables.reference_load_jobs || []).length === 1 && (r.notes || []).some((x) => /Progress is saved/.test(x)), r);
    check("failure recorded on the source row (the button and the card show it)", db.tables.cms_reference_sources.some((s) => s.key === "level_benchmarks" && s.status === "error" && /503/.test(s.last_error)));
    api.failures.clear();
    const before = api.calls.filter((u) => u.includes("offset=0&") || /offset=0$/.test(u)).length;
    const r2 = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["apc"], pageSize: 100, concurrency: 1 });
    const after0 = api.calls.filter((u) => u.includes("offset=0&") || /offset=0$/.test(u)).length;
    check("next call resumes at the failed page (earlier pages not fetched again) and loads", r2.status === "loaded" && after0 === before, { status: r2.status, before, after0 });
  }
  {
    // {} runs both halves through the same resumable mechanism.
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS, delayMs: 10 });
    const db = new MiniDb();
    const labels: string[] = [];
    let r: any, steps = 0;
    do { r = await stepLevelBenchmarks(db, { fetcher: api.f, pageSize: 150, concurrency: 2, budgetMs: 25, reserveMs: 0 }); steps++; if (r.status === "partial") labels.push(r.progress.label); } while (r.status === "partial" && steps < 60);
    check("{} loads E/M first, then surgical levels, across several requests", r.status === "loaded" && labels.some((l) => l.startsWith(`Loading ${LEVEL_PART_LABEL.em}`)) && labels.some((l) => l.startsWith(`Loading ${LEVEL_PART_LABEL.apc}`)) && labels.findIndex((l) => l.includes("surgical")) > labels.findIndex((l) => l.includes("E/M")), { steps, labels: labels.slice(0, 6) });
    check("vintage names both parts", /E\/M, ED and endoscopy CY2024; surgical APC levels CY2024 \(national\)/.test(r.vintage || ""), r.vintage);
    const em = buildEmBenchmarks(PHYS, { year: 2024 });
    check("E/M rows equal a one-shot build", db.tables.level_benchmarks.filter((x) => !/^APC_/.test(x.service_line)).length === em.rows.length);
    // a different `only` starts a fresh job
    await (db.from("reference_load_jobs") as any).upsert({ key: "level_benchmarks", state: { v: 1, kind: "level_benchmarks", only: ["em", "apc"], started: new Date().toISOString(), parts: [] } }, { onConflict: "key" });
    const r3 = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["em"] });
    check("a saved job for {} does not leak into an {only:[em]} call", r3.status === "loaded" && /E\/M/.test(r3.vintage || "") && !/surgical/.test(r3.vintage || ""), r3.vintage);
  }
  {
    // jobs table missing: clear message instead of a silent timeout.
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS, delayMs: 10 });
    const db = new MiniDb();
    db.missingTables.add("reference_load_jobs");
    const r = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["apc"], pageSize: 40, concurrency: 1, budgetMs: 20, reserveMs: 0 });
    check("without the jobs table, running out of time fails with the migration to run", r.status === "failed" && (r.problems || []).some((p) => p.includes(JOBS_MIGRATION)), r);
    const r2 = await stepLevelBenchmarks(db, { fetcher: api.f, only: ["apc"], pageSize: 500 });
    check("without the jobs table, a load that fits in one request still loads", r2.status === "loaded", r2.problems);
  }
  {
    // API quirks: Srvc_Lvl filter not supported; column list refused.
    const a1 = fakeDataApi({ physician: PHYS, outpatient: OPPS, noSrvcLvlFilter: true });
    const r1 = await stepLevelBenchmarks(new MiniDb(), { fetcher: a1.f, only: ["apc"], pageSize: 500 });
    check("service-level filter unknown to the API: falls back to all national rows and still builds", r1.status === "loaded" && (r1.detail?.apcMapped ?? 0) === buildApcBenchmarks(OPPS, { year: 2024 }).map.length, r1);
    const a2 = fakeDataApi({ physician: PHYS, outpatient: OPPS, refuseColumns: true, noStats: true });
    const r2 = await stepLevelBenchmarks(new MiniDb(), { fetcher: a2.f, only: ["em"], pageSize: 500 });
    check("column list refused (HTTP 400) and no stats endpoint: fetches whole rows, pages until a short page", r2.status === "loaded" && a2.calls.some((u) => u.includes("/data?") && !u.includes("column=")), r2.problems);
    const r3 = await loadLevelBenchmarks(new MiniDb(), { fetcher: fakeDataApi({ physician: PHYS, outpatient: OPPS }).f });
    check("loadLevelBenchmarks (GitHub Action path) runs the steps to the end", r3.status === "loaded" && /surgical/.test(r3.vintage || ""), r3.problems);
  }

  // ══ (2) CLIA waived list from CMS change requests ══
  console.log("\n(2) CLIA waived list from CMS New Waived Tests change requests");
  const idx2025 = parseTransmittalIndex(fx("clia-cr/transmittals_2025_index.html").toString("utf8"), 2025, transmittalIndexUrl(2025));
  {
    const r = idx2025.rows.find((x) => x.id === "R13465CP");
    check("index page: rows read from the Drupal table (id, subject, issue date, CR #, transmittal page)", idx2025.rows.length === 4 && !!r && r.title === "New Waived Tests" && r.issued === "2025-11-14" && r.cr === "14273" && r.detail === `${TRANSMITTALS_BASE}/2025-transmittals/r13465cp`, idx2025.rows);
    check("index page: next-page link followed (?items_per_page=100&page=1)", idx2025.next === `${TRANSMITTALS_BASE}/2025-transmittals?items_per_page=100&page=1`, idx2025.next);
    const keep = idx2025.rows.filter((x) => isCliaTransmittal(x.title)).map((x) => x.id);
    check("subject filter keeps New Waived Tests and the (truncated) CLFS update, drops the rest", JSON.stringify(keep.sort()) === JSON.stringify(["R13390CP", "R13465CP"]), keep);
    check("subject filter: quarterly CLFS + CLIA update title, CLIA edits, not I/OCE", isCliaTransmittal("October 2026 Quarterly Update to the Clinical Laboratory Fee Schedule (CLFS) and Clinical…") && isCliaTransmittal("Clinical Laboratory Improvement Amendments of 1988 (CLIA) Edits") && !isCliaTransmittal("January 2026 Integrated Outpatient Code Editor (I/OCE) Specifications"));
    const links = transmittalDocLinks(fx("clia-cr/r13465cp_detail.html").toString("utf8"), "R13465CP", `${TRANSMITTALS_BASE}/2025-transmittals/r13465cp`);
    check("transmittal page: CR PDF first, MLN article last, menu and footer PDFs ignored", JSON.stringify(links) === JSON.stringify(["https://www.cms.gov/files/document/r13465cp.pdf", "https://www.cms.gov/files/document/mm14273-new-waived-tests.pdf"]), links);
    check("archived years use the CMS web archive links; 2013 on use the live list with all rows", transmittalIndexUrl(2011) === CLIA_ARCHIVE_INDEX[2011] && transmittalIndexUrl(2013) === `${TRANSMITTALS_BASE}/2013-transmittals?items_per_page=100`);
  }
  {
    const p = parseWaivedCrText(fx("clia-cr/r13465cp.txt").toString("utf8"));
    check("REAL CR 14273 text: 87494 and 87812 with QW, effective 2026-01-01, CR number, subject", JSON.stringify([...new Set(p.hits.map((h) => h.code))].sort()) === JSON.stringify(["87494", "87812"]) && p.hits.every((h) => h.eff === "2026-01-01" && h.qw) && p.cr === "14273" && p.effective === "2026-01-01" && p.title === "New Waived Tests", p);
    check("test name captured after the date", /^Infectious agent detection by nucleic acid/.test(p.hits.find((h) => h.code === "87494")!.name), p.hits[0]?.name);
    const pdf = parseWaivedCrText(await pdfText(new Uint8Array(makePdf(fx("clia-cr/r13465cp.txt").toString("utf8")))));
    check("same codes through the built-in PDF reader", JSON.stringify([...new Set(pdf.hits.map((h) => h.code))].sort()) === JSON.stringify(["87494", "87812"]) && pdf.cr === "14273");
    const q4 = parseWaivedCrText(fx("clia-cr/r13884cp.txt").toString("utf8"));
    check("REAL CR 14569 (quarterly CLFS + CLIA): only the waived 0442U-QW, not the N codes", JSON.stringify(q4.hits.map((h) => h.code)) === JSON.stringify(["0442U"]) && q4.hits[0].eff === "2026-10-01" && q4.cr === "14569" && q4.effective === "2026-10-01", q4.hits);
    check("deleted-codes table read (0556U, 0557U, 0585U on 2026-10-01)", JSON.stringify(q4.deleted.map((d) => d.code)) === JSON.stringify(["0556U", "0557U", "0585U"]) && q4.deleted.every((d) => d.date === "2026-10-01"), q4.deleted);
    const r23 = parseWaivedCrText(fx("clia-cr/r11943cp_excerpt.txt").toString("utf8"));
    const c23 = new Set(r23.hits.map((h) => h.code));
    check(`REAL CR 13162 (2023, with the attached full waived list): ${c23.size} distinct QW codes incl. '89300 QW' and 'G0433QW', 9 QW-exempt codes`, c23.size >= 90 && ["80305", "89321", "86780", "G0433", "89300", "87880"].every((c) => c23.has(c)) && r23.exempt.length === 9 && r23.cr === "13162" && r23.effective === "2023-07-01", { n: c23.size, exempt: r23.exempt, cr: r23.cr });
    check("bullet layout: the date right after the code is used (80305QW, September 16, 2022)", r23.hits.find((h) => h.code === "80305")?.eff === "2022-09-16", r23.hits.find((h) => h.code === "80305"));
    const ex = parseWaivedCrText(crText({ num: "1", cr: "2", issued: "2016-07-15", eff: "2016-07-01", codes: [["87880", "x"]], exempt: true }));
    check("'do not require a QW modifier' sentence: 9 QW-exempt waived codes", ex.exempt.length === 9 && ex.exempt.includes("81002") && ex.exempt.includes("85651") && !ex.exempt.includes("87880"), ex.exempt);
    const xbuf = await writeWorkbook([{ name: "Q4 New Codes", rows: [
      ["New Codes Effective October 1, 2026"], [],
      ["Laboratory", "HCPCS Code", "Effective Date", "Short Descriptor", "Long Descriptor", "TOS", "CLIA waived? \"Y\" or \"N\"", "CLIA Waived Effective Date"],
      ["Mayo Clinic", "0661U", "10/1/2026", "HPV GENOTYPE 16", "Human papillomavirus (HPV), genotype 16", "5", "N", ""],
      ["FebriDx, Lumos Diagnostics", "0442U-QW", "10/1/2026", "Nfct ds respir nfctj mxa&crp", "Infectious disease (respiratory infection)", "n/a", "Y", "3/24/2026"],
    ] }]);
    const grid = (await appReadSheets(xbuf))[0].rows;
    const g = parseWaivedCrGrid(grid);
    check("attachment sheet 'Q4 New Codes': waived Y rows only, CLIA waived effective date used", g.length === 1 && g[0].code === "0442U" && g[0].eff === "2026-03-24", g);
  }
  {
    // Validation and union helpers.
    check("validation rejects codes that are not CPT / HCPCS", cliaCrProblems([{ hcpcs: "8788", qw_required: true } as any, { hcpcs: "ABCDE", qw_required: true } as any], 1).some((p) => /not CPT \/ HCPCS/.test(p)) && CLIA_CODE_RE.test("0442U") && CLIA_CODE_RE.test("G0434") && !CLIA_CODE_RE.test("8788"));
    check("validation rejects fewer than 100 distinct codes", cliaCrProblems(CODES.slice(0, 40).map((c) => ({ hcpcs: c, qw_required: true } as any))).some((p) => /only 40 distinct waived codes/.test(p)));
    const rows = buildCliaCrRows({ codes: { "87880": { qw: true, eff: "2014-01-01", tr: "R1CP", cr: "1", url: "u1", names: [], n: 1 }, "0557U": { qw: true, eff: "2024-01-01", tr: "R2CP", cr: "2", url: "u2", names: [], n: 1 } }, exempt: { "81002": { tr: "R3CP", cr: "3", eff: "2016-07-01", url: "u3" } }, deleted: { "0557U": "2026-10-01" } }, [{ hcpcs: "87880", qw_required: true, tests: 1, test_names: null, source_transmittal: "R0CP", cr_number: "0", effective_date: "2011-01-01", source_url: "u0" }]);
    check("union: stored earlier CR kept as the source; exempt code added without QW; code deleted later dropped", rows.find((r) => r.hcpcs === "87880")?.source_transmittal === "R0CP" && rows.find((r) => r.hcpcs === "81002")?.qw_required === false && !rows.some((r) => r.hcpcs === "0557U"), rows);
    check("vintage = month of the newest CR effective date", cliaCrVintage(rows, { eff: "2026-10-01", cr: "14569" }) === "October 2026 (CR 14569)" && cliaCrVintage(rows) === "July 2016 (CR 3)");
  }
  const crs = buildCrs();
  // R13884CP carries the real Q4 2026 attachment table as xlsx.
  const q4x = await writeWorkbook([{ name: "Q4 New Codes", rows: [["Laboratory", "HCPCS Code", "Effective Date", "Short Descriptor", "CLIA waived? \"Y\" or \"N\"", "CLIA Waived Effective Date"], ["Mayo Clinic", "0661U", "10/1/2026", "HPV GENOTYPE 16", "N", ""], ["Lumos Diagnostics", "0442U-QW", "10/1/2026", "Nfct ds respir", "Y", "3/24/2026"]] }]);
  crs.find((c) => c.id === "R13884CP")!.attachments = [{ url: "https://www.cms.gov/files/zip/quarter-4-2026-update-clfs-clia.xlsx", buf: Buffer.from(q4x) }];
  const NOW = new Date("2026-12-02T12:00:00Z");
  const cms = fakeCms(crs, { delayMs: 2 });
  cms.failures.set("r2711cp.pdf", 2);   // one CR PDF answers 503 twice
  const db = new MiniDb();
  db.tables.clia_waived_tests = [{ hcpcs: "99999", qw_required: true }];
  {
    const labels: string[] = [];
    let r: any, steps = 0;
    do { r = await stepCliaWaived(db, { fetcher: cms.f, readSheets: appReadSheets, now: NOW, budgetMs: 40, reserveMs: 0 }); steps++; if (r.status === "partial") labels.push(r.progress.label); } while (r.status === "partial" && steps < 80);
    check("first build: crawl spans several requests and loads", r.status === "loaded" && steps > 2, { steps, status: r.status, problems: r.problems });
    check("progress label while reading change requests ('Reading waived-test change requests, 12 of 29')", labels.some((l) => /^Reading waived-test change requests, \d+ of \d+$/.test(l)), labels.slice(0, 4));
    const early = await stepCliaWaived(new MiniDb(), { fetcher: fakeCms(crs, { delayMs: 5 }).f, readSheets: appReadSheets, now: NOW, budgetMs: 1, reserveMs: 0, concurrency: 2 });
    check("progress label while reading the yearly lists ('Reading CMS transmittal lists, 2 of 17')", early.status === "partial" && /^Reading CMS transmittal lists, \d+ of \d+$/.test(early.progress?.label || ""), early.progress);
    const idxCalls = cms.calls.filter((u) => /transmittals\?items_per_page=100/.test(u) || Object.values(CLIA_ARCHIVE_INDEX).includes(u));
    const years = [...new Set(idxCalls.map((u) => +(u.match(/(\d{4})-transmittals/)?.[1] || u.match(/(\d{4})(?:-T|Trans)/)?.[1] || 0)))].sort();
    check("first build reads every year 2010 to 2026 (archive for 2010 to 2012) and follows the 2025 pager", years.join() === Array.from({ length: 17 }, (_, i) => 2010 + i).join() && cms.calls.includes(`${TRANSMITTALS_BASE}/2025-transmittals?items_per_page=100&page=1`), years);
    const T = db.tables.clia_waived_tests;
    const by = (c: string) => T.find((x) => x.hcpcs === c);
    check(`at least 100 distinct waived codes (${T.length}), every code CPT / HCPCS shaped, stale code gone`, T.length >= 100 && T.every((x) => CLIA_CODE_RE.test(x.hcpcs)) && !by("99999"), T.length);
    check("each code records the CR that first added it (87880: R2132CP from the 2011 archive, not the 2020 repeat)", by("87880")?.source_transmittal === "R2132CP" && by("87880")?.cr_number === "7288" && by("87880")?.effective_date === "2011-01-01" && by("87880")?.tests >= 2, by("87880"));
    check("REAL CR rows: 87494 from R13465CP (CR 14273, 2026-01-01); 0442U from R13884CP", by("87494")?.source_transmittal === "R13465CP" && by("87494")?.cr_number === "14273" && by("87494")?.effective_date === "2026-01-01" && by("0442U")?.source_transmittal === "R13884CP" && by("0442U")?.qw_required === true, [by("87494"), by("0442U")]);
    check("0442U effective date from the attachment's CLIA waived date (2026-03-24, earlier than the 10/1 code date)", by("0442U")?.effective_date === "2026-03-24", by("0442U"));
    check("QW-exempt codes from the 2016 CR stored as waived without QW", ["81002", "82962", "85651"].every((c) => by(c)?.qw_required === false), ["81002", "82962"].map(by));
    check("page-2 CR (R13120CP) read: 87428 already known keeps its first CR; G2023 added", !!by("G2023") && by("87428")?.source_transmittal !== "R13120CP");
    check("CLFS update with no waived codes and no transmittal page: PDF fetched by file name, adds nothing", cms.calls.includes("https://www.cms.gov/files/document/r13390cp.pdf") && !T.some((x) => x.source_transmittal === "R13390CP"));
    check("CR PDF that answered 503 twice was retried and read", cms.calls.filter((u) => u.endsWith("r2711cp.pdf")).length === 3 && T.some((x) => x.source_transmittal === "R2711CP"), cms.calls.filter((u) => u.endsWith("r2711cp.pdf")).length);
    const meta = db.tables.cms_reference_sources.find((s) => s.key === "clia_waived");
    check("vintage = newest CR effective date (October 2026, CR 14569); source link = that CR", r.vintage === "October 2026 (CR 14569)" && meta?.status === "ok" && meta?.vintage === r.vintage && /r13884cp\.pdf$/.test(meta?.source_url || "") && meta?.row_count === T.length, meta);
    check("every stored row carries vintage and its CR document link (cms.gov, or the CMS web archive for 2010 to 2012)", T.every((x) => x.vintage === r.vintage && /^https:\/\/www\.cms\.gov\/|^https?:\/\/wayback\.archive-it\.org\//.test(x.source_url || "")), T.filter((x) => !/^https:\/\/www\.cms\.gov\//.test(x.source_url || "")).slice(0, 3));
    check("no saved progress left behind", !(db.tables.reference_load_jobs || []).length);
  }
  {
    // Later refresh: only this year and last year are read; a new CR adds its code to the stored list.
    const n0 = db.tables.clia_waived_tests.length;
    const newCr: FakeCr = { id: "R14100CP", year: 2026, issued: "2026-11-20", eff: "2027-01-01", title: "New Waived Tests", cr: "14700", pdf: makePdf(crText({ num: "14100", cr: "14700", issued: "2026-11-20", eff: "2027-01-01", codes: [["87914", "TEST new 2027 kit"], ["87880", "TEST strep kit (again)"]] })), detail: true };
    const cms2 = fakeCms([...crs, newCr]);
    const r = await runToEnd((s) => stepCliaWaived(db, { ...s, readSheets: appReadSheets, now: NOW }), { fetcher: cms2.f, store: memoryJobStore() });
    const idx = cms2.calls.filter((u) => /transmittals\?items_per_page=100/.test(u) || Object.values(CLIA_ARCHIVE_INDEX).includes(u));
    check("later refresh reads only 2026 and 2025", r.status === "loaded" && idx.every((u) => /(2026|2025)-transmittals/.test(u)) && idx.some((u) => /2026-transmittals/.test(u)) && r.detail?.mode === "incremental", { status: r.status, idx, problems: r.problems });
    const T = db.tables.clia_waived_tests;
    check("new code added from the new CR; older codes keep their first CR", T.length === n0 + 1 && T.find((x) => x.hcpcs === "87914")?.source_transmittal === "R14100CP" && T.find((x) => x.hcpcs === "87880")?.source_transmittal === "R2132CP", { n0, n: T.length });
    check("vintage moves to the new CR (January 2027, CR 14700)", r.vintage === "January 2027 (CR 14700)", r.vintage);
  }
  {
    // A crawl that finds too little keeps the last good list.
    const before = JSON.stringify(db.tables.clia_waived_tests);
    const thin = fakeCms(crs.filter((c) => c.year === 2026), { years: [2026] });
    const r = await runToEnd((s) => stepCliaWaived(db, { ...s, readSheets: appReadSheets, now: NOW, full: true }), { fetcher: thin.f, store: memoryJobStore() });
    check("full rebuild finding under 100 codes: rejected, stored list unchanged, error says the last good list is in use", r.status === "failed" && (r.problems || []).some((p) => /only \d+ distinct waived codes/.test(p)) && JSON.stringify(db.tables.clia_waived_tests) === before && /Still using the last good list/.test(db.tables.cms_reference_sources.find((s) => s.key === "clia_waived")?.last_error || ""), r.problems);
    const down = async () => resp(503, "down", "text/html");
    const r2 = await runToEnd((s) => stepCliaWaived(new MiniDb(), { ...s, readSheets: appReadSheets, now: NOW }), { fetcher: down, store: memoryJobStore() });
    check("cms.gov unreachable: fails with a plain reason", r2.status === "failed" && (r2.problems || []).some((p) => /no waived-test change requests found/.test(p)), r2.problems);
    const one = await loadCliaWaived(db, { url: "https://www.cms.gov/files/document/r13465cp.pdf", readSheets: appReadSheets, fetcher: cms.f });
    check("admin {url} of one CR adds its codes to the stored list", one.status === "loaded" && db.tables.clia_waived_tests.some((x) => x.hcpcs === "87494"), one.problems);
    const up = await loadCliaWaived(new MiniDb(), { buf: new Uint8Array(fx("clia_waived.csv")), fileName: "waived.csv", readSheets: appReadSheets });
    check("manual upload of a list file still replaces the list", up.status === "loaded" && (up.rows || 0) > 40, up.problems);
  }

  {
    // ASP: the payment-limit file in effect today (live CMS names, Dec 2026), read from the CSV beside the old-style .xls.
    const { pickAspZip, pickAspEntry, parseAspWorkbook } = await import("@/lib/reference-refresh");
    const links = ["/files/zip/january-2027-asp-drug-payment-limit-files-preliminary-file.zip", "/files/zip/january-2027-ndc-hcpcs-crosswalk-preliminary-file.zip", "/files/zip/october-2026-medicare-part-b-payment-limit-files-final.zip", "/files/zip/october-2026-ndc-hcpcs-crosswalk-final.zip", "/files/zip/2026-2027-seasonal-vaccine-price-file.zip", "/files/zip/july-2026-medicare-part-b-payment-limit-files.zip", "/files/zip/october-2025-asp-pricing-final-file.zip"];
    const dec = pickAspZip(links, new Date("2026-12-08T12:00:00Z"));
    check("ASP: picks the quarter in effect (October 2026 final), not the January preliminary posted early or the 2025 file", dec?.url === "https://www.cms.gov/files/zip/october-2026-medicare-part-b-payment-limit-files-final.zip", dec);
    const jan = pickAspZip(links, new Date("2027-01-02T12:00:00Z"));
    check("ASP: on January 2 the January 2027 file is in effect", /january-2027-asp-drug-payment-limit/.test(jan?.url || ""), jan);
    const names = ["October 2026 Drugs Not Payable Under Part B 091426.xls", "October 2026 Medicare Part B Payment Limit File 091626.xls", "section 508 version of October 2026 Drugs Not Payable Under Part B 091426.csv", "section 508 version of October 2026 Medicare Part B Payment Limit File 091626.csv"];
    check("ASP: reads the payment-limit CSV (not the .xls, not Drugs Not Payable)", pickAspEntry(names) === names[3], pickAspEntry(names));
    const AdmZip: any = (await import("adm-zip" as any)).default;
    const z = new AdmZip();
    z.addFile(names[2], Buffer.from("Drugs Not Payable,,\n,,\nHCPCS Code,Short Description\nJ9999,x\n"));
    z.addFile(names[3], Buffer.from('Payment Allowance Limits for Medicare Part B Drugs,,,\n"Effective October 1, 2026 through December 31, 2026",,,\n,,,\nHCPCS Code,Short Description,HCPCS Code Dosage,Payment Limit,Co-insurance Percentage\n90371,Hep b ig im,1 ML,138.229,20.000\nJ1100,Dexamethasone sodium phos,1 MG,0.123,20.000\n'));
    const rows = await parseAspWorkbook(z.toBuffer());
    check("ASP: CSV parsed past the title block (code, dosage, payment limit)", rows.length === 2 && rows[1].hcpcs === "J1100" && rows[1].asp === "0.123" && rows[0].dosage === "1 ML", rows);
  }

  {
    // Files in effect today, and a quarter CMS posts late keeps being retried.
    const { quarterCandidates } = await import("@/lib/reference-refresh");
    const { dueFromLoaded, vintageQuarter } = await import("@/lib/reference-sources");
    const qc = quarterCandidates(new Date("2026-12-08T12:00:00Z"));
    check("quarterly files: in December the newest candidate is October 2026, never the January 2027 file posted early", qc[0].m === "october" && qc[0].y === 2026 && !qc.some((c) => c.y === 2027), qc);
    check("vintage quarter: 'October 2026' and '2026 Q4' are Q4, 'RVU26D' names no quarter", vintageQuarter("October 2026") === 20264 && vintageQuarter("2026 Q4") === 20264 && vintageQuarter("RVU26D") === null);
    const jan5 = new Date("2027-01-05T12:00:00Z");
    const late = dueFromLoaded([{ key: "asp", status: "ok", last_refreshed: "2027-01-01T07:00:00Z", vintage: "October 2026" }], jan5).map((x) => x.key);
    const fresh = dueFromLoaded([{ key: "asp", status: "ok", last_refreshed: "2027-01-04T07:00:00Z", vintage: "October 2026" }], jan5).map((x) => x.key);
    const cur = dueFromLoaded([{ key: "asp", status: "ok", last_refreshed: "2027-01-01T07:00:00Z", vintage: "January 2027" }], jan5).map((x) => x.key);
    const clia = dueFromLoaded([{ key: "clia_waived", status: "ok", last_refreshed: "2027-01-01T07:00:00Z", vintage: "October 2026 (CR 14569)" }], jan5).map((x) => x.key);
    check("CMS posted the new quarter late: loaded on Jan 1 with October 2026, retried after 3 days; not before; not once January is in; CLIA exempt", late.includes("asp") && !fresh.includes("asp") && !cur.includes("asp") && !clia.includes("clia_waived"), { late, fresh, cur, clia });
  }

  {
    const { ncciQuarterVariants, ncciVintage } = await import("@/lib/reference-refresh");
    check("NCCI vintage from any CMS spelling", ncciVintage("x/medicare-ncci-2026-q4-facility-mue-table.zip") === "2026 Q4" && ncciVintage("x/medicare-ncci-q1-2027-hospital-ptp-edits-f1.zip") === "2027 Q1" && ncciVintage("x/ncci-2026q4.zip") === "2026 Q4");
    const v = ncciQuarterVariants(["https://www.cms.gov/files/zip/medicare-ncci-q1-2027-facility-outpatient-hospital-services-mue-table.zip"], 20264);
    check("NCCI: when CMS only links next quarter, the current quarter's file is tried under both CMS spellings", v.includes("https://www.cms.gov/files/zip/medicare-ncci-q4-2026-facility-outpatient-hospital-services-mue-table.zip") && v.includes("https://www.cms.gov/files/zip/medicare-ncci-2026-q4-facility-outpatient-hospital-services-mue-table.zip"), v);
  }

  // ══ (3) One refresh route for every source ══
  console.log("\n(3) Generic refresh route and button");
  {
    const noLoader = REFERENCE_SOURCES.filter((s) => !loaderKind(s.key)).map((s) => s.key);
    check(`every registry key has a loader or is manual (${REFERENCE_SOURCES.length} sources)`, noLoader.length === 0, noLoader);
    check("manual iff the source is licensed / manual, with a note on how it is updated", REFERENCE_SOURCES.every((s) => (loaderKind(s.key) === "manual") === (s.cadence === "manual" || !s.free)) && REFERENCE_SOURCES.filter((s) => loaderKind(s.key) === "manual").every((s) => !!MANUAL_NOTE[s.key]));
    check("every non-manual key reaches a real refresher (never 'parser pending')", REFERENCE_SOURCES.filter((s) => loaderKind(s.key) !== "manual").every((s) => hasRefresher(s.key)), REFERENCE_SOURCES.filter((s) => !hasRefresher(s.key)).map((s) => s.key));
    check("resumable: level_benchmarks and clia_waived", loaderKind("level_benchmarks") === "resumable" && loaderKind("clia_waived") === "resumable" && loaderKind("asp") === "single");
    const db2 = new MiniDb();
    const man = await runReferenceStep(db2, "cpt");
    const unk = await runReferenceStep(db2, "nope");
    check("dispatch: manual source answers 'manual' (HTTP 400), unknown key fails", man.status === "manual" && refreshStatusCode(man) === 400 && unk.status === "failed");
    const api = fakeDataApi({ physician: PHYS, outpatient: OPPS, delayMs: 10 });
    const p = await runReferenceStep(db2, "level_benchmarks", { fetcher: api.f, deadline: Date.now() + 15, only: ["apc"] });
    check("dispatch: level_benchmarks step answers partial, next:true, HTTP 202, with a label", p.status === "partial" && p.next === true && refreshStatusCode(p) === 202 && /^Loading surgical levels/.test(p.progress?.label || ""), p);
    let q: any = p, k = 0;
    while (q.status === "partial" && k++ < 50) q = await runReferenceStep(db2, "level_benchmarks", { fetcher: api.f, only: ["apc"] });
    check("dispatch: calling again finishes (HTTP 200)", q.status === "loaded" && refreshStatusCode(q) === 200, q);
    const c = await runReferenceStep(new MiniDb(), "clia_waived", { fetcher: fakeCms(crs).f });
    check("dispatch: clia_waived runs the change-request crawl", ["loaded", "partial"].includes(c.status), c);

    const route = src("src/app/api/admin/reference-refresh/route.ts");
    check("POST /api/admin/reference-refresh: platform admin only, dispatches by key, 300 s limit, 240 s budget", /ownerRequest\(\)/.test(route) && /runReferenceStep\(auth\.admin, key/.test(route) && /maxDuration = 300/.test(route) && /BUDGET_MS/.test(route));
    for (const r of ["level-benchmarks", "clia-waived"]) check(`/api/admin/${r} JSON path delegates to the same step (multipart upload kept)`, /runReferenceStep\(auth\.admin/.test(src(`src/app/api/admin/${r}/route.ts`)) && /multipart\/form-data/.test(src(`src/app/api/admin/${r}/route.ts`)));
    const cron = src("src/app/api/cron/refresh-reference/route.ts");
    const mw = src("src/lib/supabase/middleware.ts");
    check("cron: the sign-in middleware lets /api/cron/ through before the login redirect (it was answering 307, so the daily refresh never ran)", mw.indexOf('path.startsWith("/api/cron/")') > 0 && mw.indexOf('path.startsWith("/api/cron/")') < mw.indexOf("if (!user)") && /CRON_SECRET/.test(cron) && /return false; \/\/ must be configured/.test(cron));
    check("cron: same loaders, resumable sources looped with a deadline, follow-up request for what is left", /runReferenceUntil\(db, s\.key, deadline\)/.test(cron) && /after\(async/.test(cron) && /chain/.test(cron) && /runReferenceStep/.test(cron));
    const page = src("src/app/references/page.tsx");
    check("References page: no refresh buttons; every source with a loader says it updates automatically; manual sources show a note", !/LoadSourceButton|Refresh now|Load now/.test(page) && /Updates automatically/.test(page) && /MANUAL_NOTE\[s\.key\]/.test(page) && !/LOAD_ROUTE/.test(page));
    check("CLIA card text says it is built from CMS change requests", page.includes(CLIA_SOURCE_TEXT) && REFERENCE_SOURCES.find((s) => s.key === "clia_waived")!.note!.startsWith(CLIA_SOURCE_TEXT));
    check("UI copy: no em dashes, never the forbidden name", ![page].some((t) => /—/.test(t) || /Greg/.test(t)));
    const mig = src("supabase-reference-jobs-migration.sql");
    check("migration: idempotent jobs table + CLIA source columns, RLS, no auth.user_org_id", /create table if not exists reference_load_jobs/.test(mig) && /drop policy if exists/.test(mig) && /enable row level security/.test(mig) && (mig.match(/add column if not exists/g) || []).length === 3 && !/auth\.user_org_id/.test(mig));
  }
  {
    // Ported single-request loaders: parsers.
    const v = parseVaccinePricingHtml(fx("clia-cr/vaccine_pricing.html").toString("utf8"), new Date("2026-12-02"));
    const fee = (c: string) => v.rows.find((r) => r.hcpcs === c)?.mc_fee;
    check("vaccine page: allowance in effect today (90653 $122.522 for 2026-2027, not $98.16), open-ended rows, no N/A rows", fee("90653") === "122.522" && fee("90656") === "23.889" && fee("90480") === "44.95" && fee("M0201") === "39.9" && !fee("Q2039") && !fee("G0008") && v.newest === "2026-08-01", v);
    const clfs = clfsRowsFromLines(["CY2026 Q4 Clinical Laboratory Fee Schedule", "\"HCPCS\",\"MOD\",\"EFFECTIVE DATE\",\"RATE\"", "\"82947\",\"\",\"20261001\",\"$4.07\"", "\"0001U\",\"\",\"20261001\",\"720.00\""]);
    check("CLFS csv: header below the title, rate column found by name", clfs.length === 2 && clfs[0].hcpcs === "82947" && clfs[0].clfs === "4.07");
    check("release label from CMS file names", labelFromUrl("https://www.cms.gov/files/zip/october-2026-opps-addendum-b.zip") === "October 2026" && labelFromUrl("https://www.cms.gov/files/zip/26clabq4.zip") === "October 2026");
  }

  console.log("\n--------------------------------------------------------");
  console.log(`PASS ${pass}   FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
