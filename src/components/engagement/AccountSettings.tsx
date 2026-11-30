"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BTN_P, Callout, Card, Chip, INPUT } from "@/components/setup/ui";
import { Field } from "@/components/portfolio/ui";
import { Toast, postJson } from "@/components/engagement/common";

export function AccountSettings(p: { name: string; title: string; email: string; otpOn: boolean; lastSignIn: string | null }) {
  const router = useRouter();
  const [name, setName] = useState(p.name);
  const [title, setTitle] = useState(p.title);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const dirty = name !== p.name || title !== p.title;

  const save = async () => {
    setErr(null); setBusy(true);
    const r = await postJson("/api/account/profile", { full_name: name, title });
    setBusy(false);
    if (!r.ok) { setErr(r.error || "Not saved"); return; }
    setToast("Saved"); setTimeout(() => setToast(null), 3000);
    router.refresh();
  };

  return (
    <div className="px-6 pb-8 flex flex-col gap-4 max-w-[760px]">
      <Card title="Profile" right={<button className={BTN_P} disabled={!dirty || busy || !name.trim()} onClick={save}>{busy ? "Saving…" : "Save"}</button>}>
        <div className="p-4 grid grid-cols-2 gap-4">
          {err && <div className="col-span-2"><Callout tone="err">{err}</Callout></div>}
          <Field label="Name"><input className={INPUT} value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Title"><input className={INPUT} placeholder="e.g. CDM analyst" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
          <Field label="Email" className="col-span-2" hint="Used to sign in and for the sign-in code. Ask an admin to change it.">
            <input className={`${INPUT} bg-[#f8fafc] text-[#64748b]`} value={p.email} readOnly />
          </Field>
        </div>
      </Card>
      <Card title="Security">
        <dl className="p-4 grid grid-cols-[140px_1fr] gap-y-3 text-[13px]">
          <dt className="text-[#64748b]">Password</dt>
          <dd><Link className="text-[#197ff9] hover:underline" href="/auth/update-password">Change password</Link></dd>
          <dt className="text-[#64748b]">Sign-in code</dt>
          <dd>{p.otpOn ? <Chip tone="done">On: emailed code at every sign-in</Chip> : <Chip tone="att">Off: email sending isn&apos;t set up on this server</Chip>}</dd>
          <dt className="text-[#64748b]">Sessions</dt>
          <dd>{p.lastSignIn ? `Last sign-in ${new Date(p.lastSignIn).toLocaleString("en-US")}. ` : ""}Signing out ends this browser&apos;s session. Changing your password keeps you signed in here.</dd>
        </dl>
      </Card>
    </div>
  );
}
