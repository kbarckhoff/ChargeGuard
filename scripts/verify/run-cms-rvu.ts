/* CMS PFS Relative Value file loaders (wave 3): PPRRVU (RVU components +
 * conversion factor) and GPCI parsers, zip entry picking, and the loader that
 * writes cms_reference + cms_gpci (against an in-memory database).
 *
 * Part A uses SYNTHETIC grids laid out like the CMS files. Their numbers are
 * TEST VALUES ONLY (round numbers chosen so the arithmetic is checkable); they
 * are not CMS data and are never loaded anywhere.
 *
 * Part B runs the parsers over a REAL CMS RVU zip when one is available:
 *   RVU_ZIP=/path/to/rvu26d.zip, or any rvu<yy><a-d>*.zip in the Downloads folder.
 * It then writes a small sourced sample (a few HCPCS, a few localities) to
 * data/cms-sources/fixtures/rvu-sample.json. Without a real file Part B is skipped
 * and says so (the sandbox cannot reach cms.gov).
 *
 * Run: compiled to CJS, then `node -r ./_alias.js scripts/verify/run-cms-rvu.js` from .verify-dist.
 */
import fs from "fs";
import path from "path";
import { csvGrid, parsePprrvuGrid, parseGpciGrid, pprrvuProblems, gpciProblems, pickRvuEntries, rvuReleaseFrom, normCode } from "@/lib/cms-rvu";
import { parseRvuZip, loadRvuZip, rvuReleaseCandidates, rvuZipLinks } from "@/lib/rvu-loader";
import { parseGpciCsv, componentsFor, localityFee } from "@/lib/locality";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => { cond ? (pass++, console.log(`  PASS  ${name}`)) : (fail++, console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 600) : ""}`)); };

// ── Synthetic PPRRVU grid (CMS layout, TEST VALUES) ──
const HDR_TOP = ["", "", "", "", "NOT USED FOR", "", "NON-FAC", "NON-FAC NA", "FACILITY", "FACILITY NA", "MP", "NON-FACILITY", "FACILITY", "PCTC", "GLOB", "PRE", "INTRA", "POST", "MULT", "BILAT", "ASST", "CO-", "TEAM", "ENDO", "CONV"];
const HDR = ["HCPCS", "MOD", "DESCRIPTION", "STATUS CODE", "MEDICARE PAYMENT", "WORK RVU", "PE RVU", "INDICATOR", "PE RVU", "INDICATOR", "RVU", "TOTAL", "TOTAL", "IND", "DAYS", "OP", "OP", "OP", "PROC", "SURG", "SURG", "SURG", "SURG", "BASE", "FACTOR"];
const line = (code: string, mod: string, st: string, w: number, pnf: number, pf: number, mp: number, cf: number | "") =>
  [code, mod, "TEST ROW", st, "", w, pnf, "", pf, "", mp, +(w + pnf + mp).toFixed(2), +(w + pf + mp).toFixed(2), "0", "000", "", "", "", "0", "0", "0", "0", "0", "", cf];
const CF = 40;   // test value
const synth = [
  ["SYNTHETIC TEST FILE, layout of the CMS PPRRVU table. Values are test values, not CMS data."],
  ["CPT codes and descriptions only are copyright American Medical Association."],
  [],
  HDR_TOP, HDR,
  line("99213", "", "A", 1, 1, 0.5, 0.1, CF),
  line("99213", "26", "A", 1, 0, 0, 0.1, CF),       // modifier row: skipped
  line("71045", "", "A", 0.2, 0.8, 0.8, 0.02, CF),
  line("G0463", "", "B", 0, 0, 0, 0, CF),            // bundled: zero RVUs, no amount
  line("0042T", "", "C", 0, 0, 0, 0, CF),
  line("1234", "", "A", 2, 1, 1, 0.5, CF),          // numeric code zero-padded
];

console.log("\n(A1) PPRRVU parser (synthetic layout, test values)");
{
  const p = parsePprrvuGrid(synth);
  check("header found under the title lines; multi-row labels mapped by text", p.headerRow === 4 && p.columns.work === 5 && p.columns.pe_nf === 6 && p.columns.pe_fac === 8 && p.columns.mp === 10 && p.columns.nf_total === 11 && p.columns.fac_total === 12 && p.columns.cf === 24, p.columns);
  check("conversion factor read from the file's CONV FACTOR column", p.convFactor === CF, p.convFactor);
  check("global rows only (modifier 26 skipped)", p.rows.length === 5 && p.skippedModifier === 1, p.rows.map((r) => r.hcpcs));
  const r = p.rows.find((x) => x.hcpcs === "99213")!;
  check("components stored as found", r.work_rvu === "1.00" && r.pe_rvu_nf === "1.00" && r.pe_rvu_fac === "0.50" && r.mp_rvu === "0.10" && r.conv_factor === "40.0000", r);
  check("totals and national amounts = total x CF", r.mc_rvu === "2.10" && r.pf_rvu === "1.60" && r.mc_fee === (2.1 * CF).toFixed(2) && r.pf_fee === (1.6 * CF).toFixed(2), r);
  check("zero-RVU code keeps components, no amount", (() => { const g = p.rows.find((x) => x.hcpcs === "G0463")!; return g.work_rvu === "0.00" && g.mc_fee === null; })());
  check("numeric code zero-padded; Category III kept", !!p.rows.find((x) => x.hcpcs === "01234") && !!p.rows.find((x) => x.hcpcs === "0042T"));
  check("every row checked against its total, none mismatched", p.checked === 3 && p.mismatched === 0, [p.checked, p.mismatched]);
  check("small synthetic file passes validation at a small minimum", pprrvuProblems(p, 3).length === 0, pprrvuProblems(p, 3));
  check("validation blocks a short file at the production minimum", pprrvuProblems(p).some((x) => /only 5 codes/.test(x)));
  const c = componentsFor(r, "nonfacility")!;
  check("parsed row feeds the locality math (componentsFor)", !!c && c.work === 1 && c.pe === 1 && c.mp === 0.1 && c.cf === CF, c);
  check("locality fee with test GPCIs = (1x1.1 + 1x0.9 + 0.1x0.5) x CF", localityFee(c, { pw_gpci: 1.1, pe_gpci: 0.9, mp_gpci: 0.5 }) === +((1.1 + 0.9 + 0.05) * CF).toFixed(2));
}
{
  // Shifted columns (a layout change): the totals check catches it.
  const shifted = synth.map((r, i) => (i >= 5 ? [r[0], r[1], r[2], r[3], r[4], r[6], r[5], ...r.slice(7)] : r));
  const bad = parsePprrvuGrid(shifted.map((r, i) => (i >= 5 ? [...r.slice(0, 10), 9, ...r.slice(11)] : r)));
  check("a mapping that does not add up to the totals is refused", pprrvuProblems(bad, 3).some((x) => /do not add up/.test(x)), pprrvuProblems(bad, 3));
  const noCf = parsePprrvuGrid(synth.map((r, i) => (i >= 5 ? [...r.slice(0, 24), ""] : r)));
  check("no conversion factor in the file: refused (never a built-in value)", noCf.convFactor === null && pprrvuProblems(noCf, 3).some((x) => /conversion factor/.test(x)));
  const twoCf = parsePprrvuGrid(synth.map((r, i) => (i === 7 ? [...r.slice(0, 24), 41] : r)));
  check("two conversion factors: the common one is used and the other reported", twoCf.convFactor === CF && twoCf.errors.some((e) => /2 conversion factors/.test(e)));
  const silly = parsePprrvuGrid(synth.map((r, i) => (i >= 5 ? [...r.slice(0, 24), 4000] : r)));
  check("implausible conversion factor refused", pprrvuProblems(silly, 3).some((x) => /outside any plausible range/.test(x)));
  check("no HCPCS header: clear error", parsePprrvuGrid([["hello"], ["x"]]).errors[0].includes("HCPCS"));
  // CSV round trip (quotes, CRLF)
  const csv = synth.map((r) => r.map((c) => (typeof c === "string" && /[, ]/.test(c) ? `"${c}"` : String(c))).join(",")).join("\r\n");
  const pc = parsePprrvuGrid(csvGrid(csv));
  check("same result from the CSV text", pc.rows.length === 5 && pc.convFactor === CF && pc.mismatched === 0);
}

console.log("\n(A2) GPCI parser (synthetic layout, test values)");
const gpciCsv = [
  "SYNTHETIC TEST FILE: layout of the CMS GPCI table. Values are test values, not CMS data.",
  "ADDENDUM E. 2099 GEOGRAPHIC PRACTICE COST INDICES (GPCIs) BY STATE AND MEDICARE LOCALITY",
  "Medicare Administrative Contractor (MAC),State,Locality Number,Locality Name,2099 PW GPCI (without 1.0 Floor),2099 PW GPCI (with 1.0 Floor),2099 PE GPCI,2099 MP GPCI",
  "10112,AL,0,ALABAMA,0.900,1.000,0.900,0.500",
  "01112,CA,26,LOS ANGELES*,1.050,1.050,1.200,0.700",
  "01112,CA,26,LOS ANGELES DUPLICATE,1.050,1.050,1.200,0.700",
  "* Footnote line",
];
{
  const g = parseGpciCsv(gpciCsv.join("\n"));
  check("year from the header; footnote and duplicate skipped", g.year === 2099 && g.rows.length === 2 && g.skipped === 2, g);
  const al = g.rows.find((r) => r.mac === "10112")!;
  check("PW GPCI with the 1.0 floor is used", al.pw_gpci === 1 && al.locality_code === "00" && al.state === "AL");
  check("locality name cleaned of the asterisk", g.rows.find((r) => r.locality_code === "26")?.locality_name === "LOS ANGELES");
  check("grid and CSV parsers agree", JSON.stringify(parseGpciGrid(csvGrid(gpciCsv.join("\n"))).rows) === JSON.stringify(g.rows));
  check("validation wants a full file (about 100 localities)", gpciProblems(g).some((x) => /only 2 localities/.test(x)) && gpciProblems(g, 2).length === 0);
}

console.log("\n(A3) Zip entries, release names, download candidates");
{
  check("non-QPP PPRRVU csv preferred; GPCI csv preferred", JSON.stringify(pickRvuEntries(["RVU26D/PPRRVU2026_Oct_QPP.csv", "RVU26D/PPRRVU2026_Oct_nonQPP.xlsx", "RVU26D/PPRRVU2026_Oct_nonQPP.csv", "RVU26D/GPCI2026.xlsx", "RVU26D/GPCI2026.csv", "RVU26D/RVUPUF26.pdf"])) === JSON.stringify({ pprrvu: "RVU26D/PPRRVU2026_Oct_nonQPP.csv", gpci: "RVU26D/GPCI2026.csv" }));
  check("pre-2026 single PPRRVU file is picked", pickRvuEntries(["PPRRVU25_OCT.csv", "PPRRVU25_OCT.txt", "GPCI2025.csv"]).pprrvu === "PPRRVU25_OCT.csv");
  check("release name from the CMS url", rvuReleaseFrom("https://www.cms.gov/files/zip/rvu26d-updated-08-26-2026.zip") === "RVU26D" && rvuReleaseFrom("x.zip") === null);
  const cands = rvuReleaseCandidates(new Date(Date.UTC(2026, 11, 1)));
  check("December 2026: next year's A first (skipped until January), then 26D..26A", JSON.stringify(cands) === JSON.stringify(["rvu27a", "rvu26d", "rvu26c", "rvu26b", "rvu26a", "rvu25d"]), cands);
  check("zip links read from a release page (incl. license links)", JSON.stringify(rvuZipLinks('<a href="/files/zip/rvu26d-updated-08-26-2026.zip">x</a> <a href="/license/ama?file=/files/zip/rvu26c.zip">y</a>')) === JSON.stringify(["https://www.cms.gov/files/zip/rvu26d-updated-08-26-2026.zip", "https://www.cms.gov/files/zip/rvu26c.zip"]));
  check("normCode rejects junk", normCode("HCPCS") === "" && normCode("123456") === "" && normCode(" j1885 ") === "J1885");
}

// ── In-memory database for the loader ──
class MiniDb {
  tables: Record<string, any[]> = { cms_reference: [], cms_gpci: [], cms_reference_sources: [] };
  missingCols = new Set<string>();
  from(t: string) { return new MiniQ(this, t); }
}
class MiniQ {
  private op = ""; private rows: any[] = []; private filt: [string, any][] = []; private conflict = "";
  constructor(private db: MiniDb, private t: string) {}
  upsert(rows: any, o: any) { this.op = "upsert"; this.rows = Array.isArray(rows) ? rows : [rows]; this.conflict = o?.onConflict || "id"; return this; }
  insert(rows: any) { this.op = "insert"; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
  delete() { this.op = "delete"; return this; }
  eq(c: string, v: any) { this.filt.push([c, v]); return this; }
  then(res: any, rej: any) { return Promise.resolve(this.exec()).then(res, rej); }
  private exec() {
    const T = this.db.tables[this.t];
    if (this.op === "delete") { this.db.tables[this.t] = T.filter((r) => !this.filt.every(([c, v]) => r[c] === v)); return { error: null }; }
    for (const r of this.rows) for (const k of Object.keys(r)) if (this.db.missingCols.has(`${this.t}.${k}`)) return { error: { code: "PGRST204", message: `Could not find the '${k}' column of '${this.t}' in the schema cache` } };
    for (const r of this.rows) {
      const i = this.op === "upsert" ? T.findIndex((x) => x[this.conflict] === r[this.conflict]) : -1;
      if (i >= 0) T[i] = { ...T[i], ...r }; else T.push({ ...r });
    }
    return { error: null };
  }
}

async function partA4() {
  console.log("\n(A4) Loader: one zip loads cms_reference and cms_gpci (in-memory database)");
  const AdmZip: any = require("adm-zip");
  const zip = new AdmZip();
  const csv = (g: any[][]) => g.map((r) => r.map((c) => (typeof c === "string" && /[,"]/.test(c) ? `"${c.replace(/"/g, '""')}"` : String(c ?? ""))).join(",")).join("\n");
  // Enough synthetic rows to pass the production minimums (5000 codes, 80 localities). TEST VALUES.
  const big = [...synth];
  for (let i = 0; i < 5200; i++) big.push(line(String(10000 + i), "", "A", 1, 1, 0.5, 0.1, CF));
  zip.addFile("PPRRVU2099_Oct_nonQPP.csv", Buffer.from(csv(big), "latin1"));
  zip.addFile("PPRRVU2099_Oct_QPP.csv", Buffer.from(csv(big.map((r, i) => (i >= 5 ? [...r.slice(0, 24), 41] : r))), "latin1"));
  const gl = gpciCsv.slice(0, 5);
  for (let i = 0; i < 90; i++) gl.push(`${String(10000 + i)},ZZ,${i % 99},TEST LOCALITY ${i},1.000,1.000,1.000,1.000`);
  zip.addFile("GPCI2099.csv", Buffer.from(gl.join("\n"), "latin1"));
  zip.addFile("RVUPUF99.pdf", Buffer.from("%PDF"));
  const buf: Buffer = zip.toBuffer();

  const parsed = await parseRvuZip(buf);
  check("zip parse picks the non-QPP table (its CF, not the QPP one)", parsed.pprrvuEntry === "PPRRVU2099_Oct_nonQPP.csv" && parsed.pprrvu?.convFactor === CF);

  const db = new MiniDb();
  const r = await loadRvuZip(db, buf, { sourceUrl: "https://www.cms.gov/files/zip/rvu99d.zip" });
  check("both parts loaded", r.mpfs.status === "loaded" && r.gpci.status === "loaded" && r.release === "RVU99D", r);
  const ref = db.tables.cms_reference.find((x) => x.hcpcs === "99213");
  check("cms_reference gets the components, CF and amounts", ref && ref.work_rvu === "1.00" && ref.pe_rvu_fac === "0.50" && ref.conv_factor === "40.0000" && ref.mc_fee === (2.1 * CF).toFixed(2), ref);
  check("cms_gpci replaced for the year with the source file named", db.tables.cms_gpci.length === 92 && db.tables.cms_gpci.every((g) => g.year === 2099 && /RVU99D: GPCI2099\.csv/.test(g.source_file)));
  const src = Object.fromEntries(db.tables.cms_reference_sources.map((s) => [s.key, s]));
  check("vintages recorded for mpfs and gpci", src.mpfs?.vintage === "RVU99D" && src.mpfs?.status === "ok" && /^2099 \(RVU99D\)$/.test(src.gpci?.vintage || "") && src.gpci?.row_count === 92, src);

  // Re-load replaces the year's GPCI rows instead of adding to them.
  await loadRvuZip(db, buf, { sourceUrl: "https://www.cms.gov/files/zip/rvu99d.zip" });
  check("re-load does not duplicate localities", db.tables.cms_gpci.length === 92);

  // Component columns missing (migration not run): national amounts still load, the gap is recorded.
  const db2 = new MiniDb(); db2.missingCols.add("cms_reference.work_rvu");
  const r2 = await loadRvuZip(db2, buf, { sourceUrl: "https://www.cms.gov/files/zip/rvu99d.zip", only: ["mpfs"] });
  const ref2 = db2.tables.cms_reference.find((x) => x.hcpcs === "99213");
  check("without the component columns: amounts load, components flagged as not stored", r2.mpfs.status === "loaded" && r2.mpfs.components === false && ref2?.mc_fee && ref2.work_rvu === undefined && /wave3/.test(db2.tables.cms_reference_sources[0]?.last_error || ""), r2.mpfs);

  // A broken file never replaces live data.
  const z3 = new AdmZip(); z3.addFile("PPRRVU2099_Oct_nonQPP.csv", Buffer.from(csv(synth))); z3.addFile("GPCI2099.csv", Buffer.from(gpciCsv.join("\n")));
  const db3 = new MiniDb(); db3.tables.cms_gpci.push({ year: 2099, mac: "99999", locality_code: "01" });
  const r3 = await loadRvuZip(db3, z3.toBuffer(), { sourceUrl: "https://www.cms.gov/files/zip/rvu99d.zip" });
  check("short files: nothing written, existing GPCI rows kept, errors recorded", r3.mpfs.status === "failed" && r3.gpci.status === "failed" && db3.tables.cms_reference.length === 0 && db3.tables.cms_gpci.length === 1 && db3.tables.cms_reference_sources.every((s) => s.status === "error"), db3.tables.cms_reference_sources);
}

