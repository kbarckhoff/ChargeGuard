// ─── Register rules: the remaining CDM rule register items ───────────
// Engine rules for the register refs that had no engine rule behind them:
//
//   claims extract (Rapid, R):  #34 modifier 25 same-day E/M (M25.*), #33 observation
//     (OBS.*), #25 inpatient-only on outpatient claims (IPO.claim), #15 payments on
//     self-administered drug lines (637.paid), #24 drug waste JW/JZ (JWZ.missing),
//     #39 drug administration hierarchy (DAH.multi_initial), CC-9 room and board
//     units (CC9.rb_over / CC9.rb_under)
//   claims extract (Full, F):   #26 340B JG/TB (B340.missing), #1 waived-test QW
//     (QW.missing), #30 medical necessity review list (MN.review), #23 co-billing
//     (COB.*), #29 billed but not in the CDM (BNC), #45 skin substitute product
//     missing on the claim (SKIN.claim_no_product)
//   CDM (Full, F):              #25 inpatient-only CDM lines (IPO.cdm), #16 payable
//     exceptions under revenue code 0637 (637.exception), #42 soft vs hard code
//     (SHC.hardcoded), #45 skin substitutes (SKIN.no_product, SKIN.addon_zero),
//     #46 blood products (BLOOD.none), #47 off-campus clinic modifiers
//     (PBD.missing), #28 / #36 governance log (GOV.log)
//
// Setup facts are applied after the rule run (scan-engine finishEngine): gates
// (q4, q5, q7, q8, q13, q16, q19) hold a rule back while its question is
// unanswered, and factKeep() in setup-questions.ts drops findings the answer
// rules out (not a 340B covered entity, no off-campus clinics, ...).
//
// Output contract: every flag is a review prompt. Dollars appear only as
// compliance exposure (paid amounts on the affected claim lines) for #15, #24,
// #25 and #26; everything else is a count and a reason.
//
// CODE SETS ARE ILLUSTRATIVE (public CMS and CPT relationships) and must be
// checked against the current year's code sets before a client relies on them.
// Pure functions; no I/O.

import { anchorIndex } from "./claim-anchor";
import type { RuleResult } from "./cdm-reference-rules";
import { getReference, normalizeHcpcs } from "./cms-reference";
import type { SetupFacts } from "./setup-questions";
import { onJwjzList } from "./jwjz-reference";
import { payerClassOf } from "./greg-model";
import { cliaWaivedState, labNcdFor, labNcdLoaded, ncdFails } from "./reference-wave4-lookup";

/** Prefix of the stand-in / not-tied anchor ids (same as scan-engine SYNTH). */
const SYNTH = "claims:";

const norm = (s: any) => normalizeHcpcs(String(s ?? ""));
const digits = (s: any) => String(s ?? "").replace(/\D/g, "");
const rev4 = (s: any) => { const d = digits(s); return d ? d.padStart(4, "0").slice(0, 4) : ""; };
const inNum = (h: string, a: number, b: number) => /^\d{5}$/.test(h) && +h >= a && +h <= b;
const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const modsOf = (r: any): string[] => [r.mod1, r.mod2, r.mod3, r.mod4].filter((m) => m != null && String(m).trim() !== "").map((m) => String(m).trim().toUpperCase());
const siOf = (h: string) => String(getReference(h)?.si ?? "").trim().toUpperCase();
const isMedicare = (payer: any) => /medicare|\bmcr\b/i.test(String(payer ?? ""));
/** Medicare, or the extract carries no payer (the requirement may apply). */
const medicareOrUnknown = (payer: any) => !String(payer ?? "").trim() || isMedicare(payer);
const dxList = (s: any) => String(s ?? "").toUpperCase().replace(/\./g, "").split(/[,;|\s]+/).filter(Boolean);
const num = (v: any) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

interface Item { id: string; hcpcs_cpt_code?: string | null; revenue_code?: string | null; gross_charge?: any; procedure_number?: string | null; charge_description?: string | null; modifier_1?: string | null; modifier_2?: string | null; modifier_3?: string | null; raw_data?: any }

/** The CDM line each code's claims findings attach to (claim-anchor.ts). */
function cdmIndex(items: Item[], claims?: any[] | null): Map<string, Item> {
  return anchorIndex(items as any[], claims) as Map<string, Item>;
}
function byClaim(claims: any[]): any[][] {
  const by = new Map<string, any[]>();
  for (const r of claims || []) { if (!r?.claim_id) continue; (by.get(r.claim_id) || by.set(r.claim_id, []).get(r.claim_id)!).push(r); }
  return [...by.values()];
}
const isRealCdm = (items: Item[]) => (items || []).length > 0 && !(items || []).some((i) => String(i.id || "").startsWith(SYNTH));

// ── Aggregation: one finding per (rule, anchor code) ──
/** A claim line that failed a check (the evidence a finding shows instead of every line billing the code). */
export interface FailedLine { claim_id: string; line: string | null; detail?: string | null }
interface Agg { id: string; anchor: string; claims: Set<string>; lines: number; exposure: number; failed: FailedLine[]; notes: string[] }
class Hits {
  m = new Map<string, Agg>();
  /** `failed`: the claim lines that failed (when given, the finding's evidence is these lines only). */
  bump(id: string, anchor: string, claimId: string, lines = 1, exposure = 0, failed?: any[], detailOf?: (l: any) => string | null) {
    const k = `${id}|${anchor}`;
    const e = this.m.get(k) || { id, anchor, claims: new Set<string>(), lines: 0, exposure: 0, failed: [], notes: [] };
    e.claims.add(claimId); e.lines += lines; e.exposure += exposure;
    for (const l of failed || []) {
      const detail = detailOf ? detailOf(l) : null;
      e.failed.push({ claim_id: String(l.claim_id ?? claimId), line: l.line_control ?? null, detail });
      if (detail) e.notes.push(`claim ${l.claim_id ?? claimId}: ${detail}`);
    }
    this.m.set(k, e);
  }
}

interface Meta {
  title: (a: string) => string;
  desc: (a: string, e: Agg) => string;
  rec: string;
  category: string;
  severity: RuleResult["severity"];
  /** Exposure (paid amounts on the affected lines) is reported as financial_impact. */
  exposure?: boolean;
}

/**
 * One finding per aggregated (rule, anchor). Code anchors attach to the CDM line
 * (or the Rapid stand-in line) for the code and are dropped when the code is not
 * in the CDM (the billed-but-not-in-CDM check reports those). Anchors starting
 * with "REV" (revenue-code-only lines) are not tied to a CDM line.
 */
function emit(idx: Map<string, Item>, hits: Hits, meta: Record<string, Meta>): RuleResult[] {
  const out: RuleResult[] = [];
  for (const e of hits.m.values()) {
    const m = meta[e.id];
    if (!m) continue;
    const revAnchor = e.anchor.startsWith("REV");
    const line = revAnchor ? null : idx.get(e.anchor);
    if (!revAnchor && !line) continue;
    const r: RuleResult = {
      rule_id: e.id,
      charge_item_id: revAnchor ? `${SYNTH}${e.anchor}` : line!.id,
      title: m.title(revAnchor ? `revenue code ${e.anchor.slice(3)}` : e.anchor),
      description: m.desc(revAnchor ? `revenue code ${e.anchor.slice(3)}` : e.anchor, e),
      severity: m.severity, category: m.category, recommendation: m.rec,
    };
    if (m.exposure && e.exposure > 0) r.financial_impact = Math.round(e.exposure * 100) / 100;
    if (revAnchor) r.payload = { basis: `From the claims extract, code ${e.anchor}. Lines billed under revenue code ${e.anchor.slice(3)} with no HCPCS, so not tied to a CDM line.` };
    if (e.failed.length) r.payload = { ...(r.payload || {}), failed_lines: e.failed };
    out.push(r);
  }
  return out;
}
const claimsWord = (e: Agg) => `${e.claims.size} claim${e.claims.size === 1 ? "" : "s"}`;

