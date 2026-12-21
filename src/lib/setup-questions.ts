// ─── Setup questions (Greg's Platform Setup Questionnaire v1.0) ──────
// The facility facts no data file contains. Answers live on
// audits.metadata.setup_facts as { q1: "...", ..., q30: "..." }.
//
// Gating (Greg: "A gated rule returns 'blocked, awaiting [fact]' rather than a
// false result"): a rule whose required question is unanswered produces NO
// finding. It is listed on audits.metadata.blocked_rules instead, so it shows up
// as an open item. Only questions in the engagement's tier are asked, so a gate
// only applies through questions that tier asks (Rapid asks the 10 flagged ones;
// q5 is asked in Rapid because the drug waste check #24 runs there).
// Cost-center routing (q10) lists no engine ids: it changes the owning
// department of dual-assigned items (gl-routing.ts), so an unanswered q10 keeps
// the default routing instead of blocking.
//
// Besides the gates, factKeep() drops findings that an ANSWER rules out (not a
// 340B covered entity, no off-campus clinics, ...); the engine applies it after
// the rule run.
//
// Besides a missing answer, two rules can block on reference data the platform
// has not loaded (the engine adds these, see scan-engine.ts): the MPFS-priced
// pricing rules wait for the locality-adjusted fee schedule (CMS GPCI file +
// MPFS RVU components), and surgery levels by APC level wait for an APC
// assignment reference.
//
// Pure module: no I/O, safe for client components and the scan.

import type { Tier } from "./greg-model";

export type QuestionInput = "text" | "select";

export interface SetupQuestion {
  id: string;           // "q1".."q31"
  n: number;
  section: SetupSection;
  question: string;
  why: string;          // Greg's "Why it matters"
  owner: string;        // usually answered by
  unlocks: string;      // rules the answer unlocks (short)
  rapid: boolean;       // asked in a Rapid Assessment
  input: QuestionInput;
  options?: string[];
}

export const SETUP_SECTIONS = [
  "Engagement",
  "Pricing and pharmacy",
  "Lab, devices, routing",
  "Compliance and coverage",
  "Facility and levels",
] as const;
export type SetupSection = (typeof SETUP_SECTIONS)[number];

const Q = (
  n: number, section: SetupSection, question: string, why: string, owner: string, unlocks: string,
  rapid = false, options?: string[],
): SetupQuestion => ({ id: `q${n}`, n, section, question, why, owner, unlocks, rapid, input: options ? "select" : "text", options });

const YES_NO = ["Yes", "No"];

