"use client";

import { X } from "lucide-react";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Callout } from "@/components/setup/ui";
import { VALIDATION_ACK_LABEL, VALIDATION_OFF_TEXT, type ValidationAck } from "@/lib/greg-model";

// Shared bits for Summary, Workbooks, Reports and History.

export function NoEngagement({ what }: { what: string }) {
  return (
    <div className="px-6 pb-6">
      <Callout>No engagement for this client yet, so there is nothing to show on {what}. <Link className="text-[#197ff9] hover:underline" href="/portfolio?start=1">Start an engagement</Link></Callout>
    </div>
  );
}

export function MigrationNote() {
  return (
    <Callout tone="att">
      The database update for this page hasn&apos;t been run yet. Run <span className="font-mono">supabase-greg-model-migration.sql</span> in Supabase, then reload. Until then this page can&apos;t read workbooks, client statuses or history.
    </Callout>
  );
}

export function LockedNote() {
  return <Callout icon="lock">This engagement is completed and locked. Everything here is read-only. Downloads still work.</Callout>;
}

/** Download a file from a route; returns an error message or null. */
export async function download(url: string, fallbackName = "download.xlsx"): Promise<string | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      return j?.error || `Download failed (${res.status})`;
    }
    const blob = await res.blob();
    const cd = res.headers.get("Content-Disposition") || "";
    const name = /filename="([^"]+)"/.exec(cd)?.[1] || fallbackName;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    return null;
  } catch (e: any) {
    return e?.message || "Download failed";
  }
}

export async function postJson(url: string, body: unknown): Promise<{ ok: boolean; data: any; error?: string }> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, data, error: data?.error || `Request failed (${res.status})` };
    return { ok: true, data };
  } catch (e: any) {
    return { ok: false, data: null, error: e?.message || "Request failed" };
  }
}

export function Toast({ msg, onClose }: { msg: string | null; onClose: () => void }) {
  if (!msg) return null;
  return (
    <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-[60] bg-[#0f172a] text-white text-[13px] rounded-lg px-4 py-2.5 shadow-lg flex items-center gap-3">
      <span>{msg}</span>
      <button className="text-[#94a3b8] hover:text-white" onClick={onClose} aria-label="Dismiss"><X size={14} strokeWidth={1.75} aria-hidden /></button>
    </div>
  );
}

export const NAVY_CELL = "font-semibold text-[#0f172a]";

/** Prominent notice while the Rule library is empty (validation not applied). */
export function ValidationOffBanner({ children }: { children?: React.ReactNode }) {
  return (
    <div role="alert" className="rounded-lg px-4 py-3.5 border-2 border-[#f5c46b] bg-[#fff7e6] text-[#7c2d12] flex gap-3 items-start">
      <span className="shrink-0 font-bold text-[16px] leading-5">!</span>
      <div className="min-w-0 text-[13px]">
        <div className="font-semibold text-[14px] text-[#7c2d12]">{VALIDATION_OFF_TEXT}</div>
        <div className="mt-1">Validate rules in the <Link className="text-[#197ff9] hover:underline" href="/rules">Rule library</Link> to keep unvalidated rules internal.</div>
        {children}
      </div>
    </div>
  );
}

/**
 * Banner + one-time acknowledgement for client downloads while validation is
 * off. Renders nothing when validation is on. `blocked` (for the caller) is
 * validationOff && no acknowledgement yet.
 */
export function ValidationExportGate({ auditId, validationOff, ack }: { auditId: string; validationOff: boolean; ack: ValidationAck | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!validationOff) return null;
  const tick = async () => {
    setBusy(true); setErr(null);
    const r = await postJson("/api/engagements/validation-ack", { auditId });
    setBusy(false);
    if (!r.ok) setErr(r.error || "Not saved");
    else router.refresh();
  };
  return (
    <ValidationOffBanner>
      {ack ? (
        <div className="mt-1.5">Client downloads are allowed for this engagement: {ack.user_email || "an analyst"} ticked &quot;{VALIDATION_ACK_LABEL}&quot; on {new Date(ack.at).toLocaleString("en-US")}.</div>
      ) : (
        <>
          <div className="mt-1.5">Client downloads (department workbooks, Start Here, SOW drafts) are blocked for this engagement until you confirm. Internal files still download.</div>
          <label className="mt-2 inline-flex items-center gap-2 font-semibold cursor-pointer">
            <input type="checkbox" checked={false} disabled={busy} onChange={tick} />
            {busy ? "Saving…" : VALIDATION_ACK_LABEL}
          </label>
          {err && <div className="mt-1 text-[#7f1d1d]">{err}</div>}
        </>
      )}
    </ValidationOffBanner>
  );
}
