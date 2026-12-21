/* Builds the GOLDEN test dataset (Converge/golden-test-data) in the exact upload
 * formats the importers accept. Deterministic (seeded); re-running rewrites the
 * same files. Clean prices are placed inside every pricing band using the bundled
 * CMS reference (MPFS facility rate, CLFS, ASP), so a clean line fires no
 * client-facing finding; each seeded defect is listed in EXPECTED.md.
 *
 * Run (after compiling scripts/verify): cd .verify-dist && node -r ./_alias.js scripts/verify/build-golden-data.js
 * Output dir: GOLDEN_DIR env, default /sessions/hopeful-wonderful-mayer/mnt/Converge/golden-test-data
 */
import * as fs from "fs";
import * as path from "path";
import { writeWorkbook } from "@/lib/sheet";
import { getReference, refNum } from "@/lib/cms-reference";

const OUT = process.env.GOLDEN_DIR || "/sessions/hopeful-wonderful-mayer/mnt/Converge/golden-test-data";
fs.mkdirSync(path.join(OUT, "rapid_bundle"), { recursive: true });
fs.mkdirSync(path.join(OUT, "reference_fixtures"), { recursive: true });

// ── seeded RNG ──
let seed = 20261130;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pickOne = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const r2 = (n: number) => Math.round(n * 100) / 100;

