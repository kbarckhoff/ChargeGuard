/* Ingest controls harness (Wave 1).
 *
 * Runs the golden files through the same browser-side code the upload tiles use
 * (Papa / cdmSheetAsText / csvTable -> mappers -> buildControls) and checks:
 *   A. control totals (rows, $) match an independent recompute to the cent
 *   B. trailer (TOTAL / record count) rows are detected, excluded and reconciled
 *   C. codes round-trip as text (leading zeros) from CSV and xlsx
 *   D. numeric-coerced codes (1.2E+11, 45000281.0) are rejected above the threshold
 *   E. missing required columns halt the load
 *   F. a simulated chunked load + commit (all-or-nothing swap) + mismatch failure
 *      + abandoned-batch cleanup, using an in-memory model of
 *      import_batches / import_batch_rows / the live table that follows the same
 *      steps as ingest_commit_batch() in supabase-ingest-controls-migration.sql.
 *      The SQL itself is NOT executed here (no database in the harness).
 *
 * Build + run:
 *   node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 *   cd .verify-dist && node -r ./_alias.js scripts/verify/run-ingest.js
 */
import * as fs from "fs";
import * as path from "path";
import Papa from "papaparse";
import { readWorkbook } from "@/lib/sheet";
import { mapCdmRow, mapRuRow, mapFormularyRow, autoMapCdm, cdmSheetAsText } from "@/lib/import-mappers";
import { csvTable, claimsExtractMapper, itemMasterMapper, glDepartmentsMapper, parseClaimsExtract, parseItemMaster, parseGlDepartments } from "@/lib/converge-inputs-parser";
import {
  buildControls, keyHeaders, isCoercedCode, codeIssues, diagnosticCsv, topIssues, verifyCommit, sha256Hex, sumFields,
  splitTrailer, totalsPhrase, trailerPhrase, batchTotalsOf, TOTAL_FIELDS, KIND_TABLE, MAX_BAD_ROW_PCT,
  type IngestKind, type IngestControls,
} from "@/lib/ingest-controls";