async function partB() {
  console.log("\n(B) Real CMS RVU zip");
  const dl = "/sessions/hopeful-wonderful-mayer/mnt/Downloads";
  let file = process.env.RVU_ZIP || "";
  if (!file && fs.existsSync(dl)) {
    const hit = fs.readdirSync(dl).filter((n) => /^rvu\d{2}[a-d].*\.zip$/i.test(n)).sort().pop();
    if (hit) file = path.join(dl, hit);
  }
  if (!file || !fs.existsSync(file)) {
    console.log("  SKIP  no real RVU zip (set RVU_ZIP or put rvu26d*.zip in Downloads). The sandbox cannot download from cms.gov.");
    return;
  }
  const buf = fs.readFileSync(file);
  const p = await parseRvuZip(buf);
  const pp = p.pprrvu!, gp = p.gpci!;
  check(`real PPRRVU parsed (${p.pprrvuEntry})`, !!pp && pprrvuProblems(pp).length === 0, pp ? pprrvuProblems(pp) : p.names);
  check(`real GPCI parsed (${p.gpciEntry})`, !!gp && gpciProblems(gp).length === 0, gp ? gpciProblems(gp) : p.names);
  if (!pp || !gp) return;
  const want = ["99213", "99285", "71046", "G0463", "36415"];
  const sample = {
    source: { file: path.basename(file), release: rvuReleaseFrom(path.basename(file)), pprrvu_entry: p.pprrvuEntry, gpci_entry: p.gpciEntry, extracted_at: new Date().toISOString(), from: "https://www.cms.gov/medicare/payment/fee-schedules/physician/pfs-relative-value-files" },
    conversion_factor: pp.convFactor,
    codes: pp.rows.filter((r) => want.includes(r.hcpcs)),
    localities: gp.rows.slice(0, 5),
    counts: { codes: pp.rows.length, checked: pp.checked, mismatched: pp.mismatched, localities: gp.rows.length, gpci_year: gp.year },
  };
  const out = path.resolve(__dirname, "../../../data/cms-sources/fixtures/rvu-sample.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(sample, null, 2));
  console.log(`  wrote ${out}`);
}

(async () => {
  await partA4();
  await partB();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
