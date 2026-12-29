// ─── Rules on the build guide's supplemental inputs ──────────
// Greg Brazzel's test files 04 (facility claims with a patient key), 04b
// (professional claims), 04c (inpatient / behavioral health claims), 09
// (encounter charge log), 10 (provider-based sites), 11 (payer contract terms)
// and 12 (cost report cost-to-charge ratios).
//
//   Inpatient / BH: CC-9 (room and board units vs midnights), BH-1 to BH-5,
//                   IP-1 (3-day payment window), IP-2 (DRG severity), BL-2 (discharge to bill)
//   Facility claims: TP-1 (timed therapy units per day), TP-2 (KX threshold), DN-1 (denial rate by
//                   department and root cause), DN-2 (front-end denials), CR-1 (contract underpayment)
//   Encounter log:  late and lost charges (#27), BL-1 (charge posting lag), BL-2 (service to bill),
//                   PF-4 (professional missed charges and lag)
//   Site inventory: off-campus lines with no PO / PN / ER (#41 and #44)
//   Cost report:    CR-2 (department cost-to-charge outliers)
//   Professional:   PF-1 to PF-3, PF-5, PF-6, PC-1 to PC-10
//
// Every threshold comes from rule-thresholds.ts. Pure functions; no I/O.

import { getReference, normalizeHcpcs, refNum } from "./cms-reference";
import { anchorIndex } from "./claim-anchor";
import { evaluateDrg, drgReferenceFy } from "./drg-reference";
import { DEFAULT_THRESHOLDS, type RuleThresholds } from "./rule-thresholds";
import type { RuleResult } from "./cdm-reference-rules";

// ── helpers ─────────────────────────────────────────────────
const num = (v: any) => { const n = parseFloat(String(v ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) ? n : 0; };
const str = (v: any) => String(v ?? "").trim();
const up = (v: any) => str(v).toUpperCase();
const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const rev4 = (s: any) => { const d = str(s).replace(/\D/g, ""); return d ? d.padStart(4, "0").slice(0, 4) : ""; };
const day = (s: any): number | null => { const t = Date.parse(str(s).slice(0, 10) + "T00:00:00Z"); return Number.isFinite(t) ? Math.round(t / 86400000) : null; };
const ymd = (d: number) => new Date(d * 86400000).toISOString().slice(0, 10);
const modsOf = (r: any) => [r.mod1, r.mod2, r.mod3, r.mod4].map(up).filter(Boolean);
const isMedicareFfs = (p: any) => /medicare/i.test(str(p)) && !/advantage|\bma\b|humana|aetna|united|replacement/i.test(str(p));
const isMedicareAny = (p: any) => /medicare/i.test(str(p));
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p90 = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)]; };
const groupBy = <T,>(xs: T[], k: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) { const key = k(x); if (!key) continue; (m.get(key) || m.set(key, []).get(key)!).push(x); } return m; };
const claimsWord = (n: number) => `${n} claim${n === 1 ? "" : "s"}`;
const isActive = (it: any) => it.is_active !== false;

/** CDM line for a revenue-code-only claim line (accommodation, PHP per diem): same revenue code, price = billed per unit. */
function anchorByRev(items: any[]) {
  const byRev = groupBy(items.filter(isActive), (it) => rev4(it.revenue_code));
  return (rev: string, unitPrice?: number, hcpcs?: string): any | null => {
    const pool = byRev.get(rev4(rev)) || [];
    if (!pool.length) return null;
    const h = normalizeHcpcs(hcpcs || "");
    const scored = pool.map((it) => ({ it, s: (h && normalizeHcpcs(it.hcpcs_cpt_code) === h ? 4 : !h && !str(it.hcpcs_cpt_code) ? 1 : 0) + (unitPrice && Math.abs(num(it.gross_charge) - unitPrice) < 0.01 ? 3 : 0) }));
    scored.sort((a, b) => b.s - a.s);
    return scored[0].it;
  };
}
const notTied = (r: Omit<RuleResult, "charge_item_id">, basis: string): RuleResult => ({ charge_item_id: "", ...r, payload: { ...(r.payload || {}), basis } } as RuleResult);

export interface GregInputs {
  items: any[];
  claimsExtract?: any[];
  ipClaims?: any[];
  proClaims?: any[];
  encounters?: any[];
  pbdSites?: any[];
  contracts?: any[];
  ccr?: any[];
}
export interface GregOpts { thresholds?: RuleThresholds; extractDate?: Date }

// ═══ Inpatient and behavioral health claims (04c) ═══════════
const isAccomRev = (r: string) => /^\d{4}$/.test(r) && +r >= 100 && +r <= 219;
const isPsychAccomRev = (r: string) => /^01[1-5]4$/.test(r) || r === "0204";
const PHP_REV = new Set(["0912", "0913", "0900", "0904", "0914", "0915", "0916", "0918", "0919"]);
const PHP_CODES = new Set(["G0410", "G0411", "G0176", "G0177", "G0129", "90832", "90834", "90837", "90846", "90847", "90853", "90791", "90792", "96156", "96158", "96164", "96167"]);
const PRESUMPTIVE = new Set(["80305", "80306", "80307"]);
const DEFINITIVE = new Set(["G0480", "G0481", "G0482", "G0483", "G0659"]);
const AUTH_CARC = new Set(["15", "197", "198"]);
const NECESSITY_CARC = new Set(["50", "55", "56", "57"]);
const carcOf = (r: any) => up(r.denial_code).replace(/^(CO|PR|OA|PI|CR)-?/, "");

