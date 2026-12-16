// ─── MS-DRG severity reference for IP-2 ──────────────────────
// Decodes the bundled CMS tables (drg-reference-data.ts, rebuilt each fiscal year
// by scripts/reference/build-drg-reference.py) into lookups:
//   cc(dx)        Tables 6I / 6J: CC or MCC, its exclusion collection, alive-only flag (6K Part 2)
//   excludedBy    Table 6K Part 1: principal diagnoses that cancel the CC/MCC
//   family(drg)   severity families from Table 5 titles (636 DRGs in 246 families), plus the
//                 non-standard DRGs whose titles carry an extra criterion ("WITH MCC OR ...",
//                 "WITH CC OR ...", "... AND MCC"): their tier comes from the severity words; the
//                 extra procedure criterion is in the Definitions Manual and is not read from claims.
//   part3         Table 6K Part 3 select-DRG exclusions (empty until loaded).
// Node only (zlib); used by the scan, never in the browser.
import { gunzipSync } from "zlib";
import { DRG_REFERENCE_FY, DRG_REFERENCE_GZ_B64 } from "./drg-reference-data";

export type Tier = "MCC" | "CC" | "CC/MCC" | "None";
export interface FamilyMember { drg: string; tier: Tier; title: string }
export interface DrgFamily { name: string; structure: string; members: FamilyMember[]; source: "table5" | "title" }

/** The 11 Table 6K Part 3 groups (build guide IP-2 step 4). */
export const PART3_GROUPS: { name: string; drgs: string[] }[] = [
  { name: "Traumatic stupor and coma over 1 hour", drgs: ["082", "083", "084"] },
  { name: "Respiratory infections and inflammations", drgs: ["177", "178", "179"] },
  { name: "Acute myocardial infarction, discharged alive", drgs: ["280", "281", "282"] },
  { name: "Acute myocardial infarction, expired", drgs: ["283", "284", "285"] },
  { name: "Mastectomy for malignancy", drgs: ["582", "583"] },
  { name: "Other kidney and urinary tract procedures", drgs: ["673", "674", "675"] },
  { name: "Chemotherapy with acute leukemia or high dose chemotherapy agent", drgs: ["837", "838", "839"] },
  { name: "Full thickness burn with skin graft or inhalation injury", drgs: ["928", "929"] },
  { name: "Other O.R. procedures for multiple significant trauma", drgs: ["957", "958", "959"] },
  { name: "Other multiple significant trauma", drgs: ["963", "964", "965"] },
  { name: "HIV with major related condition", drgs: ["974", "975", "976"] },
];
/** UB-04 patient discharge status codes for death (alive-only CC/MCC codes then do not count). */
export const EXPIRED_STATUS = new Set(["20", "40", "41", "42"]);

interface Ref {
  fy: number;
  cc: Map<string, { sev: "MCC" | "CC"; coll: string; aliveOnly: boolean }>;
  coll: Map<string, Set<string>>;
  familyOf: Map<string, DrgFamily>;
  part3: Map<string, Set<string>>;   // DRG -> dx codes without CC/MCC credit in that DRG's group
  part3Loaded: boolean;
}
let REF: Ref | null = null;

const normDx = (s: any) => String(s ?? "").replace(/\./g, "").trim().toUpperCase();
const tierWords = (title: string): Tier | null => {
  const t = ` ${title.toUpperCase()} `;
  if (/ WITHOUT CC\/MCC /.test(t) || / WITHOUT MCC /.test(t)) return "None";
  if (/ WITH CC OR MCC /.test(t)) return "CC/MCC";
  if (/ WITH MCC\b| AND MCC\b/.test(t)) return "MCC";
  if (/ WITH CC\b/.test(t)) return "CC";
  return null;
};

function load(): Ref {
  if (REF) return REF;
  const d = JSON.parse(gunzipSync(Buffer.from(DRG_REFERENCE_GZ_B64, "base64")).toString("utf8"));
  const cc = new Map<string, { sev: "MCC" | "CC"; coll: string; aliveOnly: boolean }>();
  for (const [dx, [s, coll, alive]] of Object.entries<any>(d.codes)) cc.set(dx, { sev: s === "M" ? "MCC" : "CC", coll, aliveOnly: !!alive });
  const coll = new Map<string, Set<string>>();
  for (const [k, v] of Object.entries<string>(d.coll)) coll.set(k, new Set(v.split(" ")));
  const titles = new Map<string, string>((d.titles as [string, string][]).map(([drg, t]) => [drg, t]));
  const familyOf = new Map<string, DrgFamily>();
  const byName = new Map<string, DrgFamily>();
  for (const [name, drg, tier, structure] of d.fam as [string, string, string, string][]) {
    const f = byName.get(name) || { name, structure, members: [], source: "table5" as const };
    f.members.push({ drg, tier: (tier === "None" ? "None" : tier) as Tier, title: titles.get(drg) || name });
    byName.set(name, f);
  }
  // Non-standard DRGs (severity words plus another criterion): family = the title before " WITH" / " WITHOUT" / " AND MCC".
  const inFam = new Set([...byName.values()].flatMap((f) => f.members.map((m) => m.drg)));
  const extra = new Map<string, DrgFamily>();
  for (const [drg, title] of titles) {
    if (inFam.has(drg)) continue;
    const tier = tierWords(title);
    if (!tier) continue;
    const base = title.toUpperCase().split(/ WITH(?:OUT)? (?:MCC|CC)\b| AND MCC\b/)[0].replace(/ WITH CARDIAC CATHETERIZATION$/, "").trim();
    const f = extra.get(base) || { name: base, structure: "non-standard (Definitions Manual)", members: [], source: "title" as const };
    f.members.push({ drg, tier, title });
    extra.set(base, f);
  }
  for (const f of [...byName.values(), ...[...extra.values()].filter((f) => f.members.length > 1)]) for (const m of f.members) familyOf.set(m.drg, f);
  const part3 = new Map<string, Set<string>>();
  for (const [, drgs, dx] of (d.part3 || []) as [string, string, string][]) for (const g of String(drgs).split(/[ ,;]+/).filter(Boolean)) {
    const k = g.padStart(3, "0"); (part3.get(k) || part3.set(k, new Set()).get(k)!).add(normDx(dx));
  }
  REF = { fy: d.fy || DRG_REFERENCE_FY, cc, coll, familyOf, part3, part3Loaded: (d.part3 || []).length > 0 };
  return REF;
}

