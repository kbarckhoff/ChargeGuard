// ─── Rule thresholds (adjustable) ────────────────────────────
// Build guide 3.2: every threshold the register does not fix is a default that
// can be changed per client, never hard-coded in a rule. Rules read them from
// here; a client's overrides live in organizations.settings.rule_thresholds and
// are merged over the defaults by thresholdsFrom().

export interface RuleThresholds {
  /** HY-9: low volume = below this share of the department median volume of similar lines. */
  lowVolumeShare: number;
  /** HY-11: a price older than this many months is stale. */
  stalePriceMonths: number;
  /** HY-12: drug price floor = Medicare ASP payment limit (already ASP + 6%) x this factor. */
  aspFloorFactor: number;
  /** HY-12: optional upper review band, as a multiple of the payment limit (null = none). */
  aspUpperBand: number | null;
  /** HY-13: flag a charge this far above or below the peer average (0.20 = 20%). */
  peerFlagBand: number;
  /** HY-13: watch band (reported as information). */
  peerWatchBand: number;
  /** HY-15: flag codes that terminate within this many days after the extract date. */
  terminatingWindowDays: number;
  /** HY-16 / HY-17: number of leading charge-code digits that identify the department. */
  chargePrefixLength: number;
  /** X1 / X2: minimum visits before a level mix is compared. */
  levelMinVisits: number;
  /** CR-1: flag a line paid more than this share below the contract rate. */
  contractVarianceTolerance: number;
  /** CR-2: department cost-to-charge ratio band, as multiples of the hospital median. */
  ccrHighMultiple: number;
  ccrLowMultiple: number;
  /** TP-1: timed therapy units per patient per day. */
  therapyUnitsPerDay: number;
  /** TP-2: KX threshold by calendar year (PT and SLP combined; OT separate). */
  kxThresholdByYear: Record<string, number>;
  /** BL-1: median days from service to charge entry, with at least this many encounters. */
  chargeLagDays: number;
  chargeLagMinEncounters: number;
  /** BL-2: outpatient service-to-bill median days, inpatient discharge-to-bill days. */
  serviceToBillDays: number;
  dischargeToBillDays: number;
  /** IP-1: days before an inpatient admission inside the payment window. */
  paymentWindowDays: number;
  /** DN-1: denial rate by department and root cause, with a minimum line count. */
  denialRate: number;
  denialMinLines: number;
  /** DN-2: front-end denials per payer and CARC. */
  frontEndDenialClaims: number;
  /** NT-1 Part B: flag a New Technology, pass-through or Category III code paid below this share of the Addendum B rate x units. */
  ntPaidFloor: number;
  /** Markup band vs the Medicare fee schedule (U / MK.high): below the floor is underpriced, above the ceiling is far above. */
  markupFloor: number;
  markupCeiling: number;
  /** PF-2 / PC-7: minimum office visits for a provider, and the level-5 share gap over peers (0.25 = 25 points). */
  proLevelMinVisits: number;
  proLevelGapPts: number;
  /** PF-1: a professional charge above this multiple of the Medicare amount is reported (below 1x always is). */
  proFeeCeiling: number;
  /** X4: national colonoscopy therapeutic-to-diagnostic ratio, and the share of it below which a facility is flagged. */
  colonTxDxNational: number;
  levelRatioFloor: number;
  /** #35: share of a panel's components billed separately (with no panel code) that is reported. */
  panelComponentShare: number;
}

export const DEFAULT_THRESHOLDS: RuleThresholds = {
  lowVolumeShare: 0.25,
  stalePriceMonths: 12,
  aspFloorFactor: 1,
  aspUpperBand: null,
  peerFlagBand: 0.2,
  peerWatchBand: 0.1,
  terminatingWindowDays: 90,
  chargePrefixLength: 4,
  levelMinVisits: 100,
  contractVarianceTolerance: 0.15,
  ccrHighMultiple: 1.5,
  ccrLowMultiple: 0.5,
  therapyUnitsPerDay: 8,
  kxThresholdByYear: { "2026": 2480, "2027": 2540 },
  chargeLagDays: 3,
  chargeLagMinEncounters: 10,
  serviceToBillDays: 7,
  dischargeToBillDays: 5,
  paymentWindowDays: 3,
  denialRate: 0.05,
  denialMinLines: 20,
  frontEndDenialClaims: 3,
  ntPaidFloor: 0.5,
  markupFloor: 2.75,
  markupCeiling: 4.5,
  proLevelMinVisits: 20,
  proLevelGapPts: 0.25,
  proFeeCeiling: 10,
  colonTxDxNational: 6.4,
  levelRatioFloor: 0.5,
  panelComponentShare: 0.6,
};