export function runInpatientRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const lines = inp.ipClaims || [];
  if (!lines.length) return [];
  const items = inp.items || [];
  const byRev = anchorByRev(items);
  const byCode = anchorIndex(items, lines);
  const out: RuleResult[] = [];
  const claims = [...groupBy(lines, (l) => str(l.claim_id)).values()];
  const head = (c: any[]) => c[0];

  // CC-9 and BH-2: accommodation units against the midnights of the stay.
  const cc9 = new Map<string, { it: any; over: string[]; under: string[]; psych: boolean }>();
  // Units are summed across the claim's accommodation lines, so a transfer between levels of care (e.g. 0110 then 0200) counts once.
  for (const c of claims) {
    const h = head(c);
    const a = day(h.admit_date), d = day(h.discharge_date);
    if (a == null || d == null) continue;
    const nights = d - a;
    if (nights < 0) continue;                                 // discharge before admission: a data error, not a units finding
    const accom = c.filter((l) => isAccomRev(rev4(l.rev_code)));
    if (!accom.length) continue;
    const units = accom.reduce((s, l) => s + num(l.units), 0);
    if (nights === 0 && units <= 1) continue;               // same-day stay: exempt
    if (units === nights) continue;
    const main = [...accom].sort((x, y) => num(y.units) - num(x.units))[0];
    const r = rev4(main.rev_code);
    const it = byRev(r, num(main.units) ? num(main.billed_amount) / num(main.units) : undefined);
    if (!it) continue;
    const psych = accom.some((l) => isPsychAccomRev(rev4(l.rev_code)));
    const e = cc9.get(it.id) || { it, over: [], under: [], psych };
    (units > nights ? e.over : e.under).push(`${str(h.claim_id)} (${units} units, ${nights} midnights${accom.length > 1 ? `, ${accom.length} accommodation lines` : ""})`);
    cc9.set(it.id, e);
  }
  for (const e of cc9.values()) {
    for (const [kind, list] of [["over", e.over], ["under", e.under]] as const) {
      if (!list.length) continue;
      const id = e.psych ? `BH2.per_diem_${kind}` : `CC9.ip_${kind}`;
      out.push({
        rule_id: id, charge_item_id: e.it.id,
        title: e.psych ? `Psychiatric per-diem units ${kind === "over" ? "above" : "below"} the days of the stay - ${e.it.procedure_number}` : `Room and board units ${kind === "over" ? "above" : "below"} the midnights of the stay - ${e.it.procedure_number}`,
        description: `${claimsWord(list.length)} bill ${kind === "over" ? "more" : "fewer"} accommodation units on revenue code ${rev4(e.it.revenue_code)} than the midnights between admission and discharge: ${list.slice(0, 8).join("; ")}${list.length > 8 ? "; ..." : ""}. Exceptions to confirm: transfers between levels of care and leave-of-absence days.`,
        severity: "medium", category: e.psych ? "BH Rev Code and LOC" : "Room and Board Units",
        recommendation: kind === "over" ? "Bill one accommodation unit per midnight; correct the extra units before the claim goes out." : "Capture every midnight of the stay; the missing days are lost charges.",
      } as RuleResult);
    }
  }

  // BH-1: PHP / IOP days.
  const ipStays = claims.filter((c) => /^11/.test(str(head(c).bill_type)) || c.some((l) => isAccomRev(rev4(l.rev_code))))
    .map((c) => ({ pk: str(head(c).patient_key), a: day(head(c).admit_date), d: day(head(c).discharge_date), id: str(head(c).claim_id) }))
    .filter((s) => s.pk && s.a != null && s.d != null);
  const phpLines = lines.filter((l) => PHP_REV.has(rev4(l.rev_code)) || PHP_CODES.has(up(l.hcpcs)) && /^13/.test(str(l.bill_type)));
  const phpDays = groupBy(phpLines, (l) => `${str(l.patient_key) || str(l.claim_id)}|${str(l.service_date).slice(0, 10)}`);
  const few: Record<string, string[]> = {}, overlap: Record<string, string[]> = {};
  const anchorPhp = (ls: any[]) => { const g = ls.find((l) => up(l.hcpcs) === "G0410") || ls[0]; return byCode.get(normalizeHcpcs(g.hcpcs)) || byRev(rev4(g.rev_code), num(g.billed_amount) / (num(g.units) || 1), g.hcpcs); };
  for (const [k, ls] of phpDays) {
    const it = anchorPhp(ls); if (!it) continue;
    const services = ls.filter((l) => PHP_CODES.has(up(l.hcpcs))).length;
    if (services > 0 && services < 3) (few[it.id] ||= []).push(`${str(ls[0].claim_id)} on ${str(ls[0].service_date).slice(0, 10)} (${services} service${services === 1 ? "" : "s"})`);
    const pk = k.split("|")[0], d = day(ls[0].service_date);
    const stay = d != null ? ipStays.find((s) => s.pk === pk && d >= s.a! && d < s.d!) : null;
    if (stay) (overlap[it.id] ||= []).push(`${str(ls[0].claim_id)} on ${ymd(d!)} inside stay ${stay.id}`);
  }
  const itemById = new Map(items.map((it) => [String(it.id), it]));
  for (const [id, list] of Object.entries(few)) out.push({ rule_id: "BH1.few_services", charge_item_id: id, title: `PHP day with fewer than 3 qualifying services - ${itemById.get(id)?.procedure_number}`, description: `${claimsWord(list.length)}: ${list.slice(0, 8).join("; ")}. Under OPPS a partial hospitalization day is paid at the PHP per diem only with at least three qualifying services that day (verify against the current OPPS final rule and Benefit Policy Manual).`, severity: "high", category: "BH PHP IOP Billing", recommendation: "Confirm the services delivered that day. With fewer than three, do not bill the day as a PHP day." } as RuleResult);
  for (const [id, list] of Object.entries(overlap)) out.push({ rule_id: "BH1.inpatient_overlap", charge_item_id: id, title: `PHP billed on a date inside an inpatient stay - ${itemById.get(id)?.procedure_number}`, description: `${claimsWord(list.length)}: ${list.slice(0, 8).join("; ")}. Outpatient PHP services are not separately payable while the patient is an inpatient.`, severity: "high", category: "BH PHP IOP Billing", recommendation: "Remove the PHP day from the outpatient claim, or correct the inpatient admit and discharge dates." } as RuleResult);
  const mueOver = groupBy(phpLines.filter((l) => { const m = getReference(l.hcpcs)?.mue; return m != null && num(l.units) > Number(m); }), (l) => up(l.hcpcs));
  for (const [h, ls] of mueOver) { const it = byCode.get(normalizeHcpcs(h)); if (!it) continue; out.push({ rule_id: "BH1.units", charge_item_id: it.id, title: `${h} units above the daily limit - ${it.procedure_number}`, description: `${claimsWord(ls.length)} bill ${h} at more units than its medically unlikely edit (${getReference(h)?.mue}) for one date of service.`, severity: "medium", category: "BH PHP IOP Billing", recommendation: "Bill units that match the documented minutes and the code's unit definition." } as RuleResult); }

  // BH-3: recurring authorization and medical-necessity denials on inpatient / BH claims.
  const den = groupBy(lines.filter((l) => carcOf(l) && (AUTH_CARC.has(carcOf(l)) || NECESSITY_CARC.has(carcOf(l)))), (l) => `${str(l.payer)}|${carcOf(l)}|${up(l.hcpcs) || rev4(l.rev_code)}`);
  for (const [k, ls] of den) {
    const n = new Set(ls.map((l) => str(l.claim_id))).size;
    if (n < th.frontEndDenialClaims) continue;
    const [payer, carc] = k.split("|");
    const l0 = ls[0];
    const it = (up(l0.hcpcs) && byCode.get(normalizeHcpcs(l0.hcpcs))) || byRev(rev4(l0.rev_code), num(l0.billed_amount) / (num(l0.units) || 1), l0.hcpcs);
    const kind = AUTH_CARC.has(carc) ? "authorization" : "medical necessity";
    const r: Omit<RuleResult, "charge_item_id"> = { rule_id: `BH3.${AUTH_CARC.has(carc) ? "auth" : "necessity"}`, title: `Recurring ${kind} denials (CARC ${carc}) from ${payer}`, description: `${claimsWord(n)} on inpatient or behavioral health claims were denied with CARC ${carc} (${kind}) by ${payer}. Billed: ${money(ls.reduce((s, l) => s + num(l.billed_amount), 0))}.`, severity: "high", category: "BH Auth and Denials", financial_impact: ls.reduce((s, l) => s + num(l.billed_amount), 0) || undefined, recommendation: AUTH_CARC.has(carc) ? "Fix the authorization workflow for this payer: obtain and record the authorization number before the first day, and track concurrent review." : "Review documentation of medical necessity and the payer's level-of-care criteria; appeal where supported." };
    out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the inpatient / behavioral health claims."));
  }

  // BH-4: drug testing sequence, units and tiers.
  const dt = groupBy([...lines, ...(inp.claimsExtract || [])].filter((l) => PRESUMPTIVE.has(up(l.hcpcs)) || DEFINITIVE.has(up(l.hcpcs))), (l) => `${str(l.patient_key) || str(l.claim_id)}|${str(l.service_date).slice(0, 10)}`);
  const bh4 = new Map<string, { h: string; kind: string; claims: Set<string> }>();
  const bump4 = (h: string, kind: string, cid: string) => { const k = `${kind}|${h}`; const e = bh4.get(k) || { h, kind, claims: new Set<string>() }; e.claims.add(cid); bh4.set(k, e); };
  for (const ls of dt.values()) {
    const defs = ls.filter((l) => DEFINITIVE.has(up(l.hcpcs))), pres = ls.filter((l) => PRESUMPTIVE.has(up(l.hcpcs)));
    const cid = str(ls[0].claim_id);
    if (defs.length && !pres.length) bump4(up(defs[0].hcpcs), "no_presumptive", cid);
    for (const l of defs) if (num(l.units) > 1) bump4(up(l.hcpcs), "units", cid);
    if (new Set(defs.map((l) => up(l.hcpcs))).size > 1) bump4([...defs.map((l) => up(l.hcpcs))].sort()[0], "two_tiers", cid);
    if (new Set(pres.map((l) => up(l.hcpcs))).size > 1) bump4([...pres.map((l) => up(l.hcpcs))].sort()[0], "two_presumptive", cid);
  }
  const BH4_TEXT: Record<string, [string, string, string]> = {
    no_presumptive: ["Definitive drug test billed without a presumptive test", "carry a definitive drug test with no presumptive test for the same patient and date", "Most payer policies expect a presumptive screen before a definitive test; document the reason or bill the presumptive test."],
    units: ["Definitive drug test billed at more than 1 unit", "bill a definitive drug test (one unit per date of service by definition) at more than one unit", "Bill one unit per date; the code tier already covers the number of drug classes."],
    two_tiers: ["Two definitive drug test tiers on one date", "carry two definitive tiers (G0480 to G0483) for the same patient and date", "Bill the single tier that matches the total number of drug classes tested that day."],
    two_presumptive: ["Two presumptive drug test methods on one date", "carry two presumptive methods (80305 to 80307) for the same patient and date", "Bill one presumptive code per date of service (the highest method performed)."],
  };
  for (const e of bh4.values()) { const it = byCode.get(normalizeHcpcs(e.h)); const t = BH4_TEXT[e.kind]; const r = { rule_id: `BH4.${e.kind}`, title: `${t[0]} (${e.h})`, description: `${claimsWord(e.claims.size)} ${t[1]}.`, severity: "medium" as const, category: "BH Drug Testing", recommendation: t[2] }; out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the claims.")); }

  // BH-5: 30-day psychiatric readmissions and ECT on Medicare psychiatric stays.
  const psychStays = claims.filter((c) => c.some((l) => isPsychAccomRev(rev4(l.rev_code))))
    .map((c) => ({ c, pk: str(head(c).patient_key), a: day(head(c).admit_date), d: day(head(c).discharge_date), id: str(head(c).claim_id) }))
    .filter((s) => s.pk && s.a != null && s.d != null).sort((x, y) => x.a! - y.a!);
  const readmits: string[] = []; let readmitIt: any = null;
  for (const [, ss] of groupBy(psychStays, (s) => s.pk)) for (let i = 1; i < ss.length; i++) {
    const gap = ss[i].a! - ss[i - 1].d!;
    if (gap >= 0 && gap <= 30) { readmits.push(`${ss[i].id} admitted ${gap} days after ${ss[i - 1].id}`); const l = ss[i].c.find((x) => isPsychAccomRev(rev4(x.rev_code))); readmitIt ||= byRev(rev4(l.rev_code), num(l.billed_amount) / (num(l.units) || 1)); }
  }
  if (readmits.length) { const r = { rule_id: "BH5.readmission", title: "Psychiatric readmissions within 30 days", description: `${readmits.length} psychiatric stay${readmits.length === 1 ? "" : "s"} began within 30 days of the same patient's previous psychiatric discharge: ${readmits.slice(0, 8).join("; ")}. Review prompt: discharge planning, and for Medicare inpatient psychiatric facilities the interrupted-stay rule (return within 3 days is one stay).`, severity: "low" as const, category: "BH LOS and Readmission", recommendation: "Review the discharge plans and follow-up for these patients; confirm interrupted stays are combined." }; out.push(readmitIt ? { ...r, charge_item_id: readmitIt.id } as RuleResult : notTied(r, "From the inpatient / behavioral health claims.")); }
  const ect = psychStays.filter((s) => isMedicareAny(head(s.c).payer) && s.c.some((l) => up(l.hcpcs) === "90870"));
  if (ect.length) { const it = byCode.get("90870"); const r = { rule_id: "BH5.ect", title: "ECT on Medicare psychiatric stays: check the IPF ECT adjustment", description: `${claimsWord(ect.length)} for Medicare psychiatric stays carry electroconvulsive therapy (90870): ${ect.slice(0, 8).map((s) => s.id).join(", ")}. The IPF PPS pays an ECT adjustment per treatment; confirm the treatments are reported with revenue code 0901 and the procedure code so the adjustment is applied. Review prompt: the extract does not show the payment components.`, severity: "low" as const, category: "BH LOS and Readmission", recommendation: "Confirm ECT treatments are reported per session on the inpatient claim (revenue code 0901 with the ICD-10-PCS procedure) so the IPF ECT adjustment is paid." }; out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the inpatient / behavioral health claims.")); }

  // IP-2: DRG severity.
  const notEval: string[] = [];
  const ip2 = new Map<string, { it: any; rows: string[] }>();
  for (const c of claims) {
    const h = head(c);
    if (!str(h.drg)) continue;
    const secondary = str(h.secondary_dx).split(/[;|,\s]+/).filter(Boolean);
    const ev = evaluateDrg({ drg: str(h.drg), pdx: str(h.dx_code), secondary, dischargeStatus: h.discharge_status });
    if (ev.status === "not_evaluated") { notEval.push(`${str(h.claim_id)}: ${ev.reason}`); continue; }
    const noStatus = ev.steps.filter((x) => x.dropped && /not evaluable/.test(x.dropped)).map((x) => x.dx);
    if (noStatus.length) notEval.push(`${str(h.claim_id)}: alive-only code${noStatus.length === 1 ? "" : "s"} ${noStatus.join(", ")} not evaluable without a discharge status`);
    if (!ev.undergrouped) continue;
    const accom = c.find((l) => isAccomRev(rev4(l.rev_code))) || h;
    const it = byRev(rev4(accom.rev_code), num(accom.billed_amount) / (num(accom.units) || 1));
    const listed = ev.steps.filter((s) => s.level).map((s) => `${s.dx} ${s.level}${s.dropped ? ` (dropped: ${s.dropped})` : ""}`).join(", ");
    const row = `${str(h.claim_id)}: DRG ${ev.billed!.drg} (${ev.billed!.tier === "None" ? "without CC/MCC" : ev.billed!.tier}) with ${listed}; expected DRG ${ev.expected!.drg}`;
    const key = it?.id || "none";
    const e = ip2.get(key) || { it, rows: [] }; e.rows.push(row); ip2.set(key, e);
  }
  for (const e of ip2.values()) {
    const r = { rule_id: "IP2.undergrouped", title: `DRG billed below the valid severity on ${claimsWord(e.rows.length)}`, description: `${e.rows.slice(0, 10).join("; ")}${e.rows.length > 10 ? "; ..." : ""}. Steps applied: CC/MCC list (Tables 6I and 6J, FY${drgReferenceFy()}), principal-diagnosis exclusions (6K Part 1), alive-only codes (6K Part 2) and select-DRG exclusions (6K Part 3). CDI review list, not a coding instruction.`, severity: "medium" as const, category: "DRG Severity Mismatch", recommendation: "Send these stays to CDI: confirm the secondary diagnoses are documented and sequenced, and regroup where supported." };
    out.push(e.it ? { ...r, charge_item_id: e.it.id } as RuleResult : notTied(r, "From the inpatient claims."));
  }
  if (notEval.length) out.push(notTied({ rule_id: "IP2.not_evaluated", title: `${claimsWord(notEval.length)} not evaluated for DRG severity`, description: `${notEval.slice(0, 10).join("; ")}${notEval.length > 10 ? "; ..." : ""}. These are listed, not skipped: load the missing family or table and re-run.`, severity: "info", category: "DRG Severity Mismatch", recommendation: "Load the missing MS-DRG family (Definitions Manual) or the Table 6K Part 3 list for this fiscal year." }, "From the inpatient claims."));

  // IP-1: outpatient claims for the same patient 0 to 3 days before a Medicare inpatient admission.
  const facility = inp.claimsExtract || [];
  if (facility.some((l) => str(l.patient_key))) {
    const admits = claims.filter((c) => /^11/.test(str(head(c).bill_type)) || c.some((l) => isAccomRev(rev4(l.rev_code))))
      .map((c) => ({ pk: str(head(c).patient_key), a: day(head(c).admit_date), id: str(head(c).claim_id), payer: str(head(c).payer) }))
      .filter((s) => s.pk && s.a != null && isMedicareFfs(s.payer));
    const byPk = groupBy(admits, (s) => s.pk);
    const hits = new Map<string, { it: any; rows: string[]; billed: number }>();
    for (const c of groupBy(facility, (l) => str(l.claim_id)).values()) {
      const h = head(c); const pk = str(h.patient_key); const d = day(h.service_date);
      if (!pk || d == null) continue;
      const stay = (byPk.get(pk) || []).find((s) => s.a! - d >= 0 && s.a! - d <= th.paymentWindowDays && s.id !== str(h.claim_id));
      if (!stay) continue;
      const main = c.find((l) => str(l.hcpcs)) || h;
      const it = byCode.get(normalizeHcpcs(main.hcpcs)) || anchorIndex(items, facility).get(normalizeHcpcs(main.hcpcs));
      const billed = c.reduce((s, l) => s + num(l.billed_amount), 0);
      const key = it?.id || "none";
      const e = hits.get(key) || { it, rows: [], billed: 0 };
      e.rows.push(`${str(h.claim_id)} on ${ymd(d)}, ${stay.a! - d} day(s) before admission ${stay.id} on ${ymd(stay.a!)} (${money(billed)})`); e.billed += billed;
      hits.set(key, e);
    }
    for (const e of hits.values()) {
      const r = { rule_id: "IP-1", title: `Outpatient claims inside the 3-day payment window (${claimsWord(e.rows.length)})`, description: `${e.rows.slice(0, 10).join("; ")}. Medicare bundles outpatient diagnostic and related services in the ${th.paymentWindowDays} days before an inpatient admission into the inpatient claim; a separate outpatient claim is an overpayment and refund exposure.`, severity: "high" as const, category: "3-Day Payment Window", financial_impact: e.billed || undefined, recommendation: "Combine the outpatient services onto the inpatient claim (or document that they are unrelated non-diagnostic services), and refund any separate payment." };
      out.push(e.it ? { ...r, charge_item_id: e.it.id } as RuleResult : notTied(r, "From the facility and inpatient claims (same patient key)."));
    }
  }

  // BL-2 (inpatient): discharge to bill.
  const accomIt = new Map<string, { it: any; rows: string[] }>();
  for (const c of claims) {
    const h = head(c); const d = day(h.discharge_date), b = day(h.bill_date);
    if (d == null || b == null || !/^11/.test(str(h.bill_type))) continue;
    if (b - d <= th.dischargeToBillDays) continue;
    const accom = c.find((l) => isAccomRev(rev4(l.rev_code))) || h;
    const it = byRev(rev4(accom.rev_code), num(accom.billed_amount) / (num(accom.units) || 1));
    const key = it?.id || "none";
    const e = accomIt.get(key) || { it, rows: [] }; e.rows.push(`${str(h.claim_id)} billed ${b - d} days after discharge`); accomIt.set(key, e);
  }
  for (const e of accomIt.values()) { const r = { rule_id: "BL2.ip", title: `Inpatient claims billed more than ${th.dischargeToBillDays} days after discharge (${claimsWord(e.rows.length)})`, description: `${e.rows.slice(0, 10).join("; ")}. Slow final billing drives discharged-not-final-billed days.`, severity: "medium" as const, category: "Bill Lag", recommendation: "Find where these stays waited (coding, CDI query, charge reconciliation) and set a discharge-to-bill target." }; out.push(e.it ? { ...r, charge_item_id: e.it.id } as RuleResult : notTied(r, "From the inpatient claims.")); }

  return out;
}

// ═══ Facility claims with a patient key (04): therapy, denials, contracts ═══
const TIMED_THERAPY = new Set(["97110", "97112", "97113", "97116", "97129", "97130", "97140", "97530", "97533", "97535", "97537", "97542", "97750", "97755", "97760", "97761", "97763", "92526", "97032", "97033", "97034", "97035", "97036"]);
const isPtSlp = (l: any) => modsOf(l).includes("GP") || modsOf(l).includes("GN") || /^04[24]/.test(rev4(l.rev_code));
const isOt = (l: any) => modsOf(l).includes("GO") || /^043/.test(rev4(l.rev_code));
const isTherapyCode = (h: string) => /^97\d{3}$/.test(h) || /^925\d\d$/.test(h) || /^9260\d$/.test(h);
const CARC_CAT: [string, Set<string>][] = [
  ["Coding and billing edits", new Set(["4", "5", "6", "11", "16", "18", "97", "B15", "236"])],
  ["Medical necessity", new Set(["50", "55", "56", "57"])],
  ["Authorization", new Set(["15", "197", "198"])],
  ["Eligibility and coordination of benefits", new Set(["22", "27", "31", "109"])],
  ["Timely filing", new Set(["29"])],
];
const FRONT_END = new Set(["15", "22", "27", "31", "109", "197", "198"]);
const denied = (l: any) => !!carcOf(l) && num(l.paid_amount) <= 0;

export function runFacilityClaimRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const lines = inp.claimsExtract || [];
  if (!lines.length) return [];
  const items = inp.items || [];
  const idx = anchorIndex(items, lines);
  const out: RuleResult[] = [];
  const lineFor = (h: string) => idx.get(normalizeHcpcs(h)) || null;

  // TP-1: timed therapy units per patient per day.
  if (lines.some((l) => str(l.patient_key))) {
    const tp1 = new Map<string, { it: any; rows: string[] }>();
    for (const [k, ls] of groupBy(lines.filter((l) => TIMED_THERAPY.has(up(l.hcpcs))), (l) => `${str(l.patient_key)}|${str(l.service_date).slice(0, 10)}`)) {
      if (!k.split("|")[0]) continue;
      const units = ls.reduce((s, l) => s + (num(l.units) || 1), 0);
      if (units <= th.therapyUnitsPerDay) continue;
      const byCode = groupBy(ls, (l) => up(l.hcpcs));
      const top = [...byCode.entries()].sort((a, b) => b[1].reduce((s, l) => s + num(l.units), 0) - a[1].reduce((s, l) => s + num(l.units), 0))[0][0];
      const it = lineFor(top); const key = it?.id || "none";
      const e = tp1.get(key) || { it, rows: [] };
      e.rows.push(`${str(ls[0].claim_id)} on ${k.split("|")[1]}: ${units} timed units (${[...byCode.entries()].map(([h, x]) => `${h} x${x.reduce((s, l) => s + (num(l.units) || 1), 0)}`).join(", ")})`);
      tp1.set(key, e);
    }
    for (const e of tp1.values()) { const r = { rule_id: "TP-1", title: `More than ${th.therapyUnitsPerDay} timed therapy units for one patient on one day (${e.rows.length})`, description: `${e.rows.slice(0, 10).join("; ")}. More than ${th.therapyUnitsPerDay} timed units is more than ${th.therapyUnitsPerDay / 4} hours of one-on-one care in a day.`, severity: "high" as const, category: "Therapy Timed Units", recommendation: "Check the documented treatment minutes against the 8-minute rule and the units billed; correct overstated units." }; out.push(e.it ? { ...r, charge_item_id: e.it.id } as RuleResult : notTied(r, "From the facility claims.")); }

    // TP-2: KX threshold.
    const tp2 = new Map<string, { it: any; rows: string[]; atRisk: number }>();
    const medTher = lines.filter((l) => isMedicareFfs(l.payer) && isTherapyCode(up(l.hcpcs)) && str(l.patient_key));
    for (const [k, ls] of groupBy(medTher, (l) => `${str(l.patient_key)}|${str(l.service_date).slice(0, 4)}|${isOt(l) ? "OT" : isPtSlp(l) ? "PT/SLP" : ""}`)) {
      const [, year, disc] = k.split("|");
      if (!disc) continue;
      const limit = th.kxThresholdByYear[year];
      if (!limit) continue;
      const sorted = [...ls].sort((a, b) => str(a.service_date).localeCompare(str(b.service_date)));
      let cum = 0, late = 0, atRisk = 0, first = "";
      for (const l of sorted) {
        const before = cum; cum += num(l.allowed_amount);
        if (before >= limit && !modsOf(l).includes("KX")) { late++; atRisk += num(l.allowed_amount); first ||= str(l.service_date).slice(0, 10); }
      }
      if (!late) continue;
      const top = up(sorted[0].hcpcs); const it = lineFor(top); const key = it?.id || "none";
      const e = tp2.get(key) || { it, rows: [], atRisk: 0 };
      e.rows.push(`one patient, ${disc} ${year}: ${late} line(s) after the cumulative allowed passed ${money(limit)} with no KX, first on ${first}`); e.atRisk += atRisk;
      tp2.set(key, e);
    }
    for (const e of tp2.values()) { const r = { rule_id: "TP-2", title: `Therapy lines past the KX threshold without KX (${e.rows.length} patient-year${e.rows.length === 1 ? "" : "s"})`, description: `${e.rows.slice(0, 10).join("; ")}. Once a Medicare patient's therapy allowed amounts pass the annual threshold (PT and SLP combined, OT separately), each later line needs the KX modifier or it denies. ${money(e.atRisk)} allowed is at risk of denial.`, severity: "high" as const, category: "Therapy KX Threshold", financial_impact: e.atRisk || undefined, recommendation: "Track cumulative therapy allowed per patient and add KX (with documentation of medical necessity) once the threshold is passed." }; out.push(e.it ? { ...r, charge_item_id: e.it.id } as RuleResult : notTied(r, "From the facility claims.")); }
  }

  // DN-1: denial rate by department and root cause (facility outpatient).
  const deptOf = (l: any) => str(lineFor(up(l.hcpcs))?.department) || "Unknown department";
  for (const [dept, ls] of groupBy(lines, deptOf)) {
    if (ls.length < th.denialMinLines) continue;
    for (const [cat, set] of CARC_CAT) {
      const d = ls.filter((l) => denied(l) && set.has(carcOf(l)));
      if (!d.length || d.length / ls.length <= th.denialRate) continue;
      const billed = d.reduce((s, l) => s + num(l.billed_amount), 0);
      const top = [...groupBy(d, (l) => up(l.hcpcs)).entries()].sort((a, b) => b[1].length - a[1].length)[0][0];
      const it = lineFor(top);
      const r = { rule_id: "DN-1", title: `${dept}: ${cat} denials on ${pct(d.length / ls.length)} of lines`, description: `${d.length} of ${ls.length} claim lines in ${dept} were denied for ${cat.toLowerCase()} (CARC ${[...new Set(d.map(carcOf))].join(", ")}): ${pct(d.length / ls.length)} against the ${pct(th.denialRate)} threshold. Denied billed: ${money(billed)}. Most denied code: ${top}.`, severity: "high" as const, category: "Denials by Root Cause", financial_impact: billed || undefined, recommendation: cat === "Medical necessity" ? "Check the diagnosis coding and order documentation against the payer's coverage policy (LCD/NCD); use ABNs where required." : cat === "Authorization" ? "Fix the prior-authorization workflow for these services." : "Work the edit at its root: the code, modifier, units or diagnosis that triggers it.",
        // The denied lines themselves are the evidence (and let the client report count each line's dollars once).
        payload: { failed_lines: d.map((l) => ({ claim_id: str(l.claim_id), line: str(l.line_control) || null, detail: `CARC ${carcOf(l)}, billed ${money(num(l.billed_amount))}` })) } };
      out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the facility claims."));
    }
  }

  // DN-2: front-end denials by payer and CARC.
  for (const [k, ls] of groupBy(lines.filter((l) => denied(l) && FRONT_END.has(carcOf(l))), (l) => `${str(l.payer)}|${carcOf(l)}`)) {
    const n = new Set(ls.map((l) => str(l.claim_id))).size;
    if (n < th.frontEndDenialClaims) continue;
    const [payer, carc] = k.split("|");
    const top = [...groupBy(ls, (l) => up(l.hcpcs)).entries()].sort((a, b) => b[1].length - a[1].length)[0][0];
    const it = lineFor(top);
    const billed = ls.reduce((s, l) => s + num(l.billed_amount), 0);
    const r = { rule_id: "DN-2", title: `Front-end denials: ${payer} CARC ${carc} (${claimsWord(n)})`, description: `${claimsWord(n)} from ${payer} were denied with CARC ${carc}, a registration, eligibility or authorization denial. Billed: ${money(billed)}. Department: ${deptOf(ls[0])}.`, severity: "high" as const, category: "Front-End Denials", financial_impact: billed || undefined, recommendation: "Not a coding problem: fix it in scheduling, registration, eligibility verification and authorization." };
    out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the facility claims."));
  }

  // CR-1: contract underpayment on percent-of-charge terms.
  const terms = (inp.contracts || []).filter((c) => /percent|%|charge/i.test(str(c.methodology)) && num(c.rate) > 0);
  if (terms.length) {
    const termFor = (payer: string) => terms.find((t) => up(t.payer) === up(payer)) || terms.find((t) => up(payer).startsWith(up(t.payer)) || up(t.payer).startsWith(up(payer)));
    const claimBilled = new Map<string, number>(); for (const l of lines) claimBilled.set(str(l.claim_id), (claimBilled.get(str(l.claim_id)) || 0) + num(l.billed_amount));
    const agg = new Map<string, { payer: string; h: string; lines: number; billed: number; expected: number; allowed: number; claims: Set<string>; rate: number }>();
    for (const l of lines) {
      const t = termFor(str(l.payer)); if (!t) continue;
      if (num(l.allowed_amount) <= 0 || !num(l.billed_amount)) continue;      // denials are DN-1 / DN-2
      if (num(t.stop_loss) > 0 && (claimBilled.get(str(l.claim_id)) || 0) > num(t.stop_loss)) continue;
      const expected = num(l.billed_amount) * num(t.rate);
      if (num(l.allowed_amount) >= expected * (1 - th.contractVarianceTolerance)) continue;
      const k = `${str(t.payer)}|${up(l.hcpcs)}`;
      const e = agg.get(k) || { payer: str(t.payer), h: up(l.hcpcs), lines: 0, billed: 0, expected: 0, allowed: 0, claims: new Set<string>(), rate: num(t.rate) };
      e.lines++; e.billed += num(l.billed_amount); e.expected += expected; e.allowed += num(l.allowed_amount); e.claims.add(str(l.claim_id));
      agg.set(k, e);
    }
    for (const e of agg.values()) {
      const it = lineFor(e.h); const short = e.expected - e.allowed;
      const r = { rule_id: "CR-1", title: `${e.payer} paid ${e.h} ${pct(1 - e.allowed / e.expected)} below the contract rate`, description: `${e.lines} line(s) on ${claimsWord(e.claims.size)}: billed ${money(e.billed)}, expected allowed ${money(e.expected)} at ${pct(e.rate)} of charges, actual allowed ${money(e.allowed)}. Shortfall ${money(short)} (lines more than ${pct(th.contractVarianceTolerance)} below the contract rate). Each 1% charge increase on these lines adds about ${money(e.billed * 0.01 * e.rate)} under these terms.`, severity: "high" as const, category: "Contract Underpayment", financial_impact: short || undefined, recommendation: "Appeal the underpaid lines with the contract terms and load the correct rate in the contract management system." };
      out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the facility claims and the contract terms."));
    }
  }
  return out;
}

