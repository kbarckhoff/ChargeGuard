"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BTN_P, BTN_S, BTN_SM, Callout, Card, TD, TH, Toggle, Tag } from "@/components/setup/ui";
import { Modal, Info } from "@/components/portfolio/ui";
import { LockedNote, MigrationNote, Toast, ValidationOffBanner, download, postJson } from "@/components/engagement/common";
import { money, type ActionOverride, type OppAction, type Opportunity } from "@/lib/opportunity";
import { GREG_RULES } from "@/lib/greg-model";
import { SinceLastRunCard } from "@/components/engagement/RunDiffView";
import { Donut, Gauge, HBars, KpiTile, Panel } from "@/components/engagement/SummaryCharts";
import type { DiffHeadline } from "@/components/findings2/multi-analyst";

const LOCK_REASON = "This engagement is completed and locked. It is read-only.";

interface Props {
  auditId: string;
  clientName: string;
  sub: string;
  rapid: boolean;
  locked: boolean;
  migrationMissing: boolean;
  totalFindings: number;
  opp: Opportunity;
  openItems: number;
  grossReviewed: number;
  workbooksNotBack: number;
  validationOff: boolean;      // Rule library empty: every rule's findings are client-facing
  diffHead: DiffHeadline | null; // latest re-run comparison (null before a second run)
  phaseOverrides: Record<string, number>; // audits.metadata.phase_overrides (rule family -> phase)
  logo?: string | null;        // client logo (organizations.settings.logo)
}

const CONF_DOT: Record<string, string> = { High: "#15803d", Medium: "#475569", Low: "#b45309" };
function Conf({ c }: { c: string }) {
  return <span className="inline-flex items-center gap-1.5 text-[12px]"><i className="w-[7px] h-[7px] rounded-full" style={{ background: CONF_DOT[c] || "#94a3b8" }} />{c}</span>;
}
const dash = (n: number) => (n > 0 ? money(n) : "None");