// ══════════════════════════════════════════════════════════════
// Code sets
// ══════════════════════════════════════════════════════════════
/** E/M and visit codes that take modifier 25 when a procedure is billed the same day. */
export const isVisitCode = (h: string) => inNum(h, 99202, 99215) || inNum(h, 99281, 99285) || h === "99291" || h === "G0463";
/** Separately payable procedure on the same day (hospital outpatient payment status T or S, the I/OCE "visit with a T or S procedure" edit). */
// G0390 (trauma activation with critical care) is reported with 99291 and is not a procedure here.
const isSameDayProcedure = (h: string) => !isVisitCode(h) && h !== "G0390" && ["T", "S"].includes(siOf(h));

/** Qualifying visits for the observation comprehensive payment. */
const isObsQualifyingVisit = (h: string) => inNum(h, 99281, 99285) || h === "99291" || h === "G0463" || inNum(h, 99202, 99215) || h === "G0379";

/** Accommodation (room and board) revenue codes 0100 to 0219. */
const isAccommodationRev = (r: string) => /^\d{4}$/.test(r) && +r >= 100 && +r <= 219;

/** Payable exceptions to the self-administered drug exclusion: payment status M, or nebulizer inhalation drugs (J7604 to J7699). */
export const isSadException = (h: string) => !!h && (siOf(h) === "M" || /^J76\d\d$/.test(h));

/** Separately payable drugs and biologicals (payment status K or G). */
const isSeparatelyPayableDrug = (h: string) => !!h && ["K", "G"].includes(siOf(h));

/**
 * CLIA-waived tests. The list comes from the CMS "Tests granted waived status
 * under CLIA" file loaded on the References page (clia_waived_tests, refreshed
 * quarterly); only codes the file lists WITH QW are checked (the list's
 * QW-exempt codes such as 81002 are not). When that list is not loaded, this
 * small bundled FALLBACK of common point-of-care tests is used instead, and the
 * finding says so: 87880 strep A, 87804 influenza, 82947 / 82962 glucose, 85018
 * hemoglobin, 81002 / 81025 urinalysis and urine pregnancy, 87426 / 87635
 * SARS-CoV-2, 86308 mononucleosis, 85610 PT/INR, 83036 hemoglobin A1c, 80305
 * drug screen.
 */
export const CLIA_WAIVED = new Set(["87880", "87804", "82947", "85018", "81002", "81025", "87426", "87635", "86308", "82962", "85610", "83036", "80305"]);
/** Codes QW.missing checks: the loaded CMS list (QW-required codes only), else the bundled fallback. */
export function qwRequiredCodes(): { codes: Set<string>; loaded: boolean; vintage: string | null } {
  const st = cliaWaivedState();
  if (!st) return { codes: CLIA_WAIVED, loaded: false, vintage: null };
  return { codes: new Set([...st.byCode.values()].filter((e) => e.qw_required).map((e) => e.hcpcs)), loaded: true, vintage: st.vintage };
}

/**
 * Medical necessity (#30), two paths:
 *  1. Lab services under a CMS Lab NCD (lab_ncd tables, loaded quarterly on the
 *     References page): a Medicare line is listed when none of its diagnoses is
 *     on the NCD's covered ICD-10-CM list, or (for an NCD that publishes only a
 *     "does not support medical necessity" list) every diagnosis is on that list.
 *  2. Everything else (and every code while the Lab NCD list is not loaded): the
 *     ILLUSTRATIVE review list below of high-risk services with diagnoses that
 *     commonly fail coverage (routine exam, screening without a covered
 *     screening benefit, nonspecific symptoms). Not a CMS code list.
 * Local coverage determinations (MAC LCDs) are NOT loaded yet: a service covered
 * only under an LCD is not checked against its LCD here.
 */
export const MN_SERVICES = new Set(["93000", "93005", "80061", "82728", "84443", "70450", "72148", "71046", "82306"]);
const MN_GENERIC_DX = ["Z0000", "Z0001", "Z008", "Z0189", "Z1389", "Z139", "Z7189", "R5383", "R6889"];
const MN_SPECIFIC_DX: Record<string, string[]> = {
  "84443": ["Z1329"],            // thyroid screening
  "82306": ["Z1321", "Z1329"],   // vitamin D on a screening diagnosis
  "72148": ["M545"],             // low back pain with no other indication
};

const SCREEN_COLON = new Set(["G0121", "G0105"]);
const isColonDxOrTx = (h: string) => inNum(h, 45378, 45398);
const isColonTherapeutic = (h: string) => inNum(h, 45379, 45398);
const SCREEN_COLON_DX = ["Z1211", "Z1212", "Z8601", "Z800"];
const SCREEN_MAMMO = new Set(["77067", "G0202"]);
const DIAG_MAMMO = new Set(["77065", "77066", "G0204", "G0206"]);

// Initial drug administration codes, highest in the hierarchy first.
const INITIAL_RANK: Record<string, number> = { "96413": 1, "96409": 2, "96365": 3, "96374": 4, "96360": 5 };
/** Sequential / subsequent administration add-ons that need an initial service on the same date. */
const ADMIN_ADDON = new Set(["96361", "96366", "96367", "96368", "96375", "96376", "96411", "96415", "96417"]);
const SEPARATE_SITE_MODS = new Set(["59", "XU", "XS", "XE", "XP"]);

/** Skin substitute application codes (15271 to 15278); the even codes are add-ons. */
export const isSkinApp = (h: string) => inNum(h, 15271, 15278);
export const isSkinAddOn = (h: string) => ["15272", "15274", "15276", "15278"].includes(h);
/** Skin substitute products: Q4100 to Q4399 and A2001 to A2029. */
export const isSkinProduct = (h: string) => /^Q4[1-3]\d\d$/.test(h) || /^A20[0-2]\d$/.test(h);