// ═══ Encounter charge log (09) ═══════════════════════════════
export function runEncounterRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const enc = inp.encounters || [];
  if (!enc.length) return [];
  const out: RuleResult[] = [];
  const isPro = (e: any) => /prof/i.test(str(e.record_type));
  const fac = enc.filter((e) => !isPro(e)), pro = enc.filter(isPro);
  const topCode = (es: any[]) => [...groupBy(es, (e) => up(e.charge_code)).entries()].sort((a, b) => b[1].length - a[1].length)[0]?.[0] || "";
  const basis = "From the encounter charge log.";

  const lost = fac.filter((e) => e.service_documented !== false && e.charge_posted === false);
  if (lost.length) out.push(notTied({ rule_id: "LLC.lost", title: `Lost charges: ${lost.length} documented services with no posted charge`, description: `${lost.length} facility encounters have the service documented (${[...new Set(lost.map((e) => str(e.doc_source)).filter(Boolean))].slice(0, 4).join(", ") || "EHR"}) and no charge posted. By service line: ${[...groupBy(lost, (e) => str(e.service_line)).entries()].map(([s, x]) => `${s} ${x.length}`).join(", ")}.`, severity: "high", category: "Late and Lost Charges", recommendation: "Reconcile these encounters with the department, post the missing charges inside the timely filing window, and add a daily charge reconciliation.", payload: { hcpcs: topCode(lost) } }, basis));
  const late = fac.filter((e) => { const en = day(e.charge_entry_date), bd = day(e.bill_drop_date); return en != null && bd != null && en > bd; });
  if (late.length) out.push(notTied({ rule_id: "LLC.late", title: `Late charges: ${late.length} charges posted after the bill dropped`, description: `${late.length} facility charges were entered after the claim's bill drop date (${median(late.map((e) => day(e.charge_entry_date)! - day(e.encounter_date)!))} days after service at the median), so they need a late-charge or corrected claim. Most common code: ${topCode(late)}.`, severity: "medium", category: "Late and Lost Charges", recommendation: "Move charge entry ahead of the bill hold, or lengthen the hold for the departments that post late.", payload: { hcpcs: topCode(late) } }, basis));

  // BL-1: charge posting lag by service line (facility).
  for (const [line, es] of groupBy(fac.filter((e) => day(e.charge_entry_date) != null && day(e.encounter_date) != null), (e) => str(e.service_line))) {
    if (es.length < th.chargeLagMinEncounters) continue;
    const lags = es.map((e) => day(e.charge_entry_date)! - day(e.encounter_date)!);
    const m = median(lags);
    if (m <= th.chargeLagDays) continue;
    out.push(notTied({ rule_id: "BL-1", title: `${line}: charges posted ${m} days after service at the median`, description: `${es.length} encounters; median charge-entry lag ${m} days (90th percentile ${p90(lags)}), against a ${th.chargeLagDays}-day target.`, severity: "medium", category: "Charge Posting Lag", recommendation: "Work with the department on same-day or next-day charge entry; late charges after the bill drop are reported as late charges." }, basis));
  }
  // BL-2 (outpatient): service to bill.
  for (const [line, es] of groupBy(fac.filter((e) => day(e.bill_drop_date) != null && day(e.encounter_date) != null), (e) => str(e.service_line))) {
    if (es.length < th.chargeLagMinEncounters) continue;
    const lags = es.map((e) => day(e.bill_drop_date)! - day(e.encounter_date)!);
    const m = median(lags);
    if (m <= th.serviceToBillDays) continue;
    out.push(notTied({ rule_id: "BL2.op", title: `${line}: billed ${m} days after service at the median`, description: `${es.length} encounters; median service-to-bill ${m} days (90th percentile ${p90(lags)}), against a ${th.serviceToBillDays}-day target.`, severity: "medium", category: "Bill Lag", recommendation: "Find the hold (charge entry, coding, edits) and set a service-to-bill target for the department." }, basis));
  }
  // PF-4: professional missed charges, charges not dropped, lag.
  const noCharge = pro.filter((e) => e.service_documented !== false && e.charge_posted === false);
  const notDropped = pro.filter((e) => e.charge_posted === true && !str(e.claim_id) && !str(e.bill_drop_date));
  const lagged = pro.filter((e) => { const en = day(e.charge_entry_date), d = day(e.encounter_date); return en != null && d != null && en - d > th.chargeLagDays; });
  if (noCharge.length) out.push(notTied({ rule_id: "PF4.no_charge", title: `Professional encounters with no billed charge (${noCharge.length})`, description: `${noCharge.length} professional encounters are documented with no charge posted. By provider: ${[...groupBy(noCharge, (e) => str(e.provider_npi)).entries()].map(([p, x]) => `${p || "unknown"} ${x.length}`).join(", ")}.`, severity: "high", category: "Pro Missed Charges Lag", recommendation: "Have the providers close these encounters and post the charges." }, basis));
  if (notDropped.length) out.push(notTied({ rule_id: "PF4.not_dropped", title: `Professional charges not dropped to a claim (${notDropped.length})`, description: `${notDropped.length} professional charges were posted but never dropped to a claim.`, severity: "medium", category: "Pro Missed Charges Lag", recommendation: "Clear the billing holds on these charges and release the claims." }, basis));
  if (lagged.length) out.push(notTied({ rule_id: "PF4.lag", title: `Professional charges entered more than ${th.chargeLagDays} days after service (${lagged.length})`, description: `${lagged.length} professional charges were entered more than ${th.chargeLagDays} days after the date of service (median ${median(lagged.map((e) => day(e.charge_entry_date)! - day(e.encounter_date)!))} days).`, severity: "medium", category: "Pro Missed Charges Lag", recommendation: "Set a charge-entry deadline for providers and track it weekly." }, basis));
  return out;
}

