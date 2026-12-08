/* Verifies Phase 2 setup logic (Greg's model):
 *   tier scoping of engine rule ids, setup-fact gates, setup rule groups cover
 *   the catalog, plain-language client text, and keeping client work when the
 *   scan re-runs inside the same engagement (finding-carry).
 * Run: compiled to CJS, then `node -r _alias.js scripts/verify/run-greg-setup.js` from .verify-dist.
 */
import { engineRuleRunsInTier, SETUP_RULE_GROUPS, clientText, isMissingColumnError } from "@/lib/greg-model";
import { blockedRulesFor, questionsForTier, SETUP_QUESTIONS, SETUP_GATES } from "@/lib/setup-questions";
import { RULE_CATALOG } from "@/lib/rule-catalog";
import { setupRuleView, ruleWillRun } from "@/lib/setup-rules";
import { carryKey, indexPrevious, inheritFields, hadClientWork, CARRY_SELECT } from "@/lib/finding-carry";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, got?: any) => { cond ? (pass++, console.log(`  PASS  ${name}`)) : (fail++, console.log(`  FAIL  ${name}${got !== undefined ? "  got=" + JSON.stringify(got) : ""}`)); };

console.log("\n(1) Questions");
check("31 questions, ids q1..q31 (q31: soft-coded vs hard-coded areas, Dec 2026)", SETUP_QUESTIONS.length === 31 && SETUP_QUESTIONS.every((q, i) => q.id === `q${i + 1}`));
{
  // Rapid asks 10: facility basics (q1-q3), single vs multi-dose drugs (q5, for the drug waste check),
  // profile (q16), 42 CFR Part 2 (q17), ED levels (q18), and the charge-capture companions Rapid runs on
  // the claims extract (q24, q25, q28).
  const ids = questionsForTier("rapid").map((q) => q.id);
  check("Rapid asks 10", ids.length === 10 && JSON.stringify(ids) === JSON.stringify(["q1", "q2", "q3", "q5", "q16", "q17", "q18", "q24", "q25", "q28"]), ids);
  check("Rapid asks the Part 2 privacy gate (q17) and ED levels (q18)", ids.includes("q17") && ids.includes("q18"));
}
check("Full asks 31", questionsForTier("full").length === 31);

console.log("\n(2) Tier scoping");
check("rapid runs CC2.or_no_anesthesia", engineRuleRunsInTier("CC2.or_no_anesthesia", "rapid"));
check("rapid does not run CC10.fluid (needs R&U and a baseline: Full only)", !engineRuleRunsInTier("CC10.fluid", "rapid") && engineRuleRunsInTier("CC10.fluid", "full"));
check("rapid runs DEN.CO45", engineRuleRunsInTier("DEN.CO45", "rapid"));
check("rapid runs NCCI.ptp.1", engineRuleRunsInTier("NCCI.ptp.1", "rapid"));
check("rapid runs 12 (retired codes: register #20 is Rapid and Full; every tier has the CDM)", engineRuleRunsInTier("12", "rapid"));
check("rapid skips PVP.low (cross-file)", !engineRuleRunsInTier("PVP.low", "rapid"));
check("rapid runs IM.device (register CC-4 is Rapid) and skips Full-only #17 pricing", engineRuleRunsInTier("IM.device", "rapid") && !engineRuleRunsInTier("PVP.low", "rapid"));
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
  check("Rapid group ids all run in Rapid", rIds.every((id) => engineRuleRunsInTier(id, "rapid")), rIds.filter((id) => !engineRuleRunsInTier(id, "rapid")));
}

