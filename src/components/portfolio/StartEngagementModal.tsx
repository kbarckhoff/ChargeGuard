"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { TIERS, TIER_KEYS, type Tier } from "@/lib/greg-model";
import { FACILITY_TYPES, type FacilityType } from "@/lib/rule-catalog";
import { setCachedActiveOrg } from "@/components/layout/AppSidebar";
import { Modal, Field, Check, BTN_P, BTN_S, INPUT } from "./ui";

const CARRY: [string, string, string?][] = [
  ["setup_answers", "Setup questionnaire answers"],
  ["column_mappings", "Column mappings for each file"],
  ["dept_contacts", "Department contacts for workbooks"],
  ["peer_files", "Competitor price files"],
  ["exclusions", "Findings you excluded", "They stay excluded while the line is unchanged"],
];

const iso = (d: Date) => d.toISOString().slice(0, 10);
const mon = (d: Date) => d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

// Data period choices: 12 or 6 months ending with the last completed quarter.
function periodOptions(now = new Date()) {
  const q = Math.floor(now.getUTCMonth() / 3);
  const end = new Date(Date.UTC(now.getUTCFullYear(), q * 3, 0)); // last day of the previous quarter
  return [12, 6].map((months) => {
    const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - months + 1, 1));
    return { key: String(months), start: iso(start), end: iso(end), label: `${mon(start)} to ${mon(end)} (${months} months)` };
  });
}

export function StartEngagementModal({ orgId, clientName, hasPrior, defaultFacility, onClose }: {
  orgId: string; clientName: string; hasPrior: boolean; defaultFacility?: FacilityType; onClose: () => void;
}) {
  const router = useRouter();
  const periods = useMemo(() => periodOptions(), []);
  const [tier, setTier] = useState<Tier>("full");
  const [facility, setFacility] = useState<FacilityType>(defaultFacility || "short_term_acute");
  const [period, setPeriod] = useState(periods[0].key);
  const [carry, setCarry] = useState<string[]>(CARRY.map((c) => c[0]));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const start = async () => {
    setBusy(true); setErr(null);
    const p = periods.find((x) => x.key === period)!;
    try {
      const res = await fetch("/api/engagements/start", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ org_id: orgId, tier, facility_type: facility, data_period_start: p.start, data_period_end: p.end, carry_over: hasPrior ? carry : [] }),
      });
      const d = await res.json();
      if (!res.ok) { setErr(d.error || "Could not start the engagement"); setBusy(false); return; }
      setCachedActiveOrg(orgId, clientName);
      router.push(`/setup?auditId=${d.auditId}`);
    } catch (e: any) { setErr(e?.message || "Something went wrong"); setBusy(false); }
  };

  const toggle = (k: string) => setCarry((c) => (c.includes(k) ? c.filter((x) => x !== k) : [...c, k]));

  return (
    <Modal title="Start an engagement" sub={clientName} width={860} onClose={onClose}
      footer={<><div className="flex-1 text-[12px] text-[#b91c1c]">{err}</div>
        <button className={BTN_S} onClick={onClose}>Cancel</button>
        <button className={BTN_P} onClick={start} disabled={busy}>{busy ? "Starting..." : `Start ${TIERS[tier].name}`}</button></>}>
      <div className="flex flex-col gap-4">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-[.04em] text-[#475569] mb-2">Engagement tier</div>
          <div className="grid grid-cols-3 gap-3">
            {TIER_KEYS.map((k) => {
              const v = TIERS[k], on = tier === k;
              return (
                <div key={k} onClick={() => setTier(k)}
                  className={`rounded-lg p-3.5 cursor-pointer flex flex-col gap-2 border ${on ? "border-[#197ff9] shadow-[inset_0_0_0_1px_#197ff9] bg-[#eef5ff]" : "border-[#cbd5e1] hover:border-[#94a3b8] bg-white"}`}>
                  <div className="flex items-center gap-2">
                    <span className={`w-3.5 h-3.5 rounded-full border-[1.5px] grid place-items-center ${on ? "border-[#197ff9]" : "border-[#cbd5e1]"}`}>
                      {on && <span className="w-[7px] h-[7px] rounded-full bg-[#197ff9]" />}
                    </span>
                    <b className="text-[13px] text-[#0f172a]">{v.name}</b>
                  </div>
                  <ul className="list-disc pl-4 text-[12px] text-[#475569] flex flex-col gap-[3px]">
                    <li><b>Files:</b> {v.files}</li>
                    <li><b>Setup:</b> {v.setup}</li>
                    <li><b>Runs:</b> {v.runs}</li>
                    <li><b>You get:</b> {v.out}</li>
                    <li><b>Typical time:</b> {v.time}</li>
                  </ul>
                </div>
              );
            })}
          </div>
        </div>
        <div className="flex gap-3">
          <Field label="Facility profile" hint="Decides which rules apply and which files are required." className="flex-1">
            <select className={INPUT} value={facility} onChange={(e) => setFacility(e.target.value as FacilityType)}>
              {FACILITY_TYPES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
          </Field>
          <Field label="Data period" hint="12 months preferred, 6 minimum. Every file must cover the same period." className="flex-1">
            <select className={INPUT} value={period} onChange={(e) => setPeriod(e.target.value)}>
              {periods.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
          </Field>
        </div>
        {hasPrior && (
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-[.04em] text-[#475569] mb-2">Carry over from the last engagement</div>
            {CARRY.map(([k, label, hint]) => (
              <div key={k} className="flex gap-2.5 items-start py-[5px]">
                <span className="mt-0.5"><Check on={carry.includes(k)} onClick={() => toggle(k)} /></span>
                <div><div className="text-[13px]">{label}</div>{hint && <div className="text-[11px] text-[#64748b]">{hint}</div>}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