// ═══ Provider-based site inventory (10) ══════════════════════
const DRUG_ADMIN = (h: string) => /^96(3[6-7]\d|4\d\d|5[0-4]\d)$/.test(h);
export function runPbdRules(inp: GregInputs): RuleResult[] {
  const sites = (inp.pbdSites || []).filter((s) => /off/i.test(str(s.location_type)));
  if (!sites.length) return [];
  const items = (inp.items || []).filter(isActive);
  const out: RuleResult[] = [];
  for (const s of sites) {
    const scope = str(s.scope);
    const codes = new Set((scope.match(/\b\d{6,12}\b/g) || []).map(String));
    const depts = scope.replace(/charge codes?[^()]*?(?=\(|$)/i, "").match(/\(([^)]+)\)/)?.[1]?.split(/,| and /).map((x) => x.trim().toLowerCase()).filter(Boolean) || [];
    const lines = items.filter((it) => codes.size ? codes.has(str(it.procedure_number)) : depts.includes(str(it.department).toLowerCase()));
    const excepted = /^\s*excepted|pre-2015|dedicated/i.test(str(s.pbd_status)) && !/non-excepted/i.test(str(s.pbd_status));
    for (const it of lines) {
      const mods = [it.modifier_1, it.modifier_2, it.modifier_3, it.modifier_4].map(up);
      if (mods.some((m) => ["PO", "PN", "ER"].includes(m))) continue;
      const h = normalizeHcpcs(it.hcpcs_cpt_code);
      const want = excepted ? "PO" : "PN";
      const desc = `"${str(it.charge_description)}" (${it.procedure_number}${h ? `, ${h}` : ""}) is billed from ${str(s.site_name) || str(s.site_id)}, an off-campus provider-based department (${str(s.pbd_status) || "status not given"}), and the CDM line carries no PO, PN or ER modifier. ${want} is required on every line from this site.${DRUG_ADMIN(h) ? " Drug administration at an off-campus department is paid at the site-neutral rate under the CY2026 OPPS policy; the modifier drives that payment." : ""}`;
      out.push({ rule_id: "PBD.no_modifier", charge_item_id: it.id, title: `Off-campus line with no ${want} modifier - ${it.procedure_number}`, description: desc, severity: "high", category: "PBD Location Modifiers", recommendation: `Hard-code ${want} on this CDM line (or route the site's charges through a site-specific CDM line that carries it).` } as RuleResult);
      out.push({ rule_id: "PT.pbd_offcampus", charge_item_id: it.id, title: `Off-campus line with no location modifier (price transparency) - ${it.procedure_number}`, description: `${desc} The standard-charge file must show the off-campus setting separately.`, severity: "medium", category: "Price Transparency", recommendation: "List the off-campus standard charge for this service by site in the machine-readable file, and add the location modifier to the line." } as RuleResult);
    }
  }
  return out;
}

