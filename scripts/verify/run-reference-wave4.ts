/* Reference wave 4: level distribution benchmarks (data.cms.gov), CLIA waived
 * tests (QW) and Lab NCDs (medical necessity).
 *
 * Fixtures: scripts/verify/fixtures/reference-wave4/. They are shaped like the
 * real CMS files. The physician E/M (facility) service counts and the outpatient
 * APC-level service counts are REAL national 2024 values read from the
 * data.cms.gov data API on 2026-12-01; everything else (ED and endoscopy
 * volumes, most HCPCS to APC rows, the CLIA list, the Lab NCD code lists) is
 * TEST content laid out like the CMS file. The CMS CLIA list and Lab NCD zip
 * could not be downloaded from this sandbox (www.cms.gov refuses it), so those
 * parsers are checked against fixtures only.
 *
 * Run: compiled to CJS, then `node -r ./_alias.js scripts/verify/run-reference-wave4.js` from .verify-dist.
 */
import fs from "fs";
import path from "path";
import {
  dataYearFromFileName, resolveDataCmsRelease, buildEmBenchmarks, buildApcBenchmarks, apcFamilyOf, loadLevelBenchmarks, DATA_CMS, EM_SETS, ENDO_FAMILY_DEFS, SOURCE_PHYS, SOURCE_OPPS,
  parseCliaText, parseCliaGrid, cliaProblems, loadCliaWaived, cliaVintage,
  parseLabNcdText, parseLabNcdGrids, labNcdProblems, loadLabNcd, LAB_NCD_MIN, releaseRank, cmsLinks,
  pdfText, pdfContentText, findHeaderRow, retryConfig, type LevelBenchRow,
} from "@/lib/reference-wave4-load";
import { appReadSheets } from "@/lib/reference-wave4";
import { setCliaWaived, setApcMap, setLabNcdIndex, resetWave4, loadRelevantLabNcd, labNcdFor, ncdFails, icdOnList, loadWave4Aux, apcMapRows, cliaWaivedState } from "@/lib/reference-wave4-lookup";
import { ENDO_FAMILIES, peerShares, measureApcLevels } from "@/lib/level-distribution";
import { runRegisterClaimsRules, qwRequiredCodes } from "@/lib/register-rules";
import { runEngine, type EngineFinding, type EngineInputs } from "@/lib/scan-engine";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { REFERENCE_SOURCES, dueSources, dueFromLoaded, lastRelease } from "@/lib/reference-sources";
import { readRefVintage, compactVintage, vintageChanges } from "@/lib/engagement-snapshot";
import { SOURCES } from "@/lib/scan-jobs";
import { loadClaims } from "./golden-load";