export const SETUP_QUESTIONS: SetupQuestion[] = [
  Q(1, "Engagement", "A/B MAC jurisdiction and fee-schedule locality", "Drives every fee-schedule and coverage lookup. The wrong contractor means the wrong rules.", "Revenue integrity", "Every fee-schedule lookup", true),
  Q(2, "Engagement", "Facility type (OPPS hospital, REH, ASC, SNF, HHA)", "Determines which rules apply.", "Revenue integrity", "Which rules apply", true,
    ["OPPS hospital", "Rural emergency hospital (REH)", "Ambulatory surgery center (ASC)", "Skilled nursing facility (SNF)", "Home health agency (HHA)", "Other"]),
  Q(3, "Engagement", "Reporting period of the data files", "Scopes R&U weighting and claims matching.", "Data / IT", "R&U weighting, claims matching", true),
  Q(4, "Pricing and pharmacy", "340B covered-entity status (and 340B ID)", "Sets the Medicare payment basis for drugs (ASP plus 6% or the 340B rate) and the JG/TB modifiers.", "Pharmacy", "#26 340B modifiers, drug payment basis", false,
    ["340B covered entity", "Not a 340B covered entity"]),
  Q(5, "Pricing and pharmacy", "Single-dose vs. multi-dose for billed drug lines", "Drives JW/JZ waste modifiers and billing-unit logic.", "Pharmacy", "#24 drug waste JW/JZ", true),
  Q(6, "Pricing and pharmacy", "Formulary source of truth (NDC, package size, UOM, status)", "Billing-unit and inactive-line findings.", "Pharmacy", "#12, #18"),
  Q(7, "Pricing and pharmacy", "MAC-priced or invoice-priced products (for example, certain skin substitutes)", "These need the actual invoice cost on the claim. No file shows this.", "Revenue integrity", "Invoice-cost findings"),
  Q(8, "Lab, devices, routing", "CLIA certificate type and point-of-care test list", "Governs which waived-test (QW) billing is allowed.", "Laboratory", "#1 waived-test (QW) modifiers"),
  Q(9, "Lab, devices, routing", "Rev 278 device classification by device type", "Enables C-code assignment through the crosswalk.", "Supply chain", "C-code assignment"),
  Q(10, "Lab, devices, routing", "Cost-center routing for dual-assigned items (IOLs, skin substitutes)", "These route by the facility's own cost-center setup.", "Finance", "IOLs, skin substitutes"),
  Q(11, "Lab, devices, routing", "What is hardcoded in the CDM today (modifiers)", "Separates buildable modifier fixes from judgment ones.", "Revenue integrity", "#1 vs #2 split"),
  Q(12, "Lab, devices, routing", "PC/TC billing configuration by department", "Drives TC/26 modifier logic.", "Revenue integrity", "TC/26 logic"),
  Q(13, "Compliance and coverage", "Medical necessity / ABN process (LCD-NCD checks, GA/GX/GZ modifiers)", "Coverage-denial and ABN findings.", "Compliance", "#30, coverage denials"),
  Q(14, "Compliance and coverage", "Price transparency posture (MRF status, shoppable services coverage)", "Transparency compliance findings.", "Compliance", "#44"),
  Q(15, "Compliance and coverage", "Imaging equipment inventory (film, CR, NEMA XR-29 status)", "Drives FX/FY/CT imaging modifiers.", "Radiology", "FX/FY/CT modifiers"),
  Q(16, "Facility and levels", "Facility profile", "Selects which rules run and which files are required.", "CFO / revenue cycle", "Rule set, required files", true,
    ["Acute general hospital", "Critical access hospital", "Psychiatric hospital", "Hospital-based behavioral health (PHP/IOP)", "Residential / substance use treatment", "Professional (pro-fee) practice"]),
  Q(17, "Facility and levels", "Does the facility treat substance use disorder (42 CFR Part 2 applies)?", "Triggers the patient-data privacy gate.", "Compliance", "Patient-data privacy gate", true, YES_NO),
  Q(18, "Facility and levels", "ED level source (CDM level codes, claim APC level or internal acuity points) and is the leveling criteria document available?", "Needed for ED level distribution (X1).", "ED director / HIM", "X1 ED level distribution", true),
  Q(19, "Facility and levels", "Which clinics assign E/M levels, and which payers pay by level?", "Needed for X2 valuation.", "Revenue integrity", "X2"),
  Q(20, "Facility and levels", "Surgery levels: OR-time tiers in the CDM, APC level or other? Is an OR log (minutes) available?", "Needed for X3.", "Perioperative", "X3"),
  Q(21, "Facility and levels", "Endoscopy levels: CDM tiers, APC level or other?", "Needed for X4.", "GI services", "X4"),
  Q(22, "Facility and levels", "Peer group: trauma designation, teaching status, bed size, rural or urban", "Sets the benchmark peer group.", "Finance / planning", "Benchmark peer group"),
  Q(23, "Facility and levels", "Pro-fee scope (specialties, rendering providers, locality)", "Needed for pro-fee rules.", "Practice manager", "Pro-fee rules"),
  Q(24, "Facility and levels", "Anesthesia and recovery: billed separately on the facility claim (037x, 071x) or included in the OR level plus time? Which cases are exempt?", "Needed for CC-2.", "Perioperative / Finance", "CC-2 OR companions", true,
    ["Billed separately (037x and 071x)", "Included in the OR level plus time", "Mixed: some cases exempt"]),
  Q(25, "Facility and levels", "ED: is venipuncture or IV start charged separately, or included in the ED visit?", "Needed for CC-1 and CC-6.", "ED director", "CC-1, CC-6", true,
    ["Charged separately", "Included in the ED visit"]),
  Q(26, "Facility and levels", "Which department charges arterial punctures and blood gases?", "Needed for CC-6.", "Respiratory / Lab", "CC-6", false,
    ["Respiratory therapy", "Laboratory", "Both"]),
  Q(27, "Facility and levels", "Which collection codes does the facility charge (36415, 36416, 36591, 36592, 36600), and in which departments?", "Needed for CC-6.", "Lab / infusion", "CC-6 collection companions"),
  Q(28, "Facility and levels", "Vaccines: which outpatient areas give vaccines billed to payers, and does the facility take part in Vaccines for Children?", "Needed for CC-5.", "Clinics / pharmacy", "CC-5 vaccine companions", true),
  Q(29, "Facility and levels", "Devices supplied at no cost (warranty or manufacturer credit): how are they reported on the claim?", "Needed for CC-4.", "Supply chain / RI", "CC-4, #31 device credits"),
  Q(30, "Facility and levels", "Transfusion administration: which department charges it, and are product and administration charged in different departments?", "Needed for CC-3.", "Blood bank / nursing", "CC-3"),
  // Added Dec 2026 (soft-coded vs hard-coded, retired-code routing). The department
  // workbooks also ask it line by line in the Coding method column.
  Q(31, "Lab, devices, routing", "Which areas are soft-coded (HIM coders assign the CPT on the claim) and which are hard-coded in the CDM? For example: surgery and interventional radiology soft-coded, everything else hard-coded.", "A retired code on a soft-coded line is fixed in the coding tools as well as the CDM, so HIM is told about it too. Blank lines in the surgical range (10000 to 69999) are treated as soft-coded until you say otherwise.", "HIM / revenue integrity", "Retired-code routing (HIM on soft-coded lines)"),
];