// ═══ Cost report cost-to-charge ratios (12) ═══════════════════
export function runCcrRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const rows = (inp.ccr || []).map((r) => ({ ...r, ratio: num(r.ccr) || (num(r.total_charges) ? num(r.total_cost) / num(r.total_charges) : 0) })).filter((r) => r.ratio > 0);
  if (rows.length < 3) return [];
  const med = median(rows.map((r) => r.ratio));
  const out: RuleResult[] = [];
  for (const r of rows) {
    const mult = r.ratio / med;
    if (mult <= th.ccrHighMultiple && mult >= th.ccrLowMultiple) continue;
    const high = mult > th.ccrHighMultiple;
    const gap = high ? num(r.total_cost) / med - num(r.total_charges) : 0;
    out.push(notTied({ rule_id: high ? "CR2.high" : "CR2.low", title: `${str(r.cdm_department) || str(r.cost_center)}: cost-to-charge ${r.ratio.toFixed(2)} is ${mult.toFixed(1)}x the hospital median`, description: `Department cost-to-charge ratio ${r.ratio.toFixed(2)} against the hospital median of ${med.toFixed(2)} across ${rows.length} departments (${mult.toFixed(2)}x). Charges ${money(num(r.total_charges))}, cost ${money(num(r.total_cost))}. ${high ? `Charges are low against cost: about ${money(gap)} of charges would bring the ratio to the median.` : "Charges are far above cost: payer and audit exposure."}`, severity: "medium", category: "Dept Cost-to-Charge", recommendation: high ? "Review the department's prices against cost and market; consider a pricing adjustment." : "Review the department's markups for defensibility (price transparency, payer scrutiny)." }, "From the cost report cost-to-charge file."));
  }
  return out;
}

// ═══ Professional claims (04b) ═══════════════════════════════
const isEm = (h: string) => /^99(20[2-5]|21[1-5]|28[1-5]|22[1-3]|23[1-9])$/.test(h);
const isOfficeEm = (h: string) => /^992(0[2-5]|1[1-5])$/.test(h);
const isLevel5 = (h: string) => ["99205", "99215"].includes(h);
const isMinorProc = (h: string) => /^[1-6]\d{4}$/.test(h);
const isLab = (h: string) => /^8[0-7]\d{3}$/.test(h) || /^G04[78]\d$/.test(h);
const isVaxProduct = (h: string) => /^90(47[6-9]|[5-6]\d\d|7[0-5]\d)$/.test(h);
const VAX_FIRST = new Set(["90460", "90471", "90473", "G0008", "G0009", "G0010"]);
const VAX_ADDL = new Set(["90461", "90472", "90474"]);
const PRO_ADMIN = (h: string) => /^96(3[6-7]\d|4\d\d|5[0-4]\d)$/.test(h);
const PRO_DRUG = (h: string) => /^J\d{4}$/.test(h) && !/^J7(29[6-9]|30[0-7])$/.test(h);
const DEVICE = (h: string) => /^J7(29[6-9]|30[0-1]|307)$/.test(h);
const INSERTION = new Set(["58300", "11981", "11983"]);
const PRO_ADDONS: Record<string, string[]> = {
  "11103": ["11102"], "11105": ["11104"], "11107": ["11106"], "64484": ["64483"], "64491": ["64490"], "64492": ["64490", "64491"], "64494": ["64493"], "64495": ["64493", "64494"],
  "15272": ["15271"], "15276": ["15275"], "11045": ["11042"], "11046": ["11043"], "11047": ["11044"], "97598": ["97597"], "22552": ["22551"], "63048": ["63047"], "36476": ["36475"], "36479": ["36478"],
  "99292": ["99291"], "17003": ["17000"], "11201": ["11200"], "20931": ["22551", "22612", "22630", "22633"], "93571": ["93454", "93455", "93456", "93457", "93458", "93459", "93460", "93461"],
};
const PC_SPLIT = (h: string) => /^7\d{4}$/.test(h) || /^93(0[0-4]\d|30[0-8]|35\d)$/.test(h);
const FACILITY_POS = new Set(["19", "21", "22", "23"]);
const TELE_POS = new Set(["02", "10"]);
const CRED_CARC = new Set(["B7", "185", "208", "242", "52", "N290"]);

