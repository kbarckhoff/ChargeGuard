"use client";

import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S, Callout, Card, Chip, INPUT, Kpi, TD, TH, Tag, type Tone } from "@/components/setup/ui";
import { Field } from "@/components/portfolio/ui";
import { MigrationNote, Toast, postJson } from "@/components/engagement/common";
import { ruleDefaultsFor, normConfidence } from "@/lib/greg-model";

export interface RuleSourceRow {
  rule_id: string; name: string | null; report_tab: string | null; tier: string | null; owner_dept: string | null;
  source: string | null; link: string | null; version_checked: string | null; checked_on: string | null;
  status: "validated" | "not_validated" | "not_started"; notes: string | null; updated_at: string | null;
  confidence?: string | null; cadence?: string | null;   // overrides (supabase-greg-answers-migration.sql)
  recheck_reason?: string | null;   // why a reference update re-opened it (supabase-rule-revalidation-migration.sql)
  register_id?: string | null;      // ID in the 116-rule register (from the catalog)
  cdm_review?: string | null;       // CDM Review fit: Yes, Partial or No (register column K)
}

const ST: Record<string, [string, Tone]> = { validated: ["Validated", "done"], not_validated: ["Not validated", "att"], not_started: ["Not started", "open"] };
const TIER: Record<string, string> = { R: "Rapid", F: "Full", M: "Remediation", "R/F": "Rapid and Full" };
const CAD: Record<string, string> = { recurring: "Recurring", one_time: "One-time" };
const tierHas = (t: string | null, f: string) => f === "all" || (f === "R" ? t === "R" || t === "R/F" : f === "F" ? t === "F" || t === "R/F" : t === f);
const usDate = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC" }) : "Not checked");
const today = () => new Date().toISOString().slice(0, 10);

/** Confidence and cadence in force for a rule: its override, else the default map. */
function metaOf(r: RuleSourceRow) {
  const d = ruleDefaultsFor(r.rule_id, null);
  return {
    confidence: r.confidence ? normConfidence(r.confidence) : d.confidence, confOverride: !!r.confidence, confDefault: d.confidence,
    cadence: r.cadence === "one_time" || r.cadence === "recurring" ? r.cadence : d.cadence, cadOverride: !!r.cadence, cadDefault: d.cadence,
  };
}

