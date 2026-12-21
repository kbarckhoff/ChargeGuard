/* Wave 2 checks: locality (GPCI) pricing, setup-fact gates, 42 CFR Part 2
 * redaction, level distribution X1 to X4.
 *
 * Runs the SAME pure engine the scan runs (runEngine) on the golden files plus
 * 08_claims_levels.csv (ED visits across all levels, a clinic E/M mix).
 *
 * TEST FIXTURES (in this file only, never shipped, never loaded into the app):
 *   - TEST_GPCI: two made-up localities (MAC 99999, "TEST LOCALITY A/B").
 *     Locality A is 1.000 / 1.000 / 1.000 so its fees equal the national
 *     amounts on file; B is 1.300 / 1.400 / 1.100.
 *   - TEST RVU components: work 0, malpractice 0, practice expense = national
 *     amount / TEST_CF, so a GPCI of 1.000 reproduces the national amount.
 *   - TEST_BENCH: made-up peer level shares, only to drive both directions.
 * None of these are CMS numbers. The app ships the GPCI and benchmark tables
 * empty until a platform admin uploads the real files.
 *
 * Compile: node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json
 * Run:     cd .verify-dist && node -r ./_alias.js scripts/verify/run-pricing-levels.js
 */
import * as fs from "fs";
import * as path from "path";
import { runEngine, isSudDx, type EngineFinding, type EngineInputs } from "@/lib/scan-engine";
import { SETUP_QUESTIONS, SETUP_GATES, blockedRulesFor, part2Applies } from "@/lib/setup-questions";
import { part2Safe, isPart2Redacted, engagementPart2 } from "@/lib/part2";
import { findingRow } from "@/lib/scan-jobs";
import { parseGpciCsv, parseLocalityFact, resolveLocality, localityFee, componentsFor, formatLocalityFact, type GpciRow } from "@/lib/locality";
import { loadReferenceFromDb, resetReferenceCache } from "@/lib/cms-reference";
import { drugPaymentBasis } from "@/lib/cdm-reference-rules";
import { isClientFacing } from "@/lib/opportunity";
import { hasClientViolation } from "@/lib/workbook-builder";
import { GOLDEN, loadInputs, loadClaims, fakeDb } from "./golden-load";
import { thresholdsFrom } from "@/lib/rule-thresholds";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => {
  if (cond) { pass++; if (process.env.VERBOSE) console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got).slice(0, 500) : ""}`); }
};
const REVIEW_DATE = new Date("2026-10-01");
const ALL_FACTS: Record<string, string> = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the golden test"]));
const by = (fs: EngineFinding[], id: string) => fs.filter((f) => f.rule_id === id);
const near = (a: number, b: number, tol = 0.01) => Math.abs(a - b) <= tol;

// ── TEST fixtures ───────────────────────────────────────────
const TEST_GPCI_CSV = [
  "ADDENDUM E. TEST FIXTURE - NOT CMS DATA - CY 2026 GEOGRAPHIC PRACTICE COST INDICES (GPCIs) BY STATE AND MEDICARE LOCALITY",
  "",
  "Medicare Administrative Contractor (MAC),State,Locality Number,Locality Name,2026 PW GPCI (without 1.0 Floor),2026 PW GPCI (with 1.0 Floor),2026 PE GPCI,2026 MP GPCI",
  "99999,ZZ,01,TEST LOCALITY A,0.950,1.000,1.000,1.000",
  "99999,ZZ,02,TEST LOCALITY B*,1.300,1.300,1.400,1.100",
  "* Test footnote line, skipped",
].join("\n");
const TEST_CF = 33.4009;
const TEST_BENCH = [
  // ED Type A (made-up shares for the test only)
  ...[["99281", 0.10], ["99282", 0.20], ["99283", 0.35], ["99284", 0.25], ["99285", 0.08], ["99291", 0.02]].map(([l, s]) => ({ service_line: "ED", level_code: String(l), share: Number(s), source: "TEST FIXTURE", year: 2026 })),
  ...[["99211", 5], ["99212", 16], ["99213", 45], ["99214", 27], ["99215", 7]].map(([l, s]) => ({ service_line: "CLINIC_EST", level_code: String(l), share: Number(s), source: "TEST FIXTURE (percent)", year: 2026 })),
  ...[["DIAG", 0.5], ["THER", 0.5]].flatMap(([l, s]) => ["ENDO_COLONOSCOPY", "ENDO_UPPER_GI"].map((line) => ({ service_line: line, level_code: String(l), share: Number(s), source: "TEST FIXTURE", year: 2026 }))),
  ...[["L1", 0.2], ["L2", 0.2], ["L3", 0.2], ["L4", 0.2], ["L5", 0.2]].map(([l, s]) => ({ service_line: "SURGERY_TIER", level_code: String(l), share: Number(s), source: "TEST FIXTURE", year: 2026 })),
];

(async () => {
  const EXP = JSON.parse(fs.readFileSync(path.join(GOLDEN, "expected.json"), "utf8"));
  const full = await loadInputs({ cdm: "01_charge_master.csv" });
  const run = (inputs: EngineInputs, facts: Record<string, string>, extra: any = {}) =>
    runEngine(inputs, { tier: "full", facilityType: "short_term_acute", setupFacts: facts, reviewDate: REVIEW_DATE, ...extra });

  // ── (1) GPCI file and the q1 answer ──
  console.log("\n(1) GPCI parsing and locality resolution");
  const parsed = parseGpciCsv(TEST_GPCI_CSV);
  const gpci: GpciRow[] = parsed.rows;
  check("GPCI CSV: header found under title lines, 2 rows, footnote skipped, year from header", gpci.length === 2 && parsed.year === 2026 && parsed.skipped === 1, parsed);
  check("GPCI CSV: PW GPCI uses the 'with 1.0 floor' column", gpci[0].pw_gpci === 1.0 && gpci[1].pw_gpci === 1.3);
  check("GPCI CSV: MAC padded to 5, locality to 2, footnote star removed from the name", gpci[1].mac === "99999" && gpci[1].locality_code === "02" && gpci[1].locality_name === "TEST LOCALITY B");
  check("GPCI CSV without GPCI columns is refused with a message", parseGpciCsv("a,b\n1,2").errors.length > 0 && parseGpciCsv("a,b\n1,2").rows.length === 0);
  check("q1 select-list answer round-trips", JSON.stringify(parseLocalityFact(formatLocalityFact(gpci[1]))) === JSON.stringify({ mac: "99999", locality: "02" }));
  check("q1 free text: 'Noridian JE, MAC 01112, locality 26'", JSON.stringify(parseLocalityFact("Noridian JE, MAC 01112, locality 26")) === JSON.stringify({ mac: "01112", locality: "26" }));
  check("resolve: unanswered / no GPCI / unparsed / no match / ok",
    resolveLocality("", gpci).ok === false && (resolveLocality("", gpci) as any).reason === "unanswered"
    && (resolveLocality("MAC 99999, locality 01", []) as any).reason === "no_gpci"
    && (resolveLocality("Novitas", gpci) as any).reason === "unparsed"
    && (resolveLocality("MAC 99999, locality 07", gpci) as any).reason === "no_match"
    && resolveLocality("MAC 99999, locality 02", gpci).ok === true);
  // the math, computed by hand here
  const comp = { work: 1.5, pe: 2.0, mp: 0.1, cf: 33.0 };
  check("locality fee = (wRVU x PW + peRVU x PE + mpRVU x MP) x CF", localityFee(comp, gpci[1]) === Math.round(((1.5 * 1.3) + (2.0 * 1.4) + (0.1 * 1.1)) * 33.0 * 100) / 100, localityFee(comp, gpci[1]));
  check("RVU components: facility vs non-facility PE; zero work RVU allowed; missing CF -> null",
    componentsFor({ work_rvu: 0, pe_rvu_nf: 2, pe_rvu_fac: 1, mp_rvu: 0.1, conv_factor: 33 }, "facility")?.pe === 1
    && componentsFor({ work_rvu: 0, pe_rvu_nf: 2, pe_rvu_fac: 1, mp_rvu: 0.1, conv_factor: 33 }, "nonfacility")?.pe === 2
    && componentsFor({ work_rvu: 1, pe_rvu_nf: 2, pe_rvu_fac: 1, mp_rvu: 0.1 }, "facility") === null);

  // ── (2) Engine: locality blocks and math ──
  console.log("\n(2) Locality pricing in the engine");
  const LOC_A = { ...ALL_FACTS, q1: formatLocalityFact(gpci[0]) }, LOC_B = { ...ALL_FACTS, q1: formatLocalityFact(gpci[1]) };
  {
    const noGpci = run(full, LOC_A, { gpci: [] });
    const b = noGpci.blockedRules.find((x) => x.rule === "Locality");
    check("GPCI empty: blocked 'awaiting locality-adjusted fee schedule', no U / MK.high / SIA", !!b && /awaiting locality-adjusted fee schedule/.test(b.what) && /GPCI/.test(b.what) && !noGpci.findings.some((f) => ["U", "MK.high", "SIA", "SIA.above"].includes(f.rule_id)), b);
    const noComp = run(full, LOC_A, { gpci });
    const b2 = noComp.blockedRules.find((x) => x.rule === "Locality");
    check("GPCI loaded but RVU components absent: still blocked (never the national amount)", !!b2 && /RVU components/.test(b2.what) && !noComp.findings.some((f) => ["U", "MK.high", "SIA", "SIA.above"].includes(f.rule_id)), b2);
    const noMatch = run(full, { ...ALL_FACTS, q1: "MAC 99999, locality 09" }, { gpci });
    check("q1 names a locality not in the file: blocked, says which", /locality 09 is not in the loaded GPCI file/.test(noMatch.blockedRules.find((x) => x.rule === "Locality")?.what || ""));
    check("OPPS / CLFS comparisons never wait on the locality", by(noGpci.findings, "L3.below").length > 0 && by(noGpci.findings, "15").length > 0);
  }
  // Load a reference with TEST RVU components for every code with an MPFS amount.
  const ref = require("../../src/lib/cms-reference-data.json");
  const nat: Record<string, { mc: number; pf: number }> = {};
  const rows = Object.keys(ref).map((h) => {
    const r = ref[h]; const mc = parseFloat(r.mc_fee) || 0, pf = parseFloat(r.pf_fee) || 0;
    nat[h] = { mc, pf };
    return { hcpcs: h, ...r, ...(mc > 0 || pf > 0 ? { work_rvu: 0, mp_rvu: 0, pe_rvu_nf: mc / TEST_CF, pe_rvu_fac: pf / TEST_CF, conv_factor: TEST_CF } : {}) };
  });
  resetReferenceCache();
  await loadReferenceFromDb(fakeDb({ cms_reference: rows }));
  {
    const a = run(full, LOC_A, { gpci });
    // SIA.above: the at-or-above side of the SI=A check (was part of SIA before the register rules split it out).
    const counts = (fs: EngineFinding[]) => ({ U: by(fs, "U").length, "MK.high": by(fs, "MK.high").length, SIA: by(fs, "SIA").length, "SIA.above": by(fs, "SIA.above").length });
    check("GPCI 1.000 locality reproduces the national results (locality_test.gpci_1_counts)", JSON.stringify(counts(a.findings)) === JSON.stringify(EXP.locality_test.gpci_1_counts), counts(a.findings));
    check("no Locality block once GPCI + components are loaded", !a.blockedRules.some((x) => x.rule === "Locality"), a.blockedRules);
    for (const s of EXP.locality_seeded as { code: string; rules: string[]; what: string }[]) check(`seeded ${s.what} fires on ${s.code} (${s.rules.join(", ")}) at the TEST locality A fee`, s.rules.every((r) => a.findings.some((f) => f.rule_id === r && f.charge_code === s.code)));
    // #15 is 1x the fee schedule; the client markup target (off by default) lists lines at or above the
    // schedule but below the target, as MK.target (not #15). 48003060 (93306 at $300) is above 1x.
    {
      const tgt = run(full, LOC_A, { gpci, thresholds: thresholdsFrom({ markupTarget: 2.75 }) });
      const mk = tgt.findings.filter((f) => f.rule_id === "MK.target");
      check("markup target 2.75x (client setting): 48003060 is listed as below target (MK.target, not register #15); off by default", mk.some((f) => f.charge_code === "48003060") && mk.every((f) => f.register_id !== "#15") && !a.findings.some((f) => f.rule_id === "MK.target"), mk.map((f) => [f.charge_code, f.register_id]));
      const legacy = thresholdsFrom({ markupFloor: 2.75 });
      check("a stored 2.75 floor from before Dec 2026 (no markupTarget key) reads as the 1x default", legacy.markupFloor === 1 && legacy.markupTarget == null && thresholdsFrom({ markupFloor: 2.75, markupTarget: null }).markupFloor === 2.75);
    }
    check("locality findings name the locality in their text", a.findings.filter((f) => ["U", "MK.high", "SIA", "SIA.above"].includes(f.rule_id) && (f.result as any).payload?.locality).every((f) => /TEST LOCALITY A/.test(f.result.description)));
    // Locality B: every decision recomputed by hand from the price, units and the hand-computed local fee
    const bRun = run(full, LOC_B, { gpci });
    let checked = 0, wrong: string[] = [];
    for (const it of full.items) {
      const h = String(it.hcpcs_cpt_code || "").trim();
      const n = nat[h]; if (!n) continue;
      const price = Number(it.gross_charge) || 0; if (!(price > 0)) continue;
      const fired = bRun.findings.filter((f) => f.charge_item_id === it.id && ["U", "MK.high"].includes(f.rule_id)).map((f) => f.rule_id);
      const mods = [it.modifier_1, it.modifier_2, it.modifier_3].map((m: any) => String(m || "").toUpperCase());
      const r = ref[h]; const si = String(r.si || "").trim();
      if (parseFloat(r.clfs) > 0 || si === "A" || /^992(0[1-5]|1[1-5])$/.test(h) || mods.includes("26") || mods.includes("TC") || (parseInt(h, 10) >= 100 && parseInt(h, 10) <= 1999 && /^\d+$/.test(h))) continue;
      const nRate = n.pf > 0 ? n.pf : n.mc; if (!(nRate > 0)) continue;
      const fee = Math.round(((nRate / TEST_CF) * 1.4) * TEST_CF * 100) / 100;       // work 0, mp 0: only PE x 1.400
      const u = full.usageByCode.get(String(it.procedure_number)); const units = u ? parseFloat(u.units) || 0 : 0;
      const m = price / fee;
      const expect = m < 1 && units > 0 ? ["U"] : m > 4.5 ? ["MK.high"] : [];   // #15 floor is the fee schedule (1x) since Dec 2026
      checked++;
      if (JSON.stringify(fired) !== JSON.stringify(expect)) wrong.push(`${it.procedure_number}: got ${fired} expected ${expect} (fee ${fee}, ${m.toFixed(2)}x)`);
    }
    check(`TEST locality B (PE GPCI 1.400): every markup-band decision matches the hand computation (${checked} lines)`, checked > 3 && wrong.length === 0, wrong.slice(0, 5));
    const u = by(bRun.findings, "U")[0] || by(bRun.findings, "MK.high")[0];
    check("the finding states the locality-adjusted amount", !!u && /Medicare fee schedule for locality 02 \(TEST LOCALITY B\)/.test(u.result.description), u?.result.description);
  }
  resetReferenceCache();
  await loadInputs({ cdm: "01_charge_master.csv" });   // back to the golden reference

  // ── (3) Setup-fact gates: block / unblock ──
  console.log("\n(3) Setup-fact gates");
  {
    const engineGates = SETUP_GATES.filter((g) => g.engineIds.length);
    for (const g of engineGates) {
      const facts = { ...ALL_FACTS }; for (const q of g.questions) delete facts[q];
      const out = run(full, facts);
      const b = out.blockedRules.find((x) => x.rule === g.rule);
      check(`${g.rule}: unanswered ${g.questions.join("/")} -> blocked with question id and owner, no findings`, !!b && g.questions.includes(b.question_id) && !!b.owner && !out.findings.some((f) => g.engineIds.includes(f.rule_id)), b);
    }
    const answered = run(full, ALL_FACTS);
    check("all answered: only reference-data blocks remain (Locality; CC-10 waits on a baseline; HY-11 on a price-update date field)", answered.blockedRules.every((b) => b.question_id === "" && (b.rule === "Locality" || b.rule === "CC-10" || b.rule === "HY-11")), answered.blockedRules.map((b) => b.rule));
    const notBuilt = SETUP_GATES.filter((g) => !g.engineIds.length).map((g) => g.rule).sort();
    check("the only gate with no engine rules is cost-center routing (it changes the owner, never blocks)", JSON.stringify(notBuilt) === JSON.stringify(["Cost-center routing"]) && !blockedRulesFor({}, "full").some((b) => notBuilt.includes(b.rule)), notBuilt);
    // 340B drug payment basis
    const yes = run(full, { ...ALL_FACTS, q4: "340B covered entity" }), no = run(full, { ...ALL_FACTS, q4: "Not a 340B covered entity" });
    check("CY 2026: 340B and non-340B use the same basis (CMS pays ASP + 6% from CY 2023)", by(yes.findings, "15.ASP").length === by(no.findings, "15.ASP").length && by(yes.findings, "PBU").length === by(no.findings, "PBU").length && drugPaymentBasis(true, 2026, "K").factor === 1);
    check("CY 2018-2022, 340B, SI=K: basis ASP minus 22.5% (0.775/1.06 of the limit); pass-through SI=G stays at the limit", near(drugPaymentBasis(true, 2021, "K").factor, 0.775 / 1.06, 1e-9) && drugPaymentBasis(true, 2021, "G").factor === 1 && drugPaymentBasis(false, 2021, "K").factor === 1);
    const unclear = run(full, { ...ALL_FACTS, q4: "We think so" });
    check("q4 answered but not yes/no: drug pricing blocked on q4 (no guess)", unclear.blockedRules.some((b) => b.rule === "Drug basis" && b.question_id === "q4") && !unclear.findings.some((f) => ["15.ASP", "PBU"].includes(f.rule_id)));
  }

  // ── (4) 42 CFR Part 2 ──
  console.log("\n(4) 42 CFR Part 2");
  {
    const rapid = await loadInputs({ cdm: null, claims: "rapid_bundle/04_claims_extract.csv" });
    const sud = (i: number) => ({ id: `sud${i}`, claim_id: `SUD${i}`, line_control: `SUD${i}-1`, hcpcs: "H0020", rev_code: "0944", units: 1, dx_code: "F11.20", billed_amount: 40, allowed_amount: 0, paid_amount: 0, denial_code: "197", payer: "Medicaid" });
    const dxOnly = (i: number) => ({ id: `dx${i}`, claim_id: `DX${i}`, line_control: `DX${i}-1`, hcpcs: "96375", rev_code: "0260", units: 1, dx_code: "F10.20", billed_amount: 100, allowed_amount: 0, paid_amount: 0, denial_code: "97", payer: "Aetna" });
    const inputs = { ...rapid, claimsExtract: [...rapid.claimsExtract, ...[0, 1, 2, 3].map(sud), dxOnly(0)] };
    const opts = (q17: string, q16 = ALL_FACTS.q16) => ({ tier: "rapid" as const, facilityType: "short_term_acute", setupFacts: { ...ALL_FACTS, q16, q17 }, reviewDate: REVIEW_DATE });
    const on = runEngine(inputs, opts("Yes")), off = runEngine(inputs, opts("No"));
    const den = (o: typeof on, h: string, carc: string) => o.findings.find((f) => f.rule_id === `DEN.${carc}` && String(f.result.charge_item_id).endsWith(h));
    check("q17 Yes / No parsed", part2Applies({ q17: "Yes" }) && !part2Applies({ q17: "No" }) && isSudDx("F11.20") && !isSudDx("F17.210"));
    const a = den(on, "H0020", "197"), b = den(off, "H0020", "197");
    check("q17 = No: substance-use denial keeps its claim references", !!b && !b.part2_redacted && b.source_lines!.refs.some((r) => r.src === "claims"), b?.source_lines);
    check("q17 = Yes: substance-use finding keeps counts only (no claim refs, total kept, flagged)", !!a && a.part2_redacted && !a.source_lines!.refs.some((r) => r.src === "claims") && a.source_lines!.total === b!.source_lines!.total && a.source_lines!.redacted?.rule === "42 CFR Part 2" && /42 CFR Part 2/.test(a.source_lines!.basis), a?.source_lines);
    const d = den(on, "96375", "97");
    check("q17 = Yes: a non-SUD code whose claims include a substance-use diagnosis is redacted too", !!d && d.part2_redacted && !d.source_lines!.refs.some((r) => r.src === "claims"));
    const other = on.findings.filter((f) => !f.part2_redacted);
    check("q17 = Yes: findings with no substance-use source keep their evidence", other.length > 0 && other.some((f) => f.source_lines?.refs.some((r) => r.src === "claims")));
    check("engine reports Part 2 applied and how many findings were reduced", on.part2.applies && on.part2.redacted === on.findings.filter((f) => f.part2_redacted).length && on.part2.redacted >= 2 && !off.part2.applies && off.part2.redacted === 0, [on.part2, off.part2]);
    const prog = runEngine(inputs, opts("Yes", "Residential / substance use treatment"));
    check("substance use treatment program (q16): every finding reduced to counts", prog.findings.length > 0 && prog.findings.every((f) => f.part2_redacted && !f.source_lines?.refs.some((r) => r.src === "claims")));
    // Wave 3: the scan row and every output honor the flag.
    const row = findingRow(a!, { jobId: "j", auditId: "a", orgId: "o", userId: null });
    check("findings row written by the scan carries part2_redacted", row.part2_redacted === true && findingRow(b!, { jobId: "j", auditId: "a", orgId: "o", userId: null }).part2_redacted === false);
    check("engine scrubs claim ids from title, description and recommendation", [a!.result.title, a!.result.description, a!.result.recommendation].every((t) => !/SUD\d/.test(String(t || ""))));
    const leaky = { id: "x", part2_redacted: true, title: "Unit outlier - claim SUD1", description: "Claim SUD1 bills 9 units", recommendation: "Review claim SUD2", client_issue: "claim SUD1", client_change: "Fix claim SUD3", basis: null, source_lines: { refs: [{ src: "claims", id: "c1" }, { src: "cdm", id: "l1" }], total: 2, basis: "x" } };
    const safe = part2Safe(leaky);
    check("part2Safe: claim ids withheld in every text field, claim refs dropped, CDM refs kept", ["title", "description", "recommendation", "client_issue", "client_change"].every((k) => !/SUD\d/.test((safe as any)[k]) && /claim \(withheld\)/i.test((safe as any)[k])) && safe.source_lines.refs.length === 1 && safe.source_lines.refs[0].src === "cdm");
    check("part2Safe: flag read from the evidence marker when the column is absent", isPart2Redacted({ source_lines: a!.source_lines }) && !isPart2Redacted({ source_lines: b!.source_lines }));
    check("part2Safe: unflagged rows unchanged", part2Safe({ ...leaky, part2_redacted: false, source_lines: null }).title === leaky.title);
    check("engagement Part 2 from the setup answers (q17, q16 program)", engagementPart2({ metadata: { setup_facts: { q17: "Yes" } } }).applies && !engagementPart2({ metadata: { setup_facts: { q17: "No" } } }).applies && engagementPart2({ metadata: { setup_facts: { q17: "Yes", q16: "Residential / substance use treatment" } } }).all);
  }

  // ── (5) Level distribution ──
  console.log("\n(5) Level distribution X1 to X4");
  const levelClaims = loadClaims("08_claims_levels.csv");
  const L = EXP.levels;
  const lv: EngineInputs = { items: [], usageByCode: new Map(), formularyByCode: new Map(), claimLines: [], claimsExtract: levelClaims, itemMaster: [], peerRows: [], ptpMap: new Map() };
  const runL = (tier: "rapid" | "full", facts: Record<string, string>, extra: any = {}, inputs: EngineInputs = lv) =>
    runEngine(inputs, { tier, facilityType: "short_term_acute", setupFacts: facts, reviewDate: REVIEW_DATE, ...extra });
  {
    check("08_claims_levels.csv: ED and clinic visit counts", levelClaims.length === L.claims_lines, levelClaims.length);
    // gate
    const { q18, ...noQ18 } = ALL_FACTS;
    const g = runL("rapid", noQ18);
    check("X1: q18 unanswered -> blocked on q18 (Rapid asks it), no X1 finding", g.blockedRules.some((b) => b.rule === "X1" && b.question_id === "q18") && !g.findings.some((f) => f.rule_id.startsWith("X1.")));
    // Rapid: facility-only
    const r = runL("rapid", ALL_FACTS, { levelBenchmarks: TEST_BENCH });
    const rd = by(r.findings, "X1.dist")[0];
    check("X1 Rapid: facility distribution only, no peer flag even with benchmarks loaded", !!rd && !r.findings.some((f) => /^X1\.(over|under)$/.test(f.rule_id)) && /Full Diagnostic/.test(rd.result.description), rd?.result.description);
    check("X1 Rapid: ED level counts (500 visits; 30 / 60 / 120 / 180 / 90 / 20)", JSON.stringify(r.levels.ED) === JSON.stringify(L.ed_counts), r.levels.ED);
    check("X2 does not run in Rapid", !r.findings.some((f) => f.rule_id.startsWith("X2.")));
    // Full, no benchmark loaded
    const nb = runL("full", ALL_FACTS, { levelBenchmarks: [] });
    check("X1 Full, benchmark table empty: distribution says 'Peer benchmark not loaded', no flag", /Peer benchmark not loaded/.test(by(nb.findings, "X1.dist")[0]?.result.description || "") && !nb.findings.some((f) => /^X\d\.(over|under)$/.test(f.rule_id)));
    const { q22, ...noQ22 } = ALL_FACTS;
    const ng = runL("full", noQ22, { levelBenchmarks: TEST_BENCH });
    check("X1 Full, peer group (q22) not set: no peer comparison, says why", /peer group is not set/.test(by(ng.findings, "X1.dist")[0]?.result.description || "") && !ng.findings.some((f) => f.rule_id === "X1.over"));
    // Full with TEST benchmark: over-leveling, valued
    const pf = runL("full", { ...ALL_FACTS, q19: "Clinics 0510 and 0516 assign levels; Aetna and Blue Cross Blue Shield pay by level" }, { levelBenchmarks: TEST_BENCH });
    const over = by(pf.findings, "X1.over")[0];
    check("X1 vs TEST peer: higher levels flagged (58.0% vs 35.0%, +23.0 points)", !!over && /58\.0% at level 4, level 5, critical care vs 35\.0%/.test(over.result.description) && /\+23\.0 points/.test(over.result.description), over?.result.description);
    check("X1 vs TEST peer: no under-leveling flag (lower levels 18% vs 30%)", !pf.findings.some((f) => f.rule_id === "X1.under"));
    // valuation computed independently from the claim rows
    const ed = ["99281", "99282", "99283", "99284", "99285", "99291"];
    const paid: Record<string, number[]> = {}; for (const c of levelClaims) if (ed.includes(String(c.hcpcs))) (paid[c.hcpcs] = paid[c.hcpcs] || []).push(Number(c.paid_amount));
    const N = ed.reduce((s, c) => s + (paid[c]?.length || 0), 0);
    const peerED: Record<string, number> = Object.fromEntries(TEST_BENCH.filter((b) => b.service_line === "ED").map((b) => [b.level_code, b.share]));
    const expValue = ed.reduce((s, c) => s + (peerED[c] - paid[c].length / N) * N * (paid[c].reduce((a, b) => a + b, 0) / paid[c].length), 0);
    check(`X1 valuation: shift to peer mix at the facility's own average paid = ${expValue.toFixed(2)} (exposure on the over-leveling flag)`, !!over && near(Number(over.result.financial_impact), -expValue) && near(-expValue, L.x1_exposure), [over?.result.financial_impact, expValue]);
    check("X1 over-leveling: compliance level (exposure, never the recurring headline), client-facing, Emergency / Outpatient, its own tab", !!over && over.level === "compliance" && over.gross_scope === null && isClientFacing(over) && over.owner_dept === "Emergency / Outpatient" && over.report_tab === "FLAG - ED Level Mix");
    check("X1 distribution row is internal only (level none)", by(pf.findings, "X1.dist").every((f) => f.level === "none" && f.client_status === "internal_only"));
    // X2 both directions, valued only for payers that pay by level
    const x2o = pf.findings.find((f) => f.rule_id === "X2.over" && /0510/.test(f.result.title));
    const x2u = pf.findings.find((f) => f.rule_id === "X2.under" && /0516/.test(f.result.title));
    check("X2: clinic 0510 established visits skew higher than TEST peer", !!x2o, pf.findings.filter((f) => f.rule_id.startsWith("X2.")).map((f) => f.result.title));
    check("X2: urgent care 0516 established visits skew lower than TEST peer", !!x2u);
    const est = ["99211", "99212", "99213", "99214", "99215"];
    const peerEst: Record<string, number> = Object.fromEntries(TEST_BENCH.filter((b) => b.service_line === "CLINIC_EST").map((b) => [b.level_code, b.share / 100]));
    const c16 = levelClaims.filter((c) => c.rev_code === "0516" && est.includes(String(c.hcpcs)));
    const tot = c16.length, sub = c16.filter((c) => /aetna|blue cross/i.test(c.payer));
    const v16 = est.reduce((s, code) => { const all = c16.filter((c) => c.hcpcs === code).length; const ps = sub.filter((c) => c.hcpcs === code).map((c) => Number(c.paid_amount)); const d = peerEst[code] - all / tot; return Math.abs(d) < 1e-12 ? s : s + d * sub.length * (ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : NaN); }, 0);
    check(`X2 under-leveling valued at Aetna + BCBS paid only (q19) = ${v16.toFixed(2)}; level $ with net = gross (paid dollars, counted in full)`, !!x2u && near(Number(x2u.result.financial_impact), v16) && x2u.level === "$" && x2u.gross_scope != null && near(x2u.net_realizable!, Math.round(x2u.gross_scope * 100) / 100) && x2u.gross_by_payer?.payment === x2u.gross_scope, [x2u?.result.financial_impact, v16, x2u?.level, x2u?.net_realizable]);
    const noPayer = runL("full", { ...ALL_FACTS, q19: "Clinics assign levels; no payer pays by level" }, { levelBenchmarks: TEST_BENCH });
    const x2n = noPayer.findings.find((f) => f.rule_id === "X2.under" && /0516/.test(f.result.title));
    check("X2 with no payer-by-level match: flag stays, no dollars (compliance level)", !!x2n && x2n.result.financial_impact == null && x2n.level === "compliance");
    check("G0463-only volume is noted, never leveled", pf.findings.filter((f) => f.rule_id.startsWith("X2.")).every((f) => !/G0463/.test(f.rule_id)) && /single-level G0463/.test(pf.findings.find((f) => f.rule_id === "X2.dist" && /0510/.test(f.result.title))?.result.title || ""));
    // no paid data -> no valuation
    const unpaid = { ...lv, claimsExtract: levelClaims.map((c) => ({ ...c, paid_amount: null })) };
    const up = runL("full", ALL_FACTS, { levelBenchmarks: TEST_BENCH }, unpaid);
    check("no paid amounts: the X1 flag stays as a count / share prompt with no dollars", by(up.findings, "X1.over")[0]?.result.financial_impact == null && /Not valued/.test(by(up.findings, "X1.over")[0]?.result.description || ""));
    // prior engagement, both directions
    const hiPrior = runL("full", ALL_FACTS, { levelBenchmarks: [], priorLevels: { ED: { "99281": 50, "99282": 100, "99283": 200, "99284": 100, "99285": 40, "99291": 10 } } });
    const loPrior = runL("full", ALL_FACTS, { levelBenchmarks: [], priorLevels: { ED: { "99281": 10, "99282": 20, "99283": 100, "99284": 250, "99285": 100, "99291": 20 } } });
    check("X1 vs prior engagement: upward shift flagged, no dollars (valuation is peer-only)", by(hiPrior.findings, "X1.over").some((f) => /last engagement/.test(f.result.title) && f.result.financial_impact == null) && !by(hiPrior.findings, "X1.under").length);
    check("X1 vs prior engagement: downward shift flagged", by(loPrior.findings, "X1.under").some((f) => /last engagement/.test(f.result.title)) && !by(loPrior.findings, "X1.over").length);
    // client text
    const cf = pf.findings.filter((f) => f.rule_id.startsWith("X") && isClientFacing(f));
    check("level findings: client text is plain language (no rule numbers)", cf.length > 0 && cf.every((f) => !hasClientViolation(f.client_issue || "") && !hasClientViolation(f.client_change || "") && /review prompt/i.test(f.result.description)));
    check("level findings: stable titles (no numbers) so client work carries across re-runs", pf.findings.filter((f) => f.rule_id.startsWith("X")).every((f) => !/\d+\.\d%/.test(f.result.title)));

    // X3 / X4 from CDM + R&U (synthetic lines built here)
    const item = (id: string, desc: string, rev: string, hcpcs: string | null) => ({ id, procedure_number: id, charge_description: desc, revenue_code: rev, hcpcs_cpt_code: hcpcs, gross_charge: 100, is_active: true });
    const items = [
      item("OR1", "OR TIME LEVEL 1 FIRST 30 MIN", "0360", null), item("OR2", "OR TIME LEVEL 2 FIRST 30 MIN", "0360", null), item("OR3", "OR TIME LEVEL 3 FIRST 30 MIN", "0360", null),
      item("OR4", "OR TIME LEVEL 4 FIRST 30 MIN", "0360", null), item("OR5", "OR TIME LEVEL 5 FIRST 30 MIN", "0360", null),
      item("C1", "Colonoscopy diagnostic", "0750", "45378"), item("C2", "Colonoscopy with biopsy", "0750", "45380"),
      item("E1", "EGD diagnostic", "0750", "43235"), item("E2", "EGD with biopsy", "0750", "43239"),
    ];
    const units: Record<string, number> = { OR1: 10, OR2: 10, OR3: 20, OR4: 60, OR5: 100, C1: 80, C2: 20, E1: 10, E2: 90 };
    const cdmIn: EngineInputs = { ...lv, items, usageByCode: new Map(Object.entries(units).map(([k, u]) => [k, { charge_code: k, units: u }])), claimsExtract: [] };
    const x = runL("full", ALL_FACTS, { levelBenchmarks: TEST_BENCH }, cdmIn);
    check("X3: OR tiers from the CDM + R&U, higher tiers flagged vs TEST peer (80.0% at levels 4-5 vs 40.0%)", by(x.findings, "X3.over").some((f) => /80\.0%/.test(f.result.description) && f.owner_dept === "Surgery / OR / Endoscopy" && f.report_tab === "FLAG - Surgery Level Mix"), by(x.findings, "X3.over").map((f) => f.result.description));
    check("X4: colonoscopy therapeutic share below TEST peer -> lower side flagged", x.findings.some((f) => f.rule_id === "X4.under" && /Colonoscopy/.test(f.result.title)));
    check("X4: upper GI therapeutic share above TEST peer -> higher side flagged", x.findings.some((f) => f.rule_id === "X4.over" && /Upper GI/.test(f.result.title)));
    check("X3 / X4 (R&U volume) carry no dollars", x.findings.filter((f) => /^X[34]\./.test(f.rule_id)).every((f) => f.result.financial_impact == null));
    const { q20, q21, ...noQ2021 } = ALL_FACTS;
    const xg = runL("full", noQ2021, { levelBenchmarks: TEST_BENCH }, cdmIn);
    check("X3 / X4: q20 / q21 unanswered -> blocked with the question id, no findings", xg.blockedRules.some((b) => b.rule === "X3" && b.question_id === "q20") && xg.blockedRules.some((b) => b.rule === "X4" && b.question_id === "q21") && !xg.findings.some((f) => /^X[34]\./.test(f.rule_id)));
    const apc = runL("full", { ...ALL_FACTS, q20: "APC level of the billed procedure" }, { levelBenchmarks: TEST_BENCH }, cdmIn);
    check("X3 by APC level: blocked awaiting an APC assignment reference (not guessed)", apc.blockedRules.some((b) => b.rule === "X3" && /APC assignment reference/.test(b.what)) && !apc.findings.some((f) => f.rule_id.startsWith("X3.")));
  }

  console.log("\n--------------------------------------------------------");
  console.log(`PASS ${pass}   FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
