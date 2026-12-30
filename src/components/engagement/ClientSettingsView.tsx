"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { LogoPicker } from "@/components/portfolio/LogoPicker";
import { BTN_P, Callout, Card, TD, TH } from "@/components/setup/ui";
import { Toast, postJson } from "@/components/engagement/common";
import { DEPARTMENTS, REALIZATION_LABELS, REALIZATION_NOTE, DEFAULT_REALIZATION_RATES, ROUTING_FAMILIES, type RealizationKey } from "@/lib/greg-model";
import { SETTINGS_READ_ONLY_NOTE } from "@/components/findings2/multi-analyst";
import { DEFAULT_THRESHOLDS, THRESHOLD_LABELS, JW1_PAYER_OPTIONS, type RuleThresholds } from "@/lib/rule-thresholds";
import { COMPLIANCE_TIER_LABELS, DEFAULT_COMPLIANCE_TIERS, complianceTierOf, type ComplianceTier } from "@/lib/compliance-tiers";
import { REGISTER_TOPICS } from "@/lib/register-topics";

const TIER_RULES = Object.keys(REGISTER_TOPICS).filter((k) => k !== "PF-0");
const TIER_ORDER: ComplianceTier[] = ["billing", "housekeeping", "none"];

/** Shown value for a threshold: shares as percents, everything else as entered. */
const shownTh = (unit: string, v: number | null) => (v == null ? "" : unit === "share" ? String(Math.round(v * 1000) / 10) : String(v));

const CONF_NOTE: Record<string, string> = {
  High: "The file data alone proves it",
  Medium: "Needs an assumption such as payer mix or a rate",
  Low: "Depends on a benchmark or judgment",
};
const CELL = "w-full border border-[#cbd5e1] rounded-md px-2 py-1.5 text-[13px] text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-[#197ff9]/30";

