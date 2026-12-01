// ─── Cost-center routing for dual-assigned items (setup question 10) ──────
// Some items can belong to two departments (intraocular lenses: surgery or the
// eye clinic; skin substitutes: OR or the wound care clinic). The questionnaire
// asks how the facility routes them (q10: "These route by the facility's own
// cost-center setup"). When q10 is answered and the engagement's GL / department
// list is loaded, a finding on a dual-assigned CDM line is routed to the
// department its GL entry names: the longest GL "charge prefix" that the charge
// code starts with, else the GL cost center that matches the line's revenue code
// family. Only findings whose default owner is a clinical department are moved;
// CDM structure / pricing, coding / denial and compliance findings keep their
// functional owner. Everything else keeps the default routing (greg-model
// routeFinding), and a client's own routing override for the rule family wins.
// Pure, no I/O.

import { DEPARTMENTS, familyFor, type Department, type RuleFamily } from "./greg-model";
import { isAnswered, type SetupFacts } from "./setup-questions";
import { normalizeHcpcs } from "./cms-reference";

export interface GlRow { gl_number?: string | null; department_name?: string | null; charge_prefix?: string | null; cost_center?: string | null }

const CLINICAL_FAMILIES = new Set<RuleFamily>(["pharmacy", "lab", "ed_op", "surgery", "imaging"]);

/** Dual-assigned items: intraocular lenses and skin substitutes (products and applications). */
export function isDualAssigned(hcpcs: string | null | undefined): boolean {
  const h = normalizeHcpcs(String(hcpcs ?? ""));
  if (!h) return false;
  if (["V2630", "V2631", "V2632", "C1780", "C1840", "Q1004", "Q1005"].includes(h)) return true;  // intraocular lenses
  if (/^Q4[1-3]\d\d$/.test(h) || /^A20[0-2]\d$/.test(h)) return true;                            // skin substitute products
  return /^\d{5}$/.test(h) && +h >= 15271 && +h <= 15278;                                          // skin substitute application
}

/** Map a GL department name to one of the eight workbook departments (null when it says nothing usable). */
export function deptForGlName(name: string | null | undefined): Department | null {
  const n = String(name ?? "").toLowerCase();
  if (!n) return null;
  const rules: [RegExp, Department][] = [
    [/pharm|drug/, "Pharmacy"],
    [/\blab|patholog|blood bank/, "Laboratory"],
    [/radiol|imaging|\bct\b|mri|ultrasound|nuclear|mammo/, "Radiology / Imaging"],
    [/surg|\bor\b|operating|endoscop|\bgi\b|anesth|recovery|pacu|cath/, "Surgery / OR / Endoscopy"],
    [/emerg|\bed\b|clinic|wound|infusion|observ|outpatient|urgent/, "Emergency / Outpatient"],
    [/\bhim\b|patient financial|coding|billing office/, "PFS / HIM"],
    [/compliance/, "Compliance"],
    [/finance|chargemaster|revenue integrity|central supply|supply/, "Chargemaster / Finance"],
  ];
  for (const [re, d] of rules) if (re.test(n)) return d;
  return null;
}

/** The GL row for a CDM line: longest charge-prefix match, else the cost center that equals the revenue code family. */
export function glRowFor(item: { procedure_number?: string | null; revenue_code?: string | null } | null | undefined, gl: GlRow[] | null | undefined): GlRow | null {
  if (!item || !gl?.length) return null;
  const code = String(item.procedure_number ?? "").trim();
  let best: GlRow | null = null;
  for (const g of gl) {
    const p = String(g.charge_prefix ?? "").trim();
    if (p && code.startsWith(p) && (!best || p.length > String(best.charge_prefix).trim().length)) best = g;
  }
  if (best) return best;
  const d = String(item.revenue_code ?? "").replace(/\D/g, "");
  const fam = d ? d.padStart(4, "0").slice(1, 4) : "";
  return (fam && gl.find((g) => String(g.cost_center ?? "").replace(/\D/g, "").replace(/^0+/, "") === fam.replace(/^0+/, ""))) || null;
}

/**
 * Owner department from the GL list, or null to use the default routing. Applies
 * only when q10 is answered, the finding is on a dual-assigned CDM line, the
 * client has no routing override for the rule family, and the GL entry names a
 * department.
 */
export function glRouteFor(a: {
  ruleId: string; category?: string | null; item: any | null; facts: SetupFacts | null | undefined;
  gl: GlRow[] | null | undefined; routing?: Partial<Record<RuleFamily, string>> | null;
}): Department | null {
  if (!a.item || !a.gl?.length || !isAnswered(a.facts?.q10)) return null;
  if (!isDualAssigned(a.item.hcpcs_cpt_code)) return null;
  const fam = familyFor(a.ruleId, a.category);
  const o = a.routing?.[fam];
  if (o && (DEPARTMENTS as readonly string[]).includes(o)) return null;
  // Only the clinical owner is in question for a dual-assigned item; findings that
  // belong to a functional owner (CDM structure and pricing, coding and denials,
  // compliance) keep it.
  if (!CLINICAL_FAMILIES.has(fam)) return null;
  const row = glRowFor(a.item, a.gl);
  return row ? deptForGlName(row.department_name) : null;
}