const esc = (v: any) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const writeCsv = (file: string, header: string[], rows: any[][]) =>
  fs.writeFileSync(path.join(OUT, file), [header.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n") + "\n");

/** A price inside every pricing band for a code (clean line). */
function cleanPrice(hcpcs: string, fallback: number): number {
  const ref = getReference(hcpcs);
  if (!ref) return fallback;
  const clfs = refNum(ref.clfs);
  if (clfs > 0) return r2(clfs * 3.75);                  // lab band 3.0x–4.5x CLFS
  const rate = refNum(ref.pf_fee) > 0 ? refNum(ref.pf_fee) : refNum(ref.mc_fee);
  if (rate > 0) return r2(rate * 3.5);                    // markup band 2.75x–4.5x
  const asp = refNum(ref.asp);
  if (asp > 0) return r2(asp * (["K", "K1", "G"].includes(String(ref.si)) ? 2.5 : 4)); // under 2.75x ASP for pass-through, under 8x otherwise
  return fallback;
}

// ── CDM ──
// tag: "clean" or the seeded defect(s) this line carries (documented in EXPECTED.md)
interface Line { code: string; desc: string; hcpcs?: string; m1?: string; m2?: string; m3?: string; rev?: string; price?: number | "auto"; dept: string; ndc?: string; eff?: string; units?: number; ruMod?: string; tag: string; fb?: number }
const L: Line[] = [];
const add = (l: Line) => { L.push(l); return l; };

// Emergency (rev 0450; some exported with the leading zero dropped, "450")
add({ code: "45000281", desc: "ED visit level 1", hcpcs: "99281", rev: "0450", dept: "Emergency", tag: "clean", units: 410 });
add({ code: "45000282", desc: "ED visit level 2", hcpcs: "99282", rev: "450", dept: "Emergency", tag: "clean leading-zero-rev", units: 980 });
add({ code: "45000283", desc: "ED visit level 3", hcpcs: "99283", rev: "0450", dept: "Emergency", tag: "clean", units: 2400 });
add({ code: "45000284", desc: "ED visit level 4", hcpcs: "99284", rev: "0450", dept: "Emergency", tag: "clean", units: 3100 });
add({ code: "45000285", desc: "ED visit level 5", hcpcs: "99285", rev: "0450", dept: "Emergency", tag: "clean", units: 1300 });
add({ code: "45002840", desc: "ED visit level 4 with mod 25 built in", hcpcs: "99284", m1: "25", rev: "0450", dept: "Emergency", tag: "D-HARDCODE-MOD (2.4)", units: 60 });
add({ code: "45009291", desc: "Critical care first hour", hcpcs: "99291", rev: "0450", dept: "Emergency", tag: "clean", units: 140 });
add({ code: "68000390", desc: "Trauma team activation w critical care", hcpcs: "G0390", rev: "0681", price: 4500, dept: "Emergency", tag: "clean", units: 25 });
add({ code: "45000930", desc: "ECG tracing ED", hcpcs: "93005", rev: "0450", dept: "Emergency", tag: "D-REV-CPT-MISMATCH (1.3)", units: 900 });
add({ code: "45000168", desc: "Wound closure tissue adhesive", hcpcs: "G0168", rev: "0450", dept: "Emergency", tag: "clean", units: 90 });
add({ code: "45012001", desc: "Simple repair scalp 2.5cm", hcpcs: "12001", rev: "0450", dept: "Emergency", tag: "clean (ED procedure on 0450 is accepted)", units: 75 });
add({ code: "45000099", desc: "ED misc supply", rev: "0450", price: 15, dept: "Emergency", tag: "D-MISSING-HCPCS (S.4)", units: 300 });
add({ code: "45000374", desc: "IV push single drug ED", hcpcs: "96374", rev: "0450", dept: "Emergency", tag: "D-MULTI-REV (M)", units: 1200 });
// Cardiology / ECG
add({ code: "73000005", desc: "Electrocardiogram tracing", hcpcs: "93005", rev: "0730", dept: "Cardiology", tag: "clean", units: 2600 });
add({ code: "48003060", desc: "Echo TTE complete w doppler", hcpcs: "93306", rev: "0483", price: 300, dept: "Cardiology", tag: "D-PRICED-BELOW-PAID (PVP.low)", units: 640 });
add({ code: "48003880", desc: "Carotid duplex study complete", hcpcs: "93880", rev: "0483", dept: "Cardiology", tag: "D-PEER-LOW (PC.low)", units: 210 });
// Laboratory
add({ code: "30080053", desc: "Comprehensive metabolic panel", hcpcs: "80053", rev: "0301", dept: "Laboratory", tag: "D-PANEL-COMPONENTS (L1)", units: 5200 });
add({ code: "30080048", desc: "Basic metabolic panel", hcpcs: "80048", rev: "0301", dept: "Laboratory", tag: "clean", units: 3900 });
add({ code: "30082947", desc: "Glucose quantitative blood", hcpcs: "82947", rev: "0301", dept: "Laboratory", tag: "component-of-80053 (part of L1)", units: 2100 });
add({ code: "30084132", desc: "Potassium serum", hcpcs: "84132", rev: "0301", dept: "Laboratory", tag: "component-of-80053 (part of L1)", units: 800 });
add({ code: "30082565", desc: "Creatinine blood", hcpcs: "82565", rev: "0301", dept: "Laboratory", tag: "component-of-80053 (part of L1)", units: 950 });
add({ code: "30082465", desc: "Cholesterol serum total", hcpcs: "82465", rev: "0301", dept: "Laboratory", tag: "component-of-80061 (L2: lipid panel not built)", units: 120 });
add({ code: "30083718", desc: "HDL cholesterol", hcpcs: "83718", rev: "0301", dept: "Laboratory", tag: "component-of-80061 (L2)", units: 115 });
add({ code: "30084478", desc: "Triglycerides", hcpcs: "84478", rev: "0301", dept: "Laboratory", tag: "component-of-80061 (L2)", units: 118 });
// 85025 is packaged under OPPS (Q4) and priced below CLFS ($7.77): #15 (L3.below) fires but is counted, not valued (Medicare share 42%).
// (Before Dec 2026 it sat above CLFS and below the 3x lab markup band; the band is now an optional client target, off by default.)
add({ code: "30085025", desc: "CBC with auto diff", hcpcs: "85025", rev: "0305", price: 5.0, dept: "Laboratory", tag: "D-LAB-BELOW-CLFS (L3.below)", units: 6100 });
add({ code: "30085027", desc: "CBC automated", hcpcs: "85027", rev: "0305", dept: "Laboratory", tag: "clean", units: 700 });
add({ code: "30036415", desc: "Venipuncture routine", hcpcs: "36415", rev: "0300", dept: "Laboratory", tag: "clean", units: 9800 });
add({ code: "30081003", desc: "Urinalysis auto w/o scope", hcpcs: "81003", rev: "0307", dept: "Laboratory", tag: "clean", units: 1800 });
add({ code: "30081001", desc: "Urinalysis auto with scope", hcpcs: "81001", rev: "0307", dept: "Laboratory", tag: "clean", units: 650 });
add({ code: "30087086", desc: "Urine culture colony count", hcpcs: "87086", rev: "0306", dept: "Laboratory", tag: "clean", units: 900 });
add({ code: "30082803", desc: "Blood gases arterial", hcpcs: "82803", rev: "0300", dept: "Laboratory", tag: "clean", units: 260 });
add({ code: "30036600", desc: "Arterial puncture", hcpcs: "36600", rev: "0300", dept: "Laboratory", tag: "clean (collection code under 030x)", units: 240 });
add({ code: "30085610", desc: "Prothrombin time", hcpcs: "85610", rev: "0305", dept: "Laboratory", tag: "clean", units: 1500 });
add({ code: "30084443", desc: "TSH", hcpcs: "84443", rev: "0301", dept: "Laboratory", tag: "clean", units: 760 });
add({ code: "30080061", desc: "Lipid panel (inactive build)", hcpcs: "", rev: "0301", price: 0, dept: "Laboratory", tag: "D-ZERO-PRICE-NO-VOLUME (6.5) D-MISSING-HCPCS (S.4)", units: 0 });
// Blood bank (rev 038x / 039x; one exported as "381")
add({ code: "38009016", desc: "Packed red cells leukoreduced", hcpcs: "P9016", rev: "381", price: 650, dept: "Blood Bank", tag: "clean leading-zero-rev (must not fire 1.8)", units: 140 });
add({ code: "38009017", desc: "Fresh frozen plasma unit", hcpcs: "P9017", rev: "0300", price: 300, dept: "Blood Bank", tag: "D-BLOOD-REV (1.8)", units: 40 });
add({ code: "39036430", desc: "Transfusion blood component", hcpcs: "36430", rev: "0391", dept: "Blood Bank", tag: "clean", units: 150 });
// Radiology
add({ code: "32071046", desc: "XR chest 2 views", hcpcs: "71046", rev: "0324", dept: "Radiology", tag: "clean", units: 5400 });
add({ code: "32071045", desc: "XR chest 1 view", hcpcs: "71045", rev: "0324", dept: "Radiology", tag: "clean", units: 3300 });
add({ code: "32071047", desc: "XR chest 2 views portable", hcpcs: "71046", rev: "0324", price: 460, dept: "Radiology", tag: "D-PRICE-VARIANCE (3.2, 3.2b) D-MARKUP-HIGH (MK.high)", units: 400 });
add({ code: "32073560", desc: "XR knee 1-2 views", hcpcs: "73560", rev: "0320", dept: "Radiology", tag: "D-LATERALITY-MISSING (R1)", units: 700 });
add({ code: "32073562", desc: "XR knee 3 views right", hcpcs: "73562", m1: "RT", rev: "0320", dept: "Radiology", tag: "clean (RT/LT pair, same price: must not fire 1.11)", units: 300 });
add({ code: "32073563", desc: "XR knee 3 views left", hcpcs: "73562", m1: "LT", rev: "0320", dept: "Radiology", tag: "clean (RT/LT pair)", units: 290 });
add({ code: "32073564", desc: "XR knee 3 views bilateral", hcpcs: "73562", m1: "50", rev: "0320", dept: "Radiology", tag: "D-BILATERAL-OVERPRICED (10)", units: 25 });
add({ code: "32073610", desc: "XR ankle complete right", hcpcs: "73610", m1: "RT", rev: "0320", dept: "Radiology", tag: "clean", units: 260 });
add({ code: "32073611", desc: "XR ankle complete left", hcpcs: "73610", m1: "LT", rev: "0320", dept: "Radiology", tag: "clean", units: 255 });
add({ code: "40276882", desc: "US limited joint bilateral", hcpcs: "76882", m1: "50", rev: "0402", dept: "Radiology", tag: "D-BILATERAL-NO-UNILATERAL (10.B)", units: 30 });
add({ code: "35070450", desc: "CT head w/o contrast", hcpcs: "70450", rev: "0351", dept: "CT", tag: "D-DUPLICATE (1.11)", units: 1900, price: 372.93 });
add({ code: "35070451", desc: "CT head w/o contrast (dup build)", hcpcs: "70450", rev: "0351", price: 372.93, dept: "CT", tag: "D-DUPLICATE (1.11)", units: 15 });
add({ code: "35074177", desc: "CT abd pelvis with contrast", hcpcs: "74177", rev: "0352", dept: "CT", tag: "clean", units: 1500 });
add({ code: "35074176", desc: "CT abd pelvis w/o contrast", hcpcs: "74176", rev: "0352", dept: "CT", tag: "clean", units: 800 });
add({ code: "61070553", desc: "MRI brain w/o and w contrast", hcpcs: "70553", rev: "0611", dept: "MRI", tag: "clean", units: 600 });
add({ code: "61072148", desc: "MRI lumbar spine w/o contrast", hcpcs: "72148", rev: "0612", dept: "MRI", tag: "clean", units: 700 });
add({ code: "61073721", desc: "MRI joint lower extremity right", hcpcs: "73721", m1: "RT", rev: "0614", dept: "MRI", tag: "clean", units: 150 });
add({ code: "61073722", desc: "MRI joint lower extremity left", hcpcs: "73721", m1: "LT", rev: "0614", dept: "MRI", tag: "clean", units: 140 });
add({ code: "25509967", desc: "Contrast LOCM 300-399 per ml", hcpcs: "Q9967", rev: "0255", dept: "Pharmacy", tag: "clean", units: 90000 });
add({ code: "32099999", desc: "Radiology charge no code", rev: "0320", price: 85, dept: "Radiology", tag: "D-MISSING-HCPCS (S.4)", units: 40 });
add({ code: "34078452", desc: "Myocardial perfusion SPECT multiple", hcpcs: "78452", rev: "0341", dept: "Nuclear Medicine", tag: "clean", units: 260 });
add({ code: "34309500", desc: "Tc99m sestamibi per dose", hcpcs: "A9500", rev: "0343", price: 180, dept: "Nuclear Medicine", tag: "clean", units: 250 });
// Infusion / drug administration (rev 0260)
add({ code: "26096360", desc: "Hydration IV initial hour", hcpcs: "96360", rev: "0260", dept: "Infusion", tag: "clean", units: 1400 });
add({ code: "26096361", desc: "Hydration IV each addl hour", hcpcs: "96361", rev: "0260", dept: "Infusion", tag: "clean", units: 900 });
add({ code: "26096365", desc: "IV infusion therapy initial hour", hcpcs: "96365", rev: "0260", dept: "Infusion", tag: "clean", units: 1100 });
add({ code: "26096366", desc: "IV infusion therapy addl hour", hcpcs: "96366", rev: "0260", dept: "Infusion", tag: "clean", units: 600 });
add({ code: "26096374", desc: "IV push single drug", hcpcs: "96374", rev: "0260", dept: "Infusion", tag: "M (other half)", units: 2300 });
add({ code: "26096375", desc: "IV push each addl drug", hcpcs: "96375", rev: "0260", dept: "Infusion", tag: "clean", units: 1900 });
add({ code: "26096372", desc: "Injection SC/IM", hcpcs: "96372", rev: "0260", dept: "Infusion", tag: "clean", units: 1700 });
add({ code: "26096413", desc: "Chemo IV infusion first hour", hcpcs: "96413", rev: "0335", dept: "Infusion", tag: "clean", units: 300 });
// Pharmacy (rev 0636 / 0250 / 0637)
add({ code: "63602405", desc: "Ondansetron inj per 1 mg", hcpcs: "J2405", rev: "0636", dept: "Pharmacy", ndc: "00409475503", tag: "clean", units: 8000 });
add({ code: "63601100", desc: "Dexamethasone inj per 1 mg", hcpcs: "J1100", rev: "0636", dept: "Pharmacy", ndc: "63323016501", tag: "clean", units: 6000 });
add({ code: "63600696", desc: "Ceftriaxone inj per 250 mg", hcpcs: "J0696", rev: "0636", dept: "Pharmacy", ndc: "60505075004", tag: "clean", units: 2500 });
add({ code: "63600690", desc: "Cefazolin inj per 500 mg", hcpcs: "J0690", rev: "0636", dept: "Pharmacy", ndc: "00143992490", tag: "D-NDC-MISMATCH (NDC)", units: 3000 });
add({ code: "63602250", desc: "Midazolam inj per 1 mg", hcpcs: "J2250", rev: "0636", dept: "Pharmacy", ndc: "00409230512", tag: "D-INACTIVE-FORMULARY (INF)", units: 400 });
add({ code: "63602270", desc: "Morphine sulfate inj per 10 mg", hcpcs: "J2270", rev: "0636", dept: "Pharmacy", ndc: "00641612525", tag: "D-UOM-MISMATCH (UOM)", units: 500 });
add({ code: "63609312", desc: "Rituximab 500 mg vial", hcpcs: "J9312", rev: "0636", price: 9000, dept: "Pharmacy", ndc: "50242005121", tag: "D-PHARM-BILLING-UNIT (PBU)", units: 60 });
add({ code: "63603420", desc: "Vitamin B12 inj 1000 mcg", hcpcs: "J3420", rev: "0636", dept: "Pharmacy", ndc: "00517003125", tag: "clean", units: 700 });
add({ code: "63601885", desc: "Ketorolac inj per 15 mg", hcpcs: "J1885", rev: "0636", dept: "Pharmacy", ndc: "00409379501", tag: "D-MULTIPLIER-VERIFY (7)", units: 2400 });
add({ code: "63607030", desc: "Normal saline 1000 cc", hcpcs: "J7030", rev: "0258", dept: "Pharmacy", tag: "clean", units: 5000 });
add({ code: "63607613", desc: "Albuterol inhalation per 1 mg", hcpcs: "J7613", rev: "0636", dept: "Pharmacy", tag: "clean", units: 3000 });
add({ code: "63603301", desc: "Triamcinolone inj per 10 mg", hcpcs: "J3301", rev: "0636", dept: "Pharmacy", tag: "clean", units: 900 });
add({ code: "63608499", desc: "Oral prescription drug non chemo", hcpcs: "J8499", rev: "0250", price: 12, dept: "Pharmacy", tag: "D-NONCOVERED-E1 (SI.E1)", units: 300 });
add({ code: "63700100", desc: "Docusate 100 mg cap take-home", rev: "0637", price: 9, dept: "Pharmacy", tag: "D-SELF-ADMIN-637 (637) D-NONBILLABLE (2.1)", units: 1200 });
add({ code: "63700200", desc: "Acetaminophen 325 mg tab", rev: "0637", price: 4, dept: "Pharmacy", tag: "D-SELF-ADMIN-637 (637)", units: 2600 });
add({ code: "63609686", desc: "Influenza vaccine quadrivalent 0.5 ml", hcpcs: "90686", rev: "0636", price: 65, dept: "Pharmacy", tag: "D-VACCINE-NO-GCODE (2b)", units: 900 });
add({ code: "77100471", desc: "Immunization admin first", hcpcs: "90471", rev: "0771", dept: "Clinic", tag: "clean", units: 1100 });
add({ code: "63600131", desc: "Acetaminophen IV per 10 mg", hcpcs: "J0131", rev: "0636", dept: "Pharmacy", tag: "clean", units: 900 });
add({ code: "63600132", desc: "Acetaminophen IV per 10 mg (2027 build)", hcpcs: "J0131", rev: "0636", price: 0, dept: "Pharmacy", eff: "2027-01-01", tag: "NOT-YET-EFFECTIVE (6.5 suppressed)", units: 0 });
// Surgery / OR (rev 0360), anesthesia (0370), recovery (0710)
add({ code: "36029881", desc: "Knee arthroscopy meniscectomy", hcpcs: "29881", rev: "0360", dept: "Surgery", tag: "clean", units: 260 });
add({ code: "36029877", desc: "Knee arthroscopy debridement", hcpcs: "29877", rev: "0360", dept: "Surgery", tag: "clean", units: 120 });
add({ code: "36027447", desc: "Total knee arthroplasty", hcpcs: "27447", rev: "0360", dept: "Surgery", tag: "clean (C1776 is in the CDM)", units: 180 });
add({ code: "27801776", desc: "Knee joint implant system", hcpcs: "C1776", rev: "278", price: 9800, dept: "Supply", tag: "clean leading-zero-rev (must not fire 1.9)", units: 180 });
add({ code: "36033208", desc: "Insert dual chamber cardiac pacing system", hcpcs: "33208", rev: "0360", dept: "Surgery", tag: "D-DEVICE-NO-CCODE (2c.F)", units: 35 });
add({ code: "36036561", desc: "Tunneled central venous port insert", hcpcs: "36561", rev: "0360", dept: "Surgery", tag: "clean", units: 90 });
add({ code: "27801788", desc: "Port indwelling implantable", hcpcs: "C1788", rev: "0278", price: 1400, dept: "Supply", tag: "clean", units: 85 });
add({ code: "36047562", desc: "Laparoscopic cholecystectomy", hcpcs: "47562", rev: "0360", dept: "Surgery", tag: "clean", units: 210 });
add({ code: "36049505", desc: "Inguinal hernia repair initial", hcpcs: "49505", rev: "0360", dept: "Surgery", tag: "clean", units: 150 });
add({ code: "36066984", desc: "Cataract removal with IOL", hcpcs: "66984", rev: "0360", dept: "Surgery", tag: "clean", units: 400 });
add({ code: "36011100", desc: "Skin biopsy single lesion", hcpcs: "11100", rev: "0360", price: 380, dept: "Surgery", tag: "D-RETIRED-CODE (12)", units: 45 });
add({ code: "36019999", desc: "Arthroscopy shoulder custom", hcpcs: "J12A5", rev: "0360", price: 1200, dept: "Surgery", tag: "D-INVALID-CODE (CODE.invalid)", units: 3 });
add({ code: "36064999", desc: "Unlisted procedure nervous system", hcpcs: "64999", rev: "0360", price: 2200, dept: "Surgery", tag: "D-UNLISTED (3.3)", units: 6 });
add({ code: "36064484", desc: "Transforaminal epidural add'l level", hcpcs: "64484", rev: "0360", dept: "Surgery", tag: "D-ADDON-NO-PRIMARY (A1)", units: 40 });
add({ code: "36020610", desc: "Arthrocentesis major joint", hcpcs: "20610", rev: "0761", dept: "Treatment Room", tag: "clean", units: 500 });
add({ code: "36020611", desc: "Arthrocentesis major joint bilateral", hcpcs: "20610", m1: "50", rev: "0761", price: 170, dept: "Treatment Room", tag: "D-BILATERAL-UNDERPRICED (10)", units: 20 });
add({ code: "36011042", desc: "Debridement subq first 20 sq cm", hcpcs: "11042", rev: "0360", dept: "Surgery", tag: "clean", units: 300 });
add({ code: "36000000", desc: "OR misc", hcpcs: "", rev: "", price: 50, dept: "Surgery", tag: "D-NO-REV-CODE (S.2)", units: 12 });
add({ code: "36000001", desc: "Misc", hcpcs: "", rev: "0360", price: 25, dept: "Surgery", tag: "D-VAGUE-DESC (S.3) D-MISSING-HCPCS (S.4)", units: 30 });
add({ code: "36029882", desc: "Knee arthroscopy meniscectomy ZZ build", hcpcs: "29880", m1: "ZZ", rev: "0360", dept: "Surgery", tag: "D-INVALID-MODIFIER (MOD.invalid)", units: 14 });
add({ code: "37000001", desc: "Anesthesia OR first 30 min", rev: "0370", price: 900, dept: "Anesthesia", tag: "clean (rev 037x needs no HCPCS)", units: 900 });
add({ code: "71000001", desc: "Recovery room first 30 min", rev: "0710", price: 700, dept: "Recovery", tag: "clean", units: 900 });
add({ code: "36043239", desc: "EGD with biopsy", hcpcs: "43239", rev: "0750", dept: "Endoscopy", tag: "clean", units: 420 });
add({ code: "36045380", desc: "Colonoscopy with biopsy", hcpcs: "45380", rev: "0750", dept: "Endoscopy", tag: "clean", units: 380 });
add({ code: "36045385", desc: "Colonoscopy snare removal", hcpcs: "45385", rev: "0750", dept: "Endoscopy", tag: "clean", units: 260 });
// Supplies / DME
add({ code: "27200001", desc: "Suture kit sterile", rev: "0272", price: 45, dept: "Supply", tag: "clean (rev 0272 needs no HCPCS)", units: 2200 });
add({ code: "27204649", desc: "Surgical supply miscellaneous tray", hcpcs: "A4649", rev: "0272", price: 60, dept: "Supply", tag: "clean", units: 1800 });
add({ code: "29000001", desc: "Crutches underarm adult pair", hcpcs: "E0114", rev: "0290", price: 95, dept: "Supply", tag: "D-DME-REV (1.7)", units: 160 });
add({ code: "27800099", desc: "Bone anchor implant", rev: "0278", price: 850, dept: "Supply", tag: "D-REV278-NO-CCODE (2c.R) D-MISSING-HCPCS (S.4)", units: 70 });
add({ code: "27000310", desc: "Knee immobilizer universal", hcpcs: "L1830", rev: "0270", price: 140, dept: "Supply", tag: "D-ITEM-MASTER-DEVICE (IM.device) SIA inventory", units: 120 });
add({ code: "27000320", desc: "Wound dressing foam 4x4", hcpcs: "A6212", rev: "0270", price: 28, dept: "Supply", tag: "D-ITEM-MASTER-REV (IM.rev)", units: 900 });
add({ code: "99000001", desc: "Guest tray meal", rev: "0990", price: 12, dept: "Nutrition", tag: "D-NONBILLABLE (2.1)", units: 300 });
// Therapy / clinic
add({ code: "42097110", desc: "PT therapeutic exercise 15 min", hcpcs: "97110", rev: "0420", price: 25, dept: "Physical Therapy", ruMod: "GP", tag: "D-SIA-BELOW-FEE (SIA) D-MISSING-MOD-FROM-RU (13)", units: 5200 });
add({ code: "42097140", desc: "PT manual therapy 15 min", hcpcs: "97140", rev: "0420", dept: "Physical Therapy", tag: "SIA inventory (internal)", units: 3100 });
add({ code: "51000463", desc: "Hospital outpatient clinic visit", hcpcs: "G0463", rev: "0510", price: 210, dept: "Clinic", tag: "clean", units: 8800 });
add({ code: "51099213", desc: "Clinic visit established low", hcpcs: "99213", rev: "0510", dept: "Clinic", tag: "D-SI-B-G0463 (8.B)", units: 300 });
add({ code: "41094640", desc: "Airway inhalation treatment", hcpcs: "94640", rev: "0410", dept: "Respiratory", tag: "clean", units: 2600 });
add({ code: "36093880", desc: "Zero price procedure with volume", hcpcs: "11042", m1: "", rev: "0360", price: 0, dept: "Surgery", tag: "D-ZERO-PRICE-WITH-VOLUME (6.5)", units: 25 });

// More clean volume lines (no seeded defect)
add({ code: "30085730", desc: "Thromboplastin time partial", hcpcs: "85730", rev: "0305", dept: "Laboratory", tag: "clean", units: 1300 });
add({ code: "30084153", desc: "PSA total", hcpcs: "84153", rev: "0301", dept: "Laboratory", tag: "clean", units: 420 });
add({ code: "30080076", desc: "Hepatic function panel", hcpcs: "80076", rev: "0301", dept: "Laboratory", tag: "L1 (82247 etc. not in CDM; fires only if a component is)", units: 900 });
add({ code: "30080069", desc: "Renal function panel", hcpcs: "80069", rev: "0301", dept: "Laboratory", tag: "L1 (components 82565, 82947, 84132 are in the CDM)", units: 300 });
add({ code: "30087880", desc: "Strep A rapid antigen", hcpcs: "87880", rev: "0306", dept: "Laboratory", tag: "clean", units: 800 });
add({ code: "30086850", desc: "Antibody screen", hcpcs: "86850", rev: "0302", dept: "Laboratory", tag: "clean", units: 350 });
add({ code: "32072110", desc: "XR lumbosacral spine complete", hcpcs: "72110", rev: "0320", dept: "Radiology", tag: "clean", units: 600 });
add({ code: "32074018", desc: "XR abdomen 1 view", hcpcs: "74018", rev: "0320", dept: "Radiology", tag: "clean", units: 700 });
add({ code: "40276700", desc: "US abdomen complete", hcpcs: "76700", rev: "0402", dept: "Ultrasound", tag: "clean", units: 520 });
add({ code: "40276830", desc: "US transvaginal", hcpcs: "76830", rev: "0402", dept: "Ultrasound", tag: "clean", units: 260 });
add({ code: "40276805", desc: "US OB complete first gestation", hcpcs: "76805", rev: "0402", dept: "Ultrasound", tag: "clean", units: 300 });
add({ code: "40193970", desc: "Venous duplex lower extremity complete", hcpcs: "93970", rev: "0921", dept: "Vascular Lab", tag: "clean", units: 410 });
add({ code: "35070486", desc: "CT maxillofacial w/o contrast", hcpcs: "70486", rev: "0351", dept: "CT", tag: "clean", units: 90 });
add({ code: "35071250", desc: "CT chest w/o contrast", hcpcs: "71250", rev: "0352", dept: "CT", tag: "clean", units: 700 });
add({ code: "35071275", desc: "CT angiography chest", hcpcs: "71275", rev: "0352", dept: "CT", tag: "clean", units: 450 });
add({ code: "61070551", desc: "MRI brain w/o contrast", hcpcs: "70551", rev: "0611", dept: "MRI", tag: "clean", units: 300 });
add({ code: "48093000", desc: "ECG complete with interpretation", hcpcs: "93000", rev: "0730", dept: "Cardiology", tag: "clean", units: 500 });
add({ code: "48093017", desc: "Cardiovascular stress test tracing", hcpcs: "93017", rev: "0482", dept: "Cardiology", tag: "clean", units: 180 });
add({ code: "36045378", desc: "Colonoscopy diagnostic", hcpcs: "45378", rev: "0750", dept: "Endoscopy", tag: "clean", units: 330 });
add({ code: "36043235", desc: "EGD diagnostic", hcpcs: "43235", rev: "0750", dept: "Endoscopy", tag: "clean", units: 180 });
add({ code: "36019120", desc: "Excision breast lesion", hcpcs: "19120", rev: "0360", dept: "Surgery", tag: "clean", units: 60 });
add({ code: "36042820", desc: "Tonsillectomy and adenoidectomy", hcpcs: "42820", rev: "0360", dept: "Surgery", tag: "clean", units: 45 });
add({ code: "36029826", desc: "Shoulder arthroscopy decompression", hcpcs: "29826", rev: "0360", dept: "Surgery", tag: "clean", units: 70 });
add({ code: "36062323", desc: "Lumbar epidural injection", hcpcs: "62323", rev: "0360", dept: "Surgery", tag: "clean", units: 210 });
add({ code: "42097161", desc: "PT evaluation low complexity", hcpcs: "97161", rev: "0424", dept: "Physical Therapy", tag: "SIA inventory (internal)", units: 900 });
add({ code: "41094760", desc: "Pulse oximetry single", hcpcs: "94760", rev: "0410", dept: "Respiratory", tag: "clean", units: 4000 });

// Register rules (Dec 2026): lines for the remaining register checks (appended so earlier ids and prices are unchanged)
add({ code: "36044140", desc: "Partial colectomy", hcpcs: "44140", rev: "0360", dept: "Surgery", tag: "D-IPO-CDM (IPO.cdm) D-SOFT-HARD (SHC.hardcoded); claims: IPO.claim", units: 30 });
add({ code: "76200378", desc: "Observation per hour", hcpcs: "G0378", rev: "0762", price: 60, dept: "Observation", tag: "clean; claims: OBS.under8, OBS.no_visit", units: 4000 });
add({ code: "76200379", desc: "Direct referral for observation", hcpcs: "G0379", rev: "0762", price: 400, dept: "Observation", tag: "clean; claims: OBS.no_hours", units: 120 });
add({ code: "40377067", desc: "Screening mammography with CAD", hcpcs: "77067", rev: "0403", dept: "Mammography", tag: "clean", units: 1500 });
add({ code: "40177066", desc: "Diagnostic mammography with CAD", hcpcs: "77066", rev: "0401", dept: "Mammography", tag: "clean; claims: COB.mammo_no_gg", units: 300 });
add({ code: "63707620", desc: "Albuterol ipratropium inhalation solution", hcpcs: "J7620", rev: "0637", price: 6, dept: "Pharmacy", tag: "D-SAD-EXCEPTION (637.exception)", units: 200 });
add({ code: "51915271", desc: "Skin substitute application trunk first 25 sq cm", hcpcs: "15271", rev: "0360", dept: "Wound Care", tag: "D-SKIN-NO-PRODUCT (SKIN.no_product) D-SOFT-HARD (SHC.hardcoded); claims: SKIN.claim_no_product; GL routing (q10)", units: 40 });
add({ code: "51915272", desc: "Skin substitute application trunk each addl 25 sq cm", hcpcs: "15272", rev: "0360", price: 0, dept: "Wound Care", tag: "D-SKIN-ADDON-ZERO (SKIN.addon_zero, 6.5) D-SOFT-HARD (SHC.hardcoded)", units: 30 });

// prices
for (const l of L) {
  if (l.price === undefined || l.price === "auto") l.price = cleanPrice(l.hcpcs || "", l.fb ?? 100);
}
// Seeded price defects on top of clean prices
const byCode = (c: string) => L.find((l) => l.code === c)!;
byCode("32073564").price = r2((byCode("32073562").price as number) * 2.2);   // bilateral 2.2x unilateral
byCode("48003880").price = cleanPrice("93880", 600);                       // in band vs MPFS; low vs peer (peer file)
byCode("36093880").price = 0;

const CDM_HEADER = ["Charge Code", "Description", "HCPCS/CPT", "Modifier 1", "Modifier 2", "Modifier 3", "Revenue Code", "Price", "Units / Multiplier", "Department", "NDC", "Effective Date"];
const cdmRow = (l: Line) => [l.code, l.desc, l.hcpcs || "", l.m1 || "", l.m2 || "", l.m3 || "", l.rev || "", (l.price as number).toFixed(2), "1", l.dept, l.ndc || "", l.eff || ""];
writeCsv("01_charge_master.csv", CDM_HEADER, L.map(cdmRow));
// Same CDM as .xlsx with every cell as text (leading zeros kept the way Excel shows them).
{
  const aoa = [CDM_HEADER, ...L.map(cdmRow)];
  // Every cell written as a string (exceljs keeps strings as text cells).
  void writeWorkbook([{ name: "CDM", rows: aoa.map((r) => r.map((v) => String(v))) }])
    .then((bytes) => fs.writeFileSync(path.join(OUT, "01_charge_master.xlsx"), bytes));
}

// "After fixes" CDM: 9 defects corrected, 6 lines retired (dropped), everything else unchanged.
const FIXED: Record<string, Partial<Line>> = {
  "36011100": { hcpcs: "11102" },                          // retired 11100 -> 11102 (tangential biopsy)
  "36019999": { hcpcs: "29827" },                          // invalid J12A5 -> valid code
  "32073560": { m1: "RT" },                                // laterality added
  "30085025": { price: cleanPrice("85025", 30) },          // lab repriced into band
  "36000000": { rev: "0360", desc: "OR supply misc tray" }, // rev code assigned
  "29000001": { rev: "0274" },                             // DME to 0274
  "38009017": { rev: "0383" },                             // plasma to blood rev
  "36093880": { price: cleanPrice("11042", 300) },         // zero price fixed
};
const DROPPED = new Set(["45002840", "35070451", "99000001", "36029882", "30080061", "63600132", "36000001"]);
const after = L.filter((l) => !DROPPED.has(l.code)).map((l) => ({ ...l, ...(FIXED[l.code] || {}) }));
writeCsv("01b_charge_master_after_fixes.csv", CDM_HEADER, after.map(cdmRow));

// ── Revenue & Usage ──
const RU_HEADER = ["Charge Code", "HCPCS/CPT", "Modifier", "Department", "Units", "Gross Charges", "Visits", "Medicare $", "MC Adv", "MC+MA Total"];
writeCsv("02_revenue_usage.csv", RU_HEADER, L.map((l) => {
  const u = l.units ?? 50;
  const gross = r2(u * (l.price as number));
  const mc = r2(gross * 0.42), ma = r2(gross * 0.18);
  return [l.code, l.hcpcs || "", l.ruMod || "", l.dept, u, gross.toFixed(2), Math.max(0, Math.round(u * 0.8)), mc.toFixed(2), ma.toFixed(2), (mc + ma).toFixed(2)];
}));

// ── Formulary (spec columns: Charge Code, Drug Name, NDC, HCPCS, Package Amount, Package Unit, Strength, Active) ──
const F_HEADER = ["Charge Code", "Drug Name", "NDC", "HCPCS", "Package Amount", "Package Unit", "Strength", "Active"];
writeCsv("03_formulary.csv", F_HEADER, [
  ["63602405", "Ondansetron 2 mg/ml 2 ml vial", "00409475503", "J2405", "4", "MG", "2 mg/ml", "Y"],
  ["63601100", "Dexamethasone 4 mg/ml 1 ml vial", "63323016501", "J1100", "4", "MG", "4 mg/ml", "Y"],
  ["63600696", "Ceftriaxone 1 g vial", "60505075004", "J0696", "1", "G", "1 g", "Y"],
  ["63600690", "Cefazolin 1 g vial", "00143992400", "J0690", "1", "G", "1 g", "Y"],          // NDC differs from CDM (00143992490)
  ["63602250", "Midazolam 1 mg/ml 2 ml vial", "00409230512", "J2250", "2", "MG", "1 mg/ml", "N"], // inactive, still billed
  ["63602270", "Morphine 10 mg/ml 1 ml vial", "00641612525", "J2270", "1", "ML", "10 mg/ml", "Y"], // package in mL vs HCPCS per 10 mg
  ["63609312", "Rituximab 500 mg/50 ml vial", "50242005121", "J9312", "500", "MG", "10 mg/ml", "Y"], // priced per vial
  ["63603420", "Cyanocobalamin 1000 mcg/ml vial", "00517003125", "J3420", "1000", "MCG", "1000 mcg/ml", "Y"],
  ["63601885", "Ketorolac 30 mg/ml vial", "00409379501", "J1885", "30", "MG", "30 mg/ml", "Y"],
]);

// ── Claims extract (~1,500 lines, de-identified) ──
const PAYERS = ["Medicare", "Medicaid", "BCBS Commercial", "Aetna", "UnitedHealthcare", "Self Pay"];
const CE_HEADER = ["Claim Number", "Line Control Number", "Service Date", "HCPCS/CPT", "Modifier 1", "Modifier 2", "Revenue Code", "Units", "Diagnosis", "Place of Service", "Billed Amount", "Allowed Amount", "Paid Amount", "Contractual Adjustment", "Patient Responsibility", "Denial Code (CARC)", "RARC", "CAS Group", "Payer"];
const ce: any[][] = [];
let claimNo = 700000;
const priceOf = (h: string) => { const l = L.find((x) => x.hcpcs === h && !x.m1); return l ? (l.price as number) : 150; };
interface CL { h?: string; rev: string; units?: number; mod1?: string; mod2?: string; dOff?: number; billed?: number; denial?: { carc: string; rarc?: string; group: string } }
function claim(lines: CL[], o: { payer?: string; dx: string; pos?: string; allowedPct?: number; contractualCarc?: string }) {
  const id = `GV${claimNo++}`;
  const payer = o.payer || pickOne(PAYERS);
  const month = 1 + Math.floor(rnd() * 9);
  const day = 1 + Math.floor(rnd() * 27);
  const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  lines.forEach((l, i) => {
    const units = l.units ?? 1;
    const billed = r2(l.billed ?? (l.h ? priceOf(l.h) * units : 400));
    let allowed = r2(billed * (o.allowedPct ?? (payer === "Medicare" ? 0.28 : payer === "Medicaid" ? 0.22 : payer === "Self Pay" ? 0 : 0.55)));
    let paid = allowed, contractual = r2(billed - allowed), pr = 0, carc = "", rarc = "", group = "";
    if (payer === "Self Pay") { allowed = 0; paid = 0; contractual = 0; pr = billed; carc = ""; }
    else if (l.denial) { allowed = 0; paid = 0; contractual = billed; carc = l.denial.carc; rarc = l.denial.rarc || ""; group = l.denial.group; }
    else {
      // paid line: contractual write-off (CARC 45) and sometimes deductible/coinsurance (PR 1/2)
      carc = o.contractualCarc ?? (rnd() < 0.15 ? "CO-45" : "45"); group = "CO";
      if (rnd() < 0.2) { pr = r2(allowed * 0.2); paid = r2(allowed - pr); carc = rnd() < 0.5 ? "1" : "2"; group = "PR"; }
    }
    const lineDate = l.dOff ? new Date(Date.parse(date + "T00:00:00Z") + l.dOff * 86400000).toISOString().slice(0, 10) : date;
    ce.push([id, `${id}-${i + 1}`, lineDate, l.h || "", l.mod1 || "", l.mod2 || "", l.rev, units, o.dx, o.pos || "22", billed.toFixed(2), allowed.toFixed(2), paid.toFixed(2), contractual.toFixed(2), pr.toFixed(2), carc, rarc, group, payer]);
  });
}
const rep = (n: number, f: (i: number) => void) => { for (let i = 0; i < n; i++) f(i); };

// ED chest pain: 30 with ECG, 30 without -> 50% < 80% floor  => CC13.chestpain (anchor 99284)
rep(30, () => claim([{ h: "99284", rev: "0450" }, { h: "93005", rev: "0730" }, { h: "85025", rev: "0305" }, { h: "36415", rev: "0300" }], { dx: "R07.9" }));
rep(30, () => claim([{ h: "99284", rev: "0450" }, { h: "85025", rev: "0305" }, { h: "36415", rev: "0300" }], { dx: "R07.89" }));
// ED asthma: 24 with nebulizer, 6 without -> 80% >= 40% (clean)
rep(24, () => claim([{ h: "99283", rev: "0450" }, { h: "94640", rev: "0410" }, { h: "J7613", rev: "0636", units: 3 }], { dx: "J45.901" }));
rep(6, () => claim([{ h: "99283", rev: "0450" }, { h: "71046", rev: "0324" }], { dx: "J45.909" }));
// ED UTI: 20 with UA, 4 without -> 83% >= 70% (clean)
rep(20, () => claim([{ h: "99283", rev: "0450" }, { h: "81003", rev: "0307" }, { h: "87086", rev: "0306" }], { dx: "N39.0" }));
rep(4, () => claim([{ h: "99283", rev: "0450" }], { dx: "N39.0" }));
// ED infusion (clean) - some lines denied CO-97 on the add-on push => DEN.97 (anchor 96375)
rep(32, (i) => claim([{ h: "99284", rev: "0450" }, { h: "96374", rev: "0260" }, { h: "J2405", rev: "0636", units: 4 }, { h: "96375", rev: "0260", denial: i < 12 ? { carc: "97", rarc: "M15", group: "CO" } : undefined }, { h: "J1100", rev: "0636", units: 8 }], { dx: "R11.2", payer: i < 12 ? "UnitedHealthcare" : undefined }));
// Drug with no administration (CC.drug_no_admin, anchor J2405)
rep(9, () => claim([{ h: "99283", rev: "0450" }, { h: "J2405", rev: "0636", units: 4 }], { dx: "R11.10" }));
// Administration with no drug (CC.admin_no_drug, anchor 96374)
rep(5, () => claim([{ h: "99283", rev: "0450" }, { h: "96374", rev: "0260" }], { dx: "R51.9" }));
// Add-on push with no initial (CC.addon_no_initial, anchor 96375)
rep(4, () => claim([{ h: "99284", rev: "0450" }, { h: "96375", rev: "0260" }, { h: "J1100", rev: "0636", units: 4 }], { dx: "R11.2" }));
// Collection with no lab test (CC.coll_no_lab, anchor 36415; gated CC-6)
rep(6, () => claim([{ h: "G0463", rev: "0510" }, { h: "36415", rev: "0300" }], { dx: "Z00.00" }));
// Labs (clean) + NCCI PTP pair 80053+82947 (indicator 0) on 5 claims => NCCI.ptp.0 (anchor 82947)
rep(40, () => claim([{ h: "G0463", rev: "0510" }, { h: "36415", rev: "0300" }, { h: "80053", rev: "0301" }, { h: "85025", rev: "0305" }], { dx: "E11.9" }));
rep(5, () => claim([{ h: "36415", rev: "0300" }, { h: "80053", rev: "0301" }, { h: "82947", rev: "0301" }], { dx: "E11.65" }));
// MUE: 36415 billed 3 units (outpatient hospital MUE = 2) on 3 claims => NCCI.mue (anchor 36415)
rep(3, () => claim([{ h: "36415", rev: "0300", units: 3 }, { h: "85025", rev: "0305" }], { dx: "D64.9" }));
// CO-16 on 85025 (4 lines) => DEN.16
rep(4, () => claim([{ h: "36415", rev: "0300" }, { h: "85025", rev: "0305", denial: { carc: "16", rarc: "N290", group: "CO" } }], { dx: "D64.9", payer: "Medicaid" }));
// OR (clean): procedure + anesthesia 037x + recovery 071x + supply
rep(30, () => claim([{ h: "29881", rev: "0360" }, { rev: "0370", billed: 900 }, { rev: "0710", billed: 700 }, { rev: "0272", billed: 45 }], { dx: "M23.221" }));
rep(8, () => claim([{ h: "27447", rev: "0360" }, { h: "C1776", rev: "0278" }, { rev: "0370", billed: 1800 }, { rev: "0710", billed: 1400 }], { dx: "M17.11" }));
// OR with no anesthesia (CC2.or_no_anesthesia, anchor 29881; gated CC-2)
rep(6, () => claim([{ h: "29881", rev: "0360" }, { rev: "0710", billed: 700 }], { dx: "M23.222" }));
// OR with no recovery (CC2.or_no_recovery, anchor 29877; gated CC-2)
rep(4, () => claim([{ h: "29877", rev: "0360" }, { rev: "0370", billed: 900 }], { dx: "M94.261" }));
// NCCI PTP 29881+29877 indicator 1: 3 claims with no modifier (fires, anchor 29877), 2 with 59 (cleared)
rep(3, () => claim([{ h: "29881", rev: "0360" }, { h: "29877", rev: "0360" }, { rev: "0370", billed: 900 }, { rev: "0710", billed: 700 }], { dx: "M23.221" }));
rep(2, () => claim([{ h: "29881", rev: "0360" }, { h: "29877", rev: "0360", mod1: "59" }, { rev: "0370", billed: 900 }, { rev: "0710", billed: 700 }], { dx: "M23.221" }));
// Vaccines: Medicare with 90471 and no G0008 (CC12.vaccine_gcode, anchor 90686)
rep(6, () => claim([{ h: "90686", rev: "0636" }, { h: "90471", rev: "0771" }], { dx: "Z23", payer: "Medicare" }));
rep(10, () => claim([{ h: "90686", rev: "0636" }, { h: "90471", rev: "0771" }], { dx: "Z23", payer: "BCBS Commercial" }));
// Vaccine product with no administration (CC2.imm_product_no_admin, anchor 90686; gated CC-5)
rep(3, () => claim([{ h: "90686", rev: "0636" }, { h: "G0463", rev: "0510" }], { dx: "Z23", payer: "Aetna" }));
// Contrast: clean (exam + agent), exam with no agent (CC2.img_contrast_no_agent, anchor 74177), agent with no contrast exam (anchor Q9967)
rep(22, () => claim([{ h: "74177", rev: "0352" }, { h: "Q9967", rev: "0255", units: 100 }, { h: "99284", rev: "0450" }], { dx: "R10.9" }));
rep(5, () => claim([{ h: "74177", rev: "0352" }, { h: "99284", rev: "0450" }], { dx: "R10.31" }));
rep(2, () => claim([{ h: "74176", rev: "0352" }, { h: "Q9967", rev: "0255", units: 100 }], { dx: "N20.0" }));
// MRI (clean) + CO-50 medical necessity on 3 Medicaid MRIs => DEN.50
rep(20, () => claim([{ h: "70553", rev: "0611" }, { h: "A9585", rev: "0636", units: 75, billed: 260 }], { dx: "G43.909" }));
rep(3, () => claim([{ h: "70553", rev: "0611", denial: { carc: "50", rarc: "N115", group: "CO" } }, { h: "A9585", rev: "0636", units: 75, billed: 260 }], { dx: "R51.9", payer: "Medicaid" }));
// Knee x-ray with CO-4 (modifier inconsistent) on 3 lines => DEN.4
rep(25, () => claim([{ h: "73562", rev: "0320", mod1: pickOne(["RT", "LT"]) }, { h: "G0463", rev: "0510" }], { dx: "M25.561" }));
rep(3, () => claim([{ h: "73560", rev: "0320", denial: { carc: "4", rarc: "N519", group: "CO" } }], { dx: "M25.562" }));
// Blood: clean (product + transfusion), product with no transfusion (CC2.blood_product_no_admin, anchor P9016; gated CC-3)
rep(8, () => claim([{ h: "P9016", rev: "0381", units: 2 }, { h: "36430", rev: "0391" }], { dx: "D62" }));
rep(3, () => claim([{ h: "P9016", rev: "0381" }, { h: "85025", rev: "0305" }], { dx: "D62" }));
// Device procedure: clean (with C-code), without C-code (CC2.dev_proc_no_ccode, anchor 36561; gated CC-4)
rep(6, () => claim([{ h: "36561", rev: "0360" }, { h: "C1788", rev: "0278" }, { rev: "0370", billed: 600 }, { rev: "0710", billed: 500 }], { dx: "C50.911" }));
rep(3, () => claim([{ h: "36561", rev: "0360" }, { rev: "0370", billed: 600 }, { rev: "0710", billed: 500 }], { dx: "C18.9" }));
// Nuclear medicine: clean (with radiopharmaceutical), without (CC2.img_nucmed_no_radiopharm, anchor 78452)
rep(6, () => claim([{ h: "78452", rev: "0341" }, { h: "A9500", rev: "0343" }], { dx: "R07.9" }));
rep(2, () => claim([{ h: "G0463", rev: "0510" }, { h: "78452", rev: "0341" }], { dx: "I25.10" }));
// Hydration + separately charged IV fluid (CC2.inf_hydration_plus_fluid, anchor 96360)
rep(4, () => claim([{ h: "99284", rev: "0450" }, { h: "96360", rev: "0260" }, { h: "J7030", rev: "0258" }], { dx: "E86.0" }));
rep(10, () => claim([{ h: "99284", rev: "0450" }, { h: "96360", rev: "0260" }, { h: "96361", rev: "0260", units: 2 }], { dx: "E86.0" }));
// Inhaled drug with no breathing treatment (CC2.inf_inhale_no_treatment, anchor J7613)
rep(3, () => claim([{ h: "99283", rev: "0450" }, { h: "J7613", rev: "0636", units: 3 }], { dx: "J44.1" }));
// Chemotherapy: clean (J9312 + 96413); with non-chemo admin (CC11.chemo_drug_nonchemo_admin, anchor J9312)
rep(5, () => claim([{ h: "J9312", rev: "0636", units: 50, billed: 9000 }, { h: "96413", rev: "0335" }], { dx: "C83.30" }));
rep(3, () => claim([{ h: "J9312", rev: "0636", units: 50, billed: 9000 }, { h: "96365", rev: "0260" }], { dx: "C83.30" }));
// Injection-only drug with only an infusion code (CC11.inj_drug_infusion_admin, anchor J3420)
rep(3, () => claim([{ h: "J3420", rev: "0636" }, { h: "96365", rev: "0260" }], { dx: "D51.0" }));
rep(8, () => claim([{ h: "J3420", rev: "0636" }, { h: "96372", rev: "0260" }], { dx: "D51.0" }));
// Trauma: Medicare 068x + 99291 and no G0390 (CC12.trauma_no_g0390, anchor 99291); clean with G0390
rep(2, () => claim([{ h: "99291", rev: "0450" }, { rev: "0681", billed: 4500 }], { dx: "S06.0X0A", payer: "Medicare" }));
rep(2, () => claim([{ h: "99291", rev: "0450" }, { h: "G0390", rev: "0681" }], { dx: "S06.0X0A", payer: "Medicare" }));
// G0168 to a non-Medicare payer (CC12.g0168_nonmedicare, anchor G0168); Medicare clean
rep(3, () => claim([{ h: "99283", rev: "0450" }, { h: "G0168", rev: "0450" }], { dx: "S01.01XA", payer: "Aetna" }));
rep(3, () => claim([{ h: "99283", rev: "0450" }, { h: "G0168", rev: "0450" }], { dx: "S01.01XA", payer: "Medicare" }));
// Joint aspiration/injection with no fluid study (CC10.fluid, anchor 20610). Since Dec 2026 CC-10 needs a baseline:
// blocked in the golden runs, fires in run-scenarios (8) with a TEST baseline of two earlier periods.
rep(8, () => claim([{ h: "G0463", rev: "0510" }, { h: "20610", rev: "0761" }], { dx: "M17.11" }));
// EGD/colonoscopy with pathology (CC10.path clean: 11 of 12 = 92% >= 80%)
rep(11, () => claim([{ h: "43239", rev: "0750" }, { h: "88305", rev: "0312" }, { rev: "0370", billed: 500 }, { rev: "0710", billed: 400 }], { dx: "K21.9" }));
rep(1, () => claim([{ h: "43239", rev: "0750" }, { rev: "0370", billed: 500 }, { rev: "0710", billed: 400 }], { dx: "K21.9" }));
// Echo: priced $300 in the CDM, commercial allowed ~ $660 => PVP.low (anchor 93306)
rep(10, () => claim([{ h: "93306", rev: "0483", billed: 300 }], { dx: "I50.9", payer: "BCBS Commercial", allowedPct: 2.2 }));
// Clinic and therapy volume (clean)
rep(35, () => claim([{ h: "G0463", rev: "0510" }, { h: "71046", rev: "0324" }], { dx: "J18.9" }));
rep(30, () => claim([{ h: "97110", rev: "0420", units: 3, mod1: "GP" }, { h: "97140", rev: "0420", units: 2, mod1: "GP" }], { dx: "M54.50" }));
rep(20, () => claim([{ h: "99283", rev: "0450" }, { h: "70450", rev: "0351" }, { h: "71045", rev: "0324" }], { dx: "S09.90XA" }));
rep(20, () => claim([{ h: "99285", rev: "0450" }, { h: "93005", rev: "0730" }, { h: "80048", rev: "0301" }, { h: "36415", rev: "0300" }, { h: "71045", rev: "0324" }], { dx: "I21.4" }));
rep(15, () => claim([{ h: "47562", rev: "0360" }, { rev: "0370", billed: 1200 }, { rev: "0710", billed: 900 }, { rev: "0272", billed: 80 }], { dx: "K80.20" }));

// ── Register rules (Dec 2026). Appended last so the seeded random draws of every earlier claim are unchanged. ──
const MCR = "Medicare", COM = "BCBS Commercial";
// Modifier 25: clinic visit + debridement without 25 (M25.missing, anchor G0463); with 25 (clean); 25 with no procedure (M25.unsupported, anchor G0463)
rep(3, () => claim([{ h: "G0463", rev: "0510" }, { h: "11042", rev: "0761" }], { dx: "L97.412", payer: MCR }));
rep(2, () => claim([{ h: "G0463", rev: "0510", mod1: "25" }, { h: "11042", rev: "0761" }], { dx: "L97.412", payer: MCR }));
rep(3, () => claim([{ h: "G0463", rev: "0510", mod1: "25" }, { h: "71046", rev: "0324" }], { dx: "J18.9", payer: COM }));
// Observation: under 8 hours (OBS.under8), 12 hours with no qualifying visit (OBS.no_visit), referral with no hours (OBS.no_hours), clean 14 hours with a visit
rep(3, () => claim([{ h: "G0463", rev: "0510" }, { h: "G0378", rev: "0762", units: 5 }], { dx: "R55", payer: MCR }));
rep(2, () => claim([{ h: "G0378", rev: "0762", units: 12 }], { dx: "R55", payer: MCR }));
rep(2, () => claim([{ h: "G0379", rev: "0762" }], { dx: "R55", payer: MCR }));
rep(3, () => claim([{ h: "G0463", rev: "0510" }, { h: "G0378", rev: "0762", units: 14 }], { dx: "R55", payer: MCR }));
// Inpatient-only colectomy on outpatient claims (IPO.claim, exposure = paid); the same procedure on an inpatient claim is clean
rep(3, () => claim([{ h: "44140", rev: "0360" }, { rev: "0370", billed: 1500 }, { rev: "0710", billed: 1100 }], { dx: "C18.7", payer: MCR }));
rep(1, () => claim([{ h: "44140", rev: "0360" }, { rev: "0120", units: 1, billed: 2400 }, { rev: "0370", billed: 1500 }, { rev: "0710", billed: 1100 }], { dx: "C18.7", payer: MCR, pos: "21" }));
// Self-administered drug lines paid by Medicare (637.paid, not tied: revenue code 0637 with no HCPCS); nebulizer exception and commercial payer are clean
rep(3, () => claim([{ h: "G0463", rev: "0510" }, { rev: "0637", billed: 9 }], { dx: "I10", payer: MCR }));
rep(2, () => claim([{ h: "J7613", rev: "0637", units: 3 }, { h: "94640", rev: "0410" }], { dx: "J44.1", payer: MCR }));
rep(1, () => claim([{ h: "G0463", rev: "0510" }, { rev: "0637", billed: 9 }], { dx: "I10", payer: COM }));
// Rituximab to Medicare: no JW/JZ and no 340B modifier (JWZ.missing, B340.missing, anchor J9312); JZ + TB clean
rep(3, () => claim([{ h: "J9312", rev: "0636", units: 50, billed: 9000 }, { h: "96413", rev: "0335" }], { dx: "C83.30", payer: MCR }));
rep(2, () => claim([{ h: "J9312", rev: "0636", units: 50, billed: 9000, mod1: "JZ", mod2: "TB" }, { h: "96413", rev: "0335" }], { dx: "C83.30", payer: MCR }));
// Waived strep test to Medicare without QW (QW.missing, anchor 87880); with QW clean
rep(3, () => claim([{ h: "87880", rev: "0306" }], { dx: "J02.9", payer: MCR }));
rep(2, () => claim([{ h: "87880", rev: "0306", mod1: "QW" }], { dx: "J02.9", payer: MCR }));
// Medical necessity review: TSH on a routine exam diagnosis (MN.review, anchor 84443); on hypothyroidism clean
rep(3, () => claim([{ h: "36415", rev: "0300" }, { h: "84443", rev: "0301" }], { dx: "Z00.00", payer: MCR }));
rep(2, () => claim([{ h: "36415", rev: "0300" }, { h: "84443", rev: "0301" }], { dx: "E03.9", payer: MCR }));
// Co-billing: screening + diagnostic colonoscopy (COB.colon_pair, anchor 45380); screening turned therapeutic without PT (COB.colon_no_pt, anchor 45385), with PT clean
rep(2, () => claim([{ h: "G0121", rev: "0750" }, { h: "45380", rev: "0750" }, { h: "88305", rev: "0312" }], { dx: "Z12.11", payer: MCR }));
rep(2, () => claim([{ h: "45385", rev: "0750" }, { h: "88305", rev: "0312" }], { dx: "Z12.11", payer: MCR }));
rep(2, () => claim([{ h: "45385", rev: "0750", mod1: "PT" }, { h: "88305", rev: "0312" }], { dx: "Z12.11", payer: MCR }));
// Same-day screening and diagnostic mammogram without GG (COB.mammo_no_gg, anchor 77066); with GG clean
rep(2, () => claim([{ h: "77067", rev: "0403" }, { h: "77066", rev: "0401" }], { dx: "N63.10", payer: MCR }));
rep(2, () => claim([{ h: "77067", rev: "0403" }, { h: "77066", rev: "0401", mod1: "GG" }], { dx: "N63.10", payer: MCR }));
// Two initial administrations on one date (DAH.multi_initial, anchor 96374, the lower in the hierarchy); with XU (separate site) clean
rep(3, () => claim([{ h: "96365", rev: "0260" }, { h: "96374", rev: "0260" }, { h: "J1100", rev: "0636", units: 4 }], { dx: "R11.2", payer: COM }));
rep(2, () => claim([{ h: "96365", rev: "0260" }, { h: "96374", rev: "0260", mod1: "XU" }, { h: "J1100", rev: "0636", units: 4 }], { dx: "R11.2", payer: COM }));
// Room and board: 5 units on a 2-day span (CC9.rb_over), 1 unit on a 3-day span (CC9.rb_under), 3 units on a 3-day span clean
rep(2, () => claim([{ rev: "0120", units: 5, billed: 2000 }, { h: "85025", rev: "0305" }, { h: "71046", rev: "0324", dOff: 2 }], { dx: "J18.9", payer: MCR, pos: "21" }));
rep(2, () => claim([{ rev: "0120", units: 1, billed: 400 }, { h: "85025", rev: "0305" }, { h: "80048", rev: "0301", dOff: 3 }], { dx: "J18.9", payer: MCR, pos: "21" }));
rep(2, () => claim([{ rev: "0120", units: 3, billed: 1200 }, { h: "85025", rev: "0305" }, { h: "80048", rev: "0301", dOff: 3 }], { dx: "J18.9", payer: MCR, pos: "21" }));
// Skin substitute application with no product on the claim (SKIN.claim_no_product, anchor 15271)
rep(3, () => claim([{ h: "15271", rev: "0360" }, { h: "15272", rev: "0360" }, { rev: "0370", billed: 600 }, { rev: "0710", billed: 500 }], { dx: "L97.412", payer: MCR }));

writeCsv("04_claims_extract.csv", CE_HEADER, ce);
fs.copyFileSync(path.join(OUT, "04_claims_extract.csv"), path.join(OUT, "rapid_bundle", "04_claims_extract.csv"));
// Every tier needs the CDM: the Rapid bundle is the CDM plus the claims extract (no R&U or side files).
fs.copyFileSync(path.join(OUT, "01_charge_master.csv"), path.join(OUT, "rapid_bundle", "01_charge_master.csv"));

// ── Item master ──
writeCsv("05_item_master.csv", ["Item Number", "Description", "HCPCS/CPT", "Revenue Code", "C-Code", "Is Device", "Charge Code", "Cost Center", "UOM", "Active"], [
  ["IM-100231", "Knee joint implant system", "C1776", "0278", "C1776", "Y", "27801776", "7010", "EA", "Y"],   // clean (CDM line is a device)
  ["IM-100232", "Port indwelling implantable", "C1788", "0278", "C1788", "Y", "27801788", "7010", "EA", "Y"], // clean
  ["IM-100410", "Knee immobilizer with stays", "L1830", "0270", "C1713", "Y", "27000310", "7020", "EA", "Y"],  // IM.device: CDM line has no C-code or device rev
  ["IM-100520", "Foam dressing 4x4", "A6212", "0272", "", "N", "27000320", "7020", "EA", "Y"],               // IM.rev: 0272 vs CDM 0270
  ["IM-100600", "Suture kit sterile", "", "0272", "", "N", "27200001", "7020", "EA", "Y"],                     // clean
  ["IM-100700", "Bone anchor implant (inactive)", "", "0278", "C1713", "Y", "27800099", "7010", "EA", "N"],   // inactive: ignored
]);

// ── GL / departments ──
writeCsv("06_gl_departments.csv", ["GL Number", "Department", "Charge Prefix", "Cost Center"], [
  ["6100-450", "Emergency Department", "4500", "450"], ["6100-300", "Laboratory", "3000", "300"], ["6100-320", "Radiology", "3200", "320"],
  ["6100-350", "CT Scan", "3500", "350"], ["6100-610", "MRI", "6100", "610"], ["6100-360", "Surgery", "3600", "360"],
  ["6100-250", "Pharmacy", "6360", "250"], ["6100-260", "Infusion Center", "2600", "260"], ["6100-270", "Central Supply", "2700", "270"],
  ["6100-420", "Physical Therapy", "4200", "420"], ["6100-510", "Clinic", "5100", "510"], ["6100-410", "Respiratory Therapy", "4100", "410"],
  ["6100-519", "Wound Care Clinic", "5191", "519"],   // dual-assigned skin substitutes route here when q10 is answered
]);

// ── Peer MRF (CMS standard-charge CSV shape) ──
const peer = (name: string, rows: [string, string, number][]) =>
  writeCsv(`07_peer_mrf_${name.toLowerCase().replace(/\W+/g, "_")}.csv`, ["hospital_name", "description", "code|1", "code|1|type", "setting", "standard_charge|gross"],
    rows.map(([c, d, g]) => [name, d, c, "HCPCS", "outpatient", g.toFixed(2)]));
const p = (h: string) => (L.find((l) => l.hcpcs === h && !l.m1)?.price as number) || 100;
peer("Lakeside Regional", [
  ["93880", "Carotid duplex bilateral", 1450], ["96374", "IV push single drug", p("96374") * 1.1], ["71046", "XR chest 2 views", p("71046") * 1.05],
  ["74177", "CT abd pelvis with contrast", p("74177") * 0.95], ["29881", "Knee arthroscopy", p("29881") * 1.1], ["93306", "Echo complete", 900],
  ["G0463", "Clinic visit", 230], ["94640", "Nebulizer treatment", p("94640") * 0.4], ["78452", "Myocardial perfusion SPECT", p("78452") * 0.45],
]);
peer("Summit Health", [
  ["93880", "Carotid duplex bilateral", 1550], ["96374", "IV push single drug", p("96374") * 0.95], ["71046", "XR chest 2 views", p("71046") * 0.9],
  ["74177", "CT abd pelvis with contrast", p("74177") * 1.1], ["29881", "Knee arthroscopy", p("29881") * 0.9], ["93306", "Echo complete", 950],
  ["G0463", "Clinic visit", 240], ["94640", "Nebulizer treatment", p("94640") * 0.45], ["78452", "Myocardial perfusion SPECT", p("78452") * 0.5],
]);

// ── Reference fixtures (what the DB tables hold in production) ──
// Real CMS values (NCCI Q1 2027 hospital PTP, outpatient hospital MUE eff. 1/1/2027) for the pairs and caps the claims touch.
writeCsv("reference_fixtures/ncci_ptp_fixture.csv", ["col1", "col2", "modifier_indicator", "deletion"], [
  ["80053", "82947", "1", ""], ["29881", "29877", "0", ""], ["27447", "20610", "0", ""], ["36415", "36416", "0", ""], ["96374", "96375", "9", ""], ["93306", "93880", "1", "20240101"],
  ["94640", "99283", "1", ""], ["96365", "96374", "1", ""], ["G0121", "45380", "0", ""], ["11042", "G0463", "1", ""],
]);
writeCsv("reference_fixtures/mue_fixture.csv", ["hcpcs", "mue", "mue_mai"], [["85025", "4", "3"], ["36415", "2", "3"], ["93000", "3", "3"], ["J7613", "0", "3"], ["J2405", "32", "3"], ["96375", "6", "3"]]);

// Manifest of seeded tags (for EXPECTED.md)
fs.writeFileSync(path.join(OUT, "reference_fixtures", "cdm_line_tags.json"), JSON.stringify(L.map((l) => ({ code: l.code, hcpcs: l.hcpcs || "", rev: l.rev || "", price: l.price, tag: l.tag })), null, 1));
console.log(`CDM lines ${L.length}, after-fixes ${after.length}, claims lines ${ce.length} on ${claimNo - 700000} claims -> ${OUT}`);
