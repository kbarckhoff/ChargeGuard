/* Greg's file 01c (six-line chargemaster, one skin substitute application line 15271, no product
 * lines), run on its own: #42 (SKIN.no_product) must flag the 15271 line.
 * Run: cd .verify-dist && GOLDEN_DIR=.../greg-meditech-test node -r ./_alias.js scripts/verify/run-greg-01c.js */
import { runEngine } from "@/lib/scan-engine";
import { SETUP_QUESTIONS } from "@/lib/setup-questions";
import { loadCdm } from "./golden-load";

(async () => {
  const facts: Record<string, string> = { ...Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q.options ? q.options[0] : "Answered for the test"])), q1: "MAC 10212 locality 01 (Atlanta)" };
  const items = await loadCdm("01c_cdm_excerpt_no_skin_substitute_products.csv");
  const res = runEngine({ items, usageByCode: new Map(), formularyByCode: new Map(), claimLines: [], claimsExtract: [], itemMaster: [], peerRows: [] } as any,
    { tier: "full", facilityType: "short_term_acute", setupFacts: facts, reviewDate: new Date("2026-12-10") } as any);
  const skin = res.findings.filter((f: any) => f.rule_id.startsWith("SKIN."));
  for (const f of skin) console.log(`${f.register_id} ${f.rule_id} ${f.charge_code}: ${f.result.title}`);
  const ok = skin.some((f: any) => f.rule_id === "SKIN.no_product" && f.charge_code === "9000900001");
  console.log(`01c: ${items.length} lines, ${res.findings.length} findings; #42 on 15271 (9000900001): ${ok ? "PASS" : "FAIL"}`);
  if (!ok) process.exit(1);
})();
