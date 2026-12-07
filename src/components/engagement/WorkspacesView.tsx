"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PageHead } from "@/components/layout/PageHead";
import { BTN_P, BTN_S, Callout, Card, INPUT, TD, TH } from "@/components/setup/ui";
import { Field, Modal } from "@/components/portfolio/ui";
import { Toast, postJson } from "@/components/engagement/common";

export interface WorkspaceRow { id: string; name: string; clients: number; people: number; admins: string[] }
export interface ClientRow { id: string; name: string; workspaceId: string | null }

export function WorkspacesView({ rows, clients, activeId, migrationMissing }: { rows: WorkspaceRow[]; clients: ClientRow[]; activeId: string | null; migrationMissing: boolean }) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [adminName, setAdminName] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [temp, setTemp] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 5000); };
  const wsName = new Map(rows.map((r) => [r.id, r.name]));

  const openCreate = () => { setName(""); setAdminName(""); setAdminEmail(""); setErr(null); setTemp(null); setCreating(true); };
  const create = async () => {
    setErr(null);
    if (!name.trim()) { setErr("Name the workspace."); return; }
    if (adminEmail.trim() && !/.+@.+\..+/.test(adminEmail.trim())) { setErr("Enter a valid email."); return; }
    setBusy("create");
    const r = await postJson("/api/workspaces", { action: "create", name: name.trim(), admin_name: adminName.trim(), admin_email: adminEmail.trim() });
    setBusy(null);
    if (!r.ok) { setErr(r.error || "Not created"); return; }
    router.refresh();
    if (r.data?.error) { setErr(r.data.error); return; }
    if (r.data?.account?.tempPassword) { setTemp(r.data.account.tempPassword); return; }
    setCreating(false);
    say(r.data?.account?.existing ? "Workspace created. The Admin already has a sign-in and can use it now" : r.data?.account ? "Workspace created and the Admin was emailed sign-in instructions" : "Workspace created");
  };
  const open = async (id: string) => {
    setBusy(id);
    await postJson("/api/workspaces", { action: "switch", workspace_id: id });
    try { sessionStorage.removeItem("cg_orginfo"); } catch { /* ignore */ }
    window.location.href = "/portfolio";
  };
  const move = async (orgId: string, workspaceId: string) => {
    setBusy(orgId);
    const r = await postJson("/api/workspaces", { action: "move_client", org_id: orgId, workspace_id: workspaceId });
    setBusy(null);
    if (!r.ok) { say(r.error || "Not moved"); return; }
    say(`Moved to ${wsName.get(workspaceId) || "the workspace"}`);
    router.refresh();
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#f4f6f9]">
      <PageHead title="Workspaces" sub="One workspace per Converge customer. Each has its own clients, people and Rule library, and its Admins can't see any other workspace. You can open every workspace."
        actions={!migrationMissing ? <button className={BTN_P} onClick={openCreate}>New workspace</button> : null} />
      <div className="px-6 pb-8 flex flex-col gap-4">
        {migrationMissing && <Callout tone="att">Workspaces need the database update supabase-workspaces-migration.sql. Run it in Supabase, then reload.</Callout>}
        {!migrationMissing && (
          <>
            <Card>
              <table className="w-full">
                <thead><tr><th className={TH}>Workspace</th><th className={TH}>Admins</th><th className={TH}>Clients</th><th className={TH}>People</th><th className={TH}></th></tr></thead>
                <tbody>
                  {rows.map((w) => (
                    <tr key={w.id}>
                      <td className={`${TD} font-semibold text-[#0f172a]`}>{w.name}{w.id === activeId && <span className="text-[11px] font-normal text-[#64748b]"> (open now)</span>}</td>
                      <td className={TD}>{w.admins.join(", ") || "None yet"}</td>
                      <td className={`${TD} tabular-nums`}>{w.clients}</td>
                      <td className={`${TD} tabular-nums`}>{w.people}</td>
                      <td className={`${TD} text-right`}>{w.id !== activeId && <button className="text-[12px] text-[#197ff9] hover:underline" disabled={!!busy} onClick={() => open(w.id)}>Open</button>}</td>
                    </tr>
                  ))}
                  {!rows.length && <tr><td className={TD} colSpan={5}><span className="text-[#64748b]">No workspaces yet.</span></td></tr>}
                </tbody>
              </table>
            </Card>
            <Card title="Clients by workspace" cap="Move a client to another workspace. Its engagements, findings and files go with it.">
              <table className="w-full">
                <thead><tr><th className={TH}>Client</th><th className={TH}>Workspace</th></tr></thead>
                <tbody>
                  {clients.map((c) => (
                    <tr key={c.id}>
                      <td className={`${TD} font-semibold text-[#0f172a]`}>{c.name}</td>
                      <td className={TD}>
                        <select className="border border-[#cbd5e1] rounded-md px-2 py-1 text-[13px]" disabled={busy === c.id} value={c.workspaceId || ""}
                          onChange={(e) => e.target.value && move(c.id, e.target.value)}>
                          {!c.workspaceId && <option value="">Not in a workspace</option>}
                          {rows.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                        </select>
                      </td>
                    </tr>
                  ))}
                  {!clients.length && <tr><td className={TD} colSpan={2}><span className="text-[#64748b]">No clients yet.</span></td></tr>}
                </tbody>
              </table>
            </Card>
          </>
        )}
      </div>

      {creating && (
        <Modal width={540} title="New workspace" sub="It starts with no clients and its own Rule library, every rule Not started. The Admin gets an email with a temporary password."
          onClose={() => !busy && setCreating(false)}
          footer={temp
            ? <><div className="flex-1" /><button className={BTN_P} onClick={() => setCreating(false)}>Done</button></>
            : <><div className="flex-1" /><button className={BTN_S} disabled={!!busy} onClick={() => setCreating(false)}>Cancel</button><button className={BTN_P} disabled={!!busy} onClick={create}>{busy === "create" ? "Creating…" : "Create workspace"}</button></>}>
          {temp ? (
            <Callout tone="att">The workspace and Admin account were created but the email didn&apos;t go out. Share this temporary password with them securely: <span className="font-mono font-semibold">{temp}</span>. They will set their own at first sign-in.</Callout>
          ) : (
            <div className="flex flex-col gap-3.5">
              {err && <Callout tone="err">{err}</Callout>}
              <Field label="Workspace name"><input className={INPUT} placeholder="e.g. the analyst's firm" value={name} onChange={(e) => setName(e.target.value)} /></Field>
              <div className="flex gap-3">
                <Field label="Admin name" optional className="flex-1"><input className={INPUT} value={adminName} onChange={(e) => setAdminName(e.target.value)} /></Field>
                <Field label="Admin email" optional className="flex-1"><input className={INPUT} type="email" value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} /></Field>
              </div>
              <div className="text-[12px] text-[#64748b]">The Admin can add clients, invite their own analysts and validate rules for this workspace only. If they already have a sign-in, they keep it. Leave the email blank to add them later from Admin.</div>
            </div>
          )}
        </Modal>
      )}
      <Toast msg={toast} onClose={() => setToast(null)} />
    </div>
  );
}