export function SummaryView(p: Props) {
  const router = useRouter();
  const { opp } = p;
  const [internal, setInternal] = useState(false);
  const [completeOpen, setCompleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [ov, setOv] = useState<Record<string, ActionOverride>>(() => Object.fromEntries(opp.actions.map((a) => [a.key, a.override])));
  const q = `auditId=${p.auditId}`;

  const say = (m: string | null) => { if (m) { setToast(m); setTimeout(() => setToast(null), 5000); } };
  const saveOv = async (key: string, field: keyof ActionOverride, value: string) => {
    if ((ov[key]?.[field] || "") === value.trim()) return;
    setOv((s) => ({ ...s, [key]: { ...s[key], [field]: value.trim() } }));
    const r = await postJson("/api/summary/overrides", { auditId: p.auditId, key, [field]: value });
    if (!r.ok) say(r.error || "Not saved");
  };
  const complete = async () => {
    setBusy(true);
    const r = await postJson("/api/audits/status", { auditId: p.auditId, status: "completed" });
    if (!r.ok) { setBusy(false); say(r.error || "Could not complete"); return; }
    await postJson("/api/engagements/event", { auditId: p.auditId, action: "Completed engagement", detail: `${p.workbooksNotBack} workbooks not back, ${p.openItems} open items carried forward` });
    setBusy(false); setCompleteOpen(false); say("Engagement completed and locked");
    router.refresh();
  };

  const noData = !p.migrationMissing && p.totalFindings === 0;
  const byCategory = (() => {
    const m = new Map<string, number>();
    for (const a of opp.actions) {
      if (!(a.net > 0)) continue;
      const cat = (a.ref && GREG_RULES[a.ref]?.cat) || "Other";
      m.set(cat, (m.get(cat) || 0) + a.net);
    }
    return [...m.entries()].map(([label, value]) => ({ label, value })).sort((x, y) => y.value - x.value);
  })();
  const ovFor = (a: OppAction) => ov[a.key] || {};

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <div className="flex items-center gap-4 px-6 pt-5 pb-3.5">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {p.logo ? <img src={p.logo} alt={`${p.clientName} logo`} className="max-h-[48px] max-w-[200px] object-contain shrink-0" /> : null}
        {p.logo ? <div className="w-px self-stretch bg-[#E5E9F0]" /> : null}
        <div className="flex flex-col gap-0.5 min-w-0">
          <h1 className="text-[20px] font-bold text-[#0f172a] tracking-[-0.01em]">Summary</h1>
          <div className="text-[13px] text-[#64748b]">{p.sub}</div>
        </div>
      </div>
      <div className="px-6 pb-8 flex flex-col gap-4">
        {p.validationOff && <ValidationOffBanner />}
        {p.locked && <LockedNote />}
        {p.migrationMissing && <MigrationNote />}
        {noData && <Callout>No findings yet, so there is nothing to total. <Link className="text-[#197ff9] hover:underline" href={`/setup?${q}&step=run`}>Run the analysis</Link></Callout>}
        {p.rapid && <Callout>Rapid Assessment: only the rules marked Rapid in the Rule library ran. Pricing, dormancy and the deeper CDM structure checks are in the Full Diagnostic, so they aren&apos;t in these numbers.</Callout>}

        {/* ── Dashboard ── */}
        <div className="grid grid-cols-5 gap-3">
          <KpiTile value={money(p.grossReviewed > 0 ? p.grossReviewed : opp.grossScope)} label="Gross charges reviewed" sub={p.grossReviewed > 0 ? "analysis scope, not revenue" : "gross on the counted findings"} />
          <KpiTile value={money(opp.netRecurring)} label="Net recurring, per year" sub={opp.netRecurring > 0 ? `${money(opp.lowRecurring)} to ${money(opp.highRecurring)}` : "expected case"} />
          <KpiTile value={money(opp.netOneTime)} label="Net one-time" sub="never added to recurring" />
          <KpiTile value={money(opp.exposureTotal)} label="Cost of inaction" sub="compliance exposure" />
          <KpiTile value={opp.counted.toLocaleString("en-US")} label="Findings" sub={`${p.openItems} open item${p.openItems === 1 ? "" : "s"} blocked on setup`} onClick={() => router.push(`/findings?${q}`)} />
        </div>
        <div className="text-[12px] text-[#64748b] -mt-1">
          <Info text="After realization rates per payer class. The band is a placeholder method until the method is finalized." />{" "}
          Net on the headline after realization rates; gross charges are the size of what was looked at, not revenue. Excluded and internal-only findings don&apos;t count, and the {opp.judgment.toLocaleString("en-US")} count-only findings are never added to the dollars.
        </div>

        {p.diffHead && !noData && <SinceLastRunCard auditId={p.auditId} head={p.diffHead} />}

        <div className="grid grid-cols-[1fr_1.15fr_1.45fr] gap-4">
          <Panel title="Net recurring" cap="Expected case against the high case. The tick is the low case.">
            <div className="flex justify-center"><Gauge value={opp.netRecurring} low={opp.lowRecurring} high={opp.highRecurring} /></div>
          </Panel>
          <Panel title="Net by category" cap="Share of net (recurring and one-time).">
            <div className="flex justify-center"><Donut parts={byCategory} /></div>
          </Panel>
          <Panel title="Net by owning department" cap="Where the dollars sit. Click a department for its workbook." right={<Link className="text-[12px] text-[#197ff9] hover:underline" href={`/workbooks?${q}`}>Workbooks</Link>}>
            <HBars rows={opp.byDept.map((d) => ({ label: d.dept, value: d.recurring + d.oneTime }))} onClick={() => router.push(`/workbooks?${q}`)} />
          </Panel>
        </div>

        <Card title="Action list (Start Here)" cap="Ranked by net × confidence weight. Page one of every workbook." right={
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-[13px] text-[#1e293b] whitespace-nowrap"><Toggle on={internal} onClick={() => setInternal(!internal)} label="Internal fields" />Internal fields</label>
            <button className={BTN_SM} disabled={!opp.actions.length} onClick={async () => say(await download(`/api/workbooks/start-here?${q}`) || "Start Here sheet downloaded")}>Download</button>
          </div>
        }>
          {internal && <div className="px-4 pt-3"><Callout tone="att" icon="lock">Effort, days to cash and dependencies are for scoping the next phase. They never appear in a workbook, the narrative, the deck or the dashboard data.{p.locked ? "" : " Click a cell to edit; it saves when you leave the cell."}</Callout></div>}
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr>
                <th className={TH}>#</th><th className={TH}>Action</th><th className={TH}>Owner</th><th className={TH}>Phase</th><th className={TH}>Cadence</th>
                <th className={`${TH} text-right`}>Net</th><th className={TH}>Confidence</th>
                {internal ? <><th className={TH}>Effort</th><th className={`${TH} text-right`}>Days to cash</th><th className={TH}>Dependencies</th></> : <th className={`${TH} text-right`}>Findings</th>}
              </tr></thead>
              <tbody>
                {opp.actions.map((a, i) => (
                  <tr key={a.key} className="hover:bg-[#f8fafc]">
                    <td className={`${TD} text-[#94a3b8] tabular-nums`}>{i + 1}</td>
                    <td className={TD}><Link className="font-semibold text-[#0f172a] hover:text-[#197ff9]" href={`/findings?${q}&rule=${encodeURIComponent(a.key)}`}>{a.text}</Link></td>
                    <td className={TD}>{a.owner}</td>
                    <td className={TD}>Phase {a.phase}</td>
                    <td className={TD}>{a.cadence === "one_time" ? "One-time" : "Recurring"}</td>
                    <td className={`${TD} text-right tabular-nums`}>{a.net > 0 ? money(a.net) : <span className="text-[#94a3b8]" title="Counted with a reason, never added to the dollars">Not valued</span>}</td>
                    <td className={TD}><Conf c={a.confidence} /></td>
                    {internal ? (["effort", "days", "deps"] as const).map((f) => (
                      <td key={f} className={`${TD} ${f === "days" ? "text-right" : ""}`}>
                        {p.locked ? (ovFor(a)[f] || "Not set") : (
                          <input defaultValue={ovFor(a)[f] || ""} placeholder="Not set" onBlur={(e) => saveOv(a.key, f, e.target.value)}
                            className={`bg-transparent border border-transparent hover:border-[#cbd5e1] focus:border-[#197ff9] rounded px-1.5 py-0.5 text-[12px] outline-none ${f === "deps" ? "w-56" : f === "days" ? "w-16 text-right" : "w-20"}`} />
                        )}
                      </td>
                    )) : <td className={`${TD} text-right tabular-nums`}>{a.findings.toLocaleString("en-US")}</td>}
                  </tr>
                ))}
                {!opp.actions.length && <tr><td className={TD} colSpan={8}><span className="text-[#64748b]">No client-facing findings yet.</span></td></tr>}
              </tbody>
            </table>
          </div>
        </Card>

        <div className="flex gap-4 items-start">
          <Card className="flex-[1.2]" title="Compliance exposure" cap="Ranked separately. Risk avoided, not revenue.">
            <table className="w-full"><tbody>
              {opp.exposure.map((e) => (
                <tr key={e.key}><td className={`${TD} font-semibold text-[#0f172a]`}>{e.text}</td><td className={TD}>{e.owner}</td><td className={`${TD} text-right tabular-nums`}>{e.exposure > 0 ? money(e.exposure) : `${e.findings} finding${e.findings === 1 ? "" : "s"}`}</td></tr>
              ))}
              {!opp.exposure.length && <tr><td className={TD}><span className="text-[#64748b]">No compliance findings.</span></td></tr>}
            </tbody></table>
          </Card>
          <Card className="flex-1" title="By owning department" right={<Link className="text-[12px] text-[#197ff9] hover:underline" href={`/workbooks?${q}`}>Workbooks</Link>}>
            <table className="w-full">
              <thead><tr><th className={TH}>Department</th><th className={`${TH} text-right`}>Recurring</th><th className={`${TH} text-right`}>One-time</th><th className={`${TH} text-right`}>Exposure</th><th className={`${TH} text-right`} title="Counted with a reason, never in the dollars">Not valued</th></tr></thead>
              <tbody>
                {opp.byDept.map((d) => (
                  <tr key={d.dept} className="cursor-pointer hover:bg-[#f8fafc]" onClick={() => router.push(`/workbooks?${q}&dept=${encodeURIComponent(d.dept)}`)}>
                    <td className={`${TD} font-semibold text-[#0f172a]`}>{d.dept}</td>
                    <td className={`${TD} text-right tabular-nums`}>{dash(d.recurring)}</td>
                    <td className={`${TD} text-right tabular-nums`}>{dash(d.oneTime)}</td>
                    <td className={`${TD} text-right tabular-nums`}>{dash(d.exposure)}</td>
                    <td className={`${TD} text-right tabular-nums text-[#64748b]`}>{d.notValued ? d.notValued.toLocaleString("en-US") : "None"}</td>
                  </tr>
                ))}
                {!opp.byDept.length && <tr><td className={TD} colSpan={5}><span className="text-[#64748b]">Nothing yet.</span></td></tr>}
              </tbody>
            </table>
          </Card>
        </div>
        <div className="text-[12px] text-[#64748b]">Net on the headline, gross only as analysis scope, recurring and one-time never blended, compliance shown as exposure.</div>
      </div>

      {completeOpen && (
        <Modal width={560} title="Complete this engagement?" onClose={() => !busy && setCompleteOpen(false)}
          footer={<><div className="flex-1" /><button className={BTN_S} disabled={busy} onClick={() => setCompleteOpen(false)}>Cancel</button><button className={BTN_P} disabled={busy} onClick={complete}>{busy ? "Completing…" : "Complete and lock"}</button></>}>
          <div className="flex flex-col gap-3 text-[13px] text-[#1e293b]">
            <div>This locks the engagement. Findings, answers and the opportunity model become read-only.</div>
            {(p.workbooksNotBack > 0 || p.openItems > 0) && (
              <Callout tone="att">{[p.workbooksNotBack > 0 ? `${p.workbooksNotBack} department workbook${p.workbooksNotBack === 1 ? " hasn't" : "s haven't"} come back` : "", p.openItems > 0 ? `${p.openItems} rule${p.openItems === 1 ? " is" : "s are"} still blocked by unanswered setup questions` : ""].filter(Boolean).join(", and ")}.</Callout>
            )}
            <Callout>Open items carry into the next phase, where they can still be answered.</Callout>
            <div className="flex gap-2 items-center text-[12px] text-[#64748b]"><Tag>History</Tag>The completion is recorded in History.</div>
          </div>
        </Modal>
      )}
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