export const QUESTION_BY_ID: Record<string, SetupQuestion> = Object.fromEntries(SETUP_QUESTIONS.map((q) => [q.id, q]));

export type SetupFacts = Record<string, string | null | undefined>;

/** A question counts as answered when it has a real value (not blank, not "unknown"). */
export function isAnswered(v: unknown): boolean {
  const s = String(v ?? "").trim().toLowerCase();
  return !!s && s !== "unknown" && s !== "not answered";
}

/** The questions asked for a tier: Rapid asks only the rapid-flagged ones. */
export function questionsForTier(tier: Tier): SetupQuestion[] {
  return tier === "rapid" ? SETUP_QUESTIONS.filter((q) => q.rapid) : SETUP_QUESTIONS;
}

// ── Setup-fact gates ────────────────────────────────────────
export interface SetupGate {
  rule: string;          // Greg register ref, e.g. "CC-2"
  what: string;          // plain-language rule name
  questions: string[];   // every in-tier question here must be answered
  engineIds: string[];   // exact engine rule ids this gate holds back
}

export const SETUP_GATES: SetupGate[] = [
  { rule: "Locality", what: "Fee-schedule pricing at the facility's locality (markup band, SI=A)", questions: ["q1"], engineIds: ["U", "MK.high", "SIA"] },
  { rule: "Drug basis", what: "Drug prices vs the Medicare drug payment basis (340B or ASP plus 6%)", questions: ["q4"], engineIds: ["15.ASP", "PBU"] },
  { rule: "#26", what: "340B drug modifiers (JG, TB)", questions: ["q4"], engineIds: ["B340.missing"] },
  { rule: "#24", what: "Discarded drug modifiers JW and JZ (JW-1)", questions: ["q5"], engineIds: ["JWZ.missing", "JWZ.jw_no_admin", "JWZ.jw_jz_both"] },
  { rule: "#12/#18", what: "Formulary billing-unit and inactive-drug checks", questions: ["q6"], engineIds: ["UOM", "PBU", "INF"] },
  { rule: "#45", what: "Skin substitutes and invoice-priced products", questions: ["q7"], engineIds: ["SKIN.no_product", "SKIN.addon_zero", "SKIN.claim_no_product"] },
  { rule: "#1 QW", what: "Waived-test (QW) modifiers", questions: ["q8"], engineIds: ["QW.missing"] },
  { rule: "Cost-center routing", what: "Routing of dual-assigned items (IOLs, skin substitutes)", questions: ["q10"], engineIds: [] }, // routing only: unanswered keeps the default owner
  { rule: "#30", what: "Medical necessity review list", questions: ["q13"], engineIds: ["MN.review"] },
  { rule: "#46", what: "Blood product completeness", questions: ["q16"], engineIds: ["BLOOD.none"] },
  { rule: "#47", what: "Off-campus clinic location modifiers (PO, PN)", questions: ["q19"], engineIds: ["PBD.missing"] },
  { rule: "X1", what: "ED level distribution", questions: ["q18"], engineIds: ["X1.over", "X1.under", "X1.dist"] },
  { rule: "X2", what: "Outpatient clinic E/M level distribution", questions: ["q19"], engineIds: ["X2.over", "X2.under", "X2.dist"] },
  { rule: "X3", what: "Surgery level distribution", questions: ["q20"], engineIds: ["X3.over", "X3.under", "X3.dist"] },
  { rule: "X4", what: "Endoscopy level distribution", questions: ["q21"], engineIds: ["X4.over", "X4.under", "X4.dist"] },
  { rule: "CC-2", what: "OR anesthesia and recovery companions", questions: ["q24"], engineIds: ["CC2.or_no_anesthesia", "CC2.or_no_recovery"] },
  { rule: "CC-6", what: "Specimen collection companions", questions: ["q25", "q26", "q27"], engineIds: ["CC.coll_no_lab"] },
  { rule: "CC-5", what: "Vaccine companions", questions: ["q28"], engineIds: ["CC2.imm_product_no_admin"] },
  { rule: "CC-4", what: "Device companions (procedure with no device C-code)", questions: ["q29"], engineIds: ["CC2.dev_proc_no_ccode", "IM.device"] },
  { rule: "#31", what: "Device credits and missing device C-codes", questions: ["q29"], engineIds: ["2c.F", "2c.R"] },
  { rule: "CC-3", what: "Blood product and transfusion companions", questions: ["q30"], engineIds: ["CC2.blood_product_no_admin", "CC2.blood_admin_no_product"] },
];

