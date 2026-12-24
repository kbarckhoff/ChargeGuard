/* HY-11 on Greg's sample: 01 has three plants (one blank, two stale), 01b carries 2026-12-01 on them, so a
 * re-run clears them. As-of date 2026-12-31. A CDM with no price-date column still returns blocked.
 * Run: cd .verify-dist && GOLDEN_DIR=.../greg-meditech-test node -r ./_alias.js scripts/verify/run-greg-hy11.js */
import { runEngine } from "@/lib/scan-engine";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { thresholdsFrom } from "@/lib/rule-thresholds";
import { loadCdm } from "./golden-load";

(async () => {
  const facts: Record<string, string> = { ...Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the test"])), q1: "MAC 10212 locality 01 (Atlanta)" };
  const run = (items: any[], asOf: string | null) => runEngine({ items, usageByCode: new Map(), formularyByCode: new Map(), claimLines: [], claimsExtract: [], itemMaster: [], peerRows: [] } as any,
    { tier: "full", facilityType: "short_term_acute", setupFacts: facts, reviewDate: new Date("2026-12-10"), thresholds: thresholdsFrom({ priceAsOfDate: asOf }) } as any);
  let fail = 0;
  const check = (name: string, ok: boolean, got?: any) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  got=${JSON.stringify(got)}`}`); if (!ok) fail++; };
  const before = await loadCdm("01_charge_master.csv");
  const r1 = run(before, "2026-12-31").findings.filter((f: any) => f.rule_id === "HY-11").map((f: any) => f.charge_code).sort();
  check("01 at as-of 2026-12-31: exactly the three plants (7035900027 missing, 7070900027 and 7070900028 stale)", JSON.stringify(r1) === JSON.stringify(["7035900027", "7070900027", "7070900028"]), r1);
  const after = await loadCdm("01b_charge_master_after_fixes.csv");
  const r2 = run(after, "2026-12-31").findings.filter((f: any) => f.rule_id === "HY-11").map((f: any) => f.charge_code);
  check("01b (the three carry 2026-12-01): a re-run clears them", r2.length === 0, r2);
  const noCol = before.slice(0, 200).map((it: any) => { const raw = { ...(it.raw_data || {}) }; delete raw["Last Price Change Date"]; return { ...it, raw_data: raw }; });
  const r3 = run(noCol, "2026-12-31");
  check("no price-date column: HY-11 is blocked with its reason, no findings", r3.blockedRules.some((b: any) => b.rule === "HY-11") && !r3.findings.some((f: any) => f.rule_id === "HY-11"), r3.blockedRules.map((b: any) => b.rule));
  const r4 = run(before, "2027-06-30").findings.filter((f: any) => f.rule_id === "HY-11").length;
  check("as-of date is a setting: at 2027-06-30 more lines go stale", r4 > 3, r4);
  console.log(fail ? `${fail} failed` : "all passed");
  if (fail) process.exit(1);
})();
