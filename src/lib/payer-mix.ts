import { PAYER_CLASSES, payerClassOf, type PayerClass, type PayerMix } from "./greg-model";

// Payer mix for realization by payer class (Dec 2026).
//
// The Revenue & Usage file comes in one of two layouts:
//   1. One row per charge code, with Medicare $ and MC Adv $ columns. The rest
//      of the line's gross charges is "other" (payer not given).
//   2. One row per charge code per payer: Payer and/or Financial Class on each
//      row. Every class is known.
// aggregateUsage folds either layout into one row per charge code (units,
// gross, Medicare $, MC Adv $ summed, so the existing rules read it unchanged)
// with the line's gross charges by payer class. The "other" part is split by
// the claims extract's non-Medicare payer mix when there is one, else counted
// as commercial.

export interface UsageAgg {
  id: string | null; charge_code: string; units: number | null; gross: number | null; visits: number | null;
  medicare: number | null; mc_adv: number | null; mc_ma: number | null; modifier: string | null;
  /** Gross charges by payer class; `other` = payer not given. */
  payer_mix: PayerMix & { other?: number };
  /** true when the file named a payer or financial class on the rows. */
  by_payer_row: boolean;
}

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const add = (a: number | null, b: number | null) => (a == null && b == null ? null : (a || 0) + (b || 0));

/** One row per charge code, with its gross charges by payer class. */
export function aggregateUsage(rows: any[]): Map<string, UsageAgg> {
  const m = new Map<string, UsageAgg>();
  for (const r of rows || []) {
    const code = String(r?.charge_code ?? "").trim();
    if (!code) continue;
    let a = m.get(code);
    if (!a) {
      a = { id: r.id ?? null, charge_code: code, units: null, gross: null, visits: null, medicare: null, mc_adv: null, mc_ma: null, modifier: r.modifier ?? null, payer_mix: {}, by_payer_row: false };
      m.set(code, a);
    }
    const gross = n(r.gross);
    a.units = add(a.units, n(r.units)); a.gross = add(a.gross, gross); a.visits = add(a.visits, n(r.visits));
    const cls = payerClassOf(r.financial_class) || payerClassOf(r.payer_name);
    if (cls) {
      a.by_payer_row = true;
      const g = Math.max(0, gross || 0);
      a.payer_mix[cls] = (a.payer_mix[cls] || 0) + g;
      // Keep Medicare $ / MC Adv $ in step so the Medicare-share rules (lab below CLFS) work from this layout too.
      if (cls === "medicare" && n(r.medicare) == null) a.medicare = add(a.medicare, g);
      if (cls === "medicare_advantage" && n(r.mc_adv) == null) a.mc_adv = add(a.mc_adv, g);
    } else if (String(r.financial_class ?? r.payer_name ?? "").trim()) {
      // A payer was named but not recognized: payer given, class unknown.
      a.by_payer_row = true;
      a.payer_mix.other = (a.payer_mix.other || 0) + Math.max(0, gross || 0);
    }
    a.medicare = add(a.medicare, n(r.medicare)); a.mc_adv = add(a.mc_adv, n(r.mc_adv)); a.mc_ma = add(a.mc_ma, n(r.mc_ma));
  }
  for (const a of m.values()) {
    if (a.mc_ma == null && (a.medicare != null || a.mc_adv != null)) a.mc_ma = (a.medicare || 0) + (a.mc_adv || 0);
    if (!a.by_payer_row) {
      // Layout 1: Medicare and MC Adv columns; the rest is "other".
      const mc = Math.max(0, a.medicare || 0), ma = Math.max(0, a.mc_adv || 0), g = Math.max(0, a.gross || 0);
      if (mc) a.payer_mix.medicare = mc;
      if (ma) a.payer_mix.medicare_advantage = ma;
      const rest = g - mc - ma;
      if (rest > 0.005) a.payer_mix.other = rest;
    }
  }
  return m;
}

/** Billed charges by payer class from the claims extract (the Payer column). */
export function claimsPayerMix(claims: any[] | null | undefined): PayerMix {
  const out: PayerMix = {};
  for (const c of claims || []) {
    const cls = payerClassOf(c?.payer);
    if (!cls) continue;
    out[cls] = (out[cls] || 0) + Math.max(0, Number(c.billed_amount) || 0);
  }
  return out;
}

/** Resolve "other" (payer not given) into classes: the claims extract's non-Medicare mix, else commercial. */
function resolveOther(mix: PayerMix & { other?: number }, otherSplit: PayerMix | null): PayerMix {
  const out: PayerMix = {};
  for (const k of PAYER_CLASSES) if (mix[k]) out[k] = mix[k];
  const other = Math.max(0, mix.other || 0);
  if (other > 0) {
    if (otherSplit) for (const k of PAYER_CLASSES) { const s = otherSplit[k] || 0; if (s) out[k] = (out[k] || 0) + other * s; }
    else out.commercial = (out.commercial || 0) + other;
  }
  return out;
}

/**
 * Payer mix for each charge code: the line's own R&U mix, else the client-wide
 * R&U mix, else the claims extract's mix. Null when none of these exist (the
 * finding is then counted as commercial).
 */
export function payerMixLookup(usageByCode: Map<string, any> | null | undefined, claims: any[] | null | undefined): (chargeCode: string | null | undefined) => PayerMix | null {
  const claimsMix = claimsPayerMix(claims);
  // Split for "other": the claims mix without Medicare and MA (those are already known from the R&U columns).
  const nonMc: PayerMix = {};
  let nonMcTot = 0;
  for (const k of ["commercial", "medicaid", "self_pay"] as PayerClass[]) { const v = claimsMix[k] || 0; if (v) { nonMc[k] = v; nonMcTot += v; } }
  const otherSplit: PayerMix | null = nonMcTot > 0 ? Object.fromEntries(Object.entries(nonMc).map(([k, v]) => [k, (v as number) / nonMcTot])) as PayerMix : null;

  const byCode = new Map<string, PayerMix>();
  const client: PayerMix & { other?: number } = {};
  // Rows not folded by aggregateUsage yet (older callers) are folded here.
  const usage = usageByCode && [...usageByCode.values()].some((u) => u && !(u as UsageAgg).payer_mix)
    ? aggregateUsage([...usageByCode.values()]) : usageByCode;
  for (const [code, u] of usage || []) {
    const mix = (u && (u as UsageAgg).payer_mix) || null;
    if (!mix) continue;
    const resolved = resolveOther(mix, otherSplit);
    if (Object.keys(resolved).length) byCode.set(String(code), resolved);
    for (const [k, v] of Object.entries(mix)) (client as any)[k] = ((client as any)[k] || 0) + (Number(v) || 0);
  }
  const clientMix = resolveOther(client, otherSplit);
  const fallback: PayerMix | null = Object.keys(clientMix).length ? clientMix : Object.keys(claimsMix).length ? claimsMix : null;
  return (code) => (code && byCode.get(String(code))) || fallback;
}
