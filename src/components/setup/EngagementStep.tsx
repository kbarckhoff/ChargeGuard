"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { Fragment, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TIERS, TIER_KEYS, TIER_GROUP_LABEL, type Tier } from "@/lib/greg-model";
import { FACILITY_TYPES, type FacilityType } from "@/lib/rule-catalog";
import { FACILITY_PROFILE_LABEL } from "@/lib/setup-questions";
import { setupRuleView, ruleWillRun } from "@/lib/setup-rules";
import type { StepProps } from "./types";
import { StepFooter, StepPage } from "./shared";
import { Card, Chip, Tag, Toggle, Callout, Field, INPUT, LINK, TH, TD } from "./ui";

async function post(url: string, body: any): Promise<string | null> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (res.ok) return null;
    const j = await res.json().catch(() => ({}));
    return j.error || `Could not save (${res.status})`;
  } catch (e: any) { return e?.message || "Could not save"; }
}

export function EngagementStep({ data, go }: StepProps) {
  const router = useRouter();
  const locked = data.locked;
  const [tier, setTier] = useState<Tier>(data.tier);
  const [facility, setFacility] = useState<FacilityType>(data.facilityType);
  const [start, setStart] = useState(data.periodStart || "");
  const [end, setEnd] = useState(data.periodEnd || "");
  const [lowVol, setLowVol] = useState(data.lowVolume != null ? String(data.lowVolume) : "10");
  const [disabled, setDisabled] = useState<Set<string>>(new Set(data.disabledRules));
  const [rulesOpen, setRulesOpen] = useState(false);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const ruleTimer = useRef<any>(null);

  const save = async (body: any, refresh = true) => {
    setErr(null); setSaved(null);
    const e = await post("/api/engagements/update", { auditId: data.auditId, ...body });
    if (e) setErr(e); else { setSaved("Saved"); if (refresh) router.refresh(); }
  };

  const view = useMemo(() => setupRuleView({ tier, facilityType: facility, disabled, facts: data.facts, ruleSources: data.ruleSources }),
    [tier, facility, disabled, data.facts, data.ruleSources]);
  const running = view.rules.filter(ruleWillRun).length;
  const notValidated = view.rules.filter((r) => r.applies && r.inTier && r.validated === false).length;

  const persistRules = (next: Set<string>) => {
    clearTimeout(ruleTimer.current);
    ruleTimer.current = setTimeout(async () => {
      const e = await post("/api/audits/rules", { auditId: data.auditId, disabledRules: Array.from(next) });
      if (e) setErr(e); else router.refresh();
    }, 500);
  };
  // Turn a set of engine rule ids on (enable) or off.
  const setIds = (ids: string[], enable: boolean) => {
    if (locked) return;
    setDisabled((prev) => {
      const next = new Set(prev);
      ids.forEach((id) => (enable ? next.delete(id) : next.add(id)));
      persistRules(next);
      return next;
    });
  };

  return (
    <StepPage title="Engagement" sub={`${data.clientName} · ${data.engagementLabel}`} maxWidth={1020}
      footer={<StepFooter next="questions" go={go} extra={<span className={`text-[12px] ${err ? "text-[#b91c1c]" : "text-[#64748b]"}`}>{err || saved}</span>} />}>
      <Card title="Tier" cap="Decides which files you need, which questions to ask and which rules run">
        <div className="grid grid-cols-3 gap-3 p-4">
          {TIER_KEYS.map((k) => {
            const v = TIERS[k], on = tier === k;
            return (
              <button key={k} disabled={locked} onClick={() => { if (k === tier) return; setTier(k); save({ tier: k }); }}
                className={`text-left rounded-lg p-3.5 flex flex-col gap-2 border ${on ? "border-[#197ff9] shadow-[inset_0_0_0_1px_#197ff9] bg-[#eef5ff]" : "border-[#cbd5e1] hover:border-[#94a3b8] bg-white"} disabled:cursor-not-allowed`}>
                <div className="flex items-center gap-2">
                  <span className={`w-3.5 h-3.5 rounded-full border-[1.5px] grid place-items-center ${on ? "border-[#197ff9]" : "border-[#cbd5e1]"}`}>
                    {on && <span className="w-[7px] h-[7px] rounded-full bg-[#197ff9]" />}
                  </span>
                  <b className="text-[13px] text-[#0f172a]">{v.name}</b>
                </div>
                <ul className="list-disc pl-4 text-[12px] text-[#475569] flex flex-col gap-[3px]">
                  <li>{v.files}</li>
                  <li>{v.setup}</li>
                  <li>{v.time}</li>
                </ul>
              </button>
            );
          })}
        </div>
        {!data.tierSaved && <div className="px-4 pb-4"><Callout tone="att">The tier can't be saved until supabase-greg-model-migration.sql has been run. Until then every engagement runs as Full Diagnostic.</Callout></div>}
      </Card>

      <Card title="Facility and data">
        <div className="grid grid-cols-3 gap-4 p-4">
          <Field label="Facility profile" hint="Turns rules on or off. Also answers setup question 16.">
            <select className={INPUT} value={facility} disabled={locked}
              onChange={(e) => { const v = e.target.value as FacilityType; setFacility(v); save({ facilityType: v }); }}>
              {FACILITY_TYPES.map((f) => <option key={f.value} value={f.value}>{FACILITY_PROFILE_LABEL[f.value] || f.label}</option>)}
            </select>
          </Field>
          <Field label="Data period" hint="Same period in every file. Findings are annualized.">
            <div className="flex items-center gap-2">
              <input type="date" className={INPUT} value={start} disabled={locked} onChange={(e) => setStart(e.target.value)}
                onBlur={() => { if (start !== (data.periodStart || "")) save({ dataPeriodStart: start || null }); }} />
              <span className="text-[12px] text-[#64748b]">to</span>
              <input type="date" className={INPUT} value={end} disabled={locked} onChange={(e) => setEnd(e.target.value)}
                onBlur={() => { if (end !== (data.periodEnd || "")) save({ dataPeriodEnd: end || null }); }} />
            </div>
          </Field>
          <Field label="Low-volume threshold" hint="Lines billed this many times a year or fewer are flagged as dormant.">
            <input type="number" min={0} step={1} className={INPUT} value={lowVol} disabled={locked}
              onChange={(e) => setLowVol(e.target.value)}
              onBlur={() => save({ lowVolumeThreshold: lowVol === "" ? null : Number(lowVol) }, false)} />
          </Field>
        </div>
      </Card>

      <Card title="Rules" cap={`${running} run in this tier`}
        right={<button className={`text-[13px] ${LINK}`} onClick={() => setRulesOpen((v) => !v)}>{rulesOpen ? "Hide" : "Show and edit"}</button>}>
        {rulesOpen && (
          <>
            <table className="w-full border-collapse">
              <thead><tr>
                <th className={TH}>Group</th><th className={TH}>Tier</th><th className={`${TH} text-right`}>Rules</th><th className={TH}>Needs</th><th className={TH}>Validation</th><th className={TH}>In this engagement</th>
              </tr></thead>
              <tbody>
                {view.groups.map((g) => {
                  const ids = g.rules.flatMap((r) => r.ids);
                  const on = ids.length > 0 && g.rules.some((r) => r.enabled);
                  const nv = g.rules.filter((r) => r.validated === false).length;
                  const open = openGroup === g.key;
                  return (
                    <Fragment key={g.key}>
                      <tr className={g.inTier ? "" : "text-[#94a3b8]"}>
                        <td className={TD}>
                          {g.rules.length > 0
                            ? <button className={`font-semibold text-left ${g.inTier ? "text-[#0f172a]" : "text-[#94a3b8]"}`} onClick={() => setOpenGroup(open ? null : g.key)}><span className="inline-flex items-center gap-1">{open ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden />} {g.name}</span></button>
                            : <span className="font-semibold">{g.name}</span>}
                        </td>
                        <td className={TD}><Tag>{TIER_GROUP_LABEL[g.tier]}</Tag></td>
                        <td className={`${TD} text-right tabular-nums`}>{g.rules.length}</td>
                        <td className={TD}>{g.needs}</td>
                        <td className={TD}>
                          {g.rules.length === 0 ? <span className="text-[12px] text-[#64748b]">Not built yet</span>
                            : data.ruleSources == null ? <span className="text-[12px] text-[#64748b]">Not checked</span>
                            : nv ? <Chip tone="att">{nv} not validated</Chip> : <Chip tone="done">Validated</Chip>}
                        </td>
                        <td className={TD}>
                          {!g.inTier ? <span className="text-[12px] text-[#64748b]">Not in {TIERS[tier].short}</span>
                            : g.rules.length === 0 ? <span className="text-[12px] text-[#64748b]">Nothing to run yet</span>
                            : <Toggle on={on} disabled={locked} label={`Turn ${g.name} ${on ? "off" : "on"}`} onClick={() => setIds(ids, !on)} />}
                        </td>
                      </tr>
                      {open && g.rules.map((r) => (
                        <tr key={r.key} className="bg-[#f8fafc]">
                          <td className={`${TD} pl-9`} colSpan={3}>
                            <div className={r.enabled ? "text-[#1e293b]" : "text-[#94a3b8]"}>{r.name}</div>
                            <div className="text-[11px] text-[#64748b]">{r.desc}</div>
                          </td>
                          <td className={TD}>{r.blocked && <Chip tone="att">Waiting on a setup answer</Chip>}</td>
                          <td className={TD}>{r.validated === false ? <Chip tone="att">Not validated</Chip> : r.validated ? <Chip tone="done">Validated</Chip> : null}</td>
                          <td className={TD}>{g.inTier && <Toggle on={r.enabled} disabled={locked} label={`Turn ${r.name} ${r.enabled ? "off" : "on"}`} onClick={() => setIds(r.ids, !r.enabled)} />}</td>
                        </tr>
                      ))}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            <div className="p-4">
              {data.ruleSources == null
                ? <Callout>No sources are recorded in the rule library yet, so validation isn't applied: every rule's findings can go to client outputs. Once sources are recorded, rules that aren't validated still run but stay out of client outputs. <Link className={LINK} href="/rules">Open the rule library</Link></Callout>
                : notValidated
                  ? <Callout tone="att">{notValidated} rule{notValidated === 1 ? " is" : "s are"} not validated yet (no source recorded in the Rule-to-Source Map). They run, and you see their findings, but they stay out of every client output until you validate them. <Link className={LINK} href="/rules">Open the rule library</Link></Callout>
                  : <Callout tone="ok">Every rule in this tier is validated.</Callout>}
            </div>
          </>
        )}
      </Card>

      <Callout>Every engagement starts from the CDM. Rapid runs the rules marked Rapid on the CDM and claims extract. Full runs every rule and adds R&amp;U for dollars at the facility&apos;s volume. Remediation adds chart-level evidence for findings already flagged.</Callout>
    </StepPage>
  );
}
