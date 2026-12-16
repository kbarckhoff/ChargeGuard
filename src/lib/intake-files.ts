import type { FacilityType } from "./rule-catalog";

// Converge supports short-term acute care hospitals. Every review needs the
// same three core files below; there is no per-facility file matrix anymore.
//
// handler: which importer parses the file into the database.
// spec: the column contract for the file, surfaced in the UI as a downloadable
// template / spec so clients send the right shape the first time.

export type IntakeHandler = "cdm" | "ru" | "formulary" | "claims_extract" | "item_master" | "gl"
  | "claims_pro" | "claims_ip" | "encounters" | "pbd_sites" | "contracts" | "ccr" | null;
export type IntakeCountKey = "cdm" | "ru" | "formulary" | "claims_extract" | "item_master" | "gl" | "claims_pro" | "claims_ip" | "encounters" | "pbd_sites" | "contracts" | "ccr";

export interface IntakeColumn {
  name: string;      // canonical column name shown in the spec
  required: boolean;
  desc: string;
}

export interface IntakeFile {
  key: string;
  title: string;
  desc: string;
  accepts: string;
  required: boolean;
  handler: IntakeHandler;
  countKey?: IntakeCountKey;
  spec: IntakeColumn[];
}

const CDM: IntakeFile = {
  key: "cdm",
  title: "Charge Master (CDM)",
  desc: "Your current chargemaster file. One row per charge line.",
  accepts: "Excel (.xlsx), CSV or text (.txt: tab, pipe, comma or fixed-width)",
  required: true,
  handler: "cdm",
  countKey: "cdm",
  spec: [
    { name: "Charge Code", required: true, desc: "Your internal charge/procedure number (unique per line)." },
    { name: "Description", required: true, desc: "Charge description as it appears in the CDM." },
    { name: "HCPCS/CPT", required: false, desc: "HCPCS or CPT code. Leave blank if the line has none." },
    { name: "Modifier 1/2/3", required: false, desc: "Any modifiers hard-coded on the CDM line." },
    { name: "Revenue Code", required: true, desc: "UB-04 revenue code (3 or 4 digit)." },
    { name: "Price", required: true, desc: "Current gross charge / price for the line." },
    { name: "Units / Multiplier", required: false, desc: "HCPCS billing-unit multiplier if set." },
    { name: "Effective Date", required: false, desc: "Date the code/line became effective (used to skip codes not yet effective in the review period)." },
  ],
};

const RU: IntakeFile = {
  key: "ru",
  title: "Revenue & Usage",
  desc: "Revenue and usage by charge code. Drives materiality and payer-impact ranking.",
  accepts: "Excel (.xlsx), CSV or text (.txt: tab, pipe, comma or fixed-width)",
  required: false,
  handler: "ru",
  countKey: "ru",
  spec: [
    { name: "Charge Code", required: true, desc: "Must match the CDM charge code." },
    { name: "HCPCS/CPT", required: false, desc: "HCPCS/CPT actually billed." },
    { name: "Modifier", required: false, desc: "Modifier actually billed in the utilization data (drives the missing-modifier check)." },
    { name: "Department", required: false, desc: "Reporting department for the line." },
    { name: "Units", required: true, desc: "Annual billed units (drives volume / RVU low-volume analysis)." },
    { name: "Gross Charges", required: true, desc: "Annual gross charges." },
    { name: "Visits", required: false, desc: "Annual visit / claim count." },
    { name: "Medicare $ / MC Adv / MC+MA", required: false, desc: "Medicare and Medicare Advantage dollars per line, for one row per charge code. The rest of the line is split by the claims extract's payer mix." },
    { name: "Payer / Financial Class", required: false, desc: "Preferred for the Full Diagnostic: one row per charge code per payer, with the payer name and financial class on each row. Gives the full payer mix for realization by payer class." },
  ],
};

