/* Verifies Phase 2 setup logic (Greg's model):
 *   tier scoping of engine rule ids, setup-fact gates, setup rule groups cover
 *   the catalog, and plain-language client text.
 * Run: compiled to CJS, then `node -r _alias.js scripts/verify/run-greg-setup.js` from .verify-dist.
 */
import { engineRuleRunsInTier, SETUP_RULE_GROUPS, clientText, isMissingColumnError } from "@/lib/greg-model";
import { blockedRulesFor, questionsForTier, SETUP_QUESTIONS, SETUP_GATES } from "@/lib/setup-questions";
import { RULE_CATALOG } from "@/lib/rule-catalog";
import { setupRuleView, ruleWillRun } from "@/lib/setup-rules";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => { cond ? (pass++, console.log(`  PASS  ${name}`)) : (fail++, console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got) : ""}`)); };

console.log("\n(1) Questions");
check("30 questions, ids q1..q30", SETUP_QUESTIONS.length === 30 && SETUP_QUESTIONS.every((q, i) => q.id === `q${i + 1}`));
check("Rapid asks 8", questionsForTier("rapid").length === 8, questionsForTier("rapid").map((q) => q.id));
check("Full asks 30", questionsForTier("full").length === 30);

console.log("\n(2) Tier scoping");
check("rapid runs CC2.or_no_anesthesia", engineRuleRunsInTier("CC2.or_no_anesthesia", "rapid"));
check("rapid runs CC10.fluid", engineRuleRunsInTier("CC10.fluid", "rapid"));
check("rapid runs DEN.CO45", engineRuleRunsInTier("DEN.CO45", "rapid"));
check("rapid runs NCCI.ptp.1", engineRuleRunsInTier("NCCI.ptp.1", "rapid"));
check("rapid skips 12 (retired, CDM)", !engineRuleRunsInTier("12", "rapid"));
check("rapid skips PVP.low (cross-file)", !engineRuleRunsInTier("PVP.low", "rapid"));
check("rapid skips IM.device", !engineRuleRunsInTier("IM.device", "rapid"));
check("full runs 12", engineRuleRunsInTier("12", "full"));
check("full runs CC.drug_no_admin", engineRuleRunsInTier("CC.drug_no_admin", "full"));
check("remediation runs everything", engineRuleRunsInTier("RVU.low", "remediation"));
{
  const catalogKeys = RULE_CATALOG.flatMap((g) => g.items.map((i) => i.key));
  const grouped = SETUP_RULE_GROUPS.flatMap((g) => g.items);
  const missing = catalogKeys.filter((k) => !grouped.includes(k));
  const dup = grouped.filter((k, i) => grouped.indexOf(k) !== i);
  const unknown = grouped.filter((k) => !catalogKeys.includes(k));
  check("every catalog rule is in exactly one setup group", !missing.length && !dup.length && !unknown.length, { missing, dup, unknown });
  const rItems = SETUP_RULE_GROUPS.filter((g) => g.tier === "R").flatMap((g) => g.items);
  const rIds = RULE_CATALOG.flatMap((g) => g.items).filter((i) => rItems.includes(i.key)).flatMap((i) => i.ids);
  check("Rapid group ids are all claims rules", rIds.every((id) => engineRuleRunsInTier(id, "rapid")), rIds.filter((id) => !engineRuleRunsInTier(id, "rapid")));
}

console.log("\n(3) Setup-fact gates");
{
  const none = blockedRulesFor({}, "full");
  const refs = none.map((b) => b.rule).sort();
  check("full, nothing answered: CC-2, CC-3, CC-4, CC-5, CC-6, #31 blocked", JSON.stringify(refs) === JSON.stringify(["#31", "CC-2", "CC-3", "CC-4", "CC-5", "CC-6"].sort()), refs);
  check("rules not in the engine (#26, QW, X1) never block", !refs.includes("#26") && !refs.includes("X1") && !refs.includes("#1 QW"));
  const r = blockedRulesFor({}, "rapid", (id) => engineRuleRunsInTier(id, "rapid"));
  const rr = r.map((b) => b.rule).sort();
  check("rapid, nothing answered: only rapid-asked gates (CC-2, CC-5, CC-6)", JSON.stringify(rr) === JSON.stringify(["CC-2", "CC-5", "CC-6"]), rr);
  const some = blockedRulesFor({ q24: "Billed separately (037x and 071x)", q25: "Charged separately", q26: "Both" }, "full").map((b) => b.rule);
  check("q24 answered unblocks CC-2", !some.includes("CC-2"), some);
  check("CC-6 still blocked until q27 is answered", some.includes("CC-6"), some);
  check("CC-6 blocker is q27 with owner", blockedRulesFor({ q25: "x", q26: "y" }, "full").find((b) => b.rule === "CC-6")?.question_id === "q27");
  check("'unknown' counts as unanswered", blockedRulesFor({ q24: "unknown" }, "full").some((b) => b.rule === "CC-2"));
  check("gate skipped when its rules are turned off", !blockedRulesFor({}, "full", (id) => !id.startsWith("CC2.or_")).some((b) => b.rule === "CC-2"));
  check("every gate's question exists", SETUP_GATES.every((g) => g.questions.every((q) => SETUP_QUESTIONS.some((x) => x.id === q))));
}

console.log("\n(4) Setup rule view");
{
  const v = setupRuleView({ tier: "rapid", facilityType: "short_term_acute", disabled: [], facts: {}, ruleSources: null });
  const run = v.rules.filter(ruleWillRun).map((r) => r.key);
  check("rapid runs companions, not CDM hygiene", run.includes("cc_companion") && !run.includes("no_rev"), run);
  check("rapid: OR companions blocked until q24", v.rules.find((r) => r.key === "cc_or")?.blocked === true);
  check("validation not applied while the map is empty", v.rules.every((r) => r.validated === null));
  const v2 = setupRuleView({ tier: "full", facilityType: "short_term_acute", disabled: [], facts: {}, ruleSources: [{ rule_id: "#20", status: "validated" }, { rule_id: "x", status: "not_started" }] });
  check("validated by Greg ref (#20 -> retired)", v2.rules.find((r) => r.key === "retired")?.validated === true);
  check("no source -> not validated", v2.rules.find((r) => r.key === "dupe")?.validated === false);
}

console.log("\n(5) Client text");
check("strips (CC-2)", clientText("OR procedure with no anesthesia (CC-2)") === "OR procedure with no anesthesia", clientText("OR procedure with no anesthesia (CC-2)"));
check("strips #20 and em dash", clientText("#20 Retired HCPCS — code deleted") === "Retired HCPCS, code deleted", clientText("#20 Retired HCPCS — code deleted"));
check("keeps plain text", clientText("Add the drug charge from the MAR.") === "Add the drug charge from the MAR.");
check("missing-column error detected", isMissingColumnError({ code: "PGRST204", message: "Could not find the 'rule_id' column of 'findings' in the schema cache" }));
check("other errors not treated as missing column", !isMissingColumnError({ code: "23505", message: "duplicate key" }));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
