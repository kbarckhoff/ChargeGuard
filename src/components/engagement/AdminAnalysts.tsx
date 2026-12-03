"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S, Callout, Card, INPUT, TD, TH, Tag } from "@/components/setup/ui";
import { Check, Field, Modal } from "@/components/portfolio/ui";
import { Toast, postJson } from "@/components/engagement/common";

export interface AnalystRow {
  id: string; name: string; email: string; role: "Admin" | "CDM analyst"; owner: boolean; active: boolean;
  clientIds: string[]; homeOrg: string | null; lastSignIn: string | null;
}
type Client = { id: string; name: string };
const ROLE_TO_APP: Record<string, string> = { Admin: "super_user", "CDM analyst": "analyst" };

export function AdminAnalysts({ rows, clients, workspaceName = null }: { rows: AnalystRow[]; clients: Client[]; workspaceName?: string | null }) {
  const router = useRouter();
  const [invite, setInvite] = useState(false);
  const [edit, setEdit] = useState<AnalystRow | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"Admin" | "CDM analyst">("CDM analyst");
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [temp, setTemp] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const cname = new Map(clients.map((c) => [c.id, c.name]));
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 5000); };
  const toggle = (id: string) => setPicked((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  const openInvite = () => { setName(""); setEmail(""); setRole("CDM analyst"); setPicked([]); setErr(null); setTemp(null); setInvite(true); };
  const openEdit = (u: AnalystRow) => { setRole(u.role); setPicked(u.clientIds); setErr(null); setEdit(u); };

  const sendInvite = async () => {
    setErr(null);
    if (!/.+@.+\..+/.test(email.trim())) { setErr("Enter a valid email."); return; }
    if (!picked.length && role !== "Admin") { setErr("Give them access to at least one client."); return; }
    setBusy(true);
    const r = await postJson("/api/team/invite", { email: email.trim(), full_name: name.trim(), app_role: ROLE_TO_APP[role], org_id: picked[0] || null });
    if (!r.ok) { setBusy(false); setErr(r.error || "Invite failed"); return; }
    if (picked.length > 1) {
      const g = await postJson("/api/team/grant", { email: email.trim(), orgIds: picked.slice(1) });
      if (!g.ok) { setBusy(false); setErr(`Invited, but client access wasn't saved: ${g.error}`); router.refresh(); return; }
    }
    setBusy(false);
    router.refresh();
    if (r.data?.tempPassword) { setTemp(r.data.tempPassword); return; }
    setInvite(false);
    say(r.data?.added ? "They already had an account; access added and they were emailed." : r.data?.emailed ? "Invite sent" : "Account created");
  };

  const saveEdit = async () => {
    if (!edit) return;
    setErr(null); setBusy(true);
    if (!edit.owner && role !== edit.role) {
      const u = await postJson("/api/team/update", { user_id: edit.id, app_role: ROLE_TO_APP[role] });
      if (!u.ok) { setBusy(false); setErr(u.error || "Role not saved"); return; }
    }
    if (!edit.owner) {
      const g = await postJson("/api/team/grant", { email: edit.email, orgIds: picked, replace: true });
      if (!g.ok) { setBusy(false); setErr(g.error || "Client access not saved"); return; }
    }
    setBusy(false); setEdit(null); say("Saved"); router.refresh();
  };

  const access = (u: AnalystRow) => (u.owner ? "Every workspace" : u.role === "Admin" ? "All clients in this workspace" : u.clientIds.map((id) => cname.get(id)).filter(Boolean).join(", ") || "None");
  const seen = (u: AnalystRow) => (u.lastSignIn ? new Date(u.lastSignIn).toLocaleDateString("en-US") : "Never signed in");

  const clientChecks = (disabledHome?: string | null) => (
    <div className="flex flex-col max-h-[220px] overflow-y-auto border border-[#e5e9f0] rounded-md p-2">
      {clients.map((c) => (
        <label key={c.id} className="flex gap-2 items-center py-1 text-[13px]">
          <Check on={picked.includes(c.id) || c.id === disabledHome} onClick={() => c.id !== disabledHome && toggle(c.id)} />
          {c.name}{c.id === disabledHome && <span className="text-[11px] text-[#64748b]">(home client)</span>}
        </label>
      ))}
      {!clients.length && <span className="text-[12px] text-[#64748b]">No clients yet. Add one on Portfolio.</span>}
    </div>
  );

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title={workspaceName ? `Admin: ${workspaceName}` : "Admin"} sub="The people who can work in this workspace. Hospitals never get logins. Clients are added and managed on Portfolio." actions={<button className={BTN_P} onClick={openInvite}>Invite analyst</button>} />
      <div className="px-6 pb-8 flex flex-col gap-4">
        <Card>
          <table className="w-full">
            <thead><tr><th className={TH}>Name</th><th className={TH}>Email</th><th className={TH}>Role</th><th className={TH}>Client access</th><th className={TH}>Last sign-in</th><th className={TH}></th></tr></thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id} className={u.active ? "" : "opacity-60"}>
                  <td className={`${TD} font-semibold text-[#0f172a]`}>{u.name || "Not named"}{!u.active && <span className="text-[11px] font-normal text-[#64748b]"> (deactivated)</span>}</td>
                  <td className={TD}>{u.email}</td>
                  <td className={TD}><Tag>{u.role}</Tag></td>
                  <td className={TD}>{access(u)}</td>
                  <td className={`${TD} tabular-nums`}>{seen(u)}</td>
                  <td className={`${TD} text-right`}>{!u.owner && <button className="text-[12px] text-[#197ff9] hover:underline" onClick={() => openEdit(u)}>Edit</button>}</td>
                </tr>
              ))}
              {!rows.length && <tr><td className={TD} colSpan={6}><span className="text-[#64748b]">No users yet.</span></td></tr>}
            </tbody>
          </table>
        </Card>
        <Card title="Roles">
          <table className="w-full"><tbody>
            <tr><td className={`${TD} font-semibold text-[#0f172a] w-[160px]`}>Admin</td><td className={TD}>Everything a CDM analyst can do for every client in this workspace, plus its people, clients and Rule library. Platform owners can open every workspace.</td></tr>
            <tr><td className={`${TD} font-semibold text-[#0f172a]`}>CDM analyst</td><td className={TD}>Runs engagements for the clients they&apos;re given: setup, findings, workbooks and reports.</td></tr>
          </tbody></table>
        </Card>
      </div>

      {invite && (
        <Modal width={540} title="Invite a CDM analyst" sub="They get an email with a temporary password, then set their own and use the emailed code at sign-in." onClose={() => !busy && setInvite(false)}
          footer={temp
            ? <><div className="flex-1" /><button className={BTN_P} onClick={() => setInvite(false)}>Done</button></>
            : <><div className="flex-1" /><button className={BTN_S} disabled={busy} onClick={() => setInvite(false)}>Cancel</button><button className={BTN_P} disabled={busy} onClick={sendInvite}>{busy ? "Sending…" : "Send invite"}</button></>}>
          {temp ? (
            <Callout tone="att">The account was created but the email didn&apos;t go out. Share this temporary password with them securely: <span className="font-mono font-semibold">{temp}</span>. They will set their own at first sign-in.</Callout>
          ) : (
            <div className="flex flex-col gap-3.5">
              {err && <Callout tone="err">{err}</Callout>}
              <div className="flex gap-3">
                <Field label="Name" className="flex-1"><input className={INPUT} value={name} onChange={(e) => setName(e.target.value)} /></Field>
                <Field label="Email" className="flex-1"><input className={INPUT} type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
              </div>
              <Field label="Role">
                <select className={INPUT} value={role} onChange={(e) => setRole(e.target.value as any)}><option>CDM analyst</option><option>Admin</option></select>
              </Field>
              <Field label="Client access" hint={role === "Admin" ? "Admins can open every client in this workspace. Pick a home client, or none yet." : "The first client picked is their home client."}>{clientChecks()}</Field>
            </div>
          )}
        </Modal>
      )}

      {edit && (
        <Modal width={540} title={`Edit ${edit.name || edit.email}`} onClose={() => !busy && setEdit(null)}
          footer={<><div className="flex-1" /><button className={BTN_S} disabled={busy} onClick={() => setEdit(null)}>Cancel</button><button className={BTN_P} disabled={busy} onClick={saveEdit}>{busy ? "Saving…" : "Save"}</button></>}>
          <div className="flex flex-col gap-3.5">
            {err && <Callout tone="err">{err}</Callout>}
            <Field label="Role">
              <select className={INPUT} value={role} onChange={(e) => setRole(e.target.value as any)}><option>CDM analyst</option><option>Admin</option></select>
            </Field>
            <Field label="Client access">{clientChecks(edit.homeOrg)}</Field>
          </div>
        </Modal>
      )}
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
