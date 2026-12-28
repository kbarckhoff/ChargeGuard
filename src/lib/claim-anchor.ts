// ─── Which CDM line a claims finding belongs to ────────────────────────────
// A claims finding is reported against one CDM line for its code. When the CDM
// carries the code on several lines (departments, revenue codes, prices), the
// line is the one the claims were actually charged from: same revenue code, and
// a billed amount per unit equal to the line's price. Ties go to the line most
// claim lines match; with no claims for the code, the lowest charge code. Ties never depend on the order the
// lines were read in (the database returns them in id order, a file in row order), so a run gives the same
// answer offline and live.

const normCode = (s: any) => String(s ?? "").trim().toUpperCase();
const rev4 = (s: any) => { const d = String(s ?? "").replace(/\D/g, ""); return d ? d.padStart(4, "0").slice(0, 4) : ""; };
const num = (v: any) => { const n = parseFloat(String(v ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) ? n : 0; };

export const byChargeCode = (a: { procedure_number?: any }, b: { procedure_number?: any }) =>
  String(a.procedure_number ?? "").localeCompare(String(b.procedure_number ?? ""), "en", { numeric: true });

const CACHE = new WeakMap<object, WeakMap<object, Map<string, any>>>();

export function anchorIndex<T extends { hcpcs_cpt_code?: any; revenue_code?: any; gross_charge?: any; is_active?: any; procedure_number?: any }>(cdm: T[], claims?: any[] | null): Map<string, T> {
  const claimsKey: object = claims || CACHE;
  const hit = CACHE.get(cdm)?.get(claimsKey);
  if (hit) return hit as Map<string, T>;
  const byCode = new Map<string, T[]>();
  for (const it of cdm) { const k = normCode(it.hcpcs_cpt_code); if (k) (byCode.get(k) || byCode.set(k, []).get(k)!).push(it); }
  const out = new Map<string, T>();
  // Claim lines per code: revenue code and billed amount per unit.
  const seen = new Map<string, { rev: string; unit: number }[]>();
  for (const c of claims || []) {
    const k = normCode(c.hcpcs);
    if (!k || !byCode.has(k) || (byCode.get(k)!.length < 2)) continue;
    const u = num(c.units) || 1;
    (seen.get(k) || seen.set(k, []).get(k)!).push({ rev: rev4(c.rev_code), unit: num(c.billed_amount) / u });
  }
  for (const [k, lines] of byCode) {
    const active = lines.filter((l) => l.is_active !== false);
    const pool = [...(active.length ? active : lines)].sort(byChargeCode);
    const cl = seen.get(k);
    if (!cl || pool.length < 2) { out.set(k, pool[0]); continue; }
    let best = pool[0], bestScore = -1;
    for (const l of pool) {
      const r = rev4(l.revenue_code), p = num(l.gross_charge);
      let score = 0;
      for (const c of cl) {
        const revOk = !!r && c.rev === r;
        const priceOk = p > 0 && Math.abs(c.unit - p) <= Math.max(0.01, p * 0.005);
        score += (revOk ? 2 : 0) + (priceOk ? 3 : 0);
      }
      if (score > bestScore) { best = l; bestScore = score; }
    }
    out.set(k, best);
  }
  let inner = CACHE.get(cdm);
  if (!inner) { inner = new WeakMap(); CACHE.set(cdm, inner); }
  inner.set(claimsKey, out);
  return out;
}

/** CDM lines in charge-code order: every rule sees the lines in the same order offline (file order) and live (id order). */
export function inChargeCodeOrder<T extends { procedure_number?: any }>(items: T[]): T[] {
  return [...items].sort(byChargeCode);
}
