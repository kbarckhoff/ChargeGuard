// Compliance tiers for the client report's proposed next step (Dec 29 2026, all 115 register rules sorted).
// - billing: billing-rule risk. A claim could be wrong or paid in error, or a regulatory requirement is
//   missed. Any open finding means chargemaster remediation applies and the annual review does not.
// - housekeeping: the chargemaster needs cleaning up with no billing exposure. Reported and corrected; it
//   does not change the next step.
// - none: not a compliance test (pricing, charge capture, denials, leveling), judged by dollars and denials.
// The defaults below are the starting point; a client's settings can move any rule to another tier.

export type ComplianceTier = "billing" | "housekeeping" | "none";
export const COMPLIANCE_TIER_LABELS: Record<ComplianceTier, string> = {
  billing: "Billing-rule risk",
  housekeeping: "Housekeeping",
  none: "Not a compliance test",
};

/** Billing-rule risk rules, with the reason they carry billing exposure. */
export const BILLING_RULE_REASONS: Record<string, string> = {
  "#41": "Federal price transparency requirement",
  "#23": "Inpatient-only procedure billed outpatient",
  "#38": "Non-covered services and GY/GZ",
  "#1": "Modifier errors can cause improper payment",
  "#2": "Modifier errors can cause improper payment",
  "#21": "Screening billed as diagnostic changes patient cost sharing",
  "#25": "Unit caps (MUE)",
  "#32": "Modifier 25 is an audit focus",
  "#33": "NCCI unbundling",
  "#44": "Off-campus PBD modifiers affect payment",
  "PF-3": "Professional NCCI and modifier edits",
  "PC-1": "Modifier 25 on E/M with procedure",
  "PC-8": "Duplicate charges can cause duplicate payment",
  "#13": "Medicare excludes self-administered drugs",
  "#14": "Rev 637 payment policy",
  "#24": "340B modifier requirement",
  "JW-1": "Medicare discarded-drug requirement",
  "#28": "Medical necessity and ABN",
  "#29": "Device credit and recall reporting",
  "BH-1": "PHP/IOP billing integrity",
  "BH-2": "Psychiatric level-of-care consistency",
  "PF-6": "POS, telehealth and incident-to rules",
  "TP-1": "Timed therapy unit rules",
  "TP-2": "KX modifier requirement",
  "IP-1": "Three-day payment window overpayment",
};

const HOUSEKEEPING = ["#3", "#12", "HY-3", "HY-4", "HY-9", "#40", "#16", "HY-6", "HY-16", "HY-17", "XF-1", "#26", "#39"];

/** Default tier by register ID. Rules not listed are not a compliance test. */
export const DEFAULT_COMPLIANCE_TIERS: Record<string, ComplianceTier> = Object.fromEntries([
  ...Object.keys(BILLING_RULE_REASONS).map((k) => [k, "billing" as ComplianceTier]),
  ...HOUSEKEEPING.map((k) => [k, "housekeeping" as ComplianceTier]),
]);

export function isComplianceTier(v: unknown): v is ComplianceTier {
  return v === "billing" || v === "housekeeping" || v === "none";
}

/** A rule's tier: the client's setting, else the default, else not a compliance test. */
export function complianceTierOf(reg: string | null | undefined, tiers?: Record<string, ComplianceTier> | null): ComplianceTier {
  if (!reg) return "none";
  return (tiers && tiers[reg]) || DEFAULT_COMPLIANCE_TIERS[reg] || "none";
}