export interface BlockedRule {
  rule: string;
  what: string;
  question_id: string;   // first unanswered question that blocks it ("" when reference data, not an answer, is missing)
  owner: string;
  engine_ids: string[];
}

/** Owner shown on a block that waits on reference data the platform loads. */
export const REFERENCE_DATA_OWNER = "Platform admin (reference data)";

/** The reference file a reference-data block waits on (a block with no setup question). */
export function referenceNeedFor(rule: string): string {
  if (rule === "Locality") return "CMS GPCI and MPFS RVU files";
  if (rule === "X3") return "APC assignment reference";
  if (rule === "CC-10") return "Baseline follow-on rates (two or more earlier periods, or loaded peer data)";
  return `${rule} reference`;
}

// ── Facts read by the engine ────────────────────────────────
const YES_RE = /^\s*(yes|y|true)\b/i;
const NO_RE = /^\s*(no|n|false|none)\b|\bnot\b/i;

/** q4: true = 340B covered entity, false = not, null = answer does not say. */
export function is340B(facts: SetupFacts | null | undefined): boolean | null {
  const v = String(facts?.q4 ?? "").trim();
  if (!isAnswered(v)) return null;
  if (/not\s+a?\s*340b|^\s*no\b/i.test(v)) return false;
  if (/340b|covered entity|^\s*yes\b/i.test(v)) return true;
  return null;
}

/** q19 says the facility has off-campus provider-based departments (clinics). No setup question asks this directly; q19 (which clinics assign levels) is the closest. */
export function hasOffCampusPbd(answer: unknown): boolean {
  const a = String(answer ?? "");
  if (/\bno\s+off[- ]?campus|\bnone\s+(are\s+)?off[- ]?campus|on[- ]campus only|all\s+(clinics\s+)?(are\s+)?on[- ]campus/i.test(a)) return false;
  return /off[- ]?campus|provider[- ]based|\bPBDs?\b/i.test(a);
}

/** q8: waived-test (QW) billing applies unless the answer says the lab holds only a certificate of compliance or accreditation (no waived-test sites). */
export function qwApplies(answer: unknown): boolean {
  const a = String(answer ?? "");
  if (/waiv|point[- ]of[- ]care|\bPOC\b|\bPPM\b/i.test(a)) return true;
  return !/certificate of (compliance|accreditation)|\bcompliance\b|\baccreditation\b/i.test(a);
}