export function RulesView(p: { rows: RuleSourceRow[]; migrationMissing: boolean; isOwner: boolean; initialRule: string | null; workspaceName?: string | null }) {
  const router = useRouter();
  const [rows, setRows] = useState(p.rows);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [tier, setTier] = useState("all");
  const [sel, setSel] = useState<string | null>(p.initialRule && p.rows.some((r) => r.rule_id === p.initialRule) ? p.initialRule : null);
  const [picked, setPicked] = useState<string[]>([]);
  const [batch, setBatch] = useState<Record<string, string>>({ source: "", link: "", version_checked: "", checked_on: today() });
  const formOf = (r: RuleSourceRow) => ({ source: r.source || "", link: r.link || "", version_checked: r.version_checked || "", checked_on: r.checked_on?.slice(0, 10) || "", notes: r.notes || "", confidence: r.confidence || "", cadence: r.cadence || "" });
  const [form, setForm] = useState<Record<string, string>>(() => {
    const r = p.rows.find((x) => x.rule_id === p.initialRule);
    return r ? formOf(r) : {};
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const metaColumns = p.rows.length > 0 && p.rows.some((r) => "confidence" in r);

  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 5000); };
  const current = rows.find((r) => r.rule_id === sel) || null;
  const open = (r: RuleSourceRow) => {
    setSel(r.rule_id); setErr(null);
    setForm(formOf(r));
  };

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return rows.filter((r) => (status === "all" || r.status === status) && tierHas(r.tier, tier)
      && (!s || [r.rule_id, r.register_id, r.name, r.report_tab, r.owner_dept, r.source].some((v) => (v || "").toLowerCase().includes(s))));
  }, [rows, search, status, tier]);

  const counts = { all: rows.length, validated: rows.filter((r) => r.status === "validated").length, not_validated: rows.filter((r) => r.status === "not_validated").length, not_started: rows.filter((r) => r.status === "not_started").length };
  const pickable = filtered.filter((r) => r.status !== "validated").map((r) => r.rule_id);
  const allPicked = pickable.length > 0 && pickable.every((id) => picked.includes(id));
  const toggle = (id: string) => setPicked((xs) => (xs.includes(id) ? xs.filter((x) => x !== id) : [...xs, id]));

  const load = async () => {
    if (!confirm("Load the rule list? Once the library has rules, validation is switched on: findings from rules that aren't validated stay internal on the next run until you record a source and mark them validated.")) return;
    setBusy("load");
    const r = await postJson("/api/rules/load", {});
    setBusy(null);
    if (!r.ok) { say(r.error || "Not loaded"); return; }
    say(`Loaded ${r.data.total} rules`);
    router.refresh();
  };
  const save = async (validate: boolean) => {
    if (!current) return;
    setErr(null); setBusy(validate ? "validate" : "save");
    const body: Record<string, any> = { rule_id: current.rule_id, source: form.source, link: form.link, version_checked: form.version_checked, checked_on: form.checked_on, notes: form.notes, validate };
    if (metaColumns) { body.confidence = form.confidence || ""; body.cadence = form.cadence || ""; }
    const r = await postJson("/api/rules/save", body);
    setBusy(null);
    if (!r.ok) { setErr(r.error || "Not saved"); return; }
    setRows((rs) => rs.map((x) => (x.rule_id === current.rule_id ? r.data.rule : x)));
    say(validate ? `${current.rule_id} marked validated. Its findings can go to clients from the next run.` : "Saved");
  };
  const validateBatch = async () => {
    if (!picked.length) return;
    setErr(null); setBusy("batch");
    const r = await postJson("/api/rules/validate-batch", { rule_ids: picked, ...batch });
    setBusy(null);
    if (!r.ok) { setErr(r.error || "Not saved"); say(r.error || "Not saved"); return; }
    const byId = new Map<string, RuleSourceRow>((r.data.rules as RuleSourceRow[]).map((x) => [x.rule_id, x]));
    setRows((rs) => rs.map((x) => byId.get(x.rule_id) || x));
    say(`${r.data.count} rule${r.data.count === 1 ? "" : "s"} marked validated. Their findings can go to clients from the next run.`);
    setPicked([]);
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title={p.workspaceName ? `Rule library: ${p.workspaceName}` : "Rule library"} sub="The Rule-to-Source Map for this workspace. Each rule records its public source and when it was checked, and the confidence and cadence its findings carry. Rules that aren't validated still run, but their findings stay internal and out of every client output. A validated rule only needs re-checking when the rule itself changes, never just because new reference files loaded." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        {p.migrationMissing && <MigrationNote />}
        {!p.migrationMissing && rows.length > 0 && !metaColumns && (
          <Callout tone="att">Confidence and cadence per rule need the database update supabase-greg-answers-migration.sql. Until it runs, every rule uses its default.</Callout>
        )}
        {!p.migrationMissing && rows.length === 0 && (
          <Callout>
            The rule library is empty, so validation isn&apos;t applied yet: every rule&apos;s findings can go to client outputs.
            {p.isOwner ? <> Load the rule list (the rule register plus the engine&apos;s checks) to start recording sources. <button className={`${BTN_P} ml-2`} disabled={busy === "load"} onClick={load}>{busy === "load" ? "Loading…" : "Load rule list"}</button></> : " An admin can load the rule list."}
          </Callout>
        )}
        {rows.length > 0 && (
          <>
            <div className="grid grid-cols-4 gap-3">
              <Kpi label="Rules" value={counts.all} />
              <Kpi label="Validated" value={counts.validated} />
              <Kpi label="Not validated" value={counts.not_validated} band="source drafted, not confirmed" />
              <Kpi label="Not started" value={counts.not_started} band="no source recorded" />
            </div>
            {p.isOwner && picked.length > 0 && (
              <Card title={`Validate ${picked.length} selected rule${picked.length === 1 ? "" : "s"}`} cap="One source and check date for the batch. A rule that already records its own source keeps it.">
                <div className="p-4 flex flex-col gap-3">
                  {err && <Callout tone="err">{err}</Callout>}
                  <div className="flex gap-2.5 items-end flex-wrap">
                    <Field label="Public source" className="flex-[2] min-w-[260px]"><input className={INPUT} placeholder="Manual, file or regulation, with section" value={batch.source} onChange={(e) => setBatch((s) => ({ ...s, source: e.target.value }))} /></Field>
                    <Field label="Link" className="flex-1 min-w-[200px]"><input className={INPUT} placeholder="https://www.cms.gov/..." value={batch.link} onChange={(e) => setBatch((s) => ({ ...s, link: e.target.value }))} /></Field>
                    <Field label="Version checked" className="w-[170px]"><input className={INPUT} placeholder="e.g. OPPS Oct 2026" value={batch.version_checked} onChange={(e) => setBatch((s) => ({ ...s, version_checked: e.target.value }))} /></Field>
                    <Field label="Checked on" className="w-[160px]"><input type="date" className={INPUT} value={batch.checked_on} onChange={(e) => setBatch((s) => ({ ...s, checked_on: e.target.value }))} /></Field>
                  </div>
                  <div className="flex gap-2">
                    <button className={BTN_P} disabled={busy === "batch" || !batch.source.trim() || !batch.checked_on} onClick={validateBatch}>{busy === "batch" ? "Saving…" : `Mark ${picked.length} validated`}</button>
                    <button className={BTN_S} disabled={busy === "batch"} onClick={() => setPicked([])}>Clear selection</button>
                  </div>
                  <div className="text-[12px] text-[#64748b]">Check each rule against the sample first: the Findings page filter Not yet validated lists the findings these rules produced.</div>
                </div>
              </Card>
            )}
            <div className="flex gap-4 items-start">
              <Card className="flex-1 min-w-0">
                <div className="flex gap-2 p-3 border-b border-[#e5e9f0]">
                  <input className={`${INPUT} max-w-[260px]`} placeholder="Search rules" value={search} onChange={(e) => setSearch(e.target.value)} />
                  <select className="border border-[#cbd5e1] rounded-md px-2 text-[13px]" value={status} onChange={(e) => setStatus(e.target.value)}>
                    <option value="all">All statuses</option><option value="validated">Validated</option><option value="not_validated">Not validated</option><option value="not_started">Not started</option>
                  </select>
                  <select className="border border-[#cbd5e1] rounded-md px-2 text-[13px]" value={tier} onChange={(e) => setTier(e.target.value)}>
                    <option value="all">All tiers</option><option value="R">Rapid</option><option value="F">Full</option><option value="M">Remediation</option>
                  </select>
                  <div className="flex-1" />
                  <span className="text-[12px] text-[#64748b] self-center">{filtered.length} of {rows.length}{picked.length ? ` · ${picked.length} selected` : ""}</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead><tr>
                      {p.isOwner && <th className={`${TH} w-[34px]`}><input type="checkbox" aria-label="Select every rule shown that is not validated" checked={allPicked} disabled={!pickable.length}
                        onChange={() => setPicked((xs) => (allPicked ? xs.filter((x) => !pickable.includes(x)) : [...new Set([...xs, ...pickable])]))} /></th>}
                      <th className={TH}>Rule</th><th className={TH}>What it checks</th><th className={TH}>Report tab</th><th className={TH}>Tier</th><th className={TH}>Owner</th>
                      <th className={TH}>Confidence</th><th className={TH}>Cadence</th><th className={TH}>Status</th><th className={TH}>Checked</th>
                    </tr></thead>
                    <tbody>
                      {filtered.map((r) => {
                        const m = metaOf(r);
                        return (
                          <tr key={r.rule_id} onClick={() => open(r)} className={`cursor-pointer ${r.rule_id === sel ? "bg-[#eef5ff]" : "hover:bg-[#f8fafc]"}`}>
                            {p.isOwner && <td className={TD} onClick={(e) => e.stopPropagation()}>
                              <input type="checkbox" aria-label={`Select ${r.rule_id}`} disabled={r.status === "validated"} checked={picked.includes(r.rule_id)} onChange={() => toggle(r.rule_id)} />
                            </td>}
                            <td className={`${TD} font-mono text-[12px] whitespace-nowrap`}>{r.register_id || r.rule_id}{r.register_id && r.register_id !== r.rule_id ? <div className="text-[10.5px] text-[#94a3b8]">engine {r.rule_id}</div> : null}</td>
                            <td className={`${TD} font-semibold text-[#0f172a]`}>{r.name || "Not named"}</td>
                            <td className={`${TD} text-[12px] text-[#64748b]`}>{r.report_tab || "Not set"}</td>
                            <td className={TD}>{r.tier ? <Tag>{TIER[r.tier] || r.tier}</Tag> : "Not set"}</td>
                            <td className={TD}>{r.owner_dept || "Not set"}</td>
                            <td className={TD}>{m.confidence}{!m.confOverride && <span className="text-[11px] text-[#94a3b8]"> default</span>}</td>
                            <td className={TD}>{CAD[m.cadence]}{!m.cadOverride && <span className="text-[11px] text-[#94a3b8]"> default</span>}</td>
                            <td className={TD}><Chip tone={ST[r.status]?.[1] || "open"}>{ST[r.status]?.[0] || r.status}</Chip>{r.status === "not_validated" && r.recheck_reason && <div className="text-[11px] text-[#8a5a1a] mt-1 max-w-[220px]" title={r.recheck_reason}>Re-check after a reference update</div>}</td>
                            <td className={`${TD} tabular-nums`}>{usDate(r.checked_on)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Card>
              {current && (
                <Card className="w-[380px] shrink-0" title={<div><div className="text-[12px] font-mono font-normal text-[#64748b]">{current.register_id || current.rule_id}{current.register_id && current.register_id !== current.rule_id ? ` (engine ${current.rule_id})` : ""}{current.cdm_review ? ` · CDM Review: ${current.cdm_review}` : ""}</div><div>{current.name}</div></div>}
                  right={<button className="text-[#94a3b8] hover:text-[#0f172a]" onClick={() => { setSel(null); setForm({}); }} aria-label="Close"><X size={14} strokeWidth={1.75} aria-hidden /></button>}>
                  <div className="p-4 flex flex-col gap-3">
                    <div><Chip tone={ST[current.status]?.[1] || "open"}>{ST[current.status]?.[0]}</Chip></div>
                    {current.status === "not_validated" && current.recheck_reason && <Callout tone="att">{current.recheck_reason}</Callout>}
                    {current.status === "validated" && <div className="text-[11px] text-[#64748b]">Stays validated through reference updates unless the rule itself or the reference structure it relies on changes.</div>}
                    {err && !picked.length && <Callout tone="err">{err}</Callout>}
                    <Field label="Public source">
                      <textarea className={`${INPUT} min-h-[70px]`} disabled={!p.isOwner} placeholder="Manual, file or regulation, with section" value={form.source || ""} onChange={(e) => setForm((s) => ({ ...s, source: e.target.value }))} />
                    </Field>
                    <Field label="Link"><input className={INPUT} disabled={!p.isOwner} placeholder="https://www.cms.gov/..." value={form.link || ""} onChange={(e) => setForm((s) => ({ ...s, link: e.target.value }))} /></Field>
                    <div className="flex gap-2.5">
                      <Field label="Version checked" className="flex-1"><input className={INPUT} disabled={!p.isOwner} placeholder="e.g. OPPS Oct 2026" value={form.version_checked || ""} onChange={(e) => setForm((s) => ({ ...s, version_checked: e.target.value }))} /></Field>
                      <Field label="Checked on" className="flex-1"><input type="date" className={INPUT} disabled={!p.isOwner} value={form.checked_on || ""} onChange={(e) => setForm((s) => ({ ...s, checked_on: e.target.value }))} /></Field>
                    </div>
                    <div className="flex gap-2.5">
                      <Field label="Confidence" className="flex-1">
                        <select className={INPUT} disabled={!p.isOwner || !metaColumns} value={form.confidence || ""} onChange={(e) => setForm((s) => ({ ...s, confidence: e.target.value }))}>
                          <option value="">Default ({metaOf(current).confDefault})</option>
                          <option value="High">High</option><option value="Medium">Medium</option><option value="Low">Low</option>
                        </select>
                      </Field>
                      <Field label="Cadence" className="flex-1">
                        <select className={INPUT} disabled={!p.isOwner || !metaColumns} value={form.cadence || ""} onChange={(e) => setForm((s) => ({ ...s, cadence: e.target.value }))}>
                          <option value="">Default ({CAD[metaOf(current).cadDefault]})</option>
                          <option value="recurring">Recurring</option><option value="one_time">One-time</option>
                        </select>
                      </Field>
                    </div>
                    <div className="text-[12px] text-[#64748b]">High: the file data alone proves it. Medium: needs an assumption such as payer mix or a rate. Low: depends on a benchmark or judgment. Recurring: the cause keeps producing the loss. One-time: a single CDM correction fixes it.</div>
                    <Field label="Notes"><textarea className={`${INPUT} min-h-[70px]`} disabled={!p.isOwner} placeholder="What was confirmed, open questions" value={form.notes || ""} onChange={(e) => setForm((s) => ({ ...s, notes: e.target.value }))} /></Field>
                    {p.isOwner ? (
                      <div className="flex gap-2">
                        <button className={BTN_S} disabled={!!busy} onClick={() => save(false)}>{busy === "save" ? "Saving…" : "Save"}</button>
                        {current.status !== "validated" && <button className={BTN_P} disabled={!!busy || !(form.source || "").trim()} onClick={() => save(true)}>{busy === "validate" ? "Saving…" : "Mark validated"}</button>}
                      </div>
                    ) : <div className="text-[12px] text-[#64748b]">Only an admin can edit the rule library.</div>}
                    {current.link && <a className="text-[12px] text-[#197ff9] hover:underline break-all" href={current.link} target="_blank" rel="noreferrer">{current.link}</a>}
                    <div className="text-[12px] text-[#64748b]">Re-check each quarter when the CMS references refresh. Validation, confidence and cadence apply on the next run of each engagement.</div>
                  </div>
                </Card>
              )}
            </div>
          </>
        )}
      </div>
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