export function runProRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const lines = inp.proClaims || [];
  if (!lines.length) return [];
  const out: RuleResult[] = [];
  const basis = "From the professional claims.";
  const claims = [...groupBy(lines, (l) => str(l.claim_id)).values()];
  const codesOf = (c: any[]) => new Set(c.map((l) => up(l.hcpcs)).filter(Boolean));
  // Every claim a finding rests on goes on payload.claim_ids (the description lists a sample), so the
  // flagged claims can be checked one by one. ids() records the full list for the next push.
  let pendingIds: string[] | null = null;
  const push = (rule_id: string, title: string, description: string, category: string, recommendation: string, severity: RuleResult["severity"] = "medium", extra: Partial<RuleResult> = {}) => {
    const claimIds = pendingIds; pendingIds = null;
    const r: any = { rule_id, title, description, category, recommendation, severity, ...extra };
    if (claimIds?.length) r.payload = { ...(r.payload || {}), claim_ids: claimIds };
    out.push(notTied(r, basis));
  };
  const count = (pred: (c: any[]) => boolean) => claims.filter(pred);
  const ids = (cs: any[][]) => { pendingIds = [...new Set(cs.map((c) => str(c[0].claim_id)))]; return cs.slice(0, 6).map((c) => str(c[0].claim_id)).join(", ") + (cs.length > 6 ? ", ..." : ""); };
  const claimIdsOf = (ls: any[]) => { pendingIds = [...new Set(ls.map((l) => str(l.claim_id)).filter(Boolean))]; };

  // PF-1: price against the Medicare fee schedule (facility or non-facility by POS).
  const priceGroups = groupBy(lines.filter((l) => isEm(up(l.hcpcs)) || isMinorProc(up(l.hcpcs))), (l) => `${up(l.hcpcs)}|${(num(l.billed_amount) / (num(l.units) || 1)).toFixed(2)}`);
  for (const [k, ls] of priceGroups) {
    const [h, priceS] = k.split("|"); const price = +priceS;
    const ref = getReference(h); if (!ref) continue;
    const fac = FACILITY_POS.has(str(ls[0].place_of_service));
    const fee = refNum(fac ? ref.pf_fee : ref.mc_fee) || refNum(ref.mc_fee);
    if (!(fee > 0) || !(price > 0)) continue;
    if (price < fee || price > fee * th.proFeeCeiling) claimIdsOf(ls);
    if (price < fee) push("PF1.below", `${h} charged ${money(price)}, below the Medicare amount (${money(fee)})`, `${ls.length} line(s) charge ${money(price)} for ${h}, ${(price / fee).toFixed(2)}x the Medicare ${fac ? "facility" : "non-facility"} amount of ${money(fee)} (national; locality-adjust for the final). A charge below the fee schedule caps payment from every payer that pays the lesser of charge or fee.`, "Pro Pricing vs Paid", "Raise the charge above the highest fee schedule the practice is paid on.", "high", { payload: { hcpcs: h } as any });
    else if (price > fee * th.proFeeCeiling) push("PF1.above", `${h} charged ${money(price)}, ${(price / fee).toFixed(1)}x the Medicare amount`, `${ls.length} line(s) charge ${money(price)} for ${h}, above ${th.proFeeCeiling}x the Medicare ${fac ? "facility" : "non-facility"} amount of ${money(fee)}. Yield relative to Medicare, not proof of a pricing error.`, "Pro Pricing vs Paid", "Review the charge for defensibility (patient complaints, price transparency).", "low", { payload: { hcpcs: h } as any });
  }

  // PF-2: E/M level mix by provider against peers in the same specialty (internal only).
  const em = lines.filter((l) => isOfficeEm(up(l.hcpcs)) && str(l.rendering_npi));
  const share5 = (ls: any[]) => ls.length ? ls.filter((l) => isLevel5(up(l.hcpcs))).length / ls.length : 0;
  for (const [npi, ls] of groupBy(em, (l) => str(l.rendering_npi))) {
    if (ls.length < th.proLevelMinVisits) continue;
    const spec = str(ls[0].specialty);
    const peers = em.filter((l) => str(l.rendering_npi) !== npi && (str(l.specialty) === spec || !em.some((x) => str(x.rendering_npi) !== npi && str(x.specialty) === spec)));
    if (peers.length < th.proLevelMinVisits) continue;
    const mine = share5(ls), theirs = share5(peers);
    if (mine - theirs > th.proLevelGapPts) push("PF2.level5_high", `Provider ${npi} (${spec || "specialty not given"}) bills level 5 on ${pct(mine)} of office visits`, `${ls.length} office E/M visits; level 5 on ${pct(mine)} against ${pct(theirs)} for peers (${peers.length} visits). Internal only: a review prompt, not a finding against the provider.`, "Pro E/M Level Mix", "Sample the provider's level 5 visits for documentation support; educate where needed.", "low");
  }

  // PF-3: modifier 59 / X{EPSU} on procedure pairs, by provider.
  for (const [npi, cs] of groupBy(claims.filter((c) => c.filter((l) => isMinorProc(up(l.hcpcs))).length >= 2), (c) => str(c[0].rendering_npi))) {
    if (cs.length < 10) continue;
    const with59 = cs.filter((c) => c.some((l) => modsOf(l).some((m) => ["59", "XE", "XP", "XS", "XU"].includes(m))));
    if (with59.length / cs.length > 0.5) push("PF3.mod59", `Modifier 59 / X on ${pct(with59.length / cs.length)} of procedure pairs (provider ${npi})`, `${with59.length} of ${cs.length} claims with two or more procedures carry 59 or XE/XP/XS/XU (e.g. ${ids(with59)}). Routine use of 59 to bypass NCCI edits is an audit target.`, "Pro Modifier and NCCI", "Audit a sample: 59/X is for a separate site, session or structure only; use the more specific X modifier.");
  }

  // PF-5: recurring denials by CARC, and enrollment / credentialing denials by provider.
  for (const [k, ls] of groupBy(lines.filter((l) => carcOf(l) && !CRED_CARC.has(carcOf(l))), (l) => `${str(l.payer)}|${carcOf(l)}`)) {
    const n = new Set(ls.map((l) => str(l.claim_id))).size; if (n < th.frontEndDenialClaims) continue;
    const [payer, carc] = k.split("|");
    claimIdsOf(ls);
    push(`PF5.carc_${carc}`, `Recurring professional denials: ${payer} CARC ${carc} (${claimsWord(n)})`, `${claimsWord(n)} from ${payer} denied with CARC ${carc}. Codes: ${[...new Set(ls.map((l) => up(l.hcpcs)))].slice(0, 6).join(", ")}. Billed ${money(ls.reduce((s, l) => s + num(l.billed_amount), 0))}.`, "Pro Denials", carc === "16" ? "Missing information: fix the claim data at the source (charge entry or the claim scrubber)." : carc === "4" ? "Modifier inconsistent with the procedure: correct the modifier logic in charge entry." : "Trace the denial to its root cause (code, modifier, POS or diagnosis pointer) and fix it before submission.", "high");
  }
  for (const [npi, ls] of groupBy(lines.filter((l) => CRED_CARC.has(carcOf(l))), (l) => str(l.rendering_npi))) {
    const n = new Set(ls.map((l) => str(l.claim_id))).size; if (n < th.frontEndDenialClaims) continue;
    claimIdsOf(ls);
    push("PF5.credentialing", `Enrollment / credentialing denials for provider ${npi || "unknown"} (${claimsWord(n)})`, `${claimsWord(n)} denied with CARC ${[...new Set(ls.map(carcOf))].join(", ")} (provider not eligible or not enrolled) by ${[...new Set(ls.map((l) => str(l.payer)))].join(", ")}.`, "Pro Denials", "Check the provider's enrollment and credentialing with these payers; hold claims until it is effective, then resubmit.", "high");
  }

  // PF-6: place of service and telehealth modifiers.
  const teleNoMod = count((c) => c.some((l) => TELE_POS.has(str(l.place_of_service)) && isEm(up(l.hcpcs)) && !modsOf(l).some((m) => ["95", "93", "GT", "FQ"].includes(m))));
  const modNoTele = count((c) => c.some((l) => modsOf(l).includes("95") && !TELE_POS.has(str(l.place_of_service)) && str(l.place_of_service) !== ""));
  if (modNoTele.length) push("PF6.mod95_office_pos", `Telehealth modifier 95 with an in-person place of service (${claimsWord(modNoTele.length)})`, `${claimsWord(modNoTele.length)} carry modifier 95 with a non-telehealth POS (e.g. ${ids(modNoTele)}). The POS and the modifier disagree.`, "Pro POS and Telehealth", "Use POS 02 or 10 for telehealth (with 95 where the payer requires it), or remove 95 for in-person visits.");
  if (teleNoMod.length) push("PF6.tele_pos_no_mod", `Telehealth POS without a telehealth modifier (${claimsWord(teleNoMod.length)})`, `${claimsWord(teleNoMod.length)} bill an E/M with POS 02 or 10 and no 95, 93 or GT (e.g. ${ids(teleNoMod)}). Many commercial payers require 95.`, "Pro POS and Telehealth", "Add the payer's telehealth modifier, per its policy.");

  // PC-1: E/M with a same-day minor procedure.
  const em25miss = count((c) => c.some((l) => isEm(up(l.hcpcs)) && !modsOf(l).includes("25")) && c.some((l) => isMinorProc(up(l.hcpcs))));
  const em25extra = count((c) => c.some((l) => isEm(up(l.hcpcs)) && modsOf(l).includes("25")) && !c.some((l) => isMinorProc(up(l.hcpcs))));
  if (em25miss.length) push("PC1.missing_25", `E/M with a same-day procedure and no modifier 25 (${claimsWord(em25miss.length)})`, `${claimsWord(em25miss.length)} (e.g. ${ids(em25miss)}). Without 25 the E/M is bundled into the procedure and denies.`, "Pro E/M Modifier 25", "Add 25 when a significant, separately identifiable E/M is documented; otherwise do not bill the E/M.", "high");
  if (em25extra.length) push("PC1.unsupported_25", `Modifier 25 on an E/M with no procedure (${claimsWord(em25extra.length)})`, `${claimsWord(em25extra.length)} (e.g. ${ids(em25extra)}).`, "Pro E/M Modifier 25", "Remove 25 when no procedure was billed the same day.", "low");

  // PC-2: injections and infusions.
  const drugNoAdmin = count((c) => [...codesOf(c)].some(PRO_DRUG) && ![...codesOf(c)].some(PRO_ADMIN));
  const adminNoDrug = count((c) => [...codesOf(c)].some(PRO_ADMIN) && ![...codesOf(c)].some((h) => PRO_DRUG(h) || isVaxProduct(h) || /^Q\d{4}$/.test(h)));
  if (drugNoAdmin.length) push("PC2.drug_no_admin", `Office drug supply without an administration code (${claimsWord(drugNoAdmin.length)})`, `${claimsWord(drugNoAdmin.length)} (e.g. ${ids(drugNoAdmin)}). Exemptions: patient-supplied and self-administered drugs.`, "Pro Injection Infusion", "Add the administration code (96372, 96374, 96365 ...) documented for the drug.", "high");
  if (adminNoDrug.length) push("PC2.admin_no_drug", `Administration code without a drug line (${claimsWord(adminNoDrug.length)})`, `${claimsWord(adminNoDrug.length)} (e.g. ${ids(adminNoDrug)}).`, "Pro Injection Infusion", "Add the drug supplied (J-code and units), unless the patient supplied it.");

  // PC-3: in-office lab without specimen collection.
  const labNoColl = count((c) => !FACILITY_POS.has(str(c[0].place_of_service)) && [...codesOf(c)].some(isLab) && !codesOf(c).has("36415") && !codesOf(c).has("36416"));
  if (labNoColl.length) push("PC3.lab_no_collection", `In-office lab without a specimen collection code (${claimsWord(labNoColl.length)})`, `${claimsWord(labNoColl.length)} (e.g. ${ids(labNoColl)}) bill lab tests with no 36415 or 36416. Exemptions: specimens sent to an outside lab; payers that do not pay collection.`, "Pro Specimen Collection", "Add the collection code when the practice drew the specimen.");

  // PC-4: vaccines.
  const vaxNoAdmin = count((c) => [...codesOf(c)].some(isVaxProduct) && ![...codesOf(c)].some((h) => VAX_FIRST.has(h) || VAX_ADDL.has(h)));
  const addlNoFirst = count((c) => [...codesOf(c)].some((h) => VAX_ADDL.has(h)) && ![...codesOf(c)].some((h) => VAX_FIRST.has(h)));
  if (vaxNoAdmin.length) push("PC4.product_no_admin", `Vaccine product without an administration code (${claimsWord(vaxNoAdmin.length)})`, `${claimsWord(vaxNoAdmin.length)} (e.g. ${ids(vaxNoAdmin)}). Exemption: Vaccines for Children supply.`, "Pro Vaccine Capture", "Add the administration code (90460/90471, or G0008/G0009/G0010 for Medicare).", "high");
  if (addlNoFirst.length) push("PC4.addl_no_first", `Additional vaccine administration without the first (${claimsWord(addlNoFirst.length)})`, `${claimsWord(addlNoFirst.length)} (e.g. ${ids(addlNoFirst)}) bill 90472 / 90474 / 90461 with no first administration code.`, "Pro Vaccine Capture", "Bill the first administration code for the first vaccine.");

  // PC-5: add-on codes without a primary.
  const orphan = new Map<string, any[][]>();
  for (const c of claims) { const cs = codesOf(c); for (const h of cs) { const need = PRO_ADDONS[h]; if (need && !need.some((p) => cs.has(p))) (orphan.get(h) || orphan.set(h, []).get(h)!).push(c); } }
  for (const [h, cs] of orphan) push("PC5.orphan_addon", `Add-on ${h} without its primary (${claimsWord(cs.length)})`, `${claimsWord(cs.length)} (e.g. ${ids(cs)}) bill add-on ${h} with no ${PRO_ADDONS[h].join(" or ")} from the same provider and date.`, "Pro Orphan Add-Ons", "Bill the primary procedure, or remove the add-on.", "high", { payload: { hcpcs: h } as any });

  // PC-6: professional / technical components.
  const pcBoth = count((c) => { for (const [h, ls] of groupBy(c.filter((l) => PC_SPLIT(up(l.hcpcs))), (l) => up(l.hcpcs))) { const g = ls.some((l) => !modsOf(l).some((m) => m === "26" || m === "TC")); if (g && ls.some((l) => modsOf(l).includes("26") || modsOf(l).includes("TC"))) return true; } return false; });
  const globalInFacility = count((c) => FACILITY_POS.has(str(c[0].place_of_service)) && c.some((l) => PC_SPLIT(up(l.hcpcs)) && getReference(l.hcpcs)?.pf_fee && !modsOf(l).some((m) => m === "26" || m === "TC")));
  if (pcBoth.length) push("PC6.global_plus_components", `Global code billed together with its -26 or TC component (${claimsWord(pcBoth.length)})`, `${claimsWord(pcBoth.length)} (e.g. ${ids(pcBoth)}). The global already includes both components.`, "Pro PC-TC Consistency", "Bill the global alone, or the components alone.", "high");
  if (globalInFacility.length) push("PC6.global_in_facility", `Global imaging or diagnostic code in a facility place of service (${claimsWord(globalInFacility.length)})`, `${claimsWord(globalInFacility.length)} (e.g. ${ids(globalInFacility)}). In a facility setting the practice bills -26 only; the facility bills the technical component.`, "Pro PC-TC Consistency", "Bill with modifier 26 in facility places of service.");

  // PC-7: prolonged service without level 5, and G2211 use against peers.
  const prolonged = count((c) => (codesOf(c).has("99417") || codesOf(c).has("G2212")) && ![...codesOf(c)].some(isLevel5));
  if (prolonged.length) push("PC7.prolonged_no_level5", `Prolonged service without a level 5 visit (${claimsWord(prolonged.length)})`, `${claimsWord(prolonged.length)} (e.g. ${ids(prolonged)}) bill 99417 or G2212 without 99205 or 99215 on the claim.`, "Pro Add-On Capture Use", "Prolonged service is reported only with the highest-level visit selected on time.", "high");
  const officeEm = lines.filter((l) => isOfficeEm(up(l.hcpcs)) && isMedicareAny(l.payer) && str(l.rendering_npi));
  const g2211 = lines.filter((l) => up(l.hcpcs) === "G2211");
  const rateOf = (npi: string | null) => { const v = officeEm.filter((l) => !npi || str(l.rendering_npi) === npi).length; const g = g2211.filter((l) => !npi || str(l.rendering_npi) === npi).length; return v ? g / v : 0; };
  if (g2211.length) for (const [npi, ls] of groupBy(officeEm, (l) => str(l.rendering_npi))) {
    if (ls.length < th.proLevelMinVisits) continue;
    const mine = rateOf(npi);
    // Peers in the same specialty only: G2211 use differs by specialty (primary care vs. procedural).
    const pool = officeEm.filter((l) => str(l.rendering_npi) !== npi && str(l.specialty) === str(ls[0].specialty));
    if (pool.length < th.proLevelMinVisits) continue;
    const peerRate = pool.length ? g2211.filter((l) => str(l.rendering_npi) !== npi && pool.some((p) => str(p.rendering_npi) === str(l.rendering_npi))).length / pool.length : 0;
    if (peerRate > 0 && mine < peerRate * 0.5) push("PC7.g2211_low", `Provider ${npi}: visit-complexity add-on G2211 on ${pct(mine)} of Medicare office visits`, `G2211 on ${pct(mine)} of ${ls.length} Medicare office E/M visits against ${pct(peerRate)} for peers. Verify the current CMS G2211 criteria before acting. Internal only.`, "Pro Add-On Capture Use", "Review whether the provider's longitudinal-care visits qualify for G2211 and educate on its use.", "low", { payload: { hcpcs: "G2211" } as any });
  }

  // PC-8: duplicate claims and lines.
  const dupClaims = new Set<string>(); const dupLines: string[] = [];
  for (const [, ls] of groupBy(lines.filter((l) => str(l.patient_key)), (l) => `${str(l.patient_key)}|${str(l.service_date).slice(0, 10)}|${up(l.hcpcs)}|${str(l.rendering_npi)}|${modsOf(l).join(",")}`)) {
    const cs = new Set(ls.map((l) => str(l.claim_id)));
    if (cs.size > 1) cs.forEach((c) => dupClaims.add(c));
    else if (ls.length > 1) dupLines.push(str(ls[0].claim_id));
  }
  if (dupClaims.size) { pendingIds = [...dupClaims]; push("PC8.duplicate_claim", `Duplicate professional claims (${dupClaims.size} claims)`, `The same patient, date, CPT and provider are billed on more than one claim: ${[...dupClaims].slice(0, 8).join(", ")}${dupClaims.size > 8 ? ", ..." : ""}.`, "Pro Duplicate Lines", "Void the duplicate claims and check the charge-entry interface for double posting.", "high"); }
  if (dupLines.length) pendingIds = [...new Set(dupLines)];
  if (dupLines.length) push("PC8.duplicate_line", `Duplicate lines within a claim (${claimsWord(dupLines.length)})`, `${claimsWord(dupLines.length)} repeat the same CPT, date and provider on two lines with no distinguishing modifier: ${dupLines.slice(0, 8).join(", ")}.`, "Pro Duplicate Lines", "Combine into one line with the correct units, or add the modifier that explains the repeat (76, 77, 91, 59).");

  // PC-9: device and insertion.
  const devNoIns = count((c) => [...codesOf(c)].some(DEVICE) && ![...codesOf(c)].some((h) => INSERTION.has(h)));
  const insNoDev = count((c) => [...codesOf(c)].some((h) => INSERTION.has(h)) && ![...codesOf(c)].some(DEVICE));
  if (devNoIns.length) push("PC9.device_no_insertion", `Contraceptive device without an insertion procedure (${claimsWord(devNoIns.length)})`, `${claimsWord(devNoIns.length)} (e.g. ${ids(devNoIns)}).`, "Pro Device Insertion", "Add the insertion code (58300, 11981 or 11983) documented with the device.", "high");
  if (insNoDev.length) push("PC9.insertion_no_device", `Insertion without a device line (${claimsWord(insNoDev.length)})`, `${claimsWord(insNoDev.length)} (e.g. ${ids(insNoDev)}).`, "Pro Device Insertion", "Add the device supplied (J7296 to J7301, J7307), unless the patient supplied it.");

  // PC-10: ECG global with tracing only.
  const ecg = count((c) => codesOf(c).has("93000") && (codesOf(c).has("93005") || codesOf(c).has("93010")));
  if (ecg.length) push("PC10.ecg_global_plus_component", `ECG global 93000 billed with 93005 or 93010 (${claimsWord(ecg.length)})`, `${claimsWord(ecg.length)} (e.g. ${ids(ecg)}). 93000 already includes the tracing (93005) and the interpretation (93010).`, "Pro ECG Pairing", "Bill 93000 alone when the practice does both, or the component it actually performs.", "high");
  return out;
}