// ══════════════════════════════════════════════════════════════
// Claims-extract rules
// ══════════════════════════════════════════════════════════════
const CLAIM_META: Record<string, Meta> = {
  "M25.missing": {
    title: () => "Visit billed with a same-day procedure but without modifier 25",
    desc: (a, e) => `${a} appears on ${claimsWord(e)} with a separately paid procedure on the same claim and no modifier 25 on the visit line. Without 25 the visit is bundled into the procedure (outpatient code editor: visit on the same day as a significant or other separately paid procedure). Count only: the visit is paid only when the record supports a significant, separately identifiable service.`,
    rec: "Review the visits: when the record supports a significant, separately identifiable visit, append modifier 25 to the visit line. When it does not, do not bill the visit. Check that charge entry or the coding workflow adds 25 when both are documented.",
    category: "Modifier 25 Same-Day E/M (Claims)", severity: "medium",
  },
  "M25.unsupported": {
    title: () => "Modifier 25 on a visit with no same-day procedure",
    desc: (a, e) => `${a} carries modifier 25 on ${claimsWord(e)} that bill no separately paid procedure. Modifier 25 only means something next to a same-day procedure; routine use without one is an audit pattern.`,
    rec: "Remove modifier 25 where no procedure was billed the same day, and check whether the modifier is being added automatically (hardcoded or by a charge-entry rule).",
    category: "Modifier 25 Same-Day E/M (Claims)", severity: "low",
  },
  "OBS.under8": {
    title: () => "Observation stay under 8 hours",
    desc: (a, e) => `${a} (observation hours) totals fewer than 8 hours on ${claimsWord(e)}. Under 8 hours the stay does not qualify for the comprehensive observation payment; this reports eligibility, not lost payment.`,
    rec: "Confirm the observation start and stop times in the record. Where the documented time is 8 hours or more, correct the hours billed; otherwise no change.",
    category: "Observation (Claims)", severity: "low",
  },
  "OBS.no_hours": {
    title: () => "Observation billed without observation hours",
    desc: (a, e) => `${a} appears on ${claimsWord(e)} that carry an observation referral or observation room charge but no observation hours line (G0378). The hours line is what makes the stay eligible for observation payment.`,
    rec: "Add the observation hours (G0378, one unit per hour from the order to discharge, less separately billed procedure time) when observation was ordered and documented.",
    category: "Observation (Claims)", severity: "medium",
  },
  "OBS.no_visit": {
    title: () => "Observation of 8 hours or more without a qualifying visit",
    desc: (a, e) => `${a} totals 8 hours or more on ${claimsWord(e)} with no qualifying ED visit, clinic visit, critical care or direct referral on the claim, so the stay is not eligible for the comprehensive observation payment.`,
    rec: "Check whether the qualifying visit (ED or clinic visit, critical care, or the direct referral code G0379) was performed and not charged.",
    category: "Observation (Claims)", severity: "low",
  },
  "IPO.claim": {
    title: () => "Inpatient-only procedure on an outpatient claim",
    desc: (a, e) => `${a} is on the Medicare inpatient-only list and was billed on ${claimsWord(e)} with no inpatient room and board (outpatient claims). It is not payable on an outpatient claim. Paid on these lines: ${money(e.exposure)} (compliance exposure, not revenue).`,
    rec: "Review each case: confirm whether the patient should have been admitted as an inpatient before the procedure, and refund or rebill payments received on outpatient claims as required. Add a front-end check for inpatient-only procedures scheduled as outpatient.",
    category: "Inpatient-Only Procedures", severity: "high", exposure: true,
  },
  "637.paid": {
    title: () => "Payment received on self-administered drug lines",
    desc: (a, e) => `${a}: ${e.lines} line(s) billed under revenue code 0637 (self-administered drugs) on ${claimsWord(e)} were paid by Medicare (or a payer not named in the extract), ${money(e.exposure)} in total. Medicare does not cover usually self-administered drugs in the outpatient setting. Payable exceptions (nebulizer inhalation drugs and drugs paid outside the outpatient system) are left out.`,
    rec: "Review the paid lines: confirm the payer and the drug. Refund payments Medicare made in error, and make sure self-administered drugs go out as non-covered (with the right condition and occurrence codes) so the patient can be billed.",
    category: "Self-Admin Drugs (Rev 637)", severity: "high", exposure: true,
  },
  // JW-1 (build guide Part 3H): drugs on the CMS JW and JZ policy list that are separately payable
  // (OPPS status indicator other than N). Count only: compliance findings with no dollars.
  "JWZ.missing": {
    title: () => "Single-dose drug billed with neither JW nor JZ",
    desc: (a, e) => `${a} is on the most recent updated CMS JW and JZ policy list and is separately payable under the OPPS (status indicator ${siOf(a) || "not N"}), and ${e.lines} line(s) on ${claimsWord(e)} for a payer the JW-1 setting covers carry neither JW (amount discarded) nor JZ (no amount discarded). One of the two is required on every line for a single-dose container drug.`,
    rec: "Report JZ when none of the single-dose container was discarded, or the administered amount plus a separate JW line for the discarded amount. Build the modifier into the pharmacy charge workflow for single-dose drugs.",
    category: "JW JZ Modifier", severity: "medium",
  },
  "JWZ.jw_no_admin": {
    title: () => "JW (discarded amount) line with no administered line",
    desc: (a, e) => `${a} is billed with JW (the discarded amount) on ${claimsWord(e)} with no line for the same drug, claim and date that reports the administered amount. A JW line reports only what was discarded, so the administered dose is missing or the modifier is wrong. Review item.${e.notes.length ? ` From the formulary vial size: ${e.notes.join("; ")}.` : ""}`,
    rec: "Check the medication administration record: add the administered-amount line, or correct the modifier if the line is the administered dose (JZ when nothing was discarded).",
    category: "JW JZ Modifier", severity: "medium",
  },
  "JWZ.jw_jz_both": {
    title: () => "JW and JZ on the same drug, claim and date",
    desc: (a, e) => `${a} is billed with both JW (an amount was discarded) and JZ (no amount was discarded) for the same drug, claim and date on ${claimsWord(e)}. The two modifiers contradict each other.${e.notes.length ? ` From the formulary vial size: ${e.notes.join("; ")}.` : ""}`,
    rec: "Keep JW on the discarded-amount line with the administered line unmodified, or keep JZ alone when nothing was discarded. Fix the pharmacy charge build so both cannot be applied to one dose.",
    category: "JW JZ Modifier", severity: "medium",
  },
  "DAH.multi_initial": {
    title: () => "More than one initial drug administration on the same date",
    desc: (a, e) => `${a} is billed as a second initial administration on ${claimsWord(e)} that already carry another initial infusion, push or hydration code on the same date. Only one initial service is reported per encounter (unless a separate access site is documented with modifier 59 or XU); the rest are sequential or concurrent add-ons.`,
    rec: "Re-sequence the administration codes by the hierarchy (chemotherapy, then therapeutic infusion, then push, then hydration): keep one initial service and report the others with the sequential or concurrent add-on codes. Use 59 or XU only when a separate access site is documented.",
    category: "Drug Admin Hierarchy (Claims)", severity: "medium",
  },
  "DAH.addon_no_initial": {
    title: () => "Administration add-on with no initial service on the same date",
    desc: (a, e) => `${a} is an add-on (sequential, subsequent or concurrent) administration code billed on ${claimsWord(e)} with no initial infusion, push or hydration service on the same date. An add-on is paid only with its initial service.`,
    rec: "Report the initial service for the first administration (the highest in the hierarchy), and the add-on codes for the rest. If the initial was given in another setting, confirm the hierarchy with the department.",
    category: "Drug Admin Hierarchy (Claims)", severity: "medium",
  },
  "CC9.rb_over": {
    title: () => "Room and board units above the days of the stay",
    desc: (a, e) => `${a}: room and board units exceed the number of days between the first and last service date on ${claimsWord(e)}. The extract carries no admit or discharge date, so the span of service dates on the claim stands in for the midnights of the stay.`,
    rec: "Compare the accommodation units with the admit and discharge dates in the record. Units are one per midnight (the discharge day is not billed); correct over-reported days.",
    category: "Charge Capture: Room and Board Units", severity: "medium",
  },
  "CC9.rb_under": {
    title: () => "Room and board units below the days of the stay",
    desc: (a, e) => `${a}: room and board units are fewer than the days between the first and last service date on ${claimsWord(e)}. The extract carries no admit or discharge date, so the span of service dates on the claim stands in for the midnights of the stay.`,
    rec: "Compare the accommodation units with the admit and discharge dates in the record and add any missing days (one unit per midnight).",
    category: "Charge Capture: Room and Board Units", severity: "medium",
  },
  "B340.missing": {
    title: () => "Medicare drug billed without the 340B modifier",
    desc: (a, e) => `${a} (a separately paid drug) was billed to Medicare on ${claimsWord(e)} without JG or TB. The facility is a 340B covered entity, so drugs acquired through 340B carry the 340B modifier (TB for all covered entities since 2025). Paid on these lines: ${money(e.exposure)} (exposure).`,
    rec: "Confirm which of these drugs were acquired under 340B and report the 340B modifier on them. Build the modifier into the pharmacy charge workflow from the 340B split-billing software.",
    category: "340B Modifiers JG/TB", severity: "medium", exposure: true,
  },
  "QW.missing": {
    title: () => "Waived lab test billed to Medicare without modifier QW",
    desc: (a, e) => {
      const q = qwRequiredCodes();
      const src = q.loaded
        ? `on the most recent updated CMS list of tests granted waived status under CLIA as a test that takes modifier QW`
        : "a CLIA-waived test on the bundled fallback list of common point-of-care tests (the CMS waived-test list is not loaded, so other waived tests are not checked)";
      return `${a} is ${src}. It was billed to Medicare on ${claimsWord(e)} without modifier QW. Waived tests from a site with a certificate of waiver deny without QW.`;
    },
    rec: "Confirm which sites run this test under a certificate of waiver and add QW to those charges (for point-of-care sites, build it into the charge line).",
    category: "Lab - Waived Test Modifier (QW)", severity: "medium",
  },
  "MN.review": {
    title: () => "High-risk service with a diagnosis that often fails coverage",
    desc: (a, e) => {
      const ncds = labNcdFor(a);
      const lcd = " Local coverage determinations (MAC LCDs) are not loaded yet, so services covered only under an LCD are not checked against it.";
      if (ncds.length) {
        return `${a} is a lab test under Medicare national coverage determination ${ncds.map((n) => `${n.id}${n.title ? ` (${n.title})` : ""}`).join(" / ")}. On ${claimsWord(e)} billed to Medicare, no diagnosis on the line or claim is on the NCD's covered ICD-10-CM list (or every diagnosis is on its list of codes that do not support coverage). Source: the most recent updated CMS Lab NCD code list. A review list, not a denial prediction.${lcd}`;
      }
      return `${a} was billed to Medicare on ${claimsWord(e)} with a diagnosis that commonly fails the coverage policy for it (routine exam, screening without a covered benefit, or a nonspecific symptom). Illustrative review list of high-risk services, not a CMS code list${labNcdLoaded() ? "; this code is not under a CMS Lab NCD" : "; the CMS Lab NCD list is not loaded"}. A review list, not a denial prediction: the contractor's coverage policy decides.${lcd}`;
    },
    rec: "Review the orders behind these services: confirm the diagnosis that supports them, and that an advance beneficiary notice was obtained (with the matching GA, GX or GZ modifier) when coverage was not expected.",
    category: "Medical Necessity (Claims)", severity: "low",
  },
  "COB.colon_pair": {
    title: () => "Screening colonoscopy billed with a diagnostic colonoscopy",
    desc: (a, e) => `Screening colonoscopy ${a} is billed on ${claimsWord(e)} together with a diagnostic or therapeutic colonoscopy. One colonoscopy is reported per session: a screening that turns into a biopsy or removal is reported with the diagnostic or therapeutic code and modifier PT.`,
    rec: "Report one colonoscopy per session: the therapeutic code with modifier PT (Medicare) or 33 (most other payers) when a screening became therapeutic, or the screening code alone when no intervention was done.",
    category: "Co-Billing Patterns (Claims)", severity: "medium",
  },
  "COB.colon_no_pt": {
    title: () => "Screening colonoscopy that became therapeutic, without modifier PT",
    desc: (a, e) => `${a} was billed to Medicare on ${claimsWord(e)} with a screening diagnosis and no modifier PT. Without PT the patient is charged cost-sharing the screening benefit waives, and the claim may be edited.`,
    rec: "Add modifier PT to the colonoscopy when the procedure began as a screening, and make sure the screening diagnosis is listed first.",
    category: "Co-Billing Patterns (Claims)", severity: "medium",
  },
  "COB.mammo_no_gg": {
    title: () => "Screening and diagnostic mammogram on the same day without GG",
    desc: (a, e) => `Screening mammogram ${a} is billed on ${claimsWord(e)} with a same-day diagnostic mammogram that carries no modifier GG. Without GG the diagnostic study is denied as a duplicate of the screening.`,
    rec: "Add modifier GG to the diagnostic mammogram when a screening study converts to a diagnostic study on the same day.",
    category: "Co-Billing Patterns (Claims)", severity: "medium",
  },
  "SKIN.claim_no_product": {
    title: () => "Skin substitute application billed without the product",
    desc: (a, e) => `${a} (skin substitute application) is billed on ${claimsWord(e)} with no skin substitute product line (Q4100 to Q4399 or A2001 to A2029). Medicare pays the product with the application, so a missing product line is lost charge capture and the application may be edited.`,
    rec: "Add the skin substitute product charge (with units in square centimeters, and the invoice cost where the product is invoice-priced) for every application.",
    category: "Skin Substitutes", severity: "medium",
  },
};