const FORMULARY: IntakeFile = {
  key: "formulary",
  title: "Formulary",
  desc: "Pharmacy formulary with NDC and package units. Validates drug billing units and NDC-to-HCPCS mapping.",
  accepts: "Excel (.xlsx), CSV or text (.txt: tab, pipe, comma or fixed-width)",
  required: false,
  handler: "formulary",
  countKey: "formulary",
  spec: [
    { name: "Charge Code", required: true, desc: "The CDM charge code the drug bills under (the formulary is matched to the CDM by this code)." },
    { name: "Drug Name", required: true, desc: "Formulary drug description." },
    { name: "NDC", required: true, desc: "11-digit NDC." },
    { name: "HCPCS", required: false, desc: "Billing HCPCS (J-code) for the drug." },
    { name: "Package Amount", required: true, desc: "Package size as a number (e.g., 500 for a 500 mg vial)." },
    { name: "Package Unit", required: true, desc: "Unit of the package amount (e.g., MG, ML, MCG, EA)." },
    { name: "Strength / Dose", required: false, desc: "Strength per package used to validate unit conversion." },
    { name: "Active", required: false, desc: "Whether the drug is active on the formulary (Y/N)." },
  ],
};

// ── New Converge inputs (de-identified; optional per review). ──
const CLAIMS_EXTRACT: IntakeFile = {
  key: "claims_extract",
  title: "Claims Extract (de-identified)",
  desc: "Preferred claims input. One row per adjudicated claim line with denial and payment detail. Keep it de-identified — use an internal claim reference number, no patient PHI.",
  accepts: "CSV or text (.txt: tab, pipe, comma or fixed-width)",
  required: false,
  handler: "claims_extract",
  countKey: "claims_extract",
  spec: [
    { name: "Claim Number", required: true, desc: "De-identified claim control number (used to request specific claims later; no PHI)." },
    { name: "Line Control Number", required: false, desc: "De-identified line control number (837↔835 line match)." },
    { name: "Service Date", required: false, desc: "Date of service." },
    { name: "HCPCS/CPT", required: true, desc: "Procedure code on the line." },
    { name: "Modifier 1/2/3/4", required: false, desc: "Line modifiers as billed on the 837." },
    { name: "Revenue Code", required: false, desc: "UB-04 revenue code." },
    { name: "Units", required: false, desc: "Billed units of service." },
    { name: "Diagnosis", required: false, desc: "Principal diagnosis / pointed diagnosis code." },
    { name: "Place of Service", required: false, desc: "POS code (drives PBD / telehealth checks)." },
    { name: "Billed Amount", required: true, desc: "Submitted/billed charge for the line (835)." },
    { name: "Allowed Amount", required: false, desc: "Payer-allowed amount (drives net collection yield)." },
    { name: "Paid Amount", required: true, desc: "Amount the payer paid (835)." },
    { name: "Contractual Adjustment", required: false, desc: "Contractual write-off (CO group)." },
    { name: "Patient Responsibility", required: false, desc: "Patient responsibility (PR group)." },
    { name: "Denial Code (CARC)", required: false, desc: "Claim Adjustment Reason Code for denied/adjusted lines." },
    { name: "RARC", required: false, desc: "Remittance Advice Remark Code, if present." },
    { name: "CAS Group", required: false, desc: "Adjustment group code (CO / PR / OA / PI / CR)." },
    { name: "Payer", required: false, desc: "Payer / plan name." },
  ],
};

const ITEM_MASTER: IntakeFile = {
  key: "item_master",
  title: "Item Master",
  desc: "The hospital item master. Used to catch device, C-code, and revenue-code setup errors between the item master and the chargemaster.",
  accepts: "CSV or text (.txt: tab, pipe, comma or fixed-width)",
  required: false,
  handler: "item_master",
  countKey: "item_master",
  spec: [
    { name: "Item Number", required: true, desc: "Item master item/material number." },
    { name: "Description", required: false, desc: "Item description." },
    { name: "HCPCS/CPT", required: false, desc: "Billing code for the item, if any." },
    { name: "Revenue Code", required: false, desc: "Revenue code set on the item." },
    { name: "C-Code", required: false, desc: "Device C-code, if the item is a device/implant." },
    { name: "Is Device", required: false, desc: "Device/implant flag (Y/N)." },
    { name: "Charge Code", required: false, desc: "The chargemaster charge code this item links to." },
    { name: "Cost Center", required: false, desc: "Cost center / department on the item." },
    { name: "UOM", required: false, desc: "Unit of measure / billing unit (drug & supply checks)." },
    { name: "Active", required: false, desc: "Whether the item is active." },
  ],
};

