"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { LogoPicker } from "@/components/portfolio/LogoPicker";
import { BTN_P, Callout, Card, TD, TH } from "@/components/setup/ui";
import { Toast, postJson } from "@/components/engagement/common";
import { DEPARTMENTS, REALIZATION_LABELS, REALIZATION_NOTE, DEFAULT_REALIZATION_RATES, ROUTING_FAMILIES, type RealizationKey } from "@/lib/greg-model";
import { SETTINGS_READ_ONLY_NOTE } from "@/components/findings2/multi-analyst";

const CONF_NOTE: Record<string, string> = {
  High: "The file data alone proves it",
  Medium: "Needs an assumption such as payer mix or a rate",
  Low: "Depends on a benchmark or judgment",
};
const CELL = "w-full border border-[#cbd5e1] rounded-md px-2 py-1.5 text-[13px] text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-[#197ff9]/30";

export function ClientSettingsView(p: {
  clientName: string; canEdit: boolean; routing: Record<string, string>; rates: Record<string, number>; weights: Record<string, number>; logo?: string | null;
}) {
  const router = useRouter();
  const [routing, setRouting] = useState<Record<string, string>>(() => Object.fromEntries(ROUTING_FAMILIES.map((f) => [f.key, p.routing[f.key] || f.dept])));
  const [rates, setRates] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(p.rates).map(([k, v]) => [k, String(Math.round(v * 1000) / 10)])));
  const [weights, setWeights] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(p.weights).map(([k, v]) => [k, String(v)])));
  const [logo, setLogo] = useState<string | null>(p.logo || null);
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
    setBusy(true);
    const res = await postJson("/api/client-settings", { routing, realization_rates: r, confidence_weights: w });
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
        <Callout>Routing and realization rates apply the next time the analysis runs. Confidence weights change the action list ranking right away.</Callout>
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
      </div>
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