/** Every claims-extract rule. `items` is the real CDM (empty in Rapid); `ccItems` the lines claims rules attach to. */
// JW-1 waste amount: vial size (formulary package) minus the dose given (administered units times the
// HCPCS billing unit). Only when the formulary has the vial size and both are in the same dimension.
const WASTE_SCALE: Record<string, [string, number]> = { mg: ["mg", 1], g: ["mg", 1000], gm: ["mg", 1000], gram: ["mg", 1000], mcg: ["mg", 0.001], ug: ["mg", 0.001], ml: ["ml", 1], cc: ["ml", 1], l: ["ml", 1000], iu: ["iu", 1], units: ["iu", 1], unit: ["iu", 1] };
const wasteScale = (u: any) => WASTE_SCALE[String(u ?? "").toLowerCase().replace(/[^a-z]/g, "")] || null;
const fmtAmt = (n: number) => String(Math.round(n * 1000) / 1000);
export function jwWasteNote(h: string, pkg: { pkg_amt?: any; pkg_unit?: any } | null | undefined, administeredUnits: number, jwUnits: number): string | null {
  if (!pkg) return null;
  const vialAmt = num(pkg.pkg_amt); const vs = wasteScale(pkg.pkg_unit);
  const dm = String(getReference(h)?.dosage ?? "").trim().match(/([\d.]+)\s*([a-zA-Z]+)/);
  if (!(vialAmt > 0) || !vs || !dm) return null;
  const ds = wasteScale(dm[2]); const perUnit = parseFloat(dm[1]);
  if (!ds || ds[0] !== vs[0] || !(perUnit > 0)) return null;
  const unit = vs[0];
  const vial = vialAmt * vs[1];
  const dose = administeredUnits * perUnit * ds[1];
  const vials = Math.max(1, Math.ceil(dose / vial - 1e-9));
  const waste = vials * vial - dose;
  const reported = jwUnits * perUnit * ds[1];
  return `waste ${fmtAmt(waste)} ${unit} (vial ${fmtAmt(vial)} ${unit}${vials > 1 ? ` x ${vials}` : ""} minus dose given ${fmtAmt(dose)} ${unit}${administeredUnits ? "" : ", no administered line"}); the JW line reports ${fmtAmt(reported)} ${unit}`;
}