/** Labels for the Client settings page (key, label, unit hint). */
export const THRESHOLD_LABELS: { key: keyof RuleThresholds; rule: string; label: string; unit: "share" | "number" | "days" | "months" }[] = [
  { key: "lowVolumeShare", rule: "HY-9", label: "Low volume: share of the department median", unit: "share" },
  { key: "stalePriceMonths", rule: "HY-11", label: "Stale price after", unit: "months" },
  { key: "aspFloorFactor", rule: "HY-12", label: "Drug price floor: multiple of the ASP payment limit", unit: "number" },
  { key: "peerFlagBand", rule: "HY-13", label: "Peer price band (flag)", unit: "share" },
  { key: "peerWatchBand", rule: "HY-13", label: "Peer price band (watch)", unit: "share" },
  { key: "terminatingWindowDays", rule: "HY-15", label: "Codes terminating within", unit: "days" },
  { key: "chargePrefixLength", rule: "HY-16, HY-17", label: "Charge-code department prefix length", unit: "number" },
  { key: "levelMinVisits", rule: "X1, X2", label: "Minimum visits for a level mix", unit: "number" },
  { key: "contractVarianceTolerance", rule: "CR-1", label: "Contract underpayment tolerance", unit: "share" },
  { key: "ccrHighMultiple", rule: "CR-2", label: "Cost-to-charge: high multiple of the median", unit: "number" },
  { key: "ccrLowMultiple", rule: "CR-2", label: "Cost-to-charge: low multiple of the median", unit: "number" },
  { key: "therapyUnitsPerDay", rule: "TP-1", label: "Timed therapy units per patient per day", unit: "number" },
  { key: "chargeLagDays", rule: "BL-1", label: "Charge posting lag (median)", unit: "days" },
  { key: "serviceToBillDays", rule: "BL-2", label: "Service-to-bill lag (median)", unit: "days" },
  { key: "dischargeToBillDays", rule: "BL-2", label: "Discharge-to-bill lag", unit: "days" },
  { key: "paymentWindowDays", rule: "IP-1", label: "Payment window before admission", unit: "days" },
  { key: "denialRate", rule: "DN-1", label: "Denial rate by department and root cause", unit: "share" },
  { key: "frontEndDenialClaims", rule: "DN-2", label: "Front-end denials per payer and CARC", unit: "number" },
  { key: "markupFloor", rule: "Markup band", label: "Underpriced below this multiple of the Medicare fee schedule", unit: "number" },
  { key: "markupCeiling", rule: "Markup band", label: "Far above at this multiple of the Medicare fee schedule", unit: "number" },
  { key: "proLevelMinVisits", rule: "PF-2, PC-7", label: "Minimum office visits per provider", unit: "number" },
  { key: "proLevelGapPts", rule: "PF-2", label: "Level 5 share above peers (points)", unit: "share" },
  { key: "proFeeCeiling", rule: "PF-1", label: "Professional charge above this multiple of Medicare", unit: "number" },
  { key: "colonTxDxNational", rule: "X4", label: "National colonoscopy therapeutic-to-diagnostic ratio", unit: "number" },
  { key: "levelRatioFloor", rule: "X4", label: "Flag below this share of the national ratio", unit: "share" },
  { key: "panelComponentShare", rule: "#35", label: "Share of a lab panel's components billed separately", unit: "share" },
  { key: "ntPaidFloor", rule: "NT-1", label: "New technology paid below this share of the CMS rate", unit: "share" },
];

/** The thresholds for a client: defaults with the client's overrides (organizations.settings.rule_thresholds). */
export function thresholdsFrom(overrides: unknown): RuleThresholds {
  const out: RuleThresholds = { ...DEFAULT_THRESHOLDS, kxThresholdByYear: { ...DEFAULT_THRESHOLDS.kxThresholdByYear } };
  if (!overrides || typeof overrides !== "object") return out;
  for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
    if (!(k in out)) continue;
    if (k === "kxThresholdByYear" && v && typeof v === "object") {
      for (const [y, n] of Object.entries(v as Record<string, unknown>)) if (Number.isFinite(Number(n)) && Number(n) > 0) out.kxThresholdByYear[y] = Number(n);
      continue;
    }
    if (k === "aspUpperBand" && (v === null || v === "")) { out.aspUpperBand = null; continue; }
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) (out as any)[k] = n;
  }
  return out;
}
