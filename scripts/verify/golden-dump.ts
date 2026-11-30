/* Prints every finding the engine produces on the golden files (for reviewing and
 * freezing expected.json). Usage: node -r ./_alias.js scripts/verify/golden-dump.js [tier] [facility] [answered:0|1] [cdmFile|none] */
import { runEngine } from "@/lib/scan-engine";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { loadInputs } from "./golden-load";

(async () => {
  const [tier = "full", fac = "short_term_acute", ans = "1", cdm = "01_charge_master.csv"] = process.argv.slice(2);
  const facts = ans === "1" ? Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered"])) : {};
  const inputs = await loadInputs({ cdm: cdm === "none" ? null : cdm });
  const out = runEngine(inputs, { tier: tier as any, facilityType: fac, setupFacts: facts, reviewDate: new Date("2026-10-01") });
  const code = (f: any) => f.charge_code || (f.result.charge_item_id || "").replace(/^claims:/, "syn:") || "-";
  const by = new Map<string, any[]>();
  for (const f of out.findings) (by.get(f.rule_id) || by.set(f.rule_id, []).get(f.rule_id)!).push(f);
  for (const [id, fs] of [...by.entries()].sort()) {
    const f0 = fs[0];
    console.log(`${id.padEnd(32)} n=${String(fs.length).padStart(3)} ${f0.level.padEnd(10)} ${f0.client_status.padEnd(13)} ${f0.owner_dept.padEnd(24)} ${f0.report_tab.slice(0, 34).padEnd(34)} tied=${f0.line_tied} :: ${fs.map((f) => code(f) + (f.net_realizable ? `($${f.net_realizable})` : "")).slice(0, 8).join(" ")}`);
  }
  console.log("blocked:", out.blockedRules.map((b) => b.rule).join(", "), " tally:", JSON.stringify(out.tally), " total:", out.findings.length);
})();