export function runRegisterClaimsRules(items: Item[], ccItems: Item[], claims: any[], opts?: { jwPayers?: string[]; ipClaims?: any[] | null; ptpMap?: Map<string, string | null> | null; formularyByHcpcs?: Map<string, { pkg_amt?: any; pkg_unit?: any }> | null }): RuleResult[] {
  if (!claims?.length) return [];
  // #32 modifier 25: flagged only when the most recent NCCI PTP table has the visit and procedure pair
  // with a modifier indicator of 1 (a modifier can bypass the edit) and the visit lacks 25.
  const ptp = opts?.ptpMap && opts.ptpMap.size ? opts.ptpMap : null;
  const m25Edit = (visit: string, procs: string[]) => !!ptp && procs.some((p) => ptp.get(`${p}|${visit}`) === "1" || ptp.get(`${visit}|${p}`) === "1");
  const jwSet = new Set((opts?.jwPayers?.length ? opts.jwPayers : ["medicare"]).map((x) => String(x).toLowerCase()));
  // A blank payer counts as Medicare when Medicare is covered (the requirement may apply).
  const jwPayerCovered = (p: any) => { const c = payerClassOf(p); return c ? jwSet.has(c) : !String(p ?? "").trim() && jwSet.has("medicare"); };
  const idx = cdmIndex(ccItems, claims);
  const hits = new Hits();
  const qwCodes = qwRequiredCodes().codes;
  for (const lines of byClaim(claims)) {
    const cid = String(lines[0].claim_id);
    const payer = lines.find((l) => l.payer)?.payer ?? "";
    const codes = lines.map((l) => norm(l.hcpcs));
    const codeSet = new Set(codes.filter(Boolean));
    const revs = lines.map((l) => rev4(l.rev_code));
    const inpatient = lines.some((l) => String(l.place_of_service ?? "").trim() === "21") || revs.some(isAccommodationRev);

    // #34 Modifier 25 same-day E/M
    const procs = [...codeSet].filter(isSameDayProcedure);
    const hasProc = procs.length > 0;
    for (const l of lines) {
      const h = norm(l.hcpcs);
      if (!isVisitCode(h)) continue;
      const has25 = modsOf(l).includes("25");
      if (hasProc && !has25 && m25Edit(h, procs)) hits.bump("M25.missing", h, cid);
      if (!hasProc && has25) hits.bump("M25.unsupported", h, cid);
    }

    // #33 Observation
    const obsLines = lines.filter((l) => norm(l.hcpcs) === "G0378");
    if (obsLines.length) {
      const hours = obsLines.reduce((s, l) => s + (num(l.units) || 1), 0);
      if (hours < 8) hits.bump("OBS.under8", "G0378", cid);
      else if (![...codeSet].some(isObsQualifyingVisit)) hits.bump("OBS.no_visit", "G0378", cid);
    } else if (codeSet.has("G0379") || revs.includes("0762")) {
      hits.bump("OBS.no_hours", codeSet.has("G0379") ? "G0379" : "REV0762", cid);
    }

    // #25 Inpatient-only procedure on an outpatient claim (CA: patient died before admission)
    if (!inpatient) for (const l of lines) {
      const h = norm(l.hcpcs);
      if (h && siOf(h) === "C" && !modsOf(l).includes("CA")) hits.bump("IPO.claim", h, cid, 1, Math.max(0, num(l.paid_amount)));
    }

    // #15 Payment on self-administered drug lines (revenue code 0637), payable exceptions left out
    if (medicareOrUnknown(payer)) for (const l of lines) {
      if (rev4(l.rev_code) !== "0637" || !(num(l.paid_amount) > 0)) continue;
      const h = norm(l.hcpcs);
      if (isSadException(h)) continue;
      hits.bump("637.paid", h || "REV0637", cid, 1, num(l.paid_amount));
    }

    // JW-1 discarded drug modifiers: drugs on the CMS JW and JZ list that are separately payable
    // (status indicator other than N); payers per the JW-1 setting (Medicare Part B by default).
    if (jwPayerCovered(payer)) {
      const jwCodes = new Set(lines.map((l) => norm(l.hcpcs)).filter((h) => !!h && onJwjzList(h) && !!siOf(h) && siOf(h) !== "N"));
      for (const h of jwCodes) {
        const dl = lines.filter((l) => norm(l.hcpcs) === h);
        const none = dl.filter((l) => !modsOf(l).some((m) => m === "JW" || m === "JZ"));
        // Test 1: a line with neither modifier (a JW line on the same date covers its administered line).
        const jwDates = new Set(dl.filter((l) => modsOf(l).includes("JW")).map((l) => String(l.service_date ?? "")));
        const bare = none.filter((l) => !jwDates.has(String(l.service_date ?? "")));
        if (bare.length) hits.bump("JWZ.missing", h, cid, bare.length, 0, bare);
        const byDate = new Map<string, any[]>();
        for (const l of dl) { const d = String(l.service_date ?? ""); (byDate.get(d) || byDate.set(d, []).get(d)!).push(l); }
        const pkg = opts?.formularyByHcpcs?.get(h) || null;
        for (const dlines of byDate.values()) {
          const jw = dlines.filter((l) => modsOf(l).includes("JW"));
          const jz = dlines.filter((l) => modsOf(l).includes("JZ"));
          const given = dlines.filter((l) => !modsOf(l).includes("JW")).reduce((s, l) => s + (num(l.units) || 1), 0);
          // Each JW line shows the waste amount when the formulary has the vial size.
          const waste = (l: any) => (modsOf(l).includes("JW") ? jwWasteNote(h, pkg, given, num(l.units) || 1) : null);
          // Test 3: JW and JZ on the same drug, claim and date.
          if (jw.length && jz.length) { hits.bump("JWZ.jw_jz_both", h, cid, jw.length + jz.length, 0, [...jz, ...jw], waste); continue; }
          // Test 2: a JW line with no administered-amount line (a line without JW) for the same drug, claim and date.
          if (jw.length && jw.length === dlines.length) hits.bump("JWZ.jw_no_admin", h, cid, jw.length, 0, jw, waste);
        }
      }
    }

    // #26 340B: separately payable drugs on Medicare claims
    if (medicareOrUnknown(payer)) {
      const drugCodes = new Set(lines.map((l) => norm(l.hcpcs)).filter(isSeparatelyPayableDrug));
      for (const h of drugCodes) {
        const dl = lines.filter((l) => norm(l.hcpcs) === h);
        const no340 = dl.filter((l) => !modsOf(l).some((m) => m === "JG" || m === "TB"));
        if (no340.length) hits.bump("B340.missing", h, cid, no340.length, no340.reduce((s, l) => s + Math.max(0, num(l.paid_amount)), 0));
      }
    }

    // #1 QW and #30 medical necessity (Medicare)
    if (medicareOrUnknown(payer)) for (const l of lines) {
      const h = norm(l.hcpcs);
      if (qwCodes.has(h) && !modsOf(l).includes("QW")) hits.bump("QW.missing", h, cid);
      const ncds = labNcdFor(h);
      if (ncds.length) {
        // Lab NCD path: the line's diagnoses plus the claim's (claim-level diagnoses support every line).
        const dxs = [...new Set([...dxList(l.dx_code), ...lines.flatMap((x) => dxList(x.dx_code))])];
        if (ncdFails(ncds, dxs)) hits.bump("MN.review", h, cid);
      } else if (MN_SERVICES.has(h)) {
        const dxs = new Set([...dxList(l.dx_code), ...lines.flatMap((x) => dxList(x.dx_code))]);
        const bad = [...MN_GENERIC_DX, ...(MN_SPECIFIC_DX[h] || [])];
        const primary = dxList(l.dx_code)[0] || [...dxs][0] || "";
        if (primary && bad.some((p) => primary.startsWith(p))) hits.bump("MN.review", h, cid);
      }
    }

    // #23 co-billing: colonoscopy screening vs diagnostic, and mammography screening vs diagnostic
    const hasScreenColon = [...codeSet].some((h) => SCREEN_COLON.has(h));
    const claimDx = lines.flatMap((x) => dxList(x.dx_code));
    for (const l of lines) {
      const h = norm(l.hcpcs);
      // Reported on the screening line: the screening code is the one billed wrongly when a diagnostic or
      // therapeutic colonoscopy is done the same session (bill the diagnostic code with PT instead).
      if (hasScreenColon && isColonDxOrTx(h)) { const scr = [...codeSet].find((x) => SCREEN_COLON.has(x))!; hits.bump("COB.colon_pair", idx.has(scr) ? scr : h, cid); }
      if (!hasScreenColon && isColonTherapeutic(h) && medicareOrUnknown(payer) && claimDx.some((d) => SCREEN_COLON_DX.some((p) => d.startsWith(p))) && !modsOf(l).includes("PT")) hits.bump("COB.colon_no_pt", h, cid);
      if (DIAG_MAMMO.has(h) && !modsOf(l).includes("GG")) {
        const scr = lines.find((x) => SCREEN_MAMMO.has(norm(x.hcpcs)) && (!x.service_date || !l.service_date || String(x.service_date) === String(l.service_date)));
        // Reported on the screening line the diagnostic study converted from (the pair needs GG on the diagnostic).
        if (scr) hits.bump("COB.mammo_no_gg", idx.has(norm(scr.hcpcs)) ? norm(scr.hcpcs) : h, cid);
      }
    }

    // #39 drug administration hierarchy: more than one initial service per date
    const byDate = new Map<string, any[]>();
    for (const l of lines) { const h = norm(l.hcpcs); if (!(h in INITIAL_RANK) || modsOf(l).some((m) => SEPARATE_SITE_MODS.has(m))) continue; const d = String(l.service_date ?? ""); (byDate.get(d) || byDate.set(d, []).get(d)!).push(h); }
    // #39: an add-on administration with no initial service on its date
    {
      const initDates = new Set(lines.filter((l) => norm(l.hcpcs) in INITIAL_RANK).map((l) => String(l.service_date ?? "")));
      for (const l of lines) {
        const h = norm(l.hcpcs);
        if (ADMIN_ADDON.has(h) && !initDates.has(String(l.service_date ?? ""))) hits.bump("DAH.addon_no_initial", h, cid);
      }
    }
    for (const hs of byDate.values()) {
      if (hs.length < 2) continue;
      const lowest = [...hs].sort((a, b) => INITIAL_RANK[b] - INITIAL_RANK[a])[0];
      hits.bump("DAH.multi_initial", lowest, cid);
    }

    // CC-9 room and board units vs the span of service dates (proxy for midnights)
    const accom = lines.filter((l) => isAccommodationRev(rev4(l.rev_code)));
    if (accom.length) {
      const dates = [...new Set(lines.map((l) => String(l.service_date ?? "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
      if (dates.length >= 2) {
        const span = Math.round((Date.parse(dates[dates.length - 1] + "T00:00:00Z") - Date.parse(dates[0] + "T00:00:00Z")) / 86400000);
        const units = accom.reduce((s, l) => s + (num(l.units) || 0), 0);
        const main = [...accom].sort((a, b) => num(b.units) - num(a.units))[0];
        const anchor = `REV${rev4(main.rev_code)}`;
        if (units > span) hits.bump("CC9.rb_over", anchor, cid);
        else if (units < span) hits.bump("CC9.rb_under", anchor, cid);
      }
    }

    // #45 skin substitute application with no product on the claim
    if ([...codeSet].some(isSkinApp) && ![...codeSet].some(isSkinProduct)) {
      const app = [...codeSet].filter(isSkinApp).sort()[0];
      hits.bump("SKIN.claim_no_product", app, cid);
    }
  }
  const out = emit(idx, hits, CLAIM_META);
  if (!ptp) out.push({ rule_id: "BLOCK.M25", charge_item_id: "", title: "", description: "", severity: "info", category: "", recommendation: "",
    payload: { block: { rule: "#32", what: "Modifier 25 on a same-day visit: blocked. The NCCI procedure-to-procedure table is not loaded, and a missing modifier 25 is flagged only when the table has the visit and procedure pair with a modifier indicator.", question_id: "", owner: "Reference data (NCCI)", engine_ids: ["M25.missing"] } } } as RuleResult);
  out.push(...billedNotInCdm(items, [...claims, ...(opts?.ipClaims || [])]));
  out.push(...claimModsMissingOnCdm(items, claims));
  return out;
}

/** Therapy discipline modifiers: always reported, so they belong on the CDM line (hard-coded). */
const ALWAYS_MODS = new Set(["GP", "GO", "GN"]);
/**
 * #1 modifier issues, from the claims: claims for a code and revenue code consistently carry a therapy
 * modifier (GP, GO, GN) that a CDM line for the same code and revenue code does not carry. Each such
 * CDM line is flagged (the modifier is added by hand or by an edit today, so it is missed when it is not).
 */
function claimModsMissingOnCdm(items: Item[], claims: any[]): RuleResult[] {
  if (!isRealCdm(items)) return [];
  const seen = new Map<string, { n: number; mods: Map<string, number> }>();
  for (const l of claims) {
    const h = norm(l.hcpcs), r = rev4(l.rev_code);
    if (!h || !r) continue;
    const k = `${h}|${r}`;
    const e = seen.get(k) || { n: 0, mods: new Map<string, number>() };
    e.n++;
    for (const m of modsOf(l)) if (ALWAYS_MODS.has(m)) e.mods.set(m, (e.mods.get(m) || 0) + 1);
    seen.set(k, e);
  }
  const out: RuleResult[] = [];
  for (const it of items) {
    if ((it as any).is_active === false) continue;
    const h = norm(it.hcpcs_cpt_code), r = rev4(it.revenue_code);
    const e = h && r ? seen.get(`${h}|${r}`) : null;
    if (!e || e.n < 3) continue;
    const cdmMods = [it.modifier_1, it.modifier_2, it.modifier_3, (it as any).modifier_4].map((m: any) => String(m ?? "").trim().toUpperCase()).filter(Boolean);
    for (const [m, c] of e.mods) {
      if (c / e.n < 0.8 || cdmMods.includes(m)) continue;
      out.push({
        rule_id: "13.claims", charge_item_id: String(it.id),
        title: `Claims carry ${m} on ${h} but the CDM line does not - ${it.procedure_number || it.id}`,
        description: `${c} of ${e.n} claim lines for ${h} on revenue code ${r} carry modifier ${m}, and CDM line ${it.procedure_number || it.id} ("${it.charge_description || ""}") for the same code and revenue code carries no ${m}. ${m} is required on every line of its therapy discipline, so it belongs on the CDM line rather than being added by hand.`,
        severity: "medium", category: "Modifier Issues",
        recommendation: `Add ${m} to the CDM line (hard-code it), or confirm that a claim edit adds it every time.`,
      });
    }
  }
  return out;
}

/**
 * XF-1 claims billed but not on the CDM (build guide Part 3H; her #29): every facility claim line is
 * matched to the CDM on HCPCS plus revenue code (a line with no HCPCS on its revenue code alone).
 * One finding per unmatched HCPCS and revenue code pair. Full tier (needs the CDM); count only.
 */
function billedNotInCdm(items: Item[], claims: any[]): RuleResult[] {
  if (!isRealCdm(items)) return [];
  const pairs = new Set<string>(), codes = new Set<string>(), revs = new Set<string>();
  for (const i of items) {
    if ((i as any).is_active === false) continue;
    const h = norm(i.hcpcs_cpt_code), r = rev4(i.revenue_code);
    if (r) revs.add(r);
    if (h) { codes.add(h); pairs.add(`${h}|${r}`); }
  }
  const agg = new Map<string, { h: string; r: string; lines: number; claims: Set<string>; billed: number; payers: Set<string> }>();
  for (const l of claims) {
    const h = norm(l.hcpcs), r = rev4(l.rev_code);
    if (!h && !r) continue;
    if (h ? pairs.has(`${h}|${r}`) : revs.has(r)) continue;
    const k = `${h}|${r}`;
    const e = agg.get(k) || { h, r, lines: 0, claims: new Set<string>(), billed: 0, payers: new Set<string>() };
    e.lines++; if (l.claim_id) e.claims.add(String(l.claim_id)); e.billed += Math.max(0, num(l.billed_amount));
    if (l.payer) e.payers.add(String(l.payer));
    agg.set(k, e);
  }
  return [...agg.values()].sort((a, b) => a.h.localeCompare(b.h) || a.r.localeCompare(b.r)).map((e) => {
    const what = e.h ? `${e.h} on revenue code ${e.r || "(none)"}` : `revenue code ${e.r} (no HCPCS)`;
    const where = !e.h ? "No CDM line carries this revenue code." : codes.has(e.h) ? `${e.h} is on the CDM, but not with revenue code ${e.r || "(none)"}.` : `${e.h} is not on the CDM at any revenue code.`;
    return {
      rule_id: "BNC", charge_item_id: "",
      title: `Billed on claims but not on the CDM: ${what}`,
      description: `${what} appears on ${e.lines} claim line(s) on ${e.claims.size} claim(s) (${[...e.payers].slice(0, 4).join(", ") || "payer not given"}) with no matching CDM line. ${where} The charge reached the claim outside the chargemaster, so its price and revenue-code controls were bypassed.`,
      severity: "low", category: "Billed Not In CDM (Claims)",
      recommendation: `Find how ${e.h || "the line"} reaches the claim (manual charge entry, an interface, or a coding tool). Build it on the CDM with a reviewed price and revenue code, or correct the revenue code on the charge.`,
      payload: { hcpcs: e.h, rev: e.r, claims: [...e.claims].sort(), lines: e.lines, billed: Math.round(e.billed * 100) / 100, value_note: "Count only: the claim was billed and paid outside the chargemaster; the fix is a CDM build." },
    } as RuleResult;
  });
}

// ══════════════════════════════════════════════════════════════
// CDM rules
// ══════════════════════════════════════════════════════════════
const HIM_REVS = /^(036|049|075|0481)/;    // OR, ambulatory surgery, GI lab, cardiac cath
const isEmOutsideEd = (h: string) => inNum(h, 99202, 99499) && !inNum(h, 99281, 99285) && h !== "99291" && h !== "99292";

/** Every CDM rule. `usageByCode` is the R&U by charge code (empty map when not loaded). */
export function runRegisterCdmRules(items: Item[], usageByCode: Map<string, any>): RuleResult[] {
  const out: RuleResult[] = [];
  if (!isRealCdm(items)) return out;
  const units = (it: Item) => num(usageByCode?.get(String(it.procedure_number ?? "").trim())?.units);
  const label = (it: Item) => `"${it.charge_description || it.hcpcs_cpt_code || it.procedure_number}" (${norm(it.hcpcs_cpt_code) || "no code"}) - ${it.procedure_number || it.id}`;
  const cdmMods = (it: Item) => [it.modifier_1, it.modifier_2, it.modifier_3].filter(Boolean).map((m) => String(m).trim().toUpperCase());
  const codes = new Set(items.map((i) => norm(i.hcpcs_cpt_code)).filter(Boolean));

  for (const it of items) {
    const h = norm(it.hcpcs_cpt_code);
    const rev = rev4(it.revenue_code);
    const price = num(it.gross_charge);

    // #25 inpatient-only code built in the CDM with outpatient-period volume
    if (h && siOf(h) === "C" && (units(it) > 0 || !usageByCode?.size)) {
      out.push({
        rule_id: "IPO.cdm", charge_item_id: it.id,
        title: `Inpatient-only procedure built in the CDM - ${it.procedure_number || h}`,
        description: `${label(it)} is on the Medicare inpatient-only list${units(it) > 0 ? ` and has ${units(it).toLocaleString("en-US")} units in the usage file` : ""}. It is payable only on an inpatient claim; an outpatient charge for it denies and is compliance exposure.`,
        severity: "medium", category: "Inpatient-Only Procedures",
        recommendation: "Confirm the line is used only on inpatient accounts, and that scheduling and registration stop an inpatient-only procedure from going out on an outpatient claim.",
      });
    }

    // #16 payable exception billed under revenue code 0637
    if (rev === "0637" && h && isSadException(h)) {
      out.push({
        rule_id: "637.exception", charge_item_id: it.id,
        title: `Drug that is not self-administered built under revenue code 0637 - ${it.procedure_number || h}`,
        description: `${label(it)} is under revenue code 0637 (self-administered drugs), but it is a nebulizer inhalation drug (J76xx) or carries status indicator M (not paid under the outpatient system; billed to the DME MAC). It is not a self-administered drug, so it should not go out as a non-covered 0637 line. Confirm how the hospital bills it (with the respiratory treatment, or to the DME MAC).`,
        severity: "medium", category: "Self-Admin Drugs (Rev 637)",
        recommendation: "Move the line to the revenue code for the way it is used (0636 for drugs requiring detailed coding, or with the respiratory treatment), or route it to the DME MAC, so it is not written off as a self-administered drug.",
      });
    }

    // #42 soft vs hard code: surgical CPT in an HIM-coded area, or a professional E/M code outside the ED
    if (h && ((inNum(h, 10004, 69990) && HIM_REVS.test(rev)) || isEmOutsideEd(h))) {
      out.push({
        rule_id: "SHC.hardcoded", charge_item_id: it.id,
        title: `Code that is usually assigned by HIM is hardcoded in the CDM - ${it.procedure_number || h}`,
        description: `${label(it)} hardcodes ${inNum(h, 10004, 69990) ? "a surgical procedure code in an area where HIM usually codes the case (OR, ambulatory surgery, GI lab, cardiac cath)" : "a visit code outside the ED that usually depends on the documented service"}. When the code is hardcoded the claim carries it whatever the record supports. Count only: a governance decision.`,
        severity: "low", category: "Soft vs Hard Code",
        recommendation: "Decide with HIM whether this service is coded from the record (soft-coded) or charged from the CDM. If HIM codes it, remove the code from the CDM line (or make it a time or level charge) so the coded procedure is not duplicated.",
      });
    }

    // #45 skin substitutes: application with no product in this chargemaster file; add-on application priced at $0.
    // Tested per chargemaster file, not per department; professional-fee lines (rev 096x to 098x) are not tested.
    if (isSkinApp(h) && !isSkinAddOn(h) && !/^09[6-8]\d$/.test(rev) && ![...codes].some(isSkinProduct)) {
      out.push({
        rule_id: "SKIN.no_product", charge_item_id: it.id,
        title: `Skin substitute application with no product line in the CDM - ${it.procedure_number || h}`,
        description: `${label(it)} is a skin substitute application, but the CDM has no skin substitute product line (Q4100 to Q4399 or A2001 to A2029). The product and the application are charged together; with no product line the product cannot be charged.`,
        severity: "medium", category: "Skin Substitutes",
        recommendation: "Build the skin substitute products the facility stocks (per square centimeter, invoice-priced where required) so they can be charged with the application.",
      });
    }
    if (isSkinAddOn(h) && !(price > 0)) {
      out.push({
        rule_id: "SKIN.addon_zero", charge_item_id: it.id,
        title: `Skin substitute add-on application priced at $0 - ${it.procedure_number || h}`,
        description: `${label(it)} is an add-on skin substitute application (each additional area) priced at $0, so the added areas are never charged.`,
        severity: "medium", category: "Skin Substitutes",
        recommendation: "Price the add-on application line so each additional area is charged.",
      });
    }

    // #47 off-campus clinic location modifiers
    if (/^051\d$/.test(rev) && (h === "G0463" || inNum(h, 99202, 99215)) && !cdmMods(it).some((m) => m === "PO" || m === "PN" || m === "ER")) {
      out.push({
        rule_id: "PBD.missing", charge_item_id: it.id,
        title: `Clinic line with no off-campus location modifier - ${it.procedure_number || h}`,
        description: `${label(it)} is a clinic visit line with no PO or PN modifier. The facility reports off-campus provider-based departments; their lines must carry PO (excepted) or PN (non-excepted), which changes the payment rate.`,
        severity: "medium", category: "PBD Location Modifiers",
        recommendation: "If this line is used by an off-campus provider-based department, hardcode PO (excepted) or PN (non-excepted) on that department's line, or build a separate line for it. On-campus clinic lines need no change.",
      });
    }
  }

  // #46 blood products: a full-service CDM with no blood product, blood revenue code or transfusion line
  const hasBlood = items.some((i) => /^P9\d{3}$/.test(norm(i.hcpcs_cpt_code)) || /^038\d$/.test(rev4(i.revenue_code)) || norm(i.hcpcs_cpt_code) === "36430");
  if (!hasBlood) {
    out.push({
      rule_id: "BLOOD.none", charge_item_id: "",
      title: "No blood product or transfusion lines in the CDM",
      description: `None of the ${items.length.toLocaleString("en-US")} CDM lines is a blood product (P9xxx), uses a blood revenue code (038x) or charges transfusion (36430). A full-service hospital that transfuses would be expected to have them; their absence is a completeness question.`,
      severity: "medium", category: "Blood Products",
      recommendation: "Confirm whether the facility transfuses. If it does, build the blood products it issues and the transfusion charge, and check how blood is charged today.",
      payload: { basis: "A check across the whole CDM. Not tied to a single CDM line." },
    });
  }

  // #28 / #36 governance log (facts are added after the run, from the setup answers)
  out.push(governanceCarrier(items, usageByCode));
  return out;
}

// ── Governance log (#28 annual CDM review, #36 HFMA governance) ──
export const GOV_ID = "GOV.log";
function governanceCarrier(items: Item[], usageByCode: Map<string, any>): RuleResult {
  const effDates: string[] = [];
  for (const it of items) {
    const rd = it.raw_data || {};
    for (const k of Object.keys(rd)) if (/eff|effective|start/i.test(k)) { const v = String(rd[k] ?? "").trim(); if (v && !isNaN(Date.parse(v))) effDates.push(new Date(v).toISOString().slice(0, 10)); }
  }
  effDates.sort();
  const noVolume = usageByCode?.size ? items.filter((i) => !(num(usageByCode.get(String(i.procedure_number ?? "").trim())?.units) > 0)).length : null;
  const noCode = items.filter((i) => !norm(i.hcpcs_cpt_code)).length;
  return {
    rule_id: GOV_ID, charge_item_id: "",
    title: "CDM governance log",
    description: "",
    severity: "info", category: "Governance Log",
    recommendation: "Record when the CDM was last reviewed in full, who approves changes, and how new services are added; schedule the next annual review.",
    payload: {
      basis: "One governance record per engagement. Not tied to a CDM line.",
      gov: { lines: items.length, eff_lines: effDates.length, eff_first: effDates[0] || null, eff_last: effDates[effDates.length - 1] || null, no_volume: noVolume, no_code: noCode },
    },
  };
}

/** The governance log text, built from the CDM counts and the setup answers present. */
export function governanceText(gov: any, facts: SetupFacts | null | undefined): string {
  const f = facts || {};
  const has = (q: string) => { const s = String(f[q] ?? "").trim(); return s && !/^(unknown|not answered)$/i.test(s) ? s : null; };
  const parts: string[] = [];
  parts.push(`CDM: ${Number(gov?.lines || 0).toLocaleString("en-US")} lines`);
  if (gov?.no_volume != null) parts.push(`${Number(gov.no_volume).toLocaleString("en-US")} with no volume in the usage file`);
  parts.push(`${Number(gov?.no_code || 0).toLocaleString("en-US")} with no CPT/HCPCS`);
  parts.push(gov?.eff_lines ? `${gov.eff_lines} ${gov.eff_lines === 1 ? "carries" : "carry"} an effective date (${gov.eff_first} to ${gov.eff_last})` : "no line carries an effective date, so the last change date cannot be read from the file");
  const answers: string[] = [];
  const add = (q: string, what: string) => { const v = has(q); if (v) answers.push(`${what}: ${v}`); };
  add("q3", "Reporting period");
  add("q6", "Formulary source of truth");
  add("q11", "Hardcoding baseline");
  add("q10", "Cost-center routing");
  add("q13", "Medical necessity / ABN process");
  add("q14", "Price transparency posture");
  const missing = ["q3", "q6", "q11", "q13", "q14"].filter((q) => !has(q)).map((q) => q.slice(1));
  return `${parts.join("; ")}. ${answers.length ? `Setup answers on file: ${answers.join(". ")}.` : "No governance-related setup answers on file."}${missing.length ? ` Not answered: question${missing.length === 1 ? "" : "s"} ${missing.join(", ")}.` : ""} No setup question records the CDM review cadence or the approval process; ask the CDM owner when the last full review was done and who signs off changes.`;
}
