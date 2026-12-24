// ─── CDM hygiene, item-master and pricing-ladder rules ───────
// Build guide Parts 3D, 3F and 3G (Greg Brazzel's register): HY-1, HY-3, HY-5 to
// HY-10, HY-12 to HY-17, IM-1, IM-2 and CR-3. Every rule reads its thresholds from
// rule-thresholds.ts (adjustable per client) and runs on active CDM lines only.
// The rule id is the register ref itself ("HY-1"), so routing, report tabs and the
// Rule library all resolve it directly.

import { getReference, normalizeHcpcs } from "./cms-reference";
import { RADIOLOGY_LATERALITY } from "./structural-rules";
import { DEFAULT_THRESHOLDS, type RuleThresholds } from "./rule-thresholds";
import type { RuleResult } from "./cdm-reference-rules";
import { controlledSchedule } from "./controlled-substances";

export interface HygieneInputs {
  items: any[];
  usageByCode?: Map<string, any>;
  formularyByCode?: Map<string, any>;
  itemMaster?: any[];
  glDepartments?: any[] | null;
  peerRows?: any[];
}
export interface HygieneOpts { thresholds?: RuleThresholds; extractDate?: Date }

const num = (v: any) => { const n = parseFloat(String(v ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) ? n : 0; };
const str = (v: any) => String(v ?? "").trim();
const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const codeOf = (it: any) => str(it.procedure_number);
const label = (it: any) => `"${str(it.charge_description) || "(no description)"}" (${codeOf(it) || "no charge code"})`;
const isActive = (it: any) => it.is_active !== false;
const mods = (it: any) => [it.modifier_1, it.modifier_2, it.modifier_3, it.modifier_4].map((m) => str(m).toUpperCase()).filter(Boolean);
const deptKey = (s: any) => str(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Revenue code as written (not padded): "0450", "450" (a dropped leading zero is accepted), else null. */
function revDigits(raw: any): string | null {
  const r = str(raw).replace(/\.0+$/, "");
  if (/^\d{4}$/.test(r)) return r;
  if (/^\d{3}$/.test(r)) return "0" + r;
  return null;
}
const revGroup = (rev: string | null) => (rev ? rev.slice(0, 3) : "");

// ── HY-3 fences: CPT/HCPCS families and the revenue-code groups they belong under ──
const PHARM = /^0(25|63)\d$/, SUPPLY = /^0(27|62)\d$/, LABREV = /^03[01]\d$/, THERAPY = /^04[234]\d$/, ED = /^045\d$/;
const TIMED_OR_THERAPY = (h: string) => /^97(0\d\d|1\d\d|5\d\d|76\d)$/.test(h) && !/^9760[5-8]$/.test(h); // PT/OT/SLP 97xxx (not NPWT 97605-97608)
const isLabCpt = (h: string) => /^8\d{4}$/.test(h) && !/^80(?:3|30)/.test(h.slice(0, 3)) || /^G04(?:7|8)\d$/.test(h);
const isRadCpt = (h: string) => /^7\d{4}$/.test(h);
const isDrugHcpcs = (h: string) => /^J\d{4}$/.test(h) && !/^J7(?:[0-3]\d\d)$/.test(h) === false ? /^J/.test(h) : /^J/.test(h);
const ECG = new Set(["93000", "93005", "93010", "93040", "93041", "93042"]);

/** The revenue-code family a code should sit under, when the line's code is clearly in the wrong one. */
function revFence(h: string, rev: string): { expected: string; why: string } | null {
  if (!rev) return null;
  if (TIMED_OR_THERAPY(h) && !THERAPY.test(rev)) return { expected: "042X (PT), 043X (OT) or 044X (SLP)", why: `therapy code under revenue code ${rev}` };
  if (isLabCpt(h) && (PHARM.test(rev) || SUPPLY.test(rev))) return { expected: "030X / 031X (laboratory)", why: `laboratory code under ${PHARM.test(rev) ? "a pharmacy" : "a supply"} revenue code (${rev})` };
  if (isRadCpt(h) && (PHARM.test(rev) || SUPPLY.test(rev))) return { expected: "032X to 035X, 040X or 061X (imaging)", why: `imaging code under ${PHARM.test(rev) ? "a pharmacy" : "a supply"} revenue code (${rev})` };
  if (/^J\d{4}$/.test(h) && !PHARM.test(rev) && !/^0(26|33|34|50|51|76)\d$/.test(rev)) return { expected: "0636 (drugs requiring detailed coding) or 025X", why: `drug code under a non-drug revenue code (${rev})` };
  if (ECG.has(h) && ED.test(rev)) return { expected: "073X (EKG/ECG)", why: `ECG code under the emergency room revenue code (${rev})` };
  return null;
}

// ── HY-5: unlisted CPT and miscellaneous HCPCS ──
const MISC_HCPCS = new Set(["J3490", "J3590", "J9999", "J7599", "J7699", "J7799", "J8499", "J8999", "C9399", "A9999", "A9698", "E1399", "L2999", "L3999", "L4999", "L5999", "L8699", "L8499", "Q4100"]);
function unlistedKind(h: string, desc: string): string | null {
  if (MISC_HCPCS.has(h)) return "miscellaneous HCPCS code";
  if (/^\d{4}9$/.test(h) && /unlist/i.test(desc)) return "unlisted CPT code";
  if (/unlisted|unclassified|not otherwise (classified|specified)|\bnoc\b/i.test(desc) && /^([A-Z]\d{4}|\d{5})$/.test(h)) return /^\d/.test(h) ? "unlisted CPT code" : "miscellaneous HCPCS code";
  return null;
}

// ── HY-4: a description made only of generic words ("OR misc", "Misc supply") ──
const GENERIC_WORDS = new Set(["or", "misc", "misc.", "miscellaneous", "other", "others", "supply", "supplies", "sup", "charge", "charges", "fee", "fees", "item", "items", "general", "gen", "sundry", "sundries", "service", "services", "svc", "svcs", "unlisted", "various", "chg", "chgs", "dept", "department", "-", "&", "/"]);
export function isGenericDescription(desc: string): boolean {
  const words = String(desc || "").toLowerCase().replace(/[(),]/g, " ").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 4 && words.every((w) => GENERIC_WORDS.has(w)) && words.some((w) => /^misc|^other|^supp|^sundr|^unlisted|^various|^general/.test(w));
}
/** An operating room / surgery line (revenue code 036X or 049X, or a surgery / OR department). */
const isOrLine = (it: any, rev: string) => /^0(36|49)\d$/.test(rev) || /\b(surg|surgery|surgical|o\.?r\.?|operating)\b/i.test(str(it.department ?? it.raw_data?.["Department"]));

// ── HY-10: primary/initial codes and the add-on/subsequent code that should sit beside them ──
const CODE_FAMILIES: [string, string, string][] = [
  ["11102", "11103", "tangential biopsy"], ["11104", "11105", "punch biopsy"], ["11106", "11107", "incisional biopsy"],
  ["11042", "11045", "debridement, subcutaneous"], ["11043", "11046", "debridement, muscle/fascia"], ["11044", "11047", "debridement, bone"],
  ["97597", "97598", "selective debridement"], ["99291", "99292", "critical care"],
  ["15271", "15272", "skin substitute, trunk/arms/legs"], ["15275", "15276", "skin substitute, face/hands/feet"],
  ["64490", "64491", "facet joint injection, cervical/thoracic"], ["64493", "64494", "facet joint injection, lumbar/sacral"],
  ["36475", "36476", "endovenous RF ablation"], ["36478", "36479", "endovenous laser ablation"],
  ["22551", "22552", "anterior cervical fusion"], ["63047", "63048", "lumbar laminectomy"], ["77001", "77001", ""],
];

// ── HY-14: E/M families that must be priced in ascending order ──
const EM_FAMILIES: { name: string; codes: string[] }[] = [
  { name: "ED visits", codes: ["99281", "99282", "99283", "99284", "99285"] },
  { name: "clinic new patient visits", codes: ["99202", "99203", "99204", "99205"] },
  { name: "clinic established patient visits", codes: ["99211", "99212", "99213", "99214", "99215"] },
];

/** HCPCS billing units the reference does not carry (supplies and dressings). */
const HCPCS_UNIT: Record<string, { amt: number; unit: string }> = {
  A6010: { amt: 1, unit: "g" }, A6011: { amt: 1, unit: "g" }, A6248: { amt: 1, unit: "oz" }, A6261: { amt: 1, unit: "oz" },
};

function dateOf(v: any): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s.length === 8 && /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s);
  return isNaN(+d) ? null : d;
}
/** Amount and unit from text like "4 mg", "0.1 MG", "5 g", "per 10 mg". */
function doseOf(text: string): { amt: number; unit: string } | null {
  const m = /(\d+(?:\.\d+)?)\s*(mcg|mg|gm|g|ml|units?|sq ?cm|cm2|oz)\b/i.exec(text || "");
  if (!m) return null;
  let unit = m[2].toLowerCase().replace(/^gm$/, "g").replace(/^units?$/, "unit").replace(/^(sq ?cm|cm2)$/, "sqcm");
  let amt = Number(m[1]);
  if (unit === "mcg") { unit = "mg"; amt /= 1000; }
  return { amt, unit };
}