retryConfig.baseMs = 5;   // the fake API answers unknown URLs with 503: keep retries fast
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => { cond ? (pass++, console.log(`  PASS  ${name}`)) : (fail++, console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 600) : ""}`)); };
const ROOT = path.resolve(__dirname, "../../..");
const FX = path.join(ROOT, "scripts/verify/fixtures/reference-wave4");
const fx = (n: string) => fs.readFileSync(path.join(FX, n));
const fxJson = (n: string) => JSON.parse(fx(n).toString("utf8"));
const near = (a: number, b: number, tol = 1e-9) => Math.abs(a - b) <= tol;
const REVIEW_DATE = new Date("2026-10-01");
const ALL_FACTS: Record<string, string> = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the wave 4 test"]));
const by = (f: EngineFinding[], id: string) => f.filter((x) => x.rule_id === id);

// ── In-memory database (the subset of the Supabase client the loaders use) ──
class MiniDb {
  tables: Record<string, any[]> = { level_benchmarks: [], apc_hcpcs_map: [], clia_waived_tests: [], lab_ncd: [], lab_ncd_hcpcs: [], lab_ncd_icd10: [], cms_reference_sources: [] };
  missingCols = new Set<string>();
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
      return this.single ? { data: out[0] ?? null, error: null } : { data: out, error: null };
    }
    for (const r of this.rows) for (const k of Object.keys(r)) if (this.db.missingCols.has(`${this.t}.${k}`)) return { error: { code: "PGRST204", message: `Could not find the '${k}' column of '${this.t}' in the schema cache` } };
    for (const r of this.rows) {
      const i = this.op === "upsert" ? T.findIndex((x) => x[this.conflict] === r[this.conflict]) : -1;
      if (i >= 0) T[i] = { ...T[i], ...r }; else T.push({ ...r });
    }
    return { error: null };
  }
}

/** A fake data.cms.gov: catalog, data-viewer metadata and paged data, from the fixtures. */
function fakeDataCms(o: { physician: any[]; outpatient: any[]; catalogDown?: boolean; physFile?: string; opFile?: string }) {
  const calls: string[] = [];
  const json = (body: any, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => body, text: async () => JSON.stringify(body) });
  const f = async (url: string) => {
    calls.push(url);
    const u = decodeURIComponent(url);
    if (u.includes("/jsonapi/taxonomy_term/dataset")) {
      if (o.catalogDown) return json({}, false);
      const title = u.split("filter[name]=")[1];
      const spec = Object.values(DATA_CMS).find((s) => s.title === title);
      return json({ data: spec ? [{ id: spec.key === "physicianGeo" ? "phys-uuid-from-catalog" : "op-uuid-from-catalog", attributes: { name: spec.title, field_term_retired: false } }] : [] });
    }
    const isPhys = /phys-uuid|6fea9d79/.test(u);
    if (u.includes("/data-viewer")) return json({ meta: { data_file_name: isPhys ? (o.physFile ?? "MUP_PHY_R26_P05_V10_D24_Geo.csv") : (o.opFile ?? "MUP_OUT_RY26_P04_V10_DY24_Geo.csv"), data_file_url: "/sites/default/files/x.csv" } });
    if (u.includes("/data?")) {
      const all = (isPhys ? o.physician : o.outpatient).filter((r) => !/filter\[Rndrng_Prvdr_Geo_Lvl\]=National/.test(u) || r.Rndrng_Prvdr_Geo_Lvl === "National").filter((r) => !/filter\[Place_Of_Srvc\]=F/.test(u) || r.Place_Of_Srvc === "F");
      const size = +(u.match(/size=(\d+)/)?.[1] || 5000), off = +(u.match(/offset=(\d+)/)?.[1] || 0);
      return json(all.slice(off, off + size));
    }
    return json({}, false);
  };
  return { f, calls };
}

(async () => {
  const PHYS = fxJson("physician_geo_national.json");
  const OPPS = fxJson("outpatient_geo_national.json");

  // ══ (1) Level benchmarks ══
  console.log("\n(1) Level distribution benchmarks (data.cms.gov)");
  check("data year from the CMS file names (D24 / DY24 -> 2024)", dataYearFromFileName(PHYS.file_name) === 2024 && dataYearFromFileName(OPPS.file_name) === 2024 && dataYearFromFileName("x.csv") === null);
  {
    const { f, calls } = fakeDataCms({ physician: PHYS.rows, outpatient: OPPS.rows });
    const r = await resolveDataCmsRelease(DATA_CMS.physicianGeo, f);
    check("newest release resolved from the catalog by title (series id), year from the current file", r.uuid === "phys-uuid-from-catalog" && r.resolvedBy === "catalog" && r.year === 2024 && calls.some((c) => c.includes("taxonomy_term")), r);
    const down = fakeDataCms({ physician: PHYS.rows, outpatient: OPPS.rows, catalogDown: true });
    const r2 = await resolveDataCmsRelease(DATA_CMS.outpatientGeo, down.f);
    check("catalog unreachable: falls back to the pinned dataset id", r2.uuid === DATA_CMS.outpatientGeo.uuid && r2.resolvedBy === "pinned" && r2.year === 2024, r2);
  }
  const em = buildEmBenchmarks(PHYS.rows, { year: 2024, sourceUrl: "https://data.cms.gov/x", datasetId: "u" });
  {
    check("E/M build: no problems on the fixture", em.problems.length === 0, em.problems);
    const est = em.rows.filter((r) => r.service_line === "CLINIC_EST");
    const estTotal = 61708 + 528845 + 4505351 + 8298038 + 2595818;
    check("CLINIC_EST shares from the REAL national facility counts (99214 = 8,298,038 / 15,989,760)", est.length === 5 && near(est.find((r) => r.level_code === "99214")!.share, 8298038 / estTotal), est.map((r) => [r.level_code, r.share]));
    check("office (POS O) and state rows are not counted (99213 keeps its facility count only)", est.find((r) => r.level_code === "99213")!.volume === 4505351);
    check("CLINIC_NEW, ED loaded; every line sums to 1; scope national, year 2024, CMS source", ["CLINIC_NEW", "ED"].every((l) => near(em.rows.filter((r) => r.service_line === l).reduce((s, r) => s + r.share, 0), 1, 1e-9)) && em.rows.every((r) => r.scope === "national" && r.year === 2024 && r.source === SOURCE_PHYS));
    const ug = em.rows.filter((r) => r.service_line === "ENDO_UPPER_GI");
    check("endoscopy DIAG / THER from the physician file (upper GI 400k / 900k TEST values)", ug.length === 2 && near(ug.find((r) => r.level_code === "DIAG")!.share, 400000 / 1300000));
    check("level sets match level-distribution.ts (ED, clinic, endoscopy families)", JSON.stringify(ENDO_FAMILY_DEFS.map((f) => [f.key, f.diag])) === JSON.stringify(ENDO_FAMILIES.map((f) => [f.key, f.diag])) && ENDO_FAMILY_DEFS.every((f) => ENDO_FAMILIES.find((x) => x.key === f.key)!.ther(f.ther[0]) && ENDO_FAMILIES.find((x) => x.key === f.key)!.ther(f.ther[1])) && EM_SETS.ED.length === 6);
    // columns found by name, not position
    const shuffled = PHYS.rows.map((r: any) => Object.fromEntries(Object.entries(r).reverse()));
    check("columns are found by name (reversed column order gives the same result)", JSON.stringify(buildEmBenchmarks(shuffled, { year: 2024 }).rows.map((r) => r.share)) === JSON.stringify(buildEmBenchmarks(PHYS.rows, { year: 2024 }).rows.map((r) => r.share)));
    const wrongType = PHYS.rows.map((r: any) => ({ ...r, Tot_Srvcs: r.Place_Of_Srvc === "F" ? "N/A" : r.Tot_Srvcs }));
    check("validate rejects a value column that is not numeric (wrong type)", buildEmBenchmarks(wrongType, { year: 2024 }).problems.some((p) => /not numbers/.test(p)));
    const shifted = PHYS.rows.map((r: any) => { const { Tot_Srvcs, ...rest } = r; return { ...rest, Srvcs_Shifted: Tot_Srvcs }; });
    check("validate rejects a file missing the services column (shifted / renamed)", buildEmBenchmarks(shifted, { year: 2024 }).problems.some((p) => /missing column/.test(p)));
    check("validate rejects a missing data year", buildEmBenchmarks(PHYS.rows, { year: null }).problems.some((p) => /year unknown/.test(p)));
  }
  const apc = buildApcBenchmarks(OPPS.rows, { year: 2024 }, { families: 5, mapped: 20 });
  {
    const fams = [...new Set(apc.benchmarks.map((b) => b.service_line))].sort();
    check("surgical APC families with 2+ levels (cochlear, single-level lower GI, blood product, radiation, observation left out)", JSON.stringify(fams) === JSON.stringify(["APC_AIRWAY_ENDOSCOPY", "APC_BREAST_LYMPHATIC_SURGERY_AND_RELATED_PROCEDURES", "APC_EXCISION_BIOPSY_INCISION_AND_DRAINAGE", "APC_MUSCULOSKELETAL_PROCEDURES", "APC_UPPER_GI_PROCEDURES", "APC_UROLOGY_AND_RELATED_SERVICES"]), fams);
    const msk = apc.benchmarks.filter((b) => b.service_line === "APC_MUSCULOSKELETAL_PROCEDURES");
    const mskTotal = 79865 + 107315 + 169122 + 364964 + 77366;
    check("musculoskeletal 5112-5116 shares from the REAL national C-APC counts (5115 = 364,964 / 798,632)", msk.length === 5 && near(msk.find((b) => b.level_code === "5115")!.share, 364964 / mskTotal) && msk.find((b) => b.level_code === "5112")!.level_label === "Level 2 (APC 5112)", msk.map((b) => [b.level_code, b.share]));
    check("HCPCS to APC map from the APC-HCPCS rows (29881 -> 5113 level 3; 11423 -> 5072)", apc.map.some((m) => m.hcpcs === "29881" && m.apc === "5113" && m.level_no === 3) && apc.map.some((m) => m.hcpcs === "11423" && m.apc === "5072") && !apc.map.some((m) => m.hcpcs === "45390"), apc.map.length);
    check("apcFamilyOf: level and family from the description; non-procedure APCs refused", JSON.stringify(apcFamilyOf("5114", "Level 4 Musculoskeletal Procedures")) === JSON.stringify({ level: 4, family: "MUSCULOSKELETAL_PROCEDURES", label: "Musculoskeletal Procedures" }) && apcFamilyOf("5627", "Level 7 Radiation Therapy") === null && apcFamilyOf("5166", "Cochlear Implant Procedure") === null);
    const shiftedApc = OPPS.rows.map((r: any) => ({ ...r, APC_Cd: r.APC_Desc, APC_Desc: r.APC_Cd }));
    check("validate rejects shifted APC columns (APC code holds the description)", buildApcBenchmarks(shiftedApc, { year: 2024 }).problems.some((p) => /not 4-digit APCs/.test(p)));
    const badSrv = OPPS.rows.map((r: any) => ({ ...r, CAPC_Srvcs: r.Srvc_Lvl === "APC" ? "abc" : r.CAPC_Srvcs }));
    check("validate rejects non-numeric APC service counts (wrong type)", buildApcBenchmarks(badSrv, { year: 2024 }).problems.some((p) => /not numbers/.test(p)));
    check("production minimums reject the small fixture (200 mapped HCPCS)", buildApcBenchmarks(OPPS.rows, { year: 2024 }).problems.some((p) => /only \d+ HCPCS mapped/.test(p)));
  }
  {
    // Loader through the fake data API: the fixture is far below the production row minimum.
    const db = new MiniDb();
    db.tables.level_benchmarks.push({ service_line: "ED", level_code: "99281", share: 0.1, source: SOURCE_PHYS, year: 2023 });
    const { f } = fakeDataCms({ physician: PHYS.rows, outpatient: OPPS.rows });
    const r = await loadLevelBenchmarks(db, { fetcher: f });
    check("validate rejects too few rows from the API (minimum national rows); live table untouched", r.status === "failed" && r.problems!.some((p) => /only \d+ national rows \(expected at least 1000\)/.test(p)) && db.tables.level_benchmarks.length === 1, r.problems);
    check("failure recorded on cms_reference_sources (status error, last good data kept)", db.tables.cms_reference_sources.some((s) => s.key === "level_benchmarks" && s.status === "error"));
    // Uploaded / passed rows (fixture) with test minimums: both parts load.
    const db2 = new MiniDb();
    const ok = await loadLevelBenchmarks(db2, { physicianRows: PHYS.rows, outpatientRows: OPPS.rows, physicianYear: 2024, outpatientYear: 2024, apcMin: { families: 5, mapped: 20 } });
    check("loader stores both parts: level_benchmarks (E/M + APC) and apc_hcpcs_map", ok.status === "loaded" && !(ok.problems || []).length && db2.tables.level_benchmarks.length === em.rows.length + apc.benchmarks.length && db2.tables.apc_hcpcs_map.length === apc.map.length, ok);
    check("stored rows carry scope national, year and source", db2.tables.level_benchmarks.every((r) => r.scope === "national" && r.year === 2024 && [SOURCE_PHYS, SOURCE_OPPS].includes(r.source)));
    const meta = db2.tables.cms_reference_sources.find((s) => s.key === "level_benchmarks");
    check("metadata row: vintage names the data year, status ok", !!meta && meta.status === "ok" && /CY2024/.test(meta.vintage) && meta.row_count === ok.rows, meta);
    await loadLevelBenchmarks(db2, { physicianRows: PHYS.rows, outpatientRows: OPPS.rows, physicianYear: 2024, outpatientYear: 2024, apcMin: { families: 5, mapped: 20 } });
    check("reloading the same year replaces, never duplicates", db2.tables.level_benchmarks.length === em.rows.length + apc.benchmarks.length && db2.tables.apc_hcpcs_map.length === apc.map.length);
    const db3 = new MiniDb();
    for (const c of ["scope", "level_label", "volume", "source_url", "dataset_id"]) db3.missingCols.add(`level_benchmarks.${c}`);
    const old = await loadLevelBenchmarks(db3, { physicianRows: PHYS.rows, only: ["em"], physicianYear: 2024 });
    check("wave 4 migration not run: benchmarks still load on the original columns, with a note", old.status === "loaded" && db3.tables.level_benchmarks.length === em.rows.length && (old.notes || []).some((n) => /wave4-migration/.test(n)), old.notes);
  }

  // ══ (2) X2 / X3 against the loaded benchmark ══
  console.log("\n(2) X2 and X3 against the loaded national benchmark");
  {
    const levelClaims = loadClaims("08_claims_levels.csv");
    const lv: EngineInputs = { items: [], usageByCode: new Map(), formularyByCode: new Map(), claimLines: [], claimsExtract: levelClaims, itemMaster: [], peerRows: [], ptpMap: new Map() };
    const runL = (facts: Record<string, string>, extra: any, inputs: EngineInputs = lv) => runEngine(inputs, { tier: "full", facilityType: "short_term_acute", setupFacts: facts, reviewDate: REVIEW_DATE, ...extra });
    const bench = [...em.rows, ...apc.benchmarks] as LevelBenchRow[];
    const out = runL(ALL_FACTS, { levelBenchmarks: bench });
    const x2 = out.findings.filter((f) => /^X2\./.test(f.rule_id));
    check("X2: distribution rows say the benchmark is loaded", x2.filter((f) => f.rule_id === "X2.dist").length > 0 && x2.filter((f) => f.rule_id === "X2.dist").every((f) => f.result.payload?.peerLoaded === true));
    check("X2: over / under flags computed against the national Medicare benchmark", x2.some((f) => /^X2\.(over|under)$/.test(f.rule_id) && /national Medicare benchmark/.test(f.result.title) && new RegExp(SOURCE_PHYS.replace(/[()&]/g, ".")).test(f.result.description)), x2.map((f) => f.result.title));
    check("X1 also compares with the national ED benchmark", out.findings.some((f) => /^X1\.(over|under)$/.test(f.rule_id) && /national Medicare benchmark/.test(f.result.title)) || /national|CMS/.test(by(out.findings, "X1.dist")[0]?.result.description || ""));
    const empty = runL(ALL_FACTS, { levelBenchmarks: [] });
    check("benchmark table empty: X2 stays count-only with the clear message", by(empty.findings, "X2.dist").length > 0 && by(empty.findings, "X2.dist").every((f) => /Peer benchmark not loaded/.test(f.result.description) && /References page/.test(f.result.description)) && !empty.findings.some((f) => /^X2\.(over|under)$/.test(f.rule_id)));
    // peerShares: one source per distribution, an admin upload wins over the CMS file
    const d = { ref: "X2", key: "k", benchKey: "CLINIC_EST", label: "x", source: "claims", levels: EM_SETS.CLINIC_EST.map(([c, l]) => ({ code: c, label: l, n: 1, paidSum: 0, paidN: 0, paidByPayer: {} })), high: [], low: [], total: 5 } as any;
    const manual = EM_SETS.CLINIC_EST.map(([c]) => ({ service_line: "CLINIC_EST", level_code: c, share: 0.2, source: "State peer group upload", year: 2024 }));
    const ps = peerShares(d, [...em.rows, ...manual]);
    check("two sources in the same year are not summed; the admin upload wins over the CMS file", !!ps && ps.source.startsWith("State peer group upload") && near(ps.shares["99214"], 0.2), ps);

    // X3 by APC level
    resetWave4();
    setApcMap(apc.map.map((m) => ({ ...m })));
    const item = (id: string, hcpcs: string) => ({ id, procedure_number: id, charge_description: `Procedure ${hcpcs}`, revenue_code: "0360", hcpcs_cpt_code: hcpcs, gross_charge: 1000, is_active: true });
    const items = [item("M2", "28285"), item("M3", "29881"), item("M4", "29880"), item("M5", "29827"), item("M6", "27447")];
    const units: Record<string, number> = { M2: 5, M3: 5, M4: 10, M5: 40, M6: 40 };
    const usage = new Map(Object.entries(units).map(([k, u]) => [k, { charge_code: k, units: u }]));
    const dists = measureApcLevels(items, usage, apcMapRows());
    check("X3 by APC: CDM lines mapped by HCPCS, R&U units per APC level", dists.length === 1 && dists[0].key === "APC_MUSCULOSKELETAL_PROCEDURES" && dists[0].total === 100 && dists[0].levels.map((l) => l.code).join(",") === "5112,5113,5114,5115,5116", dists.map((x) => [x.key, x.total]));
    const cdmIn: EngineInputs = { ...lv, items, usageByCode: usage, claimsExtract: [] };
    const apcFacts = { ...ALL_FACTS, q20: "APC level of the billed procedure" };
    const x3 = runL(apcFacts, { levelBenchmarks: bench }, cdmIn);
    const x3over = by(x3.findings, "X3.over");
    // facility 80% at levels 5-6 vs national (364,964 + 77,366) / 798,632
    const natHigh = (364964 + 77366) / 798632;
    check(`X3: musculoskeletal APC mix flagged high vs national (80.0% vs ${(natHigh * 100).toFixed(1)}%)`, x3over.some((f) => /80\.0%/.test(f.result.description) && new RegExp(`${(natHigh * 100).toFixed(1)}%`).test(f.result.description) && /national Medicare benchmark/.test(f.result.title)), x3over.map((f) => f.result.description));
    check("X3: APC map loaded -> not blocked as 'awaiting an APC assignment reference'", !x3.blockedRules.some((b) => b.rule === "X3"));
    resetWave4();
    const x3b = runL(apcFacts, { levelBenchmarks: bench }, cdmIn);
    check("X3: APC map empty -> blocked awaiting the APC reference, no X3 findings (unchanged behaviour)", x3b.blockedRules.some((b) => b.rule === "X3" && /APC assignment reference/.test(b.what)) && !x3b.findings.some((f) => f.rule_id.startsWith("X3.")));
  }

  // ══ (3) CLIA waived tests ══
  console.log("\n(3) CLIA waived tests (QW)");
  const cliaTxt = parseCliaText(fx("clia_waived.txt").toString("latin1"));
  {
    const c = (h: string) => cliaTxt.find((r) => r.hcpcs === h);
    check("text parser: 60 QW codes plus the 9 QW-exempt codes", cliaTxt.length === 69 && cliaTxt.filter((r) => r.qw_required).length === 60, cliaTxt.length);
    check("QW flag from the file: 87880QW required; 81002 (exempt list) waived without QW; PLA 0240U and G0434 kept", c("87880")?.qw_required === true && c("81002")?.qw_required === false && c("0240U")?.qw_required === true && c("G0434")?.qw_required === true);
    check("a row with two codes credits both; test name captured", (c("87880")?.tests || 0) >= 2 && (c("87651")?.tests || 0) >= 2 && /Test product/.test(c("87880")?.test_names || ""));
    check("no validation problems on the fixture list", cliaProblems(cliaTxt).length === 0, cliaProblems(cliaTxt));
    {
      const t0 = Date.now();
      const txt = pdfContentText("BT (87880 Strep) Tj ) ] } ET BT [(QW) -200 (kit)] TJ ET");
      check("PDF text: a stray ) or ] does not hang the reader (CMS CR PDFs have them)", Date.now() - t0 < 1000 && /87880 Strep/.test(txt) && /QW kit/.test(txt), txt);
    }
    const pdf = await pdfText(new Uint8Array(fx("clia_waived.pdf")));
    check("built-in PDF reader: the same list from the PDF form", JSON.stringify(parseCliaText(pdf)) === JSON.stringify(cliaTxt), pdf.slice(0, 200));
    const grid = (await appReadSheets(new Uint8Array(fx("clia_waived.csv"))))[0].rows;
    const g = parseCliaGrid(grid);
    check("spreadsheet form: header found below the title row by name; QW from the modifier column", g.rows.length === 61 && g.rows.find((r) => r.hcpcs === "81002")?.qw_required === false && g.rows.find((r) => r.hcpcs === "87880")?.qw_required === true && cliaProblems(g.rows, g).length === 0, g.rows.length);
    const bad = parseCliaGrid((await appReadSheets(new Uint8Array(fx("clia_waived_shifted.csv"))))[0].rows);
    check("validate rejects shifted columns (code column holds test names)", cliaProblems(bad.rows, bad).length > 0, cliaProblems(bad.rows, bad));
    check("validate rejects too few rows", cliaProblems(cliaTxt.slice(0, 12)).some((p) => /only 12 waived-test codes/.test(p)));
    check("validate rejects a list where QW is missing from most codes (wrong column)", cliaProblems(cliaTxt.map((r) => ({ ...r, qw_required: false }))).some((p) => /carry QW/.test(p)));
    check("vintage from the list date", cliaVintage(fx("clia_waived.txt").toString("latin1"), null, "") === "December 2023 (list dated December 5, 2023)");
    // loader
    const db = new MiniDb();
    db.tables.clia_waived_tests.push({ hcpcs: "99999", qw_required: true });
    const r = await loadCliaWaived(db, { buf: new Uint8Array(fx("clia_waived.pdf")), fileName: "waivetbl.pdf", readSheets: appReadSheets });
    check("loader: PDF parsed, list replaced (stale code removed), vintage + source recorded", r.status === "loaded" && db.tables.clia_waived_tests.length === 69 && !db.tables.clia_waived_tests.some((x) => x.hcpcs === "99999") && db.tables.cms_reference_sources.some((s) => s.key === "clia_waived" && s.status === "ok" && /December 2023/.test(s.vintage)), r);
    const rb = await loadCliaWaived(db, { buf: new Uint8Array(fx("clia_waived_shifted.csv")), fileName: "bad.csv", readSheets: appReadSheets });
    check("loader: a malformed file fails and keeps the loaded list", rb.status === "failed" && db.tables.clia_waived_tests.length === 69);
    await loadWave4Aux(db);
    check("scan lookup reads the stored list with its vintage", cliaWaivedState()?.byCode.size === 69 && /December 2023/.test(cliaWaivedState()?.vintage || ""));
  }
  {
    // QW.missing uses the loaded list; fallback when empty
    const items = ["87502", "82962", "87880", "80305"].map((h) => ({ id: `L${h}`, hcpcs_cpt_code: h, revenue_code: "0300", procedure_number: `L${h}` }));
    const cl = (cid: string, h: string, mod1 = "") => ({ id: `${cid}-${h}`, claim_id: cid, hcpcs: h, rev_code: "0300", units: 1, dx_code: "J02.9", payer: "Medicare", mod1, paid_amount: 10 });
    const claims = [cl("A", "87502"), cl("B", "82962"), cl("C", "87880"), cl("D", "87880", "QW")];
    resetWave4();
    setCliaWaived(cliaTxt.map((r) => ({ hcpcs: r.hcpcs, qw_required: r.qw_required })), "December 2023 (list dated December 5, 2023)");
    const loaded = runRegisterClaimsRules(items as any, items as any, claims).filter((r) => r.rule_id === "QW.missing");
    const ids = loaded.map((r) => r.charge_item_id).sort();
    check("loaded list: 87502 (on the CMS list, not bundled) flagged; 82962 (QW-exempt) not; 87880 with QW clean", JSON.stringify(ids) === JSON.stringify(["L87502", "L87880"]) && qwRequiredCodes().loaded, ids);
    check("loaded list: finding text names the most recent updated CMS list, with no list date in the rule text", loaded.every((r) => /most recent updated CMS list of tests granted waived status under CLIA/.test(r.description) && !/20\d\d/.test(r.description)), loaded[0]?.description);
    setCliaWaived(null);
    const fb = runRegisterClaimsRules(items as any, items as any, claims).filter((r) => r.rule_id === "QW.missing");
    const fids = fb.map((r) => r.charge_item_id).sort();
    check("nothing loaded: bundled fallback (82962 and 87880 flagged, 87502 not on the 13-code list)", JSON.stringify(fids) === JSON.stringify(["L82962", "L87880"]) && !qwRequiredCodes().loaded, fids);
    check("fallback: finding text says the bundled fallback list is in use and the CMS list is not loaded", fb.every((r) => /bundled fallback list/.test(r.description) && /not loaded/.test(r.description)));
  }

  // ══ (4) Lab NCDs ══
  console.log("\n(4) Lab NCDs (medical necessity)");
  const ncdTxt = parseLabNcdText(fx("lab_ncd_manual.txt").toString("latin1"));
  {
    const n = (id: string) => ncdTxt.ncds.find((x) => x.id === id)!;
    check("manual text: 16 NCD sections (table of contents lines add nothing)", ncdTxt.ncds.length === 16 && ncdTxt.ncds.every((x) => x.hcpcs.length > 0), ncdTxt.ncds.map((x) => [x.id, x.hcpcs.length, x.icd.length]));
    check("190.22 thyroid: HCPCS 84443, E03.9 covered, Z00.00 does not support", n("190.22").hcpcs.includes("84443") && n("190.22").icd.some((x) => x.list === "covered" && x.from === "E039") && n("190.22").icd.some((x) => x.list === "non_covered" && x.from === "Z0000"));
    check("190.15 blood counts: a 'does not support' list only", n("190.15").icd.length >= 3 && n("190.15").icd.every((x) => x.list === "non_covered") && n("190.15").icd.some((x) => x.from === "Z130"));
    check("ranges kept as ranges (190.23 E78.00-E78.5)", n("190.23").icd.some((x) => x.from === "E7800" && x.to === "E785"));
    check("fixture passes at test minimums; production minimum rejects too few HCPCS", labNcdProblems(ncdTxt, { ...LAB_NCD_MIN, hcpcs: 30 }).length === 0 && labNcdProblems(ncdTxt).some((p) => /only 32 NCD HCPCS codes/.test(p)), labNcdProblems(ncdTxt));
    const pdf = await pdfText(new Uint8Array(fx("lab_ncd_manual.pdf")));
    const ncdPdf = parseLabNcdText(pdf);
    check("built-in PDF reader: the same NCD lists from the PDF form", JSON.stringify(ncdPdf.ncds) === JSON.stringify(ncdTxt.ncds));
    const grid = parseLabNcdGrids((await appReadSheets(new Uint8Array(fx("lab_ncd_table.csv")))).map((s) => ({ name: `lab_ncd_table.csv:${s.name}`, rows: s.rows })));
    check("table form: NCD / HCPCS / ICD columns found by name; 'Does not support' rows on the non-covered list", grid.ncds.length === 16 && grid.ncds.every((x) => x.icd.some((i) => i.list === "non_covered" && i.from === "Z0000")) && labNcdProblems(grid, { ...LAB_NCD_MIN, hcpcs: 30 }).length === 0, labNcdProblems(grid, { ...LAB_NCD_MIN, hcpcs: 30 }));
    const shifted = parseLabNcdGrids((await appReadSheets(new Uint8Array(fx("lab_ncd_shifted.csv")))).map((s) => ({ name: s.name, rows: s.rows })));
    check("validate rejects shifted columns (ICD column holds descriptions)", labNcdProblems(shifted, { ...LAB_NCD_MIN, hcpcs: 10 }).some((p) => /not ICD-10-CM/.test(p) || /no ICD-10-CM list/.test(p)), labNcdProblems(shifted, { ...LAB_NCD_MIN, hcpcs: 10 }));
    check("validate rejects too few rows", labNcdProblems({ ncds: ncdTxt.ncds.slice(0, 3), badIcd: 0, badHcpcs: 0, seen: 0 }).some((p) => /only 3 NCDs/.test(p)));
    check("header row found by column names, not position", findHeaderRow([["Lab NCD code list"], [], ["Coverage", "ICD-10-CM Code", "HCPCS", "NCD"]], [[/\bncd\b/], [/\bicd/]]) === 2);
    check("release month from CMS file names and link text", releaseRank("https://www.cms.gov/files/zip/january-2027-lab-code-list.zip") === 202701 && releaseRank("Lab Code List October 2026 (ZIP)") === 202610 && cmsLinks('<a href="/files/zip/january-2027.zip">January 2027 (ZIP)</a><a href="/x.pdf">p</a>', /\.zip$/i).length === 1);
    // loader: zip with the manual PDF and a change report
    const AdmZip: any = require("adm-zip");
    const zip = new AdmZip();
    zip.addFile("NCD Coding Policy Manual January 2027.pdf", fx("lab_ncd_manual.pdf"));
    zip.addFile("Change Report January 2027.pdf", Buffer.from("%PDF-1.4\n%%EOF"));
    const db = new MiniDb();
    const r = await loadLabNcd(db, { buf: new Uint8Array(zip.toBuffer()), fileName: "january-2027-lab-code-list.zip", readSheets: appReadSheets, min: { ...LAB_NCD_MIN, hcpcs: 30 } });
    check("loader: zip read, three tables filled, vintage January 2027", r.status === "loaded" && db.tables.lab_ncd.length === 16 && db.tables.lab_ncd_hcpcs.length === 32 && db.tables.lab_ncd_icd10.length > 1000 && db.tables.cms_reference_sources.some((s) => s.key === "lab_ncd" && s.vintage === "January 2027"), r);
    const rb = await loadLabNcd(db, { buf: new Uint8Array(fx("lab_ncd_shifted.csv")), fileName: "bad.csv", readSheets: appReadSheets });
    check("loader: malformed file fails, loaded NCDs kept", rb.status === "failed" && db.tables.lab_ncd.length === 16);
    // scan lookup from the stored tables
    resetWave4();
    const nLoaded = await loadRelevantLabNcd(db, new Set(["84443", "85025", "93000"]));
    check("scan loads only the NCDs for the billed codes (190.22, 190.15)", nLoaded === 2 && labNcdFor("84443")[0]?.id === "190.22" && labNcdFor("85025")[0]?.id === "190.15" && labNcdFor("93000").length === 0);
    check("icdOnList: exact, category prefix and range", icdOnList("E03.9", [["E039", null]]) && icdOnList("E7801", [["E7800", "E785"]]) && !icdOnList("E790", [["E7800", "E785"]]) && icdOnList("E1165", [["E11", null]]));
    check("ncdFails: covered list (no dx on it) and non-covered-only list (every dx on it)", !!ncdFails(labNcdFor("84443"), ["Z0000"]) && !ncdFails(labNcdFor("84443"), ["E039"]) && !!ncdFails(labNcdFor("85025"), ["Z0000"]) && !ncdFails(labNcdFor("85025"), ["Z0000", "D649"]));
  }
  {
    // MN.review against the loaded NCDs
    const items = ["84443", "85025", "93000"].map((h) => ({ id: `L${h}`, hcpcs_cpt_code: h, revenue_code: "0300", procedure_number: `L${h}` }));
    const cl = (cid: string, h: string, dx: string, payer = "Medicare") => ({ id: `${cid}-${h}`, claim_id: cid, hcpcs: h, rev_code: "0300", units: 1, dx_code: dx, payer, paid_amount: 10 });
    const mn = (claims: any[]) => runRegisterClaimsRules(items as any, items as any, claims).filter((r) => r.rule_id === "MN.review");
    const a = mn([cl("A", "84443", "Z00.00")]);
    check("MN.review: TSH (NCD 190.22) with a diagnosis not on the covered list is flagged, text names the NCD", a.length === 1 && /190\.22/.test(a[0].description) && /covered ICD-10-CM list/.test(a[0].description) && /MAC LCDs\) are not loaded/.test(a[0].description), a[0]?.description);
    check("MN.review: TSH with a covered diagnosis (E03.9) is not flagged", mn([cl("B", "84443", "E03.9")]).length === 0);
    check("MN.review: claim-level diagnosis supports the line (E03.9 on another line of the claim)", mn([cl("C", "84443", "Z00.00"), { ...cl("C", "93000", "E03.9"), id: "C-2" }]).filter((r) => r.charge_item_id === "L84443").length === 0);
    check("MN.review: CBC (190.15, does-not-support list) flagged only when every dx is on that list", mn([cl("D", "85025", "Z00.00")]).length === 1 && mn([cl("E", "85025", "Z00.00,D64.9")]).length === 0);
    check("MN.review: commercial claims are not checked", mn([cl("F", "84443", "Z00.00", "Aetna")]).length === 0);
    const ill = mn([cl("G", "93000", "Z00.00")]);
    check("MN.review: non-lab service stays on the illustrative list, labelled as such", ill.length === 1 && /Illustrative review list/.test(ill[0].description) && /not under a CMS Lab NCD/.test(ill[0].description), ill[0]?.description);
    setLabNcdIndex(null);
    const fb = mn([cl("H", "84443", "Z00.00")]);
    check("Lab NCD list not loaded: TSH falls back to the illustrative list (unchanged behaviour) and says so", fb.length === 1 && /Lab NCD list is not loaded/.test(fb[0].description), fb[0]?.description);
  }

  // ══ (5) Registry, cron, pinning, claims fields ══
  console.log("\n(5) Registry, refresh paths, vintage pinning");
  {
    const keys = ["level_benchmarks", "clia_waived", "lab_ncd"];
    const reg = REFERENCE_SOURCES.filter((s) => keys.includes(s.key));
    check("registry: three sources, cadence annual / quarterly / quarterly, free, source URL", reg.length === 3 && reg.find((s) => s.key === "level_benchmarks")!.cadence === "annual" && reg.filter((s) => s.cadence === "quarterly").length === 2 && reg.every((s) => s.free && /^https:\/\//.test(s.cmsUrl)));
    check("cron: not-yet-loaded sources are due (first scheduled run loads them)", keys.every((k) => dueSources(new Date("2026-12-01")).some((s) => s.key === k)));
    {
      const now = new Date("2026-12-07T07:00:00Z");
      const due = dueFromLoaded([
        { key: "addendum_b", status: "ok", last_refreshed: "2026-10-09T00:00:00Z" },  // loaded after the Oct 1 release: not due
        { key: "clia_waived", status: "error", last_refreshed: null },                // failed: retried daily
        { key: "asp", status: "ok", last_refreshed: "2026-09-20T00:00:00Z" },         // loaded before Oct 1: due
      ], now).map((s) => s.key);
      check("daily cron: loaded after the latest release is skipped; a failed or stale source is due; a never-loaded source is due",
        !due.includes("addendum_b") && due.includes("clia_waived") && due.includes("asp") && due.includes("lab_ncd"), due);
      check("daily cron: latest release is Oct 1 in December, Jan 1 on New Year's Day",
        lastRelease("quarterly", now)!.toISOString().slice(0, 10) === "2026-10-01" && lastRelease("quarterly", new Date("2027-01-01T08:00:00Z"))!.toISOString().slice(0, 10) === "2027-01-01");
      const vj = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "../../../vercel.json"), "utf8"));
      check("vercel.json: the reference refresh runs every day", vj.crons.some((c: any) => c.path === "/api/cron/refresh-reference" && /^\d+ \d+ \* \* \*$/.test(c.schedule)), vj.crons);
    }
    const refresh = fs.readFileSync(path.join(ROOT, "src/lib/reference-refresh.ts"), "utf8");
    check("cron / ?force=<key> path routes the three keys to their loaders", /s\.key === "level_benchmarks" \|\| s\.key === "clia_waived" \|\| s\.key === "lab_ncd"/.test(refresh));
    const mjs = fs.readFileSync(path.join(ROOT, "scripts/refresh-reference.mjs"), "utf8");
    check("GitHub Action script loads the three sources (shared loader, strip-types)", /level_benchmarks:[\s\S]*clia_waived:[\s\S]*lab_ncd:/.test(mjs) && /reference-wave4-load\.ts/.test(mjs));
    for (const [r, k] of [["level-benchmarks", "loadLevelBenchmarks"], ["clia-waived", "loadCliaWaived"], ["lab-ncd", "loadLabNcd"]]) {
      const src = fs.readFileSync(path.join(ROOT, `src/app/api/admin/${r}/route.ts`), "utf8");
      check(`admin trigger /api/admin/${r}: platform admin only, JSON {} downloads, multipart upload fallback`, /ownerRequest\(\)/.test(src) && src.includes(k) && /multipart\/form-data/.test(src));
    }
    const page = fs.readFileSync(path.join(ROOT, "src/app/references/page.tsx"), "utf8");
    check("References page: icons and descriptions for the three sources, updated automatically (no buttons)", keys.every((k) => new RegExp(`${k}:`).test(page)) && /Updates automatically/.test(page) && !/—\s*[A-Z]/.test(page.split("DESC")[1].split("};")[0]) && !/Greg/.test(page));
    // pinning
    const db = new MiniDb();
    db.tables.cms_reference_sources.push({ key: "asp", vintage: "Oct 2026", last_refreshed: "2026-10-01" }, { key: "level_benchmarks", vintage: "E/M CY2024 (national)", last_refreshed: "2026-12-01" }, { key: "clia_waived", vintage: "December 2023", last_refreshed: "2026-12-01" }, { key: "lab_ncd", vintage: "January 2027", last_refreshed: "2026-12-01" });
    const v1 = await readRefVintage(db);
    const cv = compactVintage(v1);
    check("engagement pinning includes the new sources (compact vintage on every finding)", cv.level_benchmarks === "E/M CY2024 (national)" && cv.clia_waived === "December 2023" && cv.lab_ncd === "January 2027", cv);
    db.tables.cms_reference_sources.find((s) => s.key === "lab_ncd")!.vintage = "April 2027";
    check("a Lab NCD refresh after the pin is detected (the run stops rather than mix versions)", JSON.stringify(vintageChanges(v1, await readRefVintage(db))) === JSON.stringify(["lab_ncd"]));
    const claimCols = SOURCES.find((s) => s.table === "claims_extract")!.cols;
    check("claims fields the rules read are in the scan SOURCES select (hcpcs, dx_code, payer, mod1, claim_id)", ["hcpcs", "dx_code", "payer", "mod1", "claim_id"].every((c) => new RegExp(`\\b${c}\\b`).test(claimCols)));
    const mig = fs.readFileSync(path.join(ROOT, "supabase-reference-wave4-migration.sql"), "utf8");
    check("migration: idempotent (if not exists / drop policy if exists), RLS on every new table", (mig.match(/create table if not exists/g) || []).length === 5 && (mig.match(/add column if not exists/g) || []).length >= 5 && /enable row level security/.test(mig) && /drop policy if exists/.test(mig) && !/auth\.user_org_id/.test(mig));
  }
  resetWave4();

  console.log("\n--------------------------------------------------------");
  console.log(`PASS ${pass}   FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