export const drgReferenceFy = () => load().fy;
export const ccOf = (dx: string) => load().cc.get(normDx(dx)) || null;
export const isExcludedByPdx = (dx: string, pdx: string) => { const c = ccOf(dx); return !!c && !!load().coll.get(c.coll)?.has(normDx(pdx)); };
export const familyOf = (drg: string) => load().familyOf.get(String(drg ?? "").trim().padStart(3, "0")) || null;
export const part3GroupOf = (drg: string) => PART3_GROUPS.find((g) => g.drgs.includes(String(drg ?? "").trim().padStart(3, "0"))) || null;
export const part3Loaded = () => load().part3Loaded;
export const part3Excludes = (drg: string, dx: string) => !!load().part3.get(String(drg).padStart(3, "0"))?.has(normDx(dx));

export interface DxStep { dx: string; level: "MCC" | "CC" | null; dropped: string | null }
export interface IpEval {
  status: "ok" | "not_evaluated";
  reason?: string;
  family?: DrgFamily;
  billed?: FamilyMember;
  expected?: FamilyMember;
  steps: DxStep[];
  undergrouped: boolean;
}

/** IP-2 steps 1 to 4 for one claim, and the expected DRG in its family. */
export function evaluateDrg(claim: { drg: string; pdx: string; secondary: string[]; dischargeStatus?: string | null }): IpEval {
  const drg = String(claim.drg ?? "").trim().padStart(3, "0");
  const fam = familyOf(drg);
  const steps: DxStep[] = [];
  if (!fam) return { status: "not_evaluated", reason: `MS-DRG ${drg} is not in a severity family on file for FY${drgReferenceFy()}`, steps, undergrouped: false };
  const p3 = part3GroupOf(drg);
  if (p3 && !part3Loaded()) return { status: "not_evaluated", reason: `MS-DRG ${drg} is in the Table 6K Part 3 group "${p3.name}", and the Part 3 list is not loaded`, family: fam, steps, undergrouped: false };
  const status = String(claim.dischargeStatus ?? "").trim();
  let best: "MCC" | "CC" | null = null;
  for (const raw of claim.secondary) {
    const dx = normDx(raw);
    if (!dx) continue;
    const c = ccOf(dx);
    if (!c) { steps.push({ dx, level: null, dropped: null }); continue; }
    let dropped: string | null = null;
    if (isExcludedByPdx(dx, claim.pdx)) dropped = `excluded by the principal diagnosis (Table 6K Part 1, collection ${c.coll})`;
    else if (c.aliveOnly && !status) dropped = "alive-only code and the claim has no discharge status: not evaluable";
    else if (c.aliveOnly && EXPIRED_STATUS.has(status)) dropped = `alive-only code and the patient expired (status ${status})`;
    else if (p3 && part3Excludes(drg, dx)) dropped = `no credit in the ${p3.name} DRGs (Table 6K Part 3)`;
    steps.push({ dx, level: c.sev, dropped });
    if (!dropped) best = best === "MCC" || c.sev === "MCC" ? "MCC" : "CC";
  }
  const billed = fam.members.find((m) => m.drg === drg)!;
  const has = (t: Tier) => fam.members.some((m) => m.tier === t);
  // Expected tier from the valid severity and the family's shape.
  let want: Tier = "None";
  if (best === "MCC") want = has("MCC") ? "MCC" : has("CC/MCC") ? "CC/MCC" : has("CC") ? "CC" : "None";
  else if (best === "CC") want = has("CC") ? "CC" : has("CC/MCC") ? "CC/MCC" : "None";
  const rank = (t: Tier) => (t === "MCC" ? 2 : t === "CC" || t === "CC/MCC" ? 1 : 0);
  // Several members on the wanted tier (non-standard families): the one with the shortest title has no extra criterion.
  // A member whose severity words follow the family name directly ("X WITH MCC ...") needs no extra criterion;
  // one with a procedure before the severity ("X WITH CARDIAC CATHETERIZATION AND MCC") does.
  const direct = (m: FamilyMember) => m.title.toUpperCase().startsWith(`${fam.name.toUpperCase()} WITH`) && !/ AND MCC\b/i.test(m.title);
  const expected = fam.members.filter((m) => m.tier === want).sort((a, b) => Number(direct(b)) - Number(direct(a)) || a.title.length - b.title.length)[0] || billed;
  return { status: "ok", family: fam, billed, expected, steps, undergrouped: rank(billed.tier) < rank(expected.tier) };
}