const GOLDEN = process.env.GOLDEN_DIR || "/sessions/hopeful-wonderful-mayer/mnt/Converge/golden-test-data";
const read = (f: string) => fs.readFileSync(path.join(GOLDEN, f), "utf8");
let pass = 0, fail = 0;
const ok = (n: string, c: boolean, got?: any) => { if (c) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}${got !== undefined ? "  got=" + JSON.stringify(got) : ""}`); } };

// Independent cents sum straight from the CSV text (BigInt, no floats).
function centsOf(text: string, col: string): bigint {
  const rows = Papa.parse(text, { header: true, skipEmptyLines: true }).data as Record<string, string>[];
  let c = BigInt(0);
  for (const r of rows) {
    const s = String(r[col] ?? "").replace(/[$,\s]/g, "");
    if (!s) continue;
    const neg = s.startsWith("-");
    const [i, d = ""] = s.replace("-", "").split(".");
    const v = BigInt(i || "0") * BigInt(100) + BigInt((d + "00").slice(0, 2));
    c += neg ? -v : v;
  }
  return c;
}
const toCents = (n: number) => BigInt(Math.round(n * 100));

// ── browser-side readers, exactly as the tiles do it ──
function papaControls(kind: "ru" | "formulary", text: string) {
  const res = Papa.parse(text, { header: true, skipEmptyLines: true });
  const rows = (res.data as Record<string, string>[]).filter((r) => r && Object.keys(r).length);
  const headers = (res.meta.fields || []).map(String);
  return buildControls({ kind, headers, rows, map: kind === "ru" ? mapRuRow : mapFormularyRow, skipReason: (rec) => (rec.charge_code ? null : "Row has no charge code") });
}
function cdmControls(rows: Record<string, any>[], headers: string[]) {
  const mapping = autoMapCdm(headers);
  return buildControls({
    kind: "cdm", headers, rows, cdmMapping: mapping, map: (r) => mapCdmRow(r, mapping),
    skipReason: (rec) => (!rec.procedure_number && !rec.hcpcs_cpt_code && rec.charge_description === "UNMAPPED" ? "Row has no charge code, HCPCS or description" : null),
  });
}
function cellControls(kind: "claims_extract" | "item_master" | "gl", text: string) {
  const t = csvTable(text);
  const mapper = (kind === "claims_extract" ? claimsExtractMapper : kind === "item_master" ? itemMasterMapper : glDepartmentsMapper)(t.headers) as any;
  return buildControls<string[]>({
    kind, headers: t.headers, rows: t.rows, map: mapper.map, skipReason: (rec) => (mapper.keep(rec) ? null : "no key"),
    lineOf: (i) => t.lineNos[i], keys: keyHeaders(kind, t.headers).map((h) => String(t.headers.indexOf(h))),
  });
}
const papaCdm = (text: string) => { const r = Papa.parse(text, { header: true, skipEmptyLines: true }); return { rows: (r.data as any[]).filter((x) => x && Object.keys(x).length), headers: (r.meta.fields || []).map(String) }; };

async function main() {
  console.log("\n(A) CONTROL TOTALS (golden files)");
  const claimsText = read("04_claims_extract.csv");
  const cl = cellControls("claims_extract", claimsText);
  ok("claims: 1768 rows expected, none skipped, no halt", cl.controls.rowsExpected === 1768 && cl.controls.skipped.length === 0 && !cl.controls.halt, [cl.controls.rowsExpected, cl.controls.skipped.length, cl.controls.halt]);
  ok("claims: parser refactor keeps parseClaimsExtract at 1768 rows", parseClaimsExtract(claimsText).rows.length === 1768, parseClaimsExtract(claimsText).rows.length);
  for (const [f, col] of [["billed_amount", "Billed Amount"], ["allowed_amount", "Allowed Amount"], ["paid_amount", "Paid Amount"], ["units", "Units"]] as const) {
    ok(`claims: ${f} total == independent cents sum`, toCents(cl.controls.loadedTotals[f]) === centsOf(claimsText, col), [cl.controls.loadedTotals[f], String(centsOf(claimsText, col))]);
  }
  console.log(`        ${totalsPhrase("claims_extract", cl.controls.rowsExpected, cl.controls.loadedTotals)} · ${trailerPhrase(cl.controls.trailer)}`);
  const ruText = read("02_revenue_usage.csv");
  const ru = papaControls("ru", ruText);
  ok("R&U: 151 rows, gross == independent cents sum", ru.controls.rowsExpected === 151 && toCents(ru.controls.loadedTotals.gross) === centsOf(ruText, "Gross Charges"), [ru.controls.rowsExpected, ru.controls.loadedTotals.gross]);
  const cdmText = read("01_charge_master.csv");
  const cdm = cdmControls(papaCdm(cdmText).rows, papaCdm(cdmText).headers);
  ok("CDM: 151 rows, gross == independent cents sum, no halt", cdm.controls.rowsExpected === 151 && toCents(cdm.controls.loadedTotals.gross_charge) === centsOf(cdmText, "Price") && !cdm.controls.halt, [cdm.controls.rowsExpected, cdm.controls.loadedTotals.gross_charge, cdm.controls.halt]);
  // float drift: 10,000 x $0.10 must be exactly $1,000.00
  ok("sum has no float drift (10,000 x 0.10 = 1000.00)", sumFields("ru", Array.from({ length: 10000 }, () => ({ gross: 0.1, units: 0.1 }))).gross === 1000, sumFields("ru", Array.from({ length: 10000 }, () => ({ gross: 0.1 }))).gross);
  const im = cellControls("item_master", read("05_item_master.csv"));
  const gl = cellControls("gl", read("06_gl_departments.csv"));
  const fo = papaControls("formulary", read("03_formulary.csv"));
  ok("item master / GL / formulary: row counts match parsers, no halt",
    im.controls.rowsExpected === parseItemMaster(read("05_item_master.csv")).rows.length && gl.controls.rowsExpected === parseGlDepartments(read("06_gl_departments.csv")).rows.length && fo.controls.rowsExpected === 9 && !im.controls.halt && !gl.controls.halt && !fo.controls.halt,
    [im.controls.rowsExpected, gl.controls.rowsExpected, fo.controls.rowsExpected]);

  console.log("\n(B) TRAILER (TOTAL ROW) DETECTION");
  const ruSum = ru.controls.loadedTotals;
  const ruWithTotal = ruText.trimEnd() + `\n,,,TOTAL,${ruSum.units},"$${ruSum.gross.toLocaleString("en-US", { minimumFractionDigits: 2 })}",,,,\n`;
  const ruT = papaControls("ru", ruWithTotal);
  ok("R&U + TOTAL row: trailer found, excluded from data (151 rows)", !!ruT.controls.trailer && ruT.controls.rowsInFile === 151 && ruT.controls.rowsExpected === 151, [ruT.controls.trailer, ruT.controls.rowsInFile]);
  ok("R&U + TOTAL row: reconciles to the file's own total", ruT.controls.trailer?.matches === true, ruT.controls.trailer);
  ok("R&U + TOTAL row: the TOTAL row is not counted as skipped", ruT.controls.skipped.length === 0, ruT.controls.skipped);
  const ruBad = ruText.trimEnd() + `\n,,,Grand Total,${ruSum.units},${(ruSum.gross + 100).toFixed(2)},,,,\n`;
  const ruB = papaControls("ru", ruBad);
  ok("R&U + wrong Grand Total: mismatch reported with the difference", ruB.controls.trailer?.matches === false && ruB.controls.trailer.differences.some((d) => d.field === "gross"), ruB.controls.trailer);
  ok("R&U + wrong Grand Total: phrase says does not match", /does not match the file's total row/.test(trailerPhrase(ruB.controls.trailer)), trailerPhrase(ruB.controls.trailer));
  const clT = cellControls("claims_extract", claimsText.trimEnd() + `\nTOTAL,,,,,,,,,,${cl.controls.loadedTotals.billed_amount.toFixed(2)},${cl.controls.loadedTotals.allowed_amount.toFixed(2)},${cl.controls.loadedTotals.paid_amount.toFixed(2)},,,,,,\nRecord count: 1768 rows,,,,,,,,,,,,,,,,,,\n`);
  ok("claims + TOTAL + record-count rows: both excluded, 1768 rows, matches", clT.controls.rowsInFile === 1768 && clT.controls.trailer?.matches === true && clT.controls.trailer.rowCount === 1768, [clT.controls.rowsInFile, clT.controls.trailer]);
  const clWrongCount = cellControls("claims_extract", claimsText.trimEnd() + `\nRecord count: 1770 rows,,,,,,,,,,,,,,,,,,\n`);
  ok("claims + wrong record count: row-count mismatch reported", clWrongCount.controls.trailer?.matches === false && clWrongCount.controls.trailer.differences[0]?.field === "rows", clWrongCount.controls.trailer);
  const knee = splitTrailer([{ code: "1001", d: "Knee" }, { code: "1002", d: "Total knee arthroplasty" }], ["code"]);
  ok("a coded line described 'Total knee arthroplasty' is NOT a trailer", knee.trailers.length === 0 && knee.data.length === 2, knee);
  ok("golden files have no total row (phrase says so)", cl.controls.trailer === null && trailerPhrase(null) === "file has no total row");
  const cdmPapa = papaCdm(cdmText);
  const cdmT = cdmControls([...cdmPapa.rows, { ...Object.fromEntries(cdmPapa.headers.map((h) => [h, ""])), Description: "TOTAL", Price: cdm.controls.loadedTotals.gross_charge.toFixed(2) }], cdmPapa.headers);
  ok("CDM + TOTAL row (blank code): excluded and reconciled", cdmT.controls.rowsExpected === 151 && cdmT.controls.trailer?.matches === true, [cdmT.controls.rowsExpected, cdmT.controls.trailer]);

  console.log("\n(C) CODES ROUND-TRIP AS TEXT (leading zeros)");
  const revs = cdm.keep.map((k) => String(k.record.revenue_code));
  const srcZero = (cdmPapa.rows as any[]).filter((r) => /^0\d{3}$/.test(String(r["Revenue Code"] ?? ""))).length;
  ok(`CDM CSV: 0450 stays '0450' (all ${srcZero} zero-led rev codes in the file)`, srcZero > 100 && revs.filter((r) => /^0\d{3}$/.test(r)).length === srcZero && revs.includes("0450"), revs.filter((r) => /^0\d{3}$/.test(r)).length);
  ok("CDM CSV: the 3 zero-dropped codes (450, 381, 278) are warnings, not errors", cdm.controls.warningRows === 3 && cdm.controls.errorRows === 0, [cdm.controls.warningRows, cdm.controls.errorRows]);
  const wb = await readWorkbook(fs.readFileSync(path.join(GOLDEN, "01_charge_master.xlsx")));
  const xRows = cdmSheetAsText(wb.sheets[wb.sheetNames[0]]);
  const xc = cdmControls(xRows, Object.keys(xRows[0] || {}));
  const xr = xc.keep.map((k) => String(k.record.revenue_code));
  ok("CDM xlsx: same rows, same rev codes as the CSV (no coercion)", xc.controls.rowsExpected === cdm.controls.rowsExpected && xr.join("|") === revs.join("|"), [xc.controls.rowsExpected, xr.slice(0, 3)]);
  ok("CDM xlsx: same gross total as CSV to the cent", toCents(xc.controls.loadedTotals.gross_charge) === toCents(cdm.controls.loadedTotals.gross_charge), [xc.controls.loadedTotals.gross_charge, cdm.controls.loadedTotals.gross_charge]);
  const ndcs = fo.keep.map((k) => String(k.record.ndc));
  ok("formulary: NDC 00409475503 keeps both leading zeros", ndcs.includes("00409475503"), ndcs.slice(0, 3));
  ok("claims: rev code 0305 stays text", cl.keep.some((k) => k.record.rev_code === "0305"));
  // JSON round trip (what the browser sends and the staging table stores)
  const rt = JSON.parse(JSON.stringify(cdm.keep.map((k) => mapCdmRow(k.row, autoMapCdm(cdmPapa.headers)))));
  const codeOk = (v: any) => v === null || typeof v === "string";
  ok("CDM rows survive the JSON round trip with codes as strings", rt.every((r: any) => codeOk(r.revenue_code) && codeOk(r.procedure_number) && codeOk(r.hcpcs_cpt_code)) && rt.some((r: any) => r.revenue_code === "0450"),
    rt.find((r: any) => !(codeOk(r.revenue_code) && codeOk(r.procedure_number) && codeOk(r.hcpcs_cpt_code))));

  console.log("\n(D) NUMERIC-COERCED CODES ARE REJECTED");
  ok("isCoercedCode: 1.2E+11, 4.5000281E7, 45000281.0 yes; 0450, J1100, 99281 no",
    ["1.2E+11", "4.5000281E7", "45000281.0", "1.23457e+11"].every(isCoercedCode) && !["0450", "J1100", "99281", "0042T", ""].some(isCoercedCode));
  ok("codeIssues: a number-typed code is an error", codeIssues("cdm", { procedure_number: 45000281 }, 2)[0]?.severity === "error");
  const coerce = (n: number) => cdmPapa.rows.map((r: any, i: number) => (i < n ? { ...r, "Charge Code": `${(Number(r["Charge Code"]) / 1e7).toFixed(4)}E+7` } : r));
  const one = cdmControls(coerce(1), cdmPapa.headers);
  ok(`1 coerced code in 151 rows (0.7%) is under the ${MAX_BAD_ROW_PCT}% limit: listed, not halted`, !one.controls.halt && one.controls.errorRows === 1, [one.controls.halt, one.controls.errorRows]);
  const many = cdmControls(coerce(12), cdmPapa.headers);
  ok("12 coerced codes in 151 rows (7.9%): load halts with reason bad_codes", many.controls.halt?.reason === "bad_codes", many.controls.halt);
  const diag = diagnosticCsv(topIssues(many.controls.issues), "test");
  const lines = diag.trim().split("\n");
  ok("diagnostic CSV: header + column row + up to 20 rows, each with a reason", lines.length === 2 + Math.min(20, many.controls.issues.length) && /scientific notation/.test(lines[2]), lines.slice(0, 3));
  const hundred = cdmControls(cdmPapa.rows.map((r: any) => ({ ...r, "Charge Code": "1.2E+11" })), cdmPapa.headers);
  ok("every code coerced: diagnostic capped at 20 rows", topIssues(hundred.controls.issues).length === 20 && hundred.controls.halt?.reason === "bad_codes");

  console.log("\n(E) SCHEMA REJECTION");
  const noRev = papaCdm(cdmText.replace("Revenue Code", "Something Else"));
  const nr = cdmControls(noRev.rows, noRev.headers);
  ok("CDM without a Revenue Code column: halts, names the column", nr.controls.halt?.reason === "missing_columns" && /Revenue Code/.test(nr.controls.halt.message), nr.controls.halt);
  const clNo = cellControls("claims_extract", claimsText.replace("Billed Amount", "Foo"));
  ok("claims extract without a billed column: halts", clNo.controls.halt?.reason === "missing_columns", clNo.controls.halt);
  const emptyRu = papaControls("ru", "Charge Code,Units,Gross Charges\n");
  ok("header-only file: halts as empty", emptyRu.controls.halt?.reason === "empty", emptyRu.controls.halt);

  console.log("\n(F) SIMULATED CHUNKED LOAD + COMMIT + MISMATCH (in-memory model of the SQL)");
  const sha = await sha256Hex(fs.readFileSync(path.join(GOLDEN, "04_claims_extract.csv")));
  ok("sha256 fingerprint is 64 hex chars and stable", /^[0-9a-f]{64}$/.test(sha) && sha === await sha256Hex(new Uint8Array(fs.readFileSync(path.join(GOLDEN, "04_claims_extract.csv")))), sha.slice(0, 12));
  const sim = new Sim();
  const audit = "A1";
  // An older, committed claims file is live.
  const old = cellControls("claims_extract", claimsText.split("\n").slice(0, 101).join("\n"));
  const b0 = sim.create(audit, "claims_extract", old.controls, sha);
  sim.stageAll(b0, old.keep.map((k) => k.record), 250);
  ok("old file commits (100 rows)", sim.commit(b0).ok && sim.live(audit, "claims_extract").length === 100);

  // New file: chunked staging, with one chunk retried (sent twice).
  const b1 = sim.create(audit, "claims_extract", cl.controls, sha);
  const recs = cl.keep.map((k) => k.record);
  for (let s = 0; s < recs.length; s += 500) sim.stage(b1, recs.slice(s, s + 500), s);
  sim.stage(b1, recs.slice(500, 1000), 500); // retry: same seq keys
  ok("while staging, readers still see only the old 100 rows", sim.live(audit, "claims_extract").length === 100);
  const c1 = sim.commit(b1);
  ok("commit: 1768 rows live, totals match to the cent, retried chunk not doubled", c1.ok && sim.live(audit, "claims_extract").length === 1768, c1);
  ok("commit: old batch marked superseded, new committed, staging emptied", sim.batches.get(b0)!.status === "superseded" && sim.batches.get(b1)!.status === "committed" && sim.stagedCount(b1) === 0);
  ok("live rows carry import_batch_id of the new batch", sim.live(audit, "claims_extract").every((r) => r.import_batch_id === b1));

  // Mismatch 1: client totals tampered (e.g. a value changed in transit).
  const tampered: IngestControls = { ...cl.controls, loadedTotals: { ...cl.controls.loadedTotals, billed_amount: cl.controls.loadedTotals.billed_amount + 0.01 } };
  const b2 = sim.create(audit, "claims_extract", tampered, sha);
  sim.stageAll(b2, recs, 1000);
  const c2 = sim.commit(b2);
  ok("totals off by one cent: commit fails with reason totals", !c2.ok && c2.reason === "totals" && c2.mismatches.some((m) => m.field === "billed_amount"), c2);
  ok("after the failed commit the previous 1768 rows are untouched", sim.live(audit, "claims_extract").length === 1768 && sim.live(audit, "claims_extract").every((r) => r.import_batch_id === b1));
  ok("failed batch: staged rows deleted, status failed, diagnostic stored", sim.stagedCount(b2) === 0 && sim.batches.get(b2)!.status === "failed" && !!sim.batches.get(b2)!.diagnostic);

  // Mismatch 2: a chunk never arrived.
  const b3 = sim.create(audit, "claims_extract", cl.controls, sha);
  for (let s = 0; s < recs.length; s += 500) if (s !== 1000) sim.stage(b3, recs.slice(s, s + 500), s);
  const c3 = sim.commit(b3);
  ok("missing chunk: commit fails with reason row_count, nothing changes", !c3.ok && c3.reason === "row_count" && sim.live(audit, "claims_extract").length === 1768, c3);

  // Abandoned staging (> 1 hour) is cleaned on the next upload.
  const b4 = sim.create(audit, "ru", ru.controls, sha);
  sim.stage(b4, ru.keep.map((k) => ({ ...k.record })).slice(0, 50), 0);
  sim.batches.get(b4)!.created_at = Date.now() - 61 * 60 * 1000;
  const cleaned = sim.cleanupAbandoned();
  ok("staging batch older than 1 hour: failed and its staged rows deleted", cleaned === 1 && sim.batches.get(b4)!.status === "failed" && sim.stagedCount(b4) === 0, cleaned);
  ok("abandoned batch never touched the live R&U table", sim.live(audit, "ru").length === 0);
  ok("every kind maps to a real live table", (Object.keys(KIND_TABLE) as IngestKind[]).every((k) => !!KIND_TABLE[k] && Array.isArray(TOTAL_FIELDS[k])));

  // The SQL migration contains the steps the model mirrors.
  const sql = fs.readFileSync(path.join(__dirname, "../../../supabase-ingest-controls-migration.sql"), "utf8");
  ok("migration: commit RPC compares totals from the LIVE rows, rolls back on mismatch, cleans abandoned batches",
    /ingest_commit_batch/.test(sql) && /where import_batch_id = \$1/.test(sql) && /exception when others/.test(sql) && /interval '1 hour'/.test(sql) && /status = 'superseded'/.test(sql));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

// In-memory model of the commit protocol in supabase-ingest-controls-migration.sql.
interface SimBatch { id: string; audit: string; kind: IngestKind; rows_expected: number; totals: any; status: string; created_at: number; diagnostic?: any }
class Sim {
  batches = new Map<string, SimBatch>();
  staged = new Map<string, Map<number, any>>(); // batch -> seq -> payload  (PK batch_id, seq)
  tables = new Map<string, any[]>();
  private n = 0;
  create(audit: string, kind: IngestKind, c: IngestControls, _sha: string) {
    const id = `B${++this.n}`;
    this.batches.set(id, { id, audit, kind, rows_expected: c.rowsExpected, totals: batchTotalsOf(c), status: "staging", created_at: Date.now() });
    this.staged.set(id, new Map());
    return id;
  }
  stage(id: string, recs: any[], offset: number) { const m = this.staged.get(id)!; recs.forEach((r, i) => m.set(offset + i, { ...r })); }
  stageAll(id: string, recs: any[], chunk: number) { for (let s = 0; s < recs.length; s += chunk) this.stage(id, recs.slice(s, s + chunk), s); }
  stagedCount(id: string) { return this.staged.get(id)?.size || 0; }
  live(audit: string, kind: IngestKind) { return (this.tables.get(KIND_TABLE[kind]) || []).filter((r) => r.audit_id === audit); }
  cleanupAbandoned() {
    let k = 0;
    for (const b of this.batches.values()) if (b.status === "staging" && Date.now() - b.created_at > 60 * 60 * 1000) {
      this.staged.get(b.id)!.clear(); b.status = "failed"; b.diagnostic = { reason: "abandoned" }; k++;
    }
    return k;
  }
  commit(id: string) {
    const b = this.batches.get(id)!;
    const rows = [...this.staged.get(id)!.entries()].sort((a, z) => a[0] - z[0]).map(([, r]) => r);
    const table = KIND_TABLE[b.kind];
    const before = this.tables.get(table) || [];
    // "transaction": compute the would-be live table, verify, then swap or discard.
    const next = [...before.filter((r) => r.audit_id !== b.audit), ...rows.map((r) => ({ ...r, audit_id: b.audit, import_batch_id: b.id }))];
    const loaded = next.filter((r) => r.import_batch_id === b.id);
    const chk = verifyCommit(b.kind, b.rows_expected, b.totals.loaded, loaded);
    this.staged.get(id)!.clear();
    if (!chk.ok) { b.status = "failed"; b.diagnostic = chk; return chk; }
    this.tables.set(table, next);
    for (const o of this.batches.values()) if (o.id !== b.id && o.audit === b.audit && o.kind === b.kind && o.status === "committed") o.status = "superseded";
    b.status = "committed";
    return chk;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
