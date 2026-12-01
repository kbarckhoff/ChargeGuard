"use client";

import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S, Callout, Card, Chip, INPUT, Kpi, TD, TH, Tag, type Tone } from "@/components/setup/ui";
import { Field } from "@/components/portfolio/ui";
import { MigrationNote, Toast, postJson } from "@/components/engagement/common";

export interface RuleSourceRow {
  rule_id: string; name: string | null; report_tab: string | null; tier: string | null; owner_dept: string | null;
  source: string | null; link: string | null; version_checked: string | null; checked_on: string | null;
  status: "validated" | "not_validated" | "not_started"; notes: string | null; updated_at: string | null;
}

const ST: Record<string, [string, Tone]> = { validated: ["Validated", "done"], not_validated: ["Not validated", "att"], not_started: ["Not started", "open"] };
const TIER: Record<string, string> = { R: "Rapid", F: "Full", M: "Remediation", "R/F": "Rapid and Full" };
const tierHas = (t: string | null, f: string) => f === "all" || (f === "R" ? t === "R" || t === "R/F" : f === "F" ? t === "F" || t === "R/F" : t === f);
const usDate = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC" }) : "—");

export function RulesView(p: { rows: RuleSourceRow[]; migrationMissing: boolean; isOwner: boolean; initialRule: string | null }) {
  const router = useRouter();
  const [rows, setRows] = useState(p.rows);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [tier, setTier] = useState("all");
  const [sel, setSel] = useState<string | null>(p.initialRule && p.rows.some((r) => r.rule_id === p.initialRule) ? p.initialRule : null);
  const formOf = (r: RuleSourceRow) => ({ source: r.source || "", link: r.link || "", version_checked: r.version_checked || "", checked_on: r.checked_on?.slice(0, 10) || "", notes: r.notes || "" });
  const [form, setForm] = useState<Record<string, string>>(() => {
    const r = p.rows.find((x) => x.rule_id === p.initialRule);
    return r ? formOf(r) : {};
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 5000); };
  const current = rows.find((r) => r.rule_id === sel) || null;
  const open = (r: RuleSourceRow) => {
    setSel(r.rule_id); setErr(null);
    setForm(formOf(r));
  };

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return rows.filter((r) => (status === "all" || r.status === status) && tierHas(r.tier, tier)
      && (!s || [r.rule_id, r.name, r.report_tab, r.owner_dept, r.source].some((v) => (v || "").toLowerCase().includes(s))));
  }, [rows, search, status, tier]);

  const counts = { all: rows.length, validated: rows.filter((r) => r.status === "validated").length, not_validated: rows.filter((r) => r.status === "not_validated").length, not_started: rows.filter((r) => r.status === "not_started").length };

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
    const r = await postJson("/api/rules/save", { rule_id: current.rule_id, ...form, validate });
    setBusy(null);
    if (!r.ok) { setErr(r.error || "Not saved"); return; }
    setRows((rs) => rs.map((x) => (x.rule_id === current.rule_id ? r.data.rule : x)));
    say(validate ? `${current.rule_id} marked validated. Its findings can go to clients from the next run.` : "Source saved");
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Rule library" sub="The Rule-to-Source Map. Each rule records its public source and when it was checked. Rules that aren't validated still run, but their findings stay internal and out of every client output." />
      <div className="px-6 pb-8 flex flex-col gap-4">
        {p.migrationMissing && <MigrationNote />}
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
                  <span className="text-[12px] text-[#64748b] self-center">{filtered.length} of {rows.length}</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead><tr><th className={TH}>Rule</th><th className={TH}>What it checks</th><th className={TH}>Report tab</th><th className={TH}>Tier</th><th className={TH}>Owner</th><th className={TH}>Status</th><th className={TH}>Checked</th></tr></thead>
                    <tbody>
                      {filtered.map((r) => (
                        <tr key={r.rule_id} onClick={() => open(r)} className={`cursor-pointer ${r.rule_id === sel ? "bg-[#eef5ff]" : "hover:bg-[#f8fafc]"}`}>
                          <td className={`${TD} font-mono text-[12px] whitespace-nowrap`}>{r.rule_id}</td>
                          <td className={`${TD} font-semibold text-[#0f172a]`}>{r.name || "—"}</td>
                          <td className={`${TD} text-[12px] text-[#64748b]`}>{r.report_tab || "—"}</td>
                          <td className={TD}>{r.tier ? <Tag>{TIER[r.tier] || r.tier}</Tag> : "—"}</td>
                          <td className={TD}>{r.owner_dept || "—"}</td>
                          <td className={TD}><Chip tone={ST[r.status]?.[1] || "open"}>{ST[r.status]?.[0] || r.status}</Chip></td>
                          <td className={`${TD} tabular-nums`}>{usDate(r.checked_on)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
              {current && (
                <Card className="w-[380px] shrink-0" title={<div><div className="text-[12px] font-mono font-normal text-[#64748b]">{current.rule_id}</div><div>{current.name}</div></div>}
                  right={<button className="text-[#94a3b8] hover:text-[#0f172a]" onClick={() => { setSel(null); setForm({}); }} aria-label="Close"><X size={14} strokeWidth={1.75} aria-hidden /></button>}>
                  <div className="p-4 flex flex-col gap-3">
                    <div><Chip tone={ST[current.status]?.[1] || "open"}>{ST[current.status]?.[0]}</Chip></div>
                    {err && <Callout tone="err">{err}</Callout>}
                    <Field label="Public source">
                      <textarea className={`${INPUT} min-h-[70px]`} disabled={!p.isOwner} placeholder="Manual, file or regulation, with section" value={form.source || ""} onChange={(e) => setForm((s) => ({ ...s, source: e.target.value }))} />
                    </Field>
                    <Field label="Link"><input className={INPUT} disabled={!p.isOwner} placeholder="https://www.cms.gov/..." value={form.link || ""} onChange={(e) => setForm((s) => ({ ...s, link: e.target.value }))} /></Field>
                    <div className="flex gap-2.5">
                      <Field label="Version checked" className="flex-1"><input className={INPUT} disabled={!p.isOwner} placeholder="e.g. OPPS Oct 2026" value={form.version_checked || ""} onChange={(e) => setForm((s) => ({ ...s, version_checked: e.target.value }))} /></Field>
                      <Field label="Checked on" className="flex-1"><input type="date" className={INPUT} disabled={!p.isOwner} value={form.checked_on || ""} onChange={(e) => setForm((s) => ({ ...s, checked_on: e.target.value }))} /></Field>
                    </div>
                    <Field label="Notes"><textarea className={`${INPUT} min-h-[70px]`} disabled={!p.isOwner} placeholder="What was confirmed, open questions" value={form.notes || ""} onChange={(e) => setForm((s) => ({ ...s, notes: e.target.value }))} /></Field>
                    {p.isOwner ? (
                      <div className="flex gap-2">
                        <button className={BTN_S} disabled={!!busy} onClick={() => save(false)}>{busy === "save" ? "Saving…" : "Save"}</button>
                        {current.status !== "validated" && <button className={BTN_P} disabled={!!busy || !(form.source || "").trim()} onClick={() => save(true)}>{busy === "validate" ? "Saving…" : "Mark validated"}</button>}
                      </div>
                    ) : <div className="text-[12px] text-[#64748b]">Only an admin can edit the rule library.</div>}
                    {current.link && <a className="text-[12px] text-[#197ff9] hover:underline break-all" href={current.link} target="_blank" rel="noreferrer">{current.link}</a>}
                    <div className="text-[12px] text-[#64748b]">Re-check each quarter when the CMS references refresh. Validation applies on the next run of each engagement.</div>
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