const GL_DEPARTMENTS: IntakeFile = {
  key: "gl",
  title: "GL / Department List",
  desc: "From Finance: GL numbers mapped to department names (and the charge-code prefix that routes a charge to its department). Used to roll findings up by department.",
  accepts: "CSV or text (.txt: tab, pipe, comma or fixed-width)",
  required: false,
  handler: "gl",
  countKey: "gl",
  spec: [
    { name: "GL Number", required: true, desc: "General-ledger account number." },
    { name: "Department", required: true, desc: "Department name for the GL account." },
    { name: "Charge Prefix", required: false, desc: "Charge numbers in this department begin with this prefix (e.g. radiology = 1234)." },
    { name: "Cost Center", required: false, desc: "Cost-center code, if distinct from the GL number." },
  ],
};

// ── Build guide inputs for the Full Diagnostic (all optional; each unlocks its rules). ──
const PATIENT_KEY_NOTE = "A Patient ID column is replaced in your browser by a one-way key that only links one patient's claims inside this engagement; the ID itself is never uploaded.";
const CLAIM_COLS: IntakeColumn[] = [
  { name: "Claim Number", required: true, desc: "De-identified claim control number." },
  { name: "Service Date", required: true, desc: "Date of service." },
  { name: "HCPCS/CPT", required: false, desc: "Procedure code on the line." },
  { name: "Modifier 1/2", required: false, desc: "Line modifiers." },
  { name: "Revenue Code", required: false, desc: "UB-04 revenue code." },
  { name: "Units", required: false, desc: "Units of service." },
  { name: "Diagnosis", required: false, desc: "Principal diagnosis." },
  { name: "Place of Service", required: false, desc: "POS code." },
  { name: "Billed / Allowed / Paid Amount", required: false, desc: "From the 837 and 835." },
  { name: "Denial Code (CARC) / RARC / CAS Group", required: false, desc: "Adjustment reason detail." },
  { name: "Payer", required: false, desc: "Payer / plan name." },
  { name: "Patient ID", required: false, desc: PATIENT_KEY_NOTE },
];
const CLAIMS_PRO: IntakeFile = {
  key: "claims_pro", title: "Professional Claims (de-identified)",
  desc: "Physician and practitioner claim lines (837P / 835). Unlocks the professional fee rules (PF-1 to PF-6, PC-1 to PC-10).",
  accepts: "CSV or text (.txt: tab, pipe, comma or fixed-width)", required: false, handler: "claims_pro", countKey: "claims_pro",
  spec: [...CLAIM_COLS, { name: "Rendering NPI", required: false, desc: "Surrogate or real rendering provider NPI (provider-level results stay internal)." }, { name: "Specialty", required: false, desc: "Provider specialty." }, { name: "Charge Entry Date", required: false, desc: "Date the charge was entered (charge lag)." }],
};
const CLAIMS_IP: IntakeFile = {
  key: "claims_ip", title: "Inpatient and Behavioral Health Claims",
  desc: "Inpatient, psychiatric and PHP/IOP claim lines (837I / 835). Unlocks room-and-board units (CC-9), the 3-day window (IP-1), DRG severity (IP-2), bill lag (BL-2) and the behavioral health rules (BH-1 to BH-5).",
  accepts: "CSV or text (.txt: tab, pipe, comma or fixed-width)", required: false, handler: "claims_ip", countKey: "claims_ip",
  spec: [...CLAIM_COLS, { name: "Admit Date / Discharge Date", required: true, desc: "Stay dates (midnights, readmissions, 3-day window)." }, { name: "Bill Type", required: false, desc: "UB-04 type of bill (11x inpatient, 13x outpatient)." }, { name: "Bill Date", required: false, desc: "Date the claim was billed (discharge-to-bill lag)." }, { name: "DRG", required: false, desc: "MS-DRG billed." }, { name: "Secondary Diagnoses", required: false, desc: "Secondary diagnosis codes, separated by ; or |." }, { name: "Discharge Status", required: false, desc: "UB-04 patient status (20, 40, 41, 42 = expired) for the alive-only CC/MCC codes." }],
};
const ENCOUNTERS: IntakeFile = {
  key: "encounters", title: "Encounter Charge Log",
  desc: "Services documented in the EHR, OR log, MAR or orders, with whether and when a charge was posted and the bill dropped. Unlocks late and lost charges (#27), charge posting lag (BL-1), service-to-bill lag (BL-2) and professional missed charges (PF-4).",
  accepts: "CSV or text (.txt: tab, pipe, comma or fixed-width)", required: false, handler: "encounters", countKey: "encounters",
  spec: [
    { name: "Encounter ID", required: true, desc: "De-identified encounter reference." }, { name: "Record Type", required: false, desc: "Facility or Professional." },
    { name: "Encounter Date", required: true, desc: "Date of service." }, { name: "Service Line", required: false, desc: "Department / service line." },
    { name: "Service Documented", required: false, desc: "Y/N." }, { name: "Charge Posted", required: true, desc: "Y/N." },
    { name: "Charge Code / CPT", required: false, desc: "Charge posted or expected." }, { name: "Charge Entry Date", required: false, desc: "Date the charge was entered." },
    { name: "Bill Drop Date", required: false, desc: "Date the claim dropped." }, { name: "Claim Number", required: false, desc: "Claim the charge went to." },
    { name: "Patient ID", required: false, desc: PATIENT_KEY_NOTE },
  ],
};
const PBD_SITES: IntakeFile = {
  key: "pbd_sites", title: "Provider-Based Site Inventory",
  desc: "Every site that bills under the hospital: on or off campus, excepted or non-excepted, and the charge codes or departments billed there. Unlocks the PO/PN/ER location modifier checks (#41, #44).",
  accepts: "CSV or text", required: false, handler: "pbd_sites", countKey: "pbd_sites",
  spec: [
    { name: "Site ID", required: true, desc: "Site reference." }, { name: "Site Name", required: false, desc: "Site name." },
    { name: "Location Type", required: true, desc: "On-campus or Off-campus." }, { name: "PBD Status", required: false, desc: "Excepted (pre-2015 / dedicated ED) or Non-excepted (post-2015)." },
    { name: "Charge codes / departments billed from this site", required: true, desc: "Charge codes or CDM department names, separated by commas or 'and'." },
  ],
};
const CONTRACTS: IntakeFile = {
  key: "contracts", title: "Payer Contract Terms",
  desc: "Reimbursement terms by payer. Percent-of-billed-charges terms unlock contract underpayment (CR-1).",
  accepts: "CSV or text", required: false, handler: "contracts", countKey: "contracts",
  spec: [
    { name: "Payer", required: true, desc: "Payer name as it appears on the claims." }, { name: "Product", required: false, desc: "Product / network." },
    { name: "Contract Effective Date / Term Date", required: false, desc: "Contract period." }, { name: "Applies To", required: false, desc: "Setting (e.g. Hospital outpatient)." },
    { name: "Methodology", required: true, desc: "e.g. Percent of billed charges, fee schedule, per diem, DRG." }, { name: "Rate", required: true, desc: "e.g. 0.35 for 35% of charges." },
    { name: "Lesser Of Billed Charges", required: false, desc: "Y/N." }, { name: "Stop-Loss Threshold", required: false, desc: "Claim charges above which stop-loss terms apply." },
  ],
};
const CCR: IntakeFile = {
  key: "ccr", title: "Cost Report Cost-to-Charge Ratios",
  desc: "Department costs and charges from the Medicare cost report (Worksheet C). Unlocks the department cost-to-charge outlier check (CR-2).",
  accepts: "CSV or text", required: false, handler: "ccr", countKey: "ccr",
  spec: [
    { name: "Cost Center", required: false, desc: "Cost report cost center." }, { name: "CDM Department", required: true, desc: "The matching CDM department." },
    { name: "Total Charges", required: true, desc: "Department charges." }, { name: "Total Cost", required: true, desc: "Department cost." },
    { name: "Cost-to-Charge Ratio", required: false, desc: "Cost / charges (computed when left blank)." },
  ],
};

const CORE_FILES: IntakeFile[] = [CDM, RU, FORMULARY, CLAIMS_EXTRACT, ITEM_MASTER, GL_DEPARTMENTS, CLAIMS_PRO, CLAIMS_IP, ENCOUNTERS, PBD_SITES, CONTRACTS, CCR];

// Facility type is fixed to short-term acute care; the argument is kept for
// call-site compatibility but no longer changes the file list.
export function intakeFilesForFacility(_ft?: FacilityType): IntakeFile[] {
  return CORE_FILES;
}