export function runHygieneRules(inp: HygieneInputs, opts: HygieneOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const items = (inp.items || []).filter(isActive);
  const usage = inp.usageByCode || new Map();
  const unitsOf = (it: any) => num(usage.get(codeOf(it))?.units);
  const hasRu = usage.size > 0;
  const out: RuleResult[] = [];
  const push = (r: Omit<RuleResult, "charge_item_id"> & { charge_item_id?: string }) => out.push({ charge_item_id: "", ...r } as RuleResult);

  // Codes and lines on the CDM, for the family / missing-code checks.
  const byHcpcs = new Map<string, any[]>();
  for (const it of items) { const h = normalizeHcpcs(it.hcpcs_cpt_code); if (h) byHcpcs.set(h, [...(byHcpcs.get(h) || []), it]); }

  for (const it of items) {
    const h = normalizeHcpcs(it.hcpcs_cpt_code);
    const rawRev = str(it.revenue_code);
    const rev = revDigits(rawRev);
    const price = num(it.gross_charge);
    const ref = h ? getReference(h) : null;
    const si = str(ref?.si).toUpperCase();

    // HY-1: missing or malformed revenue code.
    {
      let why = "";
      if (!rawRev) why = "the revenue code is blank";
      else if (!/^\d+$/.test(rawRev.replace(/\.0+$/, ""))) why = `revenue code "${rawRev}" is not numeric`;
      else if (!rev) why = `revenue code "${rawRev}" has ${rawRev.replace(/\.0+$/, "").length} digits, not 4`;
      else if (Number(rev) < 1 || Number(rev) > 999) why = `revenue code ${rev} is not in the revenue code list (0001 to 0999)`;
      const exemptNoUse = price <= 0 && unitsOf(it) <= 0;
      if (why && !exemptNoUse) push({
        rule_id: "HY-1", charge_item_id: it.id,
        title: `Missing or malformed revenue code - ${codeOf(it)}`,
        description: `${label(it)}: ${why}. A line without a valid revenue code cannot be placed on a claim.${hasRu ? ` R&U: ${unitsOf(it).toLocaleString("en-US")} units in the period.` : ""}`,
        severity: "high", category: "Missing Revenue Code",
        recommendation: "Assign the correct four-digit revenue code for the service, or inactivate the line if it is not billed.",
      });
    }

    // HY-3: revenue code does not fit the CPT/HCPCS family.
    if (h && rev) {
      const f = revFence(h, rev);
      if (f) push({
        rule_id: "HY-3", charge_item_id: it.id,
        title: `Revenue code ${rev} does not fit ${h} - ${codeOf(it)}`,
        description: `${label(it)} carries ${h} with revenue code ${rev}: ${f.why}. Expected revenue code: ${f.expected}.`,
        severity: "medium", category: "Revenue Code vs CPT",
        recommendation: `Move the line to revenue code ${f.expected}, unless the department-to-CPT mapping documents this placement.`,
      });
    }

    // HY-4 / HY-5 on OR lines: ranked by annual billed charges from the R&U; at or above the priority
    // cutoff (Client settings, default $5,000) a line is high priority; under it, it stays listed as lower priority.
    const orPri = () => {
      if (!isOrLine(it, rev || "")) return null;
      const gross = num(usage.get(codeOf(it))?.gross);
      const high = gross >= th.miscPriorityCharges;
      return { priority: high ? "high" : "lower", annual_billed: hasRu ? gross : null, cutoff: th.miscPriorityCharges,
        note: hasRu ? ` Annual billed charges (R&U): $${Math.round(gross).toLocaleString("en-US")}; ${high ? "at or above" : "under"} the $${th.miscPriorityCharges.toLocaleString("en-US")} priority cutoff (${high ? "high priority" : "lower priority"}).` : " No R&U loaded, so the line is not ranked by billed charges." };
    };
    // The specific code that probably fits: another active CDM line with the same description and a specific code.
    const specificFor = () => {
      const d = str(it.charge_description).toLowerCase();
      const o = d ? items.find((x: any) => x.id !== it.id && str(x.charge_description).toLowerCase() === d && normalizeHcpcs(x.hcpcs_cpt_code) && !unlistedKind(normalizeHcpcs(x.hcpcs_cpt_code), "")) : null;
      return o ? normalizeHcpcs(o.hcpcs_cpt_code) : null;
    };
    // HY-4: generic wording the structural check (exact "misc", "supply", ...) does not catch.
    if (isGenericDescription(str(it.charge_description)) && !["misc", "other", "supply", "charge", "fee", "item"].includes(str(it.charge_description).toLowerCase())) {
      const pri = orPri();
      push({
        rule_id: "HY4.generic", charge_item_id: it.id,
        title: `Generic charge description "${str(it.charge_description)}"${pri?.priority === "lower" ? " (lower priority)" : ""} - ${codeOf(it)}`,
        description: `${label(it)}: the description is generic wording that does not say what the service or supply is, so it cannot be priced, coded or reviewed.${pri?.note || ""}`,
        severity: pri?.priority === "lower" ? "low" : "medium", category: "Description Quality",
        recommendation: "Rename the line to the specific service or supply (and assign the specific code), or inactivate it and route the charges to specific lines.",
        payload: pri ? { or_priority: pri } : undefined,
      });
    }

    // HY-5: unlisted CPT or miscellaneous HCPCS.
    if (h) {
      const kind = unlistedKind(h, str(ref?.short_desc));
      const pri = kind ? orPri() : null;
      const fit = kind ? specificFor() : null;
      if (kind) push({
        rule_id: "HY-5", charge_item_id: it.id,
        title: `${kind === "unlisted CPT code" ? "Unlisted CPT" : "Miscellaneous HCPCS"} ${h}${pri?.priority === "lower" ? " (lower priority)" : ""} - ${codeOf(it)}`,
        description: `${label(it)} carries ${kind} ${h}. These codes pay by manual review and need documentation with the claim; a specific code often fits.${fit ? ` The CDM already carries ${fit} for the same description, which probably fits.` : ""}${/^J/.test(h) && !str(it.ndc_code) ? " The drug line has no NDC, which a miscellaneous J-code needs on the claim (rule #30)." : ""}${pri?.note || ""}`,
        severity: pri?.priority === "lower" ? "low" : "medium", category: "Unlisted Codes",
        recommendation: fit ? `Move the charge to ${fit} if it describes the service; keep the unlisted code only when it does not, with documentation attached to the claim.` : "Have coding review whether a specific CPT/HCPCS describes the service; keep the unlisted code only when none does, with documentation attached to the claim.",
        payload: pri || fit ? { or_priority: pri || undefined, suggested_code: fit || undefined } : undefined,
      });
    }

    // HY-6: L-code orthotic/prosthetic with SI not Y or E should be on revenue code 0274.
    if (h && /^L\d{4}$/.test(h) && si && !/^(Y|E\d?)$/.test(si) && rev !== "0274") push({
      rule_id: "HY-6", charge_item_id: it.id,
      title: `L-code ${h} (SI ${si}) not on revenue code 0274 - ${codeOf(it)}`,
      description: `${label(it)} is an orthotic/prosthetic L-code with status indicator ${si} on revenue code ${rev || "(blank)"}. L-codes whose status indicator is not Y or E are paid on the fee schedule under revenue code 0274.`,
      severity: "medium", category: "DME Implant Blood Rev",
      recommendation: "Move the line to revenue code 0274 (prosthetic/orthotic devices).",
    });

    // HY-12: drug price against the Medicare ASP payment limit.
    if (h && /^[JQ]\d{4}$/.test(h) && num(ref?.asp) > 0 && price > 0) {
      const mult = num(it.units_billed) || 1;
      const limit = num(ref!.asp) * mult;
      if (price < limit * th.aspFloorFactor) push({
        rule_id: "HY-12", charge_item_id: it.id,
        title: `Drug priced below the Medicare ASP payment limit - ${codeOf(it)}`,
        description: `${label(it)} (${h}) is priced at ${money(price)} for ${mult} billing unit${mult === 1 ? "" : "s"}; the Medicare ASP payment limit for that is ${money(limit)} (${money(num(ref!.asp))} per unit). Medicare pays the lower of the charge and the limit, so the price caps payment.`,
        severity: "medium", category: "Drug Price vs ASP",
        financial_impact: Math.round((limit - price) * Math.max(1, unitsOf(it) / mult) * 100) / 100 || undefined,
        recommendation: "Raise the drug's price to at least the ASP payment limit for the billed units.",
      });
      else if (th.aspUpperBand && price > limit * th.aspUpperBand) push({
        rule_id: "HY-12", charge_item_id: it.id,
        title: `Drug priced far above the Medicare ASP payment limit - ${codeOf(it)}`,
        description: `${label(it)} (${h}) is priced at ${money(price)}, ${(price / limit).toFixed(1)} times the ASP payment limit of ${money(limit)} for the billed units (review band: ${th.aspUpperBand}x).`,
        severity: "low", category: "Drug Price vs ASP",
        recommendation: "Review the markup against the pharmacy pricing policy.",
      });
    }

    // HY-8: billing-unit multiplier against the dose in the description and the HCPCS unit.
    if (h && /^[JA]\d{4}$/.test(h)) {
      const unit = HCPCS_UNIT[h] || doseOf(str(ref?.dosage) || str(ref?.short_desc));
      // Only a line that names its package size ("4 mg vial", "5 g tube") is tested; "per 1 mg" lines are priced per unit.
      const desc = str(it.charge_description);
      const dose = /\bper\s+\d/i.test(desc.replace(/\(.*?\)/g, "")) ? null : doseOf(desc.replace(/\(.*?\)/g, ""));
      const mult = num(it.units_billed) || 1;
      if (unit && dose && unit.unit === dose.unit && unit.amt > 0) {
        const expected = Math.round((dose.amt / unit.amt) * 1000) / 1000;
        const cs = controlledSchedule(str(inp.formularyByCode?.get(codeOf(it))?.drug_name), str(it.charge_description), str(ref?.short_desc));
        if (expected >= 1 && Math.abs(expected - mult) > 0.01) push({
          rule_id: "HY-8", charge_item_id: it.id,
          title: `${cs ? `Controlled drug (Schedule ${cs}): ` : ""}Billing multiplier ${mult} does not match the dose - ${codeOf(it)}`,
          description: `${label(it)}: the HCPCS ${h} unit is ${unit.amt} ${unit.unit} and the line is ${dose.amt} ${dose.unit}, so each charge is ${expected} billing unit${expected === 1 ? "" : "s"}. The line carries a multiplier of ${mult}.${cs ? ` The drug is a DEA Schedule ${cs} controlled substance, so this unit error is ranked first for pharmacy.` : ""}`,
          severity: cs ? "high" : "medium", category: "Unit Multiplier",
          ...(cs ? { payload: { controlled_schedule: cs } } : {}),
          recommendation: `Set the billing multiplier to ${expected} so the claim reports the units given.`,
        });
      }
    }
  }

  // HY-7: laterality codes should have RT, LT and 50 lines.
  for (const [h, lines] of byHcpcs) {
    if (!RADIOLOGY_LATERALITY[h]?.lateralityReq) continue;
    const have = new Set<string>();
    for (const it of lines) for (const m of mods(it)) if (m === "RT" || m === "LT" || m === "50") have.add(m);
    if (!have.size) continue;
    const missing = ["RT", "LT", "50"].filter((m) => !have.has(m));
    if (!missing.length) continue;
    const rep = lines.find((l) => mods(l).some((m) => have.has(m))) || lines[0];
    push({
      rule_id: "HY-7", charge_item_id: rep.id,
      title: `Laterality lines incomplete for ${h}: ${missing.join(", ")} missing`,
      description: `${h} (${RADIOLOGY_LATERALITY[h].desc.trim()}) has CDM lines with ${[...have].join(", ")} but none with ${missing.join(" or ")}. A code that takes laterality should have RT, LT and 50 (bilateral) lines.`,
      severity: "medium", category: "Laterality Consistency",
      recommendation: `Add the ${missing.join(" and ")} line${missing.length === 1 ? "" : "s"} for ${h}.`,
    });
  }

  // HY-9: dormant (no volume) and low volume against the department median of similar lines.
  if (hasRu) {
    // "Similar lines": the same department and revenue-code group (devices on 0278 are compared with devices).
    // Price tier (order of magnitude) keeps a $28,000 device from being compared with $20 supplies.
    const tier = (it: any) => { const p = num(it.gross_charge); return p > 0 ? Math.floor(Math.log10(p)) : -1; };
    const simKey = (it: any) => `${deptKey(it.department)}|${revGroup(revDigits(it.revenue_code))}|${tier(it)}`;
    const byDept = new Map<string, number[]>();
    for (const it of items) { const u = unitsOf(it); if (u > 0) byDept.set(simKey(it), [...(byDept.get(simKey(it)) || []), u]); }
    const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
    const med = new Map([...byDept].map(([d, a]) => [d, median(a)]));
    const since = opts.extractDate ? new Date(+opts.extractDate - 365 * 86400000) : null;
    for (const it of items) {
      const price = num(it.gross_charge);
      if (price <= 0) continue;
      // Accommodation (room and board, 010X-021X) is billed on inpatient claims, not in the outpatient R&U.
      const rg = revGroup(revDigits(it.revenue_code));
      if (/^0(0|1|20|21)/.test(rg)) continue;
      const raw = it.raw_data && typeof it.raw_data === "object" ? it.raw_data : {};
      const effKey = Object.keys(raw).find((k) => /effective/i.test(k));
      const eff = dateOf(it.effective_date ?? (effKey ? raw[effKey] : null));
      if (since && eff && eff > since) continue; // added within the review period
      const u = unitsOf(it);
      const m = med.get(simKey(it)) || 0;
      if (u <= 0) push({
        rule_id: "HY-9", charge_item_id: it.id,
        title: `Dormant line: active and priced, no volume - ${codeOf(it)}`,
        description: `${label(it)} is active and priced at ${money(price)} but has no volume in the R&U period.`,
        severity: "low", category: "Dormant Low Volume",
        recommendation: "Confirm whether the service is still offered; inactivate the line if not, or find out why it is not being charged.",
      });
      else if (m > 0 && u < m * th.lowVolumeShare) push({
        rule_id: "HY-9", charge_item_id: it.id,
        title: `Low volume: ${u.toLocaleString("en-US")} unit${u === 1 ? "" : "s"} against a department median of ${m.toLocaleString("en-US")} - ${codeOf(it)}`,
        description: `${label(it)} had ${u.toLocaleString("en-US")} unit${u === 1 ? "" : "s"} in the period. Similar lines in ${str(it.department) || "the department"} have a median of ${m.toLocaleString("en-US")}; below ${Math.round(th.lowVolumeShare * 100)}% of that is low.`,
        severity: "low", category: "Dormant Low Volume",
        recommendation: "Check whether the service is under-charged (a missed charge) or rarely performed.",
      });
    }
  }

  // HY-10: primary code present with its add-on missing in the same department.
  {
    const inDept = new Map<string, Set<string>>();
    for (const it of items) { const h = normalizeHcpcs(it.hcpcs_cpt_code); if (h) { const k = deptKey(it.department); (inDept.get(k) || inDept.set(k, new Set()).get(k)!).add(h); } }
    for (const it of items) {
      const h = normalizeHcpcs(it.hcpcs_cpt_code);
      const fam = CODE_FAMILIES.find(([p, a]) => p === h && a !== p);
      if (!fam) continue;
      const codes = inDept.get(deptKey(it.department)) || new Set();
      if (codes.has(fam[1])) continue;
      push({
        rule_id: "HY-10", charge_item_id: it.id,
        title: `${fam[0]} present without its add-on ${fam[1]} - ${codeOf(it)}`,
        description: `${label(it)} carries the primary code ${fam[0]} (${fam[2]}), but ${str(it.department) || "the department"} has no line for the add-on code ${fam[1]}. Additional lesions or time cannot be charged without it.`,
        severity: "medium", category: "Code Family Gaps",
        recommendation: `Add a CDM line for ${fam[1]} in ${str(it.department) || "the department"} if the service is performed. Review prompt only.`,
      });
    }
  }

  // HY-13: charge against the peer average for the same HCPCS.
  if ((inp.peerRows || []).length) {
    const peer = new Map<string, number[]>();
    for (const p of inp.peerRows!) { const h = normalizeHcpcs(p.hcpcs); const g = num(p.gross_charge); if (h && g > 0) peer.set(h, [...(peer.get(h) || []), g]); }
    for (const it of items) {
      const h = normalizeHcpcs(it.hcpcs_cpt_code); const price = num(it.gross_charge);
      const ps = h ? peer.get(h) : null;
      if (!ps?.length || price <= 0 || mods(it).length) continue;
      const avg = ps.reduce((a, b) => a + b, 0) / ps.length;
      const diff = price / avg - 1;
      if (Math.abs(diff) <= th.peerFlagBand) continue;
      push({
        rule_id: "HY-13", charge_item_id: it.id,
        title: `Priced ${Math.round(Math.abs(diff) * 100)}% ${diff > 0 ? "above" : "below"} the peer average - ${codeOf(it)}`,
        description: `${label(it)} is priced at ${money(price)}; the peer average for ${h} is ${money(avg)} across ${ps.length} peer price${ps.length === 1 ? "" : "s"} (flag band ${Math.round(th.peerFlagBand * 100)}%).`,
        severity: "medium", category: "Peer Price Compare",
        recommendation: diff > 0 ? "Review the price against the market; a charge far above peers draws price-transparency attention." : "Review the price; a charge far below peers can cap payment under percent-of-charge contracts.",
      });
    }
  }

  // HY-14: E/M price ladder by department and revenue code.
  {
    const groups = new Map<string, any[]>();
    for (const it of items) {
      const h = normalizeHcpcs(it.hcpcs_cpt_code);
      if (!EM_FAMILIES.some((f) => f.codes.includes(h)) || mods(it).length) continue;
      const k = `${deptKey(it.department)}|${revDigits(it.revenue_code) || ""}`;
      groups.set(k, [...(groups.get(k) || []), it]);
    }
    for (const lines of groups.values()) for (const fam of EM_FAMILIES) {
      const at = fam.codes.map((c) => lines.find((l) => normalizeHcpcs(l.hcpcs_cpt_code) === c) || null);
      for (let i = 1; i < at.length; i++) {
        const lo = at[i - 1], hi = at[i];
        if (!lo || !hi) continue;
        const pl = num(lo.gross_charge), ph = num(hi.gross_charge);
        if (pl > 0 && ph > 0 && ph <= pl) push({
          rule_id: "HY-14", charge_item_id: hi.id,
          title: `E/M price ladder break: ${fam.codes[i]} (${money(ph)}) not above ${fam.codes[i - 1]} (${money(pl)}) - ${codeOf(hi)}`,
          description: `In ${str(hi.department) || "this department"} (revenue code ${revDigits(hi.revenue_code) || "blank"}), ${fam.name}: ${fam.codes[i]} is priced at ${money(ph)}, ${ph === pl ? "the same as" : `${money(pl - ph)} below`} ${fam.codes[i - 1]} at ${money(pl)}. Each higher level should be priced above the level below it.`,
          severity: "medium", category: "E/M Price Ladder",
          recommendation: `Reprice ${fam.codes[i]} above ${fam.codes[i - 1]} so the ladder rises with the level of service.`,
        });
      }
    }
  }

  // HY-15: code terminating within the window after the extract date.
  if (opts.extractDate) {
    const end = new Date(+opts.extractDate + th.terminatingWindowDays * 86400000);
    for (const it of items) {
      const h = normalizeHcpcs(it.hcpcs_cpt_code);
      const term = h ? dateOf((getReference(h) as any)?.term_date) : null;
      if (!term || term <= opts.extractDate || term > end) continue;
      const days = Math.round((+term - +opts.extractDate) / 86400000);
      push({
        rule_id: "HY-15", charge_item_id: it.id,
        title: `${h} terminates ${term.toISOString().slice(0, 10)} (${days} days) - ${codeOf(it)}`,
        description: `${label(it)} carries ${h}, which terminates in the HCPCS file on ${term.toISOString().slice(0, 10)}, ${days} days after the extract date. Claims after that date will deny.`,
        severity: "high", category: "Codes Terminating Soon",
        recommendation: `Build the replacement code (or inactivate the line) before ${term.toISOString().slice(0, 10)}.`,
      });
    }
  }

  // HY-16 / HY-17: charge-code prefix against the GL / cost-center file.
  const gl = (inp.glDepartments || []).filter((g) => str(g.charge_prefix));
  if (gl.length) {
    const len = th.chargePrefixLength;
    // One prefix can have several GL rows (one per CDM department billed under it).
    const byPrefix = new Map<string, any>();
    const deptsOf = new Map<string, Set<string>>();
    for (const g of gl) {
      const p = str(g.charge_prefix).slice(0, len);
      if (!byPrefix.has(p) || (!str(byPrefix.get(p).cdm_department) && str(g.cdm_department))) byPrefix.set(p, g);
      if (str(g.cdm_department)) (deptsOf.get(p) || deptsOf.set(p, new Set()).get(p)!).add(deptKey(g.cdm_department));
    }
    // The prefix convention is a client setting (questionnaire). When most lines' prefixes have no GL row,
    // the convention does not fit this CDM, so the test is not run rather than flagging every line.
    const coded = items.filter((it) => codeOf(it).length > len);
    const matched = coded.filter((it) => byPrefix.has(codeOf(it).slice(0, len))).length;
    const conventionFits = coded.length > 0 && matched / coded.length >= 0.6;
    for (const it of conventionFits ? coded : []) {
      const code = codeOf(it);
      const prefix = code.slice(0, len);
      const g = byPrefix.get(prefix);
      if (!g) push({
        rule_id: "HY-16", charge_item_id: it.id,
        title: `Charge code prefix ${prefix} has no GL / cost-center row - ${code}`,
        description: `${label(it)} is in ${str(it.department) || "an unnamed department"}, but its charge-code prefix ${prefix} has no row in the GL and cost-center file. Revenue and cost for the line cannot post to a cost center, which distorts the cost report.`,
        severity: "medium", category: "No GL Mapping",
        recommendation: `Add a GL / cost-center row for prefix ${prefix}, or move the line to a charge code under a mapped prefix.`,
      });
      else {
        const glDept = str(g.cdm_department);
        const allowed = deptsOf.get(prefix);
        if (glDept && allowed?.size && str(it.department) && !allowed.has(deptKey(it.department))) push({
          rule_id: "HY-17", charge_item_id: it.id,
          title: `Prefix ${prefix} belongs to ${glDept}; the line is in ${str(it.department)} - ${code}`,
          description: `${label(it)} is in ${str(it.department)}, but the GL file assigns charge-code prefix ${prefix} to ${glDept}${str(g.department_name) ? ` (${str(g.department_name)})` : ""}. Revenue for the line posts to the wrong department.`,
          severity: "medium", category: "Prefix vs Department",
          recommendation: `Move the line to a charge code under ${str(it.department)}'s prefix, or correct the department on the line.`,
        });
      }
    }
  }

  // IM-1 / IM-2: item master against the CDM.
  const im = (inp.itemMaster || []).filter((r) => r.is_active !== false);
  if (im.length) {
    const byCode = new Map(items.map((i) => [codeOf(i), i]));
    for (const r of im) {
      const cc = str(r.charge_code), h = normalizeHcpcs(r.hcpcs);
      // The item's own charge code must exist in the CDM; a CDM line elsewhere with the same HCPCS does not charge this item.
      const ccMissing = !!cc && !byCode.get(cc);
      const sameCode = h ? byHcpcs.get(h)?.[0] : null;
      const line = (cc && byCode.get(cc)) || (!cc && sameCode) || null;
      const chargeable = !!h || r.is_device === true;
      if (ccMissing && chargeable) push({
        rule_id: "IM-1", charge_item_id: "",
        title: `Item master charge code ${cc} is not in the CDM: ${str(r.description) || str(r.item_number)}${h ? ` (${h})` : ""}`,
        description: `Item master ${str(r.item_number)} ("${str(r.description)}"${h ? `, ${h}` : ""}) links to charge code ${cc}, which is not on the CDM.${sameCode ? ` The CDM carries ${h} on another line (${codeOf(sameCode)}), so the item's usage posts nowhere or to the wrong line.` : " Each use goes uncharged."}`,
        severity: "high", category: "Items Missing from CDM",
        recommendation: `Build CDM line ${cc} (or repoint the item to the correct existing charge code).`,
        payload: { charge_code: cc, hcpcs: h || null },
      });
      if (ccMissing && chargeable && r.is_device === true) push({
        rule_id: "IM.device_missing", charge_item_id: "",
        title: `Device in the item master with no CDM line: ${str(r.description) || str(r.item_number)}${h ? ` (${h})` : ""}`,
        description: `Device ${str(r.item_number)} ("${str(r.description)}") is stocked and links to charge code ${cc}, which is not on the CDM, so the device is never charged with the procedure that uses it.`,
        severity: "high", category: "Device Companions",
        recommendation: `Build CDM line ${cc} for the device with its HCPCS and revenue code.`,
        payload: { charge_code: cc, hcpcs: h || null },
      });
      if (!cc && !line && chargeable) push({
        rule_id: "IM-1", charge_item_id: "",
        title: `Stocked item with no CDM line: ${str(r.description) || str(r.item_number)}${h ? ` (${h})` : ""}`,
        description: `Item master ${str(r.item_number)} ("${str(r.description)}"${h ? `, ${h}` : ""}${cc ? `, charge code ${cc}` : ""}) is stocked and separately reportable, but no active CDM line matches it by charge code, HCPCS or item number. Each use goes uncharged.`,
        severity: "high", category: "Items Missing from CDM",
        recommendation: "Build a CDM line for the item (with its HCPCS and revenue code) or mark it non-chargeable in the item master.",
      });
      const cost = num(r.unit_cost);
      if (line && cost > 0) {
        const price = num(line.gross_charge);
        if (price > 0 && price <= cost) push({
          rule_id: "IM-2", charge_item_id: line.id,
          title: `CDM price ${price === cost ? "equals" : "is below"} item cost - ${codeOf(line)}`,
          description: `${label(line)} is priced at ${money(price)}; item master ${str(r.item_number)} costs ${money(cost)} per unit${price < cost ? `, ${money(cost - price)} more than the charge` : ""}.`,
          severity: "high", category: "Item Cost vs Price",
          financial_impact: price < cost ? Math.round((cost - price) * Math.max(1, unitsOf(line)) * 100) / 100 : undefined,
          recommendation: "Reprice the line above its cost under the supply pricing policy.",
        });
      }
    }
  }

  // CR-3: drug price at or below the package acquisition cost.
  for (const [cc, f] of inp.formularyByCode || new Map()) {
    const cost = num(f.acq_cost_pkg);
    if (!(cost > 0)) continue;
    const line = items.find((i) => codeOf(i) === str(cc));
    if (!line) continue;
    const price = num(line.gross_charge);
    if (price > 0 && price <= cost) push({
      rule_id: "CR-3", charge_item_id: line.id,
      title: `Drug priced ${price === cost ? "at" : "below"} its acquisition cost - ${codeOf(line)}`,
      description: `${label(line)} is priced at ${money(price)}; the formulary acquisition cost for the package is ${money(cost)}${str(f.drug_name) ? ` (${str(f.drug_name)})` : ""}.`,
      severity: "high", category: "Drug Price Below Cost",
      financial_impact: price < cost ? Math.round((cost - price) * Math.max(1, unitsOf(line)) * 100) / 100 : undefined,
      recommendation: "Reprice the drug above its acquisition cost under the pharmacy pricing policy.",
    });
  }

  // #11 (Greg) pharmacy unit of measure: the billing multiplier should be the package amount over the HCPCS unit.
  for (const [cc, f] of inp.formularyByCode || new Map()) {
    const line = items.find((i) => codeOf(i) === str(cc));
    if (!line) continue;
    const h = normalizeHcpcs(line.hcpcs_cpt_code || f.hcpcs);
    if (!/^[JQ]\d{4}$/.test(h)) continue;
    const ref = getReference(h);
    const unit = HCPCS_UNIT[h] || doseOf(str(ref?.dosage)) || doseOf(str(ref?.short_desc));
    const pkgAmt = num(f.pkg_amt);
    const pkgUnit = doseOf(`${pkgAmt} ${str(f.pkg_unit)}`);
    if (!unit || !(pkgAmt > 0) || !pkgUnit || pkgUnit.unit !== unit.unit || !(unit.amt > 0)) continue;
    const expected = Math.round((pkgUnit.amt / unit.amt) * 1000) / 1000;
    const mult = num(line.units_billed) || 1;
    if (Math.abs(mult - expected) <= expected * 0.05) continue;
    const cs = controlledSchedule(str(f.drug_name), str(line.charge_description), str(ref?.short_desc));
    push({
      rule_id: "UOM.pkg", charge_item_id: line.id,
      ...(cs ? { payload: { controlled_schedule: cs } } : {}),
      title: `${cs ? `Controlled drug (Schedule ${cs}): ` : ""}Billing multiplier ${mult} does not match the package (${expected} HCPCS units) - ${codeOf(line)}`,
      description: `${label(line)}: the formulary package is ${pkgAmt} ${str(f.pkg_unit).toLowerCase()} (${str(f.drug_name) || "formulary item"}) and the HCPCS ${h} unit is ${unit.amt} ${unit.unit}, so one package is ${expected} billing unit${expected === 1 ? "" : "s"}. The CDM multiplier is ${mult}.`,
      severity: "high", category: "Pharmacy UOM",
      recommendation: `Set the multiplier to ${expected} (or charge per HCPCS unit with the dose entered at administration), so the units on the claim match the dose given.`,
    });
  }

  // HY-11: stale pricing and missing price dates. Needs a price-update date field in the CDM extract
  // (an effective date is not a price date). With no such field the rule is blocked with the reason.
  {
    const PRICE_DATE = /(price|pricing|rate)[ _-]*(update|updated|change|changed|review|reviewed|last)?[ _-]*(date|dt)|last[ _-]*price[ _-]*(change|update|date)/i;
    const keys = new Set<string>();
    for (const it of items) for (const k of Object.keys(it.raw_data || {})) if (PRICE_DATE.test(k) && !/effective/i.test(k)) keys.add(k);
    const key = [...keys][0];
    if (!key) {
      out.push({ rule_id: "BLOCK.HY-11", charge_item_id: "", title: "", description: "", severity: "info", category: "", recommendation: "",
        payload: { block: { rule: "HY-11", what: "Stale pricing: blocked. The CDM extract has no price-update date field (the effective date is not a price date), so stale or missing price dates cannot be tested. Ask for the last price change date on each line.", question_id: "", owner: "Client (CDM extract)", engine_ids: ["HY-11"] } } } as RuleResult);
    } else {
      // As-of date: the client setting when set, otherwise the run date (the effective date is never used).
      const asOf = th.priceAsOfDate ? new Date(`${th.priceAsOfDate}T00:00:00Z`) : new Date();
      const cutoff = new Date(asOf); cutoff.setUTCMonth(cutoff.getUTCMonth() - th.stalePriceMonths);
      for (const it of items) {
        if (!(num(it.gross_charge) > 0)) continue;
        const d = dateOf(it.raw_data?.[key]);
        if (d && d >= cutoff) continue;
        push({
          rule_id: "HY-11", charge_item_id: it.id,
          title: `${d ? "Stale price" : "No price date"} - ${codeOf(it)}`,
          description: `${label(it)}: ${d ? `the price was last changed ${d.toISOString().slice(0, 10)}, more than ${th.stalePriceMonths} months before ${asOf.toISOString().slice(0, 10)}` : `the last price change date ("${key}") is blank, so the price age is missing`}.`,
          severity: "low", category: "Stale Pricing",
          recommendation: "Review the price in the next pricing cycle and record the price-update date on the line.",
          payload: { price_date_field: key, threshold_months: th.stalePriceMonths },
        });
      }
    }
  }

  return out;
}