/** Drug test priced below CLFS (BH-4 pricing), from the CDM. */
export function runDrugTestPricing(items: any[]): RuleResult[] {
  const out: RuleResult[] = [];
  for (const it of items.filter(isActive)) {
    const h = normalizeHcpcs(it.hcpcs_cpt_code);
    if (!PRESUMPTIVE.has(h) && !DEFINITIVE.has(h)) continue;
    const clfs = refNum(getReference(h)?.clfs); const price = num(it.gross_charge);
    if (clfs > 0 && price > 0 && price < clfs) out.push({ rule_id: "BH4.price_below_clfs", charge_item_id: it.id, title: `Drug test priced below CLFS - ${it.procedure_number}`, description: `"${str(it.charge_description)}" (${h}) is priced ${money(price)}, below the Clinical Lab Fee Schedule rate of ${money(clfs)}. Medicare pays the lesser of the charge and CLFS.`, severity: "medium", category: "BH Drug Testing", recommendation: `Raise the price to at least ${money(clfs)}.` } as RuleResult);
  }
  return out;
}

// ═══ Line-level level checks (X3, X4) ════════════════════════
const COLON_DX = new Set(["45378"]);
const isColonTx = (h: string) => /^453(79|8\d|9[0-8])$/.test(h);

/**
 * X3: one CPT built on several surgery level lines (OR level 2, level 3 ...) at different prices, with the
 * claims billing more than one of them: the level is not set by a documented rule. Every such line is flagged.
 * X4: colonoscopy therapeutic-to-diagnostic ratio far below the national ratio, on the diagnostic line.
 */