export function ClientSettingsView(p: {
  clientName: string; canEdit: boolean; routing: Record<string, string>; rates: Record<string, number>; weights: Record<string, number>; logo?: string | null;
  thresholds?: RuleThresholds;
  thresholdLog?: { key: string; old_value: any; new_value: any; default_value: any; changed_by_email: string | null; changed_at: string }[];
}) {
  const router = useRouter();
  const [routing, setRouting] = useState<Record<string, string>>(() => Object.fromEntries(ROUTING_FAMILIES.map((f) => [f.key, p.routing[f.key] || f.dept])));
  const [rates, setRates] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(p.rates).map(([k, v]) => [k, String(Math.round(v * 1000) / 10)])));
  const [weights, setWeights] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(p.weights).map(([k, v]) => [k, String(v)])));
  const [logo, setLogo] = useState<string | null>(p.logo || null);
  const th0 = p.thresholds || DEFAULT_THRESHOLDS;
  const [th, setTh] = useState<Record<string, string>>(() => Object.fromEntries(THRESHOLD_LABELS.map((t) => [t.key, shownTh(t.unit, th0[t.key] as number)])));
  const [kx, setKx] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(th0.kxThresholdByYear).map(([y, n]) => [y, String(n)])));
  const [aspBand, setAspBand] = useState<string>(th0.aspUpperBand == null ? "" : String(th0.aspUpperBand));
  const [mkTarget, setMkTarget] = useState<string>(th0.markupTarget == null ? "" : String(th0.markupTarget));
  const [labTarget, setLabTarget] = useState<string>(th0.labMarkupTarget == null ? "" : String(th0.labMarkupTarget));
  const [priceAsOf, setPriceAsOf] = useState<string>(th0.priceAsOfDate || "");
  const [deptPrefix, setDeptPrefix] = useState<boolean>(!!th0.departmentFromPrefix);
  const [tiers, setTiers] = useState<Record<string, ComplianceTier>>(() => Object.fromEntries(TIER_RULES.map((r) => [r, complianceTierOf(r, th0.complianceTiers)])));
  const [tierFilter, setTierFilter] = useState<ComplianceTier | "all">("billing");
  const [jwPayers, setJwPayers] = useState<string[]>(() => [...(th0.jw1Payers || ["medicare"])]);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const ro = !p.canEdit;
  const save = async () => {
    if (ro) return;
    setErr(null);
    const r: Record<string, number> = {};
    for (const [k, v] of Object.entries(rates)) {
      const n = Number(String(v).replace("%", ""));
      if (!Number.isFinite(n) || n < 0 || n > 100) { setErr("Realization rates must be between 0% and 100%."); return; }
      r[k] = n / 100;
    }
    const w: Record<string, number> = {};
    for (const [k, v] of Object.entries(weights)) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 1) { setErr("Confidence weights must be between 0 and 1."); return; }
      w[k] = n;
    }
    const t: Record<string, any> = {};
    for (const d of THRESHOLD_LABELS) {
      const n = Number(String(th[d.key] ?? "").replace("%", ""));
      if (!Number.isFinite(n) || n < 0) { setErr(`${d.label}: enter a number of 0 or more.`); return; }
      t[d.key] = d.unit === "share" ? n / 100 : n;
    }
    t.kxThresholdByYear = {};
    for (const [y, v] of Object.entries(kx)) { const n = Number(v); if (!(n > 0)) { setErr(`KX threshold for ${y}: enter an amount.`); return; } t.kxThresholdByYear[y] = n; }
    if (!jwPayers.length) { setErr("JW-1: check at least one payer."); return; }
    t.jw1Payers = jwPayers;
    t.departmentFromPrefix = deptPrefix;
    t.complianceTiers = tiers;
    if (aspBand.trim()) { const n = Number(aspBand); if (!(n > 0)) { setErr("Drug price upper band: enter a multiple, or leave it blank for none."); return; } t.aspUpperBand = n; } else t.aspUpperBand = null;
    if (mkTarget.trim()) { const n = Number(mkTarget); if (!(n > 1)) { setErr("Markup target: enter a multiple above 1, or leave it blank for off."); return; } t.markupTarget = n; } else t.markupTarget = null;
    if (priceAsOf.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(priceAsOf.trim())) { setErr("HY-11 as-of date: pick a date, or leave it blank for the run date."); return; }
    t.priceAsOfDate = priceAsOf.trim() || null;
    if (labTarget.trim()) { const n = Number(labTarget); if (!(n > 1)) { setErr("Laboratory markup target: enter a multiple above 1, or leave it blank for off."); return; } t.labMarkupTarget = n; } else t.labMarkupTarget = null;
    setBusy(true);
    const res = await postJson("/api/client-settings", { routing, realization_rates: r, confidence_weights: w, rule_thresholds: t });
    setBusy(false);
    if (!res.ok) { setErr(res.error || "Not saved"); return; }
    setToast("Settings saved"); setTimeout(() => setToast(null), 4000);
    router.refresh();
  };

  const saveLogo = async (v: string | null) => {
    if (ro) return;
    setErr(null);
    const res = await postJson("/api/client-logo", { logo: v });
    if (!res.ok) { setErr(res.error || "Logo not saved"); return; }
    setLogo(v);
    setToast(v ? "Logo saved" : "Logo removed"); setTimeout(() => setToast(null), 4000);
    router.refresh();
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Client settings" sub={p.clientName} actions={<button className={BTN_P} disabled={busy || ro} title={ro ? SETTINGS_READ_ONLY_NOTE : undefined} onClick={save}>{busy ? "Saving…" : "Save"}</button>} />
      <div className="px-6 pb-8 flex flex-col gap-4 max-w-[980px]">
        {ro && <Callout icon="lock">{SETTINGS_READ_ONLY_NOTE}</Callout>}
        {err && <Callout tone="err">{err}</Callout>}
        <Callout>Routing, realization rates and rule thresholds apply the next time the analysis runs. Confidence weights change the action list ranking right away.</Callout>
        <Card title="Logo" cap="Saves right away. Used on the Summary page and the Excel files.">
          <div className="px-4 py-3"><LogoPicker value={logo} onChange={saveLogo} disabled={ro} /></div>
        </Card>
        <Card title="Department routing" cap="Each rule family goes to one owning department. This is the standard map; change it if this client's departments are organized differently.">
          <table className="w-full">
            <thead><tr><th className={TH}>Rule family</th><th className={`${TH} w-[300px]`}>Owning department</th></tr></thead>
            <tbody>
              {ROUTING_FAMILIES.map((f) => (
                <tr key={f.key}>
                  <td className={TD}>{f.label}{routing[f.key] !== f.dept && <div className="text-[11px] text-[#b45309] mt-0.5">Changed from the default ({f.dept})</div>}</td>
                  <td className={TD}>
                    <select disabled={ro} className="w-full border border-[#cbd5e1] rounded-md px-2 py-1.5 text-[13px] disabled:bg-[#f8fafc]" value={routing[f.key]} onChange={(e) => setRouting((s) => ({ ...s, [f.key]: e.target.value }))}>
                      {DEPARTMENTS.map((d) => <option key={d}>{d}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <div className="flex gap-4 items-start">
          <Card className="flex-[1.3]" title="Realization by payer class" cap={`${REALIZATION_NOTE} They apply to findings measured in charges, split by each line's payer mix; findings already in payment dollars (lab below CLFS, fee-schedule and payer-allowed gaps, drugs below ASP) count in full. They appear on Start Here, where the client can change them, and apply on the next run.`}>
            <table className="w-full"><tbody>
              {(Object.keys(REALIZATION_LABELS) as RealizationKey[]).map((k) => (
                <tr key={k}>
                  <td className={TD}>{REALIZATION_LABELS[k]}<div className="text-[11px] text-[#64748b]">Planning assumption{Math.abs((Number(rates[k]) || 0) / 100 - DEFAULT_REALIZATION_RATES[k]) > 0.0001 ? `, changed from ${Math.round(DEFAULT_REALIZATION_RATES[k] * 100)}%` : ""}</div></td>
                  <td className={`${TD} w-[120px]`}><div className="flex items-center gap-1"><input disabled={ro} className={CELL} value={rates[k] ?? ""} onChange={(e) => setRates((s) => ({ ...s, [k]: e.target.value }))} /><span className="text-[#64748b]">%</span></div></td>
                </tr>
              ))}
            </tbody></table>
          </Card>
          <Card className="flex-1" title="Confidence">
            <table className="w-full"><tbody>
              {(["High", "Medium", "Low"] as const).map((k) => (
                <tr key={k}>
                  <td className={TD}><div className="font-semibold text-[#0f172a]">{k}</div><div className="text-[12px] text-[#64748b]">{CONF_NOTE[k]}</div></td>
                  <td className={`${TD} w-[100px]`}><input disabled={ro} className={CELL} value={weights[k] ?? ""} onChange={(e) => setWeights((s) => ({ ...s, [k]: e.target.value }))} /></td>
                </tr>
              ))}
            </tbody></table>
            <div className="px-4 py-2.5 text-[12px] text-[#64748b]">Weights used to rank the action list on Summary.</div>
          </Card>
        </div>
        <Card title="Rule thresholds" cap="The limits the rules use. Each starts at the build guide default; change one only when this client's policy or data calls for it. Applies on the next run.">
          <table className="w-full">
            <thead><tr><th className={`${TH} w-[90px]`}>Rule</th><th className={TH}>Setting</th><th className={`${TH} w-[150px]`}>Value</th></tr></thead>
            <tbody>
              {THRESHOLD_LABELS.map((d) => {
                const def = shownTh(d.unit, DEFAULT_THRESHOLDS[d.key] as number);
                const changed = String(th[d.key] ?? "") !== def;
                return (
                  <tr key={d.key}>
                    <td className={`${TD} text-[12px] text-[#64748b] whitespace-nowrap`}>{d.rule}</td>
                    <td className={TD}>{d.label}{changed && <div className="text-[11px] text-[#b45309] mt-0.5">Changed from the default ({def}{d.unit === "share" ? "%" : d.unit === "number" ? "" : ` ${d.unit}`})</div>}</td>
                    <td className={TD}><div className="flex items-center gap-1"><input disabled={ro} className={CELL} value={th[d.key] ?? ""} onChange={(e) => setTh((s) => ({ ...s, [d.key]: e.target.value }))} /><span className="text-[#64748b] text-[12px] w-[44px]">{d.unit === "share" ? "%" : d.unit === "number" ? "" : d.unit}</span></div></td>
                  </tr>
                );
              })}
              <tr>
                <td className={`${TD} text-[12px] text-[#64748b]`}>HY-12</td>
                <td className={TD}>Drug price upper review band (multiple of the ASP payment limit)<div className="text-[11px] text-[#64748b] mt-0.5">Blank = no upper band (the default)</div></td>
                <td className={TD}><div className="flex items-center gap-1"><input disabled={ro} className={CELL} placeholder="none" value={aspBand} onChange={(e) => setAspBand(e.target.value)} /><span className="text-[#64748b] text-[12px] w-[44px]">x</span></div></td>
              </tr>
              <tr>
                <td className={`${TD} text-[12px] text-[#64748b]`}>HY-11</td>
                <td className={TD}>Stale price as-of date (a price is stale when its last change is more than the months above before this date)<div className="text-[11px] text-[#64748b] mt-0.5">Blank = the run date (the default)</div></td>
                <td className={TD}><div className="flex items-center gap-1"><input type="date" disabled={ro} className={CELL} value={priceAsOf} onChange={(e) => setPriceAsOf(e.target.value)} /></div></td>
              </tr>
              <tr>
                <td className={`${TD} text-[12px] text-[#64748b]`}>Markup target</td>
                <td className={TD}>Client markup target over the fee schedule (not part of #15)<div className="text-[11px] text-[#64748b] mt-0.5">Blank = off (the default). For example 2.75</div></td>
                <td className={TD}><div className="flex items-center gap-1"><input disabled={ro} className={CELL} placeholder="off" value={mkTarget} onChange={(e) => setMkTarget(e.target.value)} /><span className="text-[#64748b] text-[12px] w-[44px]">x</span></div></td>
              </tr>
              <tr>
                <td className={`${TD} text-[12px] text-[#64748b]`}>Markup target</td>
                <td className={TD}>Client laboratory markup target over CLFS (not part of #15)<div className="text-[11px] text-[#64748b] mt-0.5">Blank = off (the default). For example 3.0</div></td>
                <td className={TD}><div className="flex items-center gap-1"><input disabled={ro} className={CELL} placeholder="off" value={labTarget} onChange={(e) => setLabTarget(e.target.value)} /><span className="text-[#64748b] text-[12px] w-[44px]">x</span></div></td>
              </tr>
              <tr>
                <td className={`${TD} text-[12px] text-[#64748b]`}>Department</td>
                <td className={TD}>Client report department from the charge-code prefix (GL file) instead of the Department column<div className="text-[11px] text-[#64748b] mt-0.5">Default: off, the Department column on the CDM line. Turn on only when this client's charge numbering carries the department. A line with neither shows "Department not available".</div></td>
                <td className={TD}><label className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" disabled={ro} checked={deptPrefix} onChange={(e) => setDeptPrefix(e.target.checked)} />Use the prefix</label></td>
              </tr>
              <tr>
                <td className={`${TD} text-[12px] text-[#64748b]`}>JW-1</td>
                <td className={TD}>Payers checked for the JW and JZ modifiers<div className="text-[11px] text-[#64748b] mt-0.5">Default: Medicare Part B only{JSON.stringify([...jwPayers].sort()) !== JSON.stringify(["medicare"]) ? <span className="text-[#b45309]"> (changed)</span> : null}</div></td>
                <td className={TD}><div className="flex flex-col gap-1 text-[12.5px]">{JW1_PAYER_OPTIONS.map((o) => (
                  <label key={o.key} className="flex items-center gap-1.5"><input type="checkbox" disabled={ro} checked={jwPayers.includes(o.key)} onChange={(e) => setJwPayers((s) => e.target.checked ? [...s, o.key] : s.filter((x) => x !== o.key))} />{o.label}</label>
                ))}</div></td>
              </tr>
              {Object.keys(kx).sort().map((y) => (
                <tr key={y}>
                  <td className={`${TD} text-[12px] text-[#64748b]`}>TP-2</td>
                  <td className={TD}>Therapy KX threshold, {y}{Number(kx[y]) !== DEFAULT_THRESHOLDS.kxThresholdByYear[y] && DEFAULT_THRESHOLDS.kxThresholdByYear[y] ? <div className="text-[11px] text-[#b45309] mt-0.5">Changed from the default (${DEFAULT_THRESHOLDS.kxThresholdByYear[y].toLocaleString("en-US")})</div> : null}</td>
                  <td className={TD}><div className="flex items-center gap-1"><span className="text-[#64748b]">$</span><input disabled={ro} className={CELL} value={kx[y]} onChange={(e) => setKx((s) => ({ ...s, [y]: e.target.value }))} /><span className="w-[44px]" /></div></td>
                </tr>
              ))}
            </tbody>
          </table>
          {!ro && <div className="px-4 py-2.5"><button className="text-[12px] text-[#197ff9] hover:underline" onClick={() => { const y = String(Math.max(...Object.keys(kx).map(Number), new Date().getFullYear()) + 1); setKx((s) => ({ ...s, [y]: "" })); }}>Add a KX year</button></div>}
        </Card>
        <Card title="Compliance tiers for the next step" cap="Which rules count as billing-rule risk on the client report's next steps page. Any open billing-rule finding means remediation applies and the annual review does not. Housekeeping findings are reported and corrected but do not change the next step. Applies the next time the report is built.">
          <div className="px-4 pt-3 flex items-center gap-2 text-[12.5px]">
            {(["billing", "housekeeping", "none", "all"] as const).map((f) => (
              <button key={f} className={`px-2.5 py-1 rounded-md border ${tierFilter === f ? "border-[#197ff9] text-[#197ff9] bg-[#eff6ff]" : "border-[#cbd5e1] text-[#475569]"}`} onClick={() => setTierFilter(f)}>
                {f === "all" ? "All rules" : COMPLIANCE_TIER_LABELS[f]} ({f === "all" ? TIER_RULES.length : TIER_RULES.filter((r) => tiers[r] === f).length})
              </button>
            ))}
          </div>
          <table className="w-full mt-2">
            <thead><tr><th className={`${TH} w-[90px]`}>Rule</th><th className={TH}>Title</th><th className={`${TH} w-[220px]`}>Tier</th></tr></thead>
            <tbody>
              {TIER_RULES.filter((r) => tierFilter === "all" || tiers[r] === tierFilter).map((r) => {
                const def = DEFAULT_COMPLIANCE_TIERS[r] || "none";
                return (
                  <tr key={r}>
                    <td className={`${TD} text-[12px] text-[#64748b] whitespace-nowrap`}>{r}</td>
                    <td className={TD}>{REGISTER_TOPICS[r]}{tiers[r] !== def && <div className="text-[11px] text-[#b45309] mt-0.5">Changed from the default ({COMPLIANCE_TIER_LABELS[def]})</div>}</td>
                    <td className={TD}>
                      <select disabled={ro} className="w-full border border-[#cbd5e1] rounded-md px-2 py-1.5 text-[13px] disabled:bg-[#f8fafc]" value={tiers[r]} onChange={(e) => setTiers((s) => ({ ...s, [r]: e.target.value as ComplianceTier }))}>
                        {TIER_ORDER.map((t) => <option key={t} value={t}>{COMPLIANCE_TIER_LABELS[t]}</option>)}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
        <Card title="Threshold change log" cap="Every change to this client's thresholds, with who made it and when.">
          {(p.thresholdLog || []).length ? (
            <table className="w-full">
              <thead><tr><th className={TH}>When</th><th className={TH}>Setting</th><th className={TH}>From</th><th className={TH}>To</th><th className={TH}>Default</th><th className={TH}>Changed by</th></tr></thead>
              <tbody>{(p.thresholdLog || []).map((c, i) => {
                const lab = THRESHOLD_LABELS.find((t) => t.key === c.key);
                const fmt = (v: any) => v == null ? "none" : Array.isArray(v) ? v.join(", ") : typeof v === "object" ? (Object.keys(v).length ? Object.entries(v).map(([a, b]) => `${a}: ${COMPLIANCE_TIER_LABELS[b as ComplianceTier] || b}`).join(", ") : "defaults") : lab?.unit === "share" ? `${Math.round(Number(v) * 1000) / 10}%` : String(v);
                return (
                  <tr key={i}>
                    <td className={`${TD} text-[12px] whitespace-nowrap`}>{new Date(c.changed_at).toLocaleString("en-US")}</td>
                    <td className={`${TD} text-[12px]`}>{lab ? `${lab.rule}: ${lab.label}` : c.key === "complianceTiers" ? "Next step: compliance tiers (rules moved from the default)" : c.key}</td>
                    <td className={`${TD} text-[12px]`}>{fmt(c.old_value)}</td><td className={`${TD} text-[12px]`}>{fmt(c.new_value)}</td>
                    <td className={`${TD} text-[12px] text-[#64748b]`}>{fmt(c.default_value)}</td><td className={`${TD} text-[12px]`}>{c.changed_by_email || "Unknown"}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          ) : <div className="px-4 py-3 text-[12.5px] text-[#64748b]">No threshold changes yet. Every threshold is at its default.</div>}
        </Card>
      </div>
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