/** q5: drug waste modifiers apply unless the answer says no single-dose containers are billed. */
export function singleDoseApplies(answer: unknown): boolean {
  return !/\b(all|only)\s+multi[- ]?dose\b|\bno\s+single[- ]?dose\b|\bnone\b.*single[- ]?dose/i.test(String(answer ?? ""));
}

/** q16: a full-service hospital profile (acute general or critical access), where blood products are expected. */
export function fullServiceProfile(answer: unknown): boolean {
  const a = String(answer ?? "");
  return !/psychiatric|behavioral|substance use|professional|pro-fee|residential/i.test(a);
}

/**
 * Does the setup answer keep this finding? Unanswered questions are handled by
 * the gates (blockedRulesFor); this drops findings that an answer rules out.
 */
export function factKeep(ruleId: string, facts: SetupFacts | null | undefined): boolean {
  const f = facts || {};
  if (ruleId.startsWith("B340.")) return is340B(f) === true;
  if (ruleId === "PBD.no_modifier") return true;   // from the site inventory itself: the file lists the off-campus sites
  if (ruleId.startsWith("PBD.")) return hasOffCampusPbd(f.q19);
  if (ruleId.startsWith("QW.")) return !isAnswered(f.q8) || qwApplies(f.q8);
  if (ruleId.startsWith("JWZ.")) return !isAnswered(f.q5) || singleDoseApplies(f.q5);
  if (ruleId === "BLOOD.none") return !isAnswered(f.q16) || fullServiceProfile(f.q16);
  return true;
}

/** q17: does 42 CFR Part 2 apply (the facility treats substance use disorder)? */
export function part2Applies(facts: SetupFacts | null | undefined): boolean {
  const v = String(facts?.q17 ?? "").trim();
  return YES_RE.test(v) && !NO_RE.test(v.replace(YES_RE, ""));
}

/** q16 says the whole facility is a substance use treatment program. */
export function isSudProgram(facts: SetupFacts | null | undefined): boolean {
  return /substance use/i.test(String(facts?.q16 ?? ""));
}

/** q20 / q21 name APC level as the only level source (no CDM tiers). */
export function apcLevelOnly(answer: unknown): boolean {
  const a = String(answer ?? "");
  return /\bAPC\b/i.test(a) && !/\b(CDM|chargemaster|tier|tiers|OR[- ]time|minutes|charge)\b/i.test(a);
}

/**
 * Rules blocked right now. `isActive(engineId)` says whether an engine rule would
 * otherwise run (tier, facility type and rule toggles); a gate whose engine rules
 * are all off, or that the engine does not implement, blocks nothing.
 */
export function blockedRulesFor(facts: SetupFacts | null | undefined, tier: Tier, isActive: (engineId: string) => boolean = () => true): BlockedRule[] {
  const asked = new Set(questionsForTier(tier).map((q) => q.id));
  const out: BlockedRule[] = [];
  for (const g of SETUP_GATES) {
    const live = g.engineIds.filter(isActive);
    if (!live.length) continue;
    const missing = g.questions.find((qid) => asked.has(qid) && !isAnswered(facts?.[qid]));
    if (!missing) continue;
    out.push({ rule: g.rule, what: g.what, question_id: missing, owner: QUESTION_BY_ID[missing]?.owner || "", engine_ids: live });
  }
  return out;
}

/** Engine rule ids held back by the blocked rules. */
export function blockedEngineIds(blocked: BlockedRule[]): Set<string> {
  const s = new Set<string>();
  for (const b of blocked) b.engine_ids.forEach((id) => s.add(id));
  return s;
}

/** Rules (by Greg ref) that a question unlocks in the engine, for the UI. */
export function gatesForQuestion(qid: string): SetupGate[] {
  return SETUP_GATES.filter((g) => g.questions.includes(qid) && g.engineIds.length > 0);
}

// ── Facility profile (q16) ↔ engine facility type ───────────
// The engine supports four facility types; two of Greg's six profiles have no
// rule set yet and fall back to the acute set.
export const FACILITY_PROFILE_LABEL: Record<string, string> = {
  short_term_acute: "Acute general hospital",
  critical_access: "Critical access hospital",
  behavioral_php_iop: "Hospital-based behavioral health (PHP/IOP)",
  pro_fee: "Professional (pro-fee) practice",
};