export function runLevelLineRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const items = (inp.items || []).filter(isActive);
  const claims = inp.claimsExtract || [];
  const out: RuleResult[] = [];
  if (!claims.length) return out;
  const billedPrices = new Map<string, Set<string>>();
  for (const c of claims) { const h = up(c.hcpcs); if (!h) continue; const p = (num(c.billed_amount) / (num(c.units) || 1)).toFixed(2); (billedPrices.get(h) || billedPrices.set(h, new Set()).get(h)!).add(p); }
  const isSurgical = (h: string) => /^\d{5}$/.test(h) && +h >= 10004 && +h <= 69990;
  for (const [, ls] of groupBy(items.filter((it) => /\blevel\s*\d|\blvl\s*\d|\btier\s*\d/i.test(str(it.charge_description)) && isSurgical(normalizeHcpcs(it.hcpcs_cpt_code))), (it) => `${str(it.department).toLowerCase()}|${normalizeHcpcs(it.hcpcs_cpt_code)}`)) {
    const prices = new Set(ls.map((it) => num(it.gross_charge).toFixed(2)));
    if (ls.length < 2 || prices.size < 2) continue;
    const h = normalizeHcpcs(ls[0].hcpcs_cpt_code);
    const billed = billedPrices.get(h) || new Set();
    const used = ls.filter((it) => billed.has(num(it.gross_charge).toFixed(2)));
    if (used.length < 2) continue;
    for (const it of ls) out.push({
      rule_id: "X3.cpt_two_levels", charge_item_id: it.id,
      title: `${h} is billed at ${used.length} surgery levels - ${it.procedure_number}`,
      description: `${h} is built on ${ls.length} level lines in ${str(it.department)} (${ls.map((x) => `${x.procedure_number} ${money(num(x.gross_charge))}`).join(", ")}) and the claims bill ${used.length} of them. One procedure billed at different levels needs a documented level rule (time, resources), or the level drifts by who enters the charge.`,
      severity: "medium", category: "Surgery Level Mix",
      recommendation: "Document the level criteria for this procedure (OR minutes or resource tier) and audit a sample of each level against them.",
    } as RuleResult);
  }
  const dx = claims.filter((c) => COLON_DX.has(up(c.hcpcs))), tx = claims.filter((c) => isColonTx(up(c.hcpcs)));
  const nDx = new Set(dx.map((c) => str(c.claim_id))).size, nTx = new Set(tx.map((c) => str(c.claim_id))).size;
  if (nDx >= 20) {
    const ratio = nTx / nDx;
    if (ratio < th.colonTxDxNational * th.levelRatioFloor) {
      const it = anchorIndex(items, claims).get("45378");
      const r = { rule_id: "X4.colon_ratio", title: `Colonoscopy therapeutic-to-diagnostic ratio ${ratio.toFixed(2)} against ${th.colonTxDxNational} nationally`, description: `${nTx} therapeutic colonoscopy claims (45379 to 45398) against ${nDx} diagnostic (45378): ${ratio.toFixed(2)} therapeutic per diagnostic, against about ${th.colonTxDxNational} in national Medicare data. A low ratio can mean biopsies and polyp removals are charged as diagnostic studies. Review prompt.`, severity: "medium" as const, category: "Endoscopy Level Mix", recommendation: "Sample diagnostic colonoscopies for biopsy or polypectomy documented but not coded; check the charge entry and HIM coding of the GI lab." };
      out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the facility claims."));
    }
  }
  return out;
}

// ═══ #35 (Greg) lab panel components billed instead of the panel ═══
const PANELS: { code: string; name: string; parts: string[] }[] = [
  { code: "80048", name: "basic metabolic panel", parts: ["82310", "82374", "82435", "82565", "82947", "84132", "84295", "84520"] },
  { code: "80053", name: "comprehensive metabolic panel", parts: ["82040", "82247", "82310", "82374", "82435", "82565", "82947", "84075", "84132", "84155", "84295", "84450", "84460", "84520"] },
  { code: "80061", name: "lipid panel", parts: ["82465", "83718", "84478"] },
  { code: "80076", name: "hepatic function panel", parts: ["82040", "82247", "82248", "84075", "84155", "84450", "84460"] },
  { code: "80069", name: "renal function panel", parts: ["82040", "82310", "82374", "82435", "82565", "82947", "84100", "84132", "84295", "84520"] },
];
export function runPanelClaimRules(inp: GregInputs, opts: GregOpts = {}): RuleResult[] {
  const th = opts.thresholds || DEFAULT_THRESHOLDS;
  const claims = inp.claimsExtract || [];
  if (!claims.length) return [];
  const idx = anchorIndex(inp.items || [], claims);
  const agg = new Map<string, { panel: typeof PANELS[number]; claims: string[]; parts: Map<string, number>; first: Map<string, number> }>();
  for (const [cid, ls] of groupBy(claims, (c) => str(c.claim_id))) {
    const codes = new Set(ls.map((l) => up(l.hcpcs)));
    for (const p of PANELS) {
      if (codes.has(p.code)) continue;
      const have = p.parts.filter((x) => codes.has(x));
      // The larger panel wins: a claim that carries most of a CMP is not also counted as a BMP.
      if (have.length < Math.max(2, Math.ceil(p.parts.length * th.panelComponentShare))) continue;
      if (PANELS.some((q) => q !== p && q.parts.length > p.parts.length && q.parts.filter((x) => codes.has(x)).length >= Math.ceil(q.parts.length * th.panelComponentShare))) continue;
      const e = agg.get(p.code) || { panel: p, claims: [] as string[], parts: new Map<string, number>(), first: new Map<string, number>() };
      e.claims.push(cid); for (const x of have) e.parts.set(x, (e.parts.get(x) || 0) + 1);
      const firstPart = ls.map((l) => up(l.hcpcs)).find((h) => have.includes(h));
      if (firstPart) e.first.set(firstPart, (e.first.get(firstPart) || 0) + 1);
      agg.set(p.code, e);
    }
  }
  const out: RuleResult[] = [];
  for (const e of agg.values()) {
    const top = [...e.parts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    // Reported on the component the claims list first (usually the test the panel order starts with).
    const lead = [...e.first.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const it = [lead, ...top.map(([h]) => h)].filter(Boolean).map((h) => idx.get(normalizeHcpcs(h!))).find(Boolean);
    const r = { rule_id: "L1.claims", title: `${e.panel.name} components billed instead of ${e.panel.code} (${claimsWord(e.claims.length)})`, description: `${claimsWord(e.claims.length)} (e.g. ${e.claims.slice(0, 6).join(", ")}) bill ${top.length} of the ${e.panel.parts.length} components of the ${e.panel.name} (${top.map(([h]) => h).join(", ")}) as separate tests and no ${e.panel.code}. When the components are performed together the panel code is reported; billing the parts unbundles it.`, severity: "medium" as const, category: "Lab Panel Rebundling", recommendation: `Map the order to ${e.panel.code} in the lab system when the panel's components are run together, and check the charge build for the individual tests.` };
    out.push(it ? { ...r, charge_item_id: it.id } as RuleResult : notTied(r, "From the facility claims."));
  }
  return out;
}
