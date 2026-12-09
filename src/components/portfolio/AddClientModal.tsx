"use client";

import { useState } from "react";
import { setCachedActiveOrg } from "@/components/layout/AppSidebar";
import { Modal, Field, Check, BTN_P, BTN_S, INPUT } from "./ui";
import type { Analyst } from "@/lib/portfolio-data";
import { LogoPicker } from "./LogoPicker";

const STATES = ["Alabama","Alaska","Arizona","Arkansas","California","Colorado","Connecticut","Delaware","District of Columbia","Florida","Georgia","Hawaii","Idaho","Illinois","Indiana","Iowa","Kansas","Kentucky","Louisiana","Maine","Maryland","Massachusetts","Michigan","Minnesota","Mississippi","Missouri","Montana","Nebraska","Nevada","New Hampshire","New Jersey","New Mexico","New York","North Carolina","North Dakota","Ohio","Oklahoma","Oregon","Pennsylvania","Rhode Island","South Carolina","South Dakota","Tennessee","Texas","Utah","Vermont","Virginia","Washington","West Virginia","Wisconsin","Wyoming"];

function oneYearOut(): string {
  const d = new Date(); d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

// Owner-only: create a client (organization). Hospitals never log in, so no
// hospital account is created; the main contact is stored for workbooks.
export function AddClientModal({ analysts, onClose, onCreated }: {
  analysts: Analyst[]; onClose: () => void; onCreated: (org: { id: string; name: string }, startNext: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [state, setState] = useState("Georgia");
  const [contact, setContact] = useState("");
  const [until, setUntil] = useState(oneYearOut());
  const [picked, setPicked] = useState<string[]>(analysts.map((a) => a.id));
  const [logo, setLogo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (startNext: boolean) => {
    if (!name.trim()) { setErr("Enter the hospital name"); return; }
    setBusy(true); setErr(null);
    try {
      const res = await fetch("/api/admin/create-client", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hospital_name: name.trim(), state, contact_email: contact.trim(), access_until: until, analyst_ids: picked, provision_admin: false, logo }),
      });
      const d = await res.json();
      if (!res.ok) { setErr(d.error || "Could not add the client"); setBusy(false); return; }
      setCachedActiveOrg(d.org.id, d.org.name);
      onCreated(d.org, startNext);
    } catch (e: any) { setErr(e?.message || "Something went wrong"); setBusy(false); }
  };

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <Modal title="Add a client" sub="You pick the engagement tier right after." width={560} onClose={onClose}
      footer={<><div className="flex-1 text-[12px] text-[#b91c1c]">{err}</div>
        <button className={BTN_S} onClick={onClose}>Cancel</button>
        <button className={BTN_S} onClick={() => submit(false)} disabled={busy}>Add client</button>
        <button className={BTN_P} onClick={() => submit(true)} disabled={busy}>Add and start an engagement</button></>}>
      <div className="flex flex-col gap-3.5">
        <Field label="Hospital name">
          <input className={INPUT} placeholder="e.g. Taylor Regional Hospital" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <div className="flex gap-3">
          <Field label="State" className="flex-1">
            <select className={INPUT} value={state} onChange={(e) => setState(e.target.value)}>
              {STATES.map((s) => <option key={s}>{s}</option>)}
            </select>
          </Field>
          <Field label="Main contact" optional className="flex-1">
            <input className={INPUT} placeholder="cfo@hospital.org" value={contact} onChange={(e) => setContact(e.target.value)} />
          </Field>
        </div>
        <Field label="Logo" optional>
          <LogoPicker value={logo} onChange={setLogo} />
        </Field>
        <div className="flex gap-3 items-start">
          <Field label="Access until" hint="After this date the client is read-only." className="flex-1">
            <input type="date" className={INPUT} value={until} onChange={(e) => setUntil(e.target.value)} />
          </Field>
          <Field label="Analysts" hint="Who can open this client." className="flex-1">
            <div className="border border-[#cbd5e1] rounded-md px-2.5 py-1.5 max-h-28 overflow-y-auto">
              {analysts.length === 0 && <div className="text-[12px] text-[#64748b] py-1">No analysts yet</div>}
              {analysts.map((a) => (
                <label key={a.id} className="flex items-center gap-2 py-1 text-[13px] cursor-pointer">
                  <Check on={picked.includes(a.id)} onClick={() => toggle(a.id)} /> <span className="truncate">{a.name}</span>
                </label>
              ))}
            </div>
          </Field>
        </div>
      </div>
    </Modal>
  );
}