console.log("\n(3) Setup-fact gates");
{
  const none = blockedRulesFor({}, "full");
  const refs = none.map((b) => b.rule).sort();
  const FULL_GATES = ["#12/#18", "#31", "CC-2", "CC-3", "CC-4", "CC-5", "CC-6", "Drug basis", "Locality", "X1", "X2", "X3", "X4", "#26", "#24", "#45", "#1 QW", "#30", "#46", "#47"].sort();
  check("full, nothing answered: every gate with engine rules is blocked (locality, drug basis, formulary, X1-X4, CC-2 to CC-6, #31, register rules #1 QW, #24, #26, #30, #45, #46, #47)", JSON.stringify(refs) === JSON.stringify(FULL_GATES), refs);
  check("each full-tier block names its question and the question's owner", none.every((b) => /^q\d+$/.test(b.question_id) && SETUP_QUESTIONS.find((q) => q.id === b.question_id)?.owner === b.owner && b.engine_ids.length > 0));
  check("Locality waits on q1, Drug basis on q4, X1 on q18", none.find((b) => b.rule === "Locality")?.question_id === "q1" && none.find((b) => b.rule === "Drug basis")?.question_id === "q4" && none.find((b) => b.rule === "X1")?.question_id === "q18");
  const notBuilt = SETUP_GATES.filter((g) => !g.engineIds.length).map((g) => g.rule);
  check("the only gate with no engine rules (cost-center routing) never blocks", notBuilt.length === 1 && notBuilt[0] === "Cost-center routing" && notBuilt.every((g) => !refs.includes(g)), notBuilt);
  const r = blockedRulesFor({}, "rapid", (id) => engineRuleRunsInTier(id, "rapid"));
  const rr = r.map((b) => b.rule).sort();
  check("rapid, nothing answered: only rapid-asked gates whose rules run in Rapid (#24 drug waste, CC-2, CC-5, CC-6, X1)", JSON.stringify(rr) === JSON.stringify(["#24", "CC-2", "CC-5", "CC-6", "X1"]), rr);
  const rapidAsked = new Set(questionsForTier("rapid").map((q) => q.id));
  check("rapid blocks only wait on questions Rapid asks", r.every((b) => rapidAsked.has(b.question_id)), r.map((b) => b.question_id));
  check("rapid: Locality (q1 asked) does not block, its fee-schedule rules are not in Rapid", !rr.includes("Locality"));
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

console.log("\n(6) Re-run keeps client work (same engagement)");
{
  check("line key = rule + line", carryKey({ rule_id: "12", charge_item_id: "L1", basis: null }) === "L|12|L1");
  check("non-line key = rule + basis", carryKey({ rule_id: "CC2.x", charge_item_id: null, basis: "From the claims extract, code 99285." }) === "B|CC2.x|From the claims extract, code 99285.");
  check("no rule id -> no key", carryKey({ rule_id: "", charge_item_id: "L1" }) === null);
  check("charge-code key preferred over row id", carryKey({ rule_id: "12", charge_item_id: "L1", charge_code: "25001877", basis: null }) === "C|12|25001877");
  {
    const idx = indexPrevious([{ rule_id: "12", charge_item_id: "OLD-ROW", charge_code: "25001877", client_status: "answered", answer: "Bill 10 units" }]);
    const hit = idx.get(carryKey({ rule_id: "12", charge_item_id: "NEW-ROW", charge_code: "25001877" })!);
    check("work survives CDM re-import (new row id, same charge code)", !!hit && hit.answer === "Bill 10 units");
  }
  check("select reads every carried column", ["client_status", "exclude_reason", "exclude_note", "question", "question_level", "suggested_answerer", "answer", "hospital_note", "client_issue", "client_change", "basis", "charge_item_id", "rule_id"].every((c) => CARRY_SELECT.includes(c)));

  const prev = indexPrevious([
    { rule_id: "12", charge_item_id: "L1", client_status: "done", question: "Is 0123 retired?", question_level: "line", suggested_answerer: "Pharmacy", answer: "Yes, fixed", hospital_note: "Fixed 5/1", client_issue: "Edited issue", client_change: "Edited change" },
    { rule_id: "12", charge_item_id: "L2", client_status: "excluded", exclude_reason: "Not billable", exclude_note: "Per Greg" },
    { rule_id: "8", charge_item_id: "L3", client_status: "internal_only" },
    { rule_id: "9", charge_item_id: "L4", client_status: "internal_only", hospital_note: "keep me" },
    { rule_id: "CC2.x", charge_item_id: null, basis: "B1", client_status: "wont_change", answer: "We bundle it" },
    // duplicate key: the one with more work wins
    { rule_id: "7", charge_item_id: "L5", client_status: "included" },
    { rule_id: "7", charge_item_id: "L5", client_status: "question_sent", question: "Why?" },
  ]);
  const fresh = (o: any) => ({ client_status: "included", exclude_reason: null, exclude_note: null, client_issue: "New issue", client_change: "New change", ...o });

  const a = inheritFields(fresh({ rule_id: "12", charge_item_id: "L1" }), prev.get("L|12|L1"));
  // Done but still produced by the new run: reopens as the new result (fix #5), work kept.
  check("Done finding still produced reopens as included", a.client_status === "included", a.client_status);
  const a2 = inheritFields(fresh({ rule_id: "12", charge_item_id: "L1", client_status: "internal_only" }), prev.get("L|12|L1"));
  check("Done finding of a now-unvalidated rule reopens as internal_only (never leaks)", a2.client_status === "internal_only", a2.client_status);
  check("question, level, answerer, answer, hospital note kept", a.question === "Is 0123 retired?" && a.question_level === "line" && a.suggested_answerer === "Pharmacy" && a.answer === "Yes, fixed" && a.hospital_note === "Fixed 5/1", a);
  check("edited wording kept over new wording", a.client_issue === "Edited issue" && a.client_change === "Edited change", a);

  const b = inheritFields(fresh({ rule_id: "12", charge_item_id: "L2" }), prev.get("L|12|L2"));
  check("exclusion kept with reason and note", b.client_status === "excluded" && b.exclude_reason === "Not billable" && b.exclude_note === "Per Greg", b);
  check("new wording used when none was edited", b.client_issue === "New issue" && b.client_change === "New change", b);

  const c = inheritFields(fresh({ rule_id: "8", charge_item_id: "L3", client_status: "included" }), prev.get("L|8|L3"));
  check("internal_only -> new result when condense now differs", c.client_status === "included", c.client_status);
  const c2 = inheritFields(fresh({ rule_id: "8", charge_item_id: "L3", client_status: "internal_only" }), prev.get("L|8|L3"));
  check("internal_only stays when condense agrees", c2.client_status === "internal_only", c2.client_status);
  const c3 = inheritFields(fresh({ rule_id: "9", charge_item_id: "L4", client_status: "included" }), prev.get("L|9|L4"));
  check("internal_only -> included still keeps notes", c3.client_status === "included" && c3.hospital_note === "keep me", c3);
  const c4 = inheritFields(fresh({ rule_id: "8", charge_item_id: "L3", client_status: "excluded", exclude_reason: "Excluded on a prior engagement", exclude_note: "Carried" }), prev.get("L|8|L3"));
  check("internal_only -> cross-engagement exclusion uses the new reason", c4.client_status === "excluded" && c4.exclude_reason === "Excluded on a prior engagement", c4);

  const d = inheritFields(fresh({ rule_id: "CC2.x", charge_item_id: null, basis: "B1" }), prev.get(carryKey({ rule_id: "CC2.x", charge_item_id: null, basis: "B1" })!));
  check("non-line finding matched by basis keeps Won't change + answer", d.client_status === "wont_change" && d.answer === "We bundle it", d);
  check("different basis does not match", !prev.get(carryKey({ rule_id: "CC2.x", charge_item_id: null, basis: "B2" })!));
  check("different line does not match", !prev.get("L|12|L9"));
  check("different rule on the same line does not match", !prev.get("L|13|L1"));
  check("duplicate previous rows: the one with work wins", prev.get("L|7|L5")?.client_status === "question_sent");

  const e = inheritFields(fresh({ rule_id: "99", charge_item_id: "L8" }), undefined);
  check("no match -> nothing overlaid", Object.keys(e).length === 0);
  check("client work detected", hadClientWork(prev.get("L|12|L1")) && !hadClientWork({ rule_id: "x", client_status: "included" }));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
